"""Small CUPS adapter for label printing.

The local service talks to the machine's configured print queues through the
standard CUPS tools.  It never accepts a shell fragment: printer names are
validated against the current destination list and all commands use argument
vectors.
"""
from __future__ import annotations

import asyncio
import re
import shutil
import tempfile
from dataclasses import dataclass
from pathlib import Path


class CupsError(RuntimeError):
    pass


@dataclass(slots=True)
class CupsPrinter:
    id: str
    name: str
    status: str
    accepting: bool
    default: bool


@dataclass(slots=True)
class CupsJobState:
    state: str
    reasons: str
    completed_at: str | None = None


class CupsPrinting:
    def __init__(self) -> None:
        self.lp = shutil.which("lp") or "/usr/bin/lp"
        self.lpstat = shutil.which("lpstat") or "/usr/bin/lpstat"
        self.ipptool = shutil.which("ipptool") or "/usr/bin/ipptool"
        self.cancel_cmd = shutil.which("cancel") or "/usr/bin/cancel"
        self.lpoptions = shutil.which("lpoptions") or "/usr/bin/lpoptions"

    async def _run(self, args: list[str], *, stdin: bytes | None = None, timeout: float = 30) -> tuple[int, str, str]:
        process = await asyncio.create_subprocess_exec(
            *args,
            stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, err = await asyncio.wait_for(process.communicate(stdin), timeout=timeout)
        except asyncio.TimeoutError as exc:
            process.kill()
            await process.wait()
            raise CupsError("CUPS 命令超时。") from exc
        return process.returncode or 0, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")

    async def list_printers(self, *, label_only: bool = False) -> list[CupsPrinter]:
        code, out, _err = await self._run([self.lpstat, "-e"], timeout=10)
        names = [line.strip() for line in out.splitlines() if line.strip()] if code == 0 else []
        if not names:
            code, out, _err = await self._run([self.lpstat, "-a"], timeout=10)
            names = [line.split()[0] for line in out.splitlines() if line.split()] if code == 0 else []
        names = sorted(dict.fromkeys(names))
        pc, pout, _ = await self._run([self.lpstat, "-p"], timeout=10)
        statuses: dict[str, str] = {}
        if pc == 0:
            for line in pout.splitlines():
                match = re.match(r"printer\s+(\S+)\s+is\s+(.+?)(?:\.|$)", line.strip())
                if not match:
                    continue
                name, raw = match.group(1), match.group(2).lower()
                if "disabled" in raw:
                    status = "disabled"
                elif "printing" in raw or "processing" in raw:
                    status = "processing"
                elif "idle" in raw:
                    status = "idle"
                else:
                    status = "unknown"
                statuses[name] = status
        ac, aout, _ = await self._run([self.lpstat, "-a"], timeout=10)
        accepting = set()
        if ac == 0:
            for line in aout.splitlines():
                bits = line.split()
                if bits:
                    accepting.add(bits[0])
        dc, dout, _ = await self._run([self.lpstat, "-d"], timeout=10)
        default = ""
        if dc == 0 and ":" in dout:
            default = dout.rsplit(":", 1)[-1].strip()
        async def label_capable(name: str) -> bool:
            try:
                code, options, _ = await self._run(
                    [self.lpoptions, "-p", name, "-l"], timeout=2.5
                )
            except CupsError:
                return False
            return code == 0 and "w283h425" in options

        flags = (
            await asyncio.gather(*(label_capable(name) for name in names))
            if label_only else [True] * len(names)
        )
        return [
            CupsPrinter(
                id=name,
                name=name.replace("_", " ").strip(),
                status=statuses.get(name, "unknown"),
                accepting=name in accepting,
                default=(name == default),
            )
            for name, include in zip(names, flags, strict=True) if include
        ]

    async def submit(self, printer: str, pdf: bytes, *, title: str) -> str:
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", printer or ""):
            raise CupsError("打印机名称无效。")
        known = {p.id for p in await self.list_printers()}
        if printer not in known:
            raise CupsError("打印机不存在或当前不可用。")
        args = [
            self.lp, "-d", printer,
            "-o", "media=w283h425",
            "-o", "PageSize=w283h425",
            "-o", "fit-to-page=true",
            "-o", "number-up=1",
            "-o", "document-format=application/pdf",
            "-o", f"job-name={title}",
            "-",
        ]
        code, out, err = await self._run(args, stdin=pdf, timeout=120)
        match = re.search(r"request id is\s+(\S+)", out + "\n" + err)
        if code != 0:
            # Some CUPS installations reject PDF stdin.  Retrying through a
            # private temp file is safe only when the first invocation failed;
            # a successful invocation with an unparseable request id must never
            # be resubmitted, or the label prints twice.
            with tempfile.NamedTemporaryFile(suffix=".pdf", prefix="wms-label-", delete=False) as stream:
                stream.write(pdf)
                temporary = Path(stream.name)
            try:
                file_args = args[:-1] + [str(temporary)]
                code, out, err = await self._run(file_args, timeout=120)
                match = re.search(r"request id is\s+(\S+)", out + "\n" + err)
            finally:
                temporary.unlink(missing_ok=True)
        if code != 0:
            detail = (err or out).strip().splitlines()
            raise CupsError(detail[-1] if detail else "提交 CUPS 打印任务失败。")
        if not match:
            raise CupsError(
                "CUPS 已接受打印任务，但无法解析任务号；请检查打印队列，禁止重复提交。"
            )
        return match.group(1)

    async def cancel(self, cups_job: str) -> None:
        code, out, err = await self._run([self.cancel_cmd, cups_job], timeout=15)
        if code != 0:
            raise CupsError((err or out).strip() or "取消 CUPS 打印任务失败。")

    async def job_state(self, printer: str, cups_job: str) -> CupsJobState:
        numeric = cups_job.rsplit("-", 1)[-1]
        if numeric.isdigit():
            code, out, _err = await self._run(
                [self.ipptool, "-tv", f"ipp://localhost/jobs/{numeric}", "get-job-attributes.test"],
                timeout=15,
            )
            if code == 0:
                state = _ipp_value(out, "job-state")
                reasons = _ipp_values(out, "job-state-reasons")
                completed = _ipp_value(out, "date-time-at-completed")
                if state:
                    return CupsJobState(state=state, reasons=reasons, completed_at=completed)
        # Fallback for installations without the ipptool test file.
        code, out, _err = await self._run([self.lpstat, "-W", "not-completed", "-o", printer], timeout=10)
        if code == 0 and cups_job in out:
            return CupsJobState(state="processing", reasons="")
        code, out, _err = await self._run([self.lpstat, "-W", "completed", "-o", printer], timeout=10)
        if code == 0 and cups_job in out:
            return CupsJobState(state="completed", reasons="")
        return CupsJobState(state="unknown", reasons="")


def _ipp_value(output: str, key: str) -> str | None:
    match = re.search(rf"^\s*{re.escape(key)}\s+\([^)]*\)\s*=\s*(.+?)\s*$", output, re.MULTILINE)
    return match.group(1).strip() if match else None


def _ipp_values(output: str, key: str) -> str:
    values = re.findall(rf"^\s*{re.escape(key)}\s+\([^)]*\)\s*=\s*(.+?)\s*$", output, re.MULTILINE)
    return ",".join(value.strip() for value in values)
