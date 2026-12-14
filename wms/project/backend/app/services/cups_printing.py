"""CUPS adapter for label printing.

The service talks to the CUPS installation of the host it is deployed on.
Printer queues, drivers and PPD option names are host-local, so label printers
can be configured explicitly per environment (``automation.json`` or
``label-printers.local.json``).  Auto detection only supplements that list.
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import tempfile
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlparse

from app.core.config import LabelPrintingConfig, LabelPrinterConfig


class CupsError(RuntimeError):
    pass


@dataclass(slots=True)
class CupsPrinter:
    id: str
    name: str
    status: str
    accepting: bool
    default: bool
    available: bool = True
    media: str = "w283h425"
    page_size: str | None = "w283h425"
    source: str = "auto"
    reason: str | None = None


@dataclass(slots=True)
class CupsJobState:
    state: str
    reasons: str
    completed_at: str | None = None


# Original label PPDs use w283h425 for 100x150mm; driverless queues commonly
# expose 100x150mm or om_100x150mm_100x150mm instead.  Match physical size,
# not one vendor keyword.
def _label_media_token(options: str) -> str | None:
    fallback: str | None = None
    for raw in re.split(r"\s+", options):
        token = raw.strip("*,;[]()")
        if not token:
            continue
        low = token.lower()
        match = re.fullmatch(r"w(\d{2,4})h(\d{2,4})", low)
        if match:
            width, height = int(match.group(1)), int(match.group(2))
            if width == 283 and height == 425:
                return token
            if fallback is None and abs(width - 283) <= 6 and abs(height - 425) <= 8:
                fallback = token
            continue
        if "mm" in low:
            match = re.search(r"(\d{2,4})x(\d{2,4})mm", low)
            if match:
                width, height = int(match.group(1)), int(match.group(2))
                if width == 100 and height == 150:
                    return token
                if fallback is None and abs(width - 100) <= 4 and abs(height - 150) <= 5:
                    fallback = token
            continue
        match = re.fullmatch(r"(\d{2,4})x(\d{2,4})", low)
        if match:
            width, height = int(match.group(1)), int(match.group(2))
            if width == 100 and height == 150:
                return token
            if fallback is None and abs(width - 100) <= 4 and abs(height - 150) <= 5:
                fallback = token
    return fallback

def _find_printer_name(line: str, names: list[str]) -> str | None:
    """Match a queue name regardless of the localized words around it."""
    for name in sorted(names, key=len, reverse=True):
        if not name:
            continue
        pattern = rf"(?<![A-Za-z0-9_.@-]){re.escape(name)}(?![A-Za-z0-9_.@-])"
        if re.search(pattern, line):
            return name
    return None


def _status_from_line(line: str) -> str:
    lowered = line.lower()
    if any(word in lowered for word in ("disabled", "停用", "禁用", "已暂停", "已停止")):
        return "disabled"
    if any(word in lowered for word in ("printing", "processing", "正在打印", "打印中", "处理中")):
        return "processing"
    if any(word in lowered for word in ("idle", "空闲", "闲置", "就绪")):
        return "idle"
    return "unknown"


def _accepting_from_line(line: str) -> bool:
    lowered = line.lower()
    negatives = (
        "not accepting", "不接受", "停止接受", "暂停接受", "不再接受", "拒绝接受",
        "停止接收", "暂停接收",
    )
    return not any(word in lowered for word in negatives)


def _is_ppd_paper_keyword(media: str | None) -> bool:
    return bool(media and re.fullmatch(r"w\d{2,4}h\d{2,4}", media))


class CupsPrinting:
    def __init__(
        self,
        config: LabelPrintingConfig | None = None,
        *,
        local_config_path: Path | None = None,
    ) -> None:
        self.config = config or LabelPrintingConfig()
        self.local_config_path = local_config_path
        self.cups_server = (
            os.getenv("WMS_CUPS_SERVER")
            or os.getenv("CUPS_SERVER")
            or self.config.cups_server
        ) or None
        self._cli_server = self._normalize_cli_server(self.cups_server)
        self.lp = shutil.which("lp") or "/usr/bin/lp"
        self.lpstat = shutil.which("lpstat") or "/usr/bin/lpstat"
        self.ipptool = shutil.which("ipptool") or "/usr/bin/ipptool"
        self.cancel_cmd = shutil.which("cancel") or "/usr/bin/cancel"
        self.lpoptions = shutil.which("lpoptions") or "/usr/bin/lpoptions"
        self._diagnostics: dict[str, object] = {}

    @staticmethod
    def _normalize_cli_server(server: str | None) -> str | None:
        if not server:
            return None
        if "://" in server:
            parsed = urlparse(server)
            return parsed.netloc or server
        return server

    @staticmethod
    def _tool_available(path: str | None) -> bool:
        return bool(path and Path(path).is_file() and os.access(path, os.X_OK))

    def _server_args(self, flag: str) -> list[str]:
        return [flag, self._cli_server] if self._cli_server else []

    def _ipp_job_uri(self, numeric: str) -> str:
        raw = self.cups_server
        if not raw:
            base = "ipp://localhost"
        elif "://" in raw:
            base = raw.rstrip("/")
            if base.endswith("/printers"):
                base = base[: -len("/printers")]
        else:
            base = f"ipp://{raw.strip('/')}"
        return f"{base}/jobs/{numeric}"

    def _ipptool_test_file(self) -> str:
        configured = self.config.ipptool_test
        if configured:
            return configured
        for candidate in (
            Path("/usr/share/cups/ipptool/get-job-attributes.test"),
            Path("/usr/local/share/cups/ipptool/get-job-attributes.test"),
        ):
            if candidate.is_file():
                return str(candidate)
        return "get-job-attributes.test"

    def _tool_status(self) -> dict[str, dict[str, object]]:
        return {
            "lp": {"path": self.lp, "available": self._tool_available(self.lp)},
            "lpstat": {"path": self.lpstat, "available": self._tool_available(self.lpstat)},
            "lpoptions": {"path": self.lpoptions, "available": self._tool_available(self.lpoptions)},
            "ipptool": {"path": self.ipptool, "available": self._tool_available(self.ipptool)},
            "cancel": {"path": self.cancel_cmd, "available": self._tool_available(self.cancel_cmd)},
        }

    def diagnostics(self) -> dict[str, object]:
        return dict(self._diagnostics)

    async def _run(self, args: list[str], *, stdin: bytes | None = None, timeout: float = 30) -> tuple[int, str, str]:
        # CUPS tools localize status words.  Force the C locale for parsing so
        # "idle/accepting" remain machine-readable even on a Chinese host.
        env = os.environ.copy()
        env.update({"LC_ALL": "C", "LANG": "C", "LC_MESSAGES": "C", "LANGUAGE": "C"})
        try:
            process = await asyncio.create_subprocess_exec(
                *args,
                stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
            )
        except OSError as exc:
            raise CupsError(f"无法执行 CUPS 命令 {args[0]}：{exc}") from exc
        try:
            out, err = await asyncio.wait_for(process.communicate(stdin), timeout=timeout)
        except asyncio.TimeoutError as exc:
            process.kill()
            await process.wait()
            raise CupsError("CUPS 命令超时。") from exc
        return process.returncode or 0, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")

    async def _safe_run(
        self, args: list[str], *, timeout: float = 10
    ) -> tuple[int, str, str]:
        try:
            return await self._run(args, timeout=timeout)
        except CupsError as exc:
            return -1, "", str(exc)

    async def _detect_label_media(self, name: str) -> str | None:
        args = [self.lpoptions, *self._server_args("-h"), "-p", name, "-l"]
        code, options, _ = await self._safe_run(args, timeout=2.5)
        if code != 0:
            return None
        return _label_media_token(options)

    async def list_printers(self, *, label_only: bool = False) -> list[CupsPrinter]:
        cfg = self.config
        configured = {p.id: p for p in cfg.printers if p.enabled}
        diagnostics: dict[str, object] = {
            "cups_server": self.cups_server,
            "config_file": str(self.local_config_path) if self.local_config_path else None,
            "auto_detect": cfg.auto_detect,
            "configured_printers": list(configured),
            "tools": self._tool_status(),
            "locale": "C",
            "errors": [],
            "warnings": [],
        }
        errors: list[str] = diagnostics["errors"]  # type: ignore[assignment]

        e_code, e_out, e_err = await self._safe_run(
            [self.lpstat, *self._server_args("-H"), "-e"]
        )
        lp_names = [line.strip() for line in e_out.splitlines() if line.strip()] if e_code == 0 else []
        if e_code != 0:
            errors.append(f"lpstat -e 失败：{(e_err or 'CUPS 不可用').strip()}")

        a_code, a_out, a_err = await self._safe_run(
            [self.lpstat, *self._server_args("-H"), "-a"]
        )
        if a_code != 0:
            errors.append(f"lpstat -a 失败：{(a_err or 'CUPS 不可用').strip()}")

        names = list(lp_names)
        if not names and a_code == 0:
            names = [line.split()[0] for line in a_out.splitlines() if line.split()]

        if not names and not configured:
            self._diagnostics = diagnostics
            if errors:
                raise CupsError("无法读取本机打印机：" + errors[0])
            return []

        all_names = sorted(set(names) | set(configured))
        diagnostics["detected_printers"] = list(names)

        p_code, p_out, p_err = await self._safe_run(
            [self.lpstat, *self._server_args("-H"), "-p"]
        )
        statuses: dict[str, str] = {}
        if p_code == 0:
            for line in p_out.splitlines():
                if not line.strip():
                    continue
                name = _find_printer_name(line, all_names)
                if name is None:
                    match = re.match(r"printer\s+(\S+)\s+is\s+", line.strip())
                    if match:
                        name = match.group(1)
                if name is None:
                    continue
                statuses[name] = _status_from_line(line)
        else:
            errors.append(f"lpstat -p 失败：{(p_err or 'CUPS 不可用').strip()}")

        accepting: dict[str, bool] = {}
        if a_code == 0:
            for line in a_out.splitlines():
                if not line.strip():
                    continue
                name = _find_printer_name(line, all_names)
                if name is not None:
                    accepting[name] = _accepting_from_line(line)

        d_code, d_out, _d_err = await self._safe_run(
            [self.lpstat, *self._server_args("-H"), "-d"]
        )
        cups_default = ""
        if d_code == 0:
            match = re.search(r"[:：]\s*(\S+)\s*$", d_out)
            if match:
                cups_default = match.group(1)
        configured_default = cfg.default_printer or next(
            (p.id for p in cfg.printers if p.enabled and p.default), ""
        )

        printers: list[CupsPrinter] = []
        for name in all_names:
            found = name in names
            config = configured.get(name)
            detected_media = None
            if config or label_only:
                detected_media = await self._detect_label_media(name)
            if label_only and config is None:
                if not cfg.auto_detect or detected_media is None:
                    continue
            media = (
                (config.media if config and config.media else None)
                or detected_media
                or "w283h425"
            )
            if config and config.page_size is not None:
                page_size: str | None = config.page_size
            elif _is_ppd_paper_keyword(media):
                page_size = media
            else:
                page_size = None

            status = statuses.get(name, "unknown")
            reason: str | None = None
            if not found:
                accepting_flag = False
                available = False
                reason = "CUPS 中未找到该打印队列"
            elif status == "disabled":
                accepting_flag = False
                available = False
                reason = "CUPS 队列已停用"
            elif name in accepting:
                accepting_flag = accepting[name]
                available = accepting_flag
                if not accepting_flag:
                    reason = "CUPS 显示该队列当前不接受打印请求"
            elif a_code == 0 and a_out.strip() and accepting:
                # The accepting output was parseable and this queue was absent,
                # so it is explicitly rejecting / not listed as accepting.
                accepting_flag = False
                available = False
                reason = "CUPS 未将该队列列为可接受打印请求"
            else:
                # Querying accepting state failed, or the localized output could
                # not be mapped to queue names.  Do not veto configured queues:
                # keep them usable and surface the uncertainty as a reason.
                accepting_flag = True
                available = True
                reason = "无法确认 CUPS accepting 状态，已按队列存在处理"

            source = "config" if config is not None else "auto"
            display_name = (config.name if config and config.name else "") or name.replace("_", " ").strip()
            is_default = (
                name == configured_default
                if configured_default
                else name == cups_default
            )
            printers.append(
                CupsPrinter(
                    id=name,
                    name=display_name,
                    status=status,
                    accepting=accepting_flag,
                    default=is_default,
                    available=available,
                    media=media,
                    page_size=page_size,
                    source=source,
                    reason=reason,
                )
            )
        diagnostics["printers"] = [
            {
                "id": p.id,
                "available": p.available,
                "source": p.source,
                "media": p.media,
                "reason": p.reason,
            }
            for p in printers
        ]
        self._diagnostics = diagnostics
        return printers

    async def submit(self, printer: str, pdf: bytes, *, title: str) -> str:
        if not re.fullmatch(r"[A-Za-z0-9_.@-]+", printer or ""):
            raise CupsError("打印机名称无效。")
        known = {p.id: p for p in await self.list_printers(label_only=True)}
        target = known.get(printer)
        if target is None:
            raise CupsError("打印机不存在或当前不可用。")
        if not target.available:
            raise CupsError(target.reason or "打印机当前不可用。")
        args = [
            self.lp,
            *self._server_args("-H"),
            "-d", printer,
            "-o", f"media={target.media}",
        ]
        if target.page_size:
            args.extend(["-o", f"PageSize={target.page_size}"])
        args.extend([
            "-o", "fit-to-page=true",
            "-o", "number-up=1",
            "-o", "document-format=application/pdf",
            "-o", f"job-name={title}",
            "-",
        ])
        code, out, err = await self._run(args, stdin=pdf, timeout=120)
        request_id = _extract_request_id(out + "\n" + err, printer)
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
                request_id = _extract_request_id(out + "\n" + err, printer)
            finally:
                temporary.unlink(missing_ok=True)
        if code != 0:
            detail = (err or out).strip().splitlines()
            raise CupsError(detail[-1] if detail else "提交 CUPS 打印任务失败。")
        if not request_id:
            raise CupsError(
                "CUPS 已接受打印任务，但无法解析任务号；请检查打印队列，禁止重复提交。"
            )
        return request_id

    async def cancel(self, cups_job: str) -> None:
        code, out, err = await self._run(
            [self.cancel_cmd, *self._server_args("-h"), cups_job], timeout=15
        )
        if code != 0:
            raise CupsError((err or out).strip() or "取消 CUPS 打印任务失败。")

    async def job_state(self, printer: str, cups_job: str) -> CupsJobState:
        numeric = cups_job.rsplit("-", 1)[-1]
        if numeric.isdigit():
            try:
                code, out, _err = await self._run(
                    [self.ipptool, "-tv", self._ipp_job_uri(numeric), self._ipptool_test_file()],
                    timeout=15,
                )
            except CupsError:
                code, out = 1, ""
            if code == 0:
                state = _ipp_value(out, "job-state")
                reasons = _ipp_values(out, "job-state-reasons")
                completed = _ipp_value(out, "date-time-at-completed")
                if state:
                    return CupsJobState(state=state, reasons=reasons, completed_at=completed)
        # Fallback for installations without ipptool / the test file.
        code, out, _err = await self._run(
            [self.lpstat, *self._server_args("-H"), "-W", "not-completed", "-o", printer],
            timeout=10,
        )
        if code == 0 and cups_job in out:
            return CupsJobState(state="processing", reasons="")
        code, out, _err = await self._run(
            [self.lpstat, *self._server_args("-H"), "-W", "completed", "-o", printer],
            timeout=10,
        )
        if code == 0 and cups_job in out:
            return CupsJobState(state="completed", reasons="")
        return CupsJobState(state="unknown", reasons="")


_REQUEST_ID_PATTERNS = (
    r"request\s+id\s+is\s+([^\s，。；;、,()（）<>]+)",
    r"请求\s*id\s*(?:是|为)\s*[:：]?\s*([^\s，。；;、,()（）<>]+)",
    r"请求\s*ID\s*(?:是|为)\s*[:：]?\s*([^\s，。；;、,()（）<>]+)",
    r"任务(?:号|编号)\s*(?:是|为|[:：])\s*([^\s，。；;、,()（）<>]+)",
    r"作业(?:号|编号|\s*id)\s*(?:是|为|[:：])\s*([^\s，。；;、,()（）<>]+)",
)


def _extract_request_id(output: str, printer: str | None = None) -> str | None:
    """Extract a CUPS job id from English or localized ``lp`` output.

    ``lp`` prints localized success text (for example ``请求id是Printer-123（0个文件）``)
    even though other commands may speak English.  A failed parse must not
    trigger a resubmission: the job may already be printing.
    """
    text = output or ""
    for pattern in _REQUEST_ID_PATTERNS:
        match = re.search(pattern, text, re.IGNORECASE)
        if match:
            return match.group(1).strip().strip("，。；;、,.)）】]")
    if printer:
        match = re.search(
            rf"(?<![A-Za-z0-9_.@-]){re.escape(printer)}-\d+(?!\d)", text
        )
        if match:
            return match.group(0)
    return None


def _ipp_value(output: str, key: str) -> str | None:
    match = re.search(rf"^\s*{re.escape(key)}\s+\([^)]*\)\s*=\s*(.+?)\s*$", output, re.MULTILINE)
    return match.group(1).strip() if match else None


def _ipp_values(output: str, key: str) -> str:
    values = re.findall(rf"^\s*{re.escape(key)}\s+\([^)]*\)\s*=\s*(.+?)\s*$", output, re.MULTILINE)
    return ",".join(value.strip() for value in values)
