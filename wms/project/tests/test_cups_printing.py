import asyncio

from app.services.cups_printing import CupsPrinting


def test_printer_list_and_submit_options(monkeypatch):
    calls = []

    async def fake_run(self, args, *, stdin=None, timeout=30):
        calls.append((args, stdin))
        if args[1:] == ["-e"]:
            return 0, "_1e_7Label\nBrother_MFC\n", ""
        if args[1:] == ["-p"]:
            return 0, "printer _1e_7Label is idle. enabled\nprinter Brother_MFC is idle. enabled\n", ""
        if args[1:] == ["-a"]:
            return 0, "_1e_7Label accepting\nBrother_MFC accepting\n", ""
        if args[1:] == ["-d"]:
            return 0, "system default destination: Brother_MFC\n", ""
        if len(args) > 1 and args[1] == "-p" and args[-1] == "-l":
            return 0, "PageSize/Media Size: w283h425 *w283h425\n", ""
        assert "-" == args[-1]
        return 0, "request id is _1e_7Label-123 (1 file(s))\n", ""

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    cups = CupsPrinting()
    printers = asyncio.run(cups.list_printers())
    assert [p.id for p in printers] == ["Brother_MFC", "_1e_7Label"]
    assert next(p for p in printers if p.id == "_1e_7Label").default is False
    assert next(p for p in printers if p.id == "Brother_MFC").default is True

    job = asyncio.run(cups.submit("_1e_7Label", b"%PDF-fake", title="Wave test"))
    assert job == "_1e_7Label-123"
    lp_args = calls[-1][0]
    assert "media=w283h425" in lp_args
    assert "PageSize=w283h425" in lp_args
    assert "fit-to-page=true" in lp_args
    assert "document-format=application/pdf" in lp_args


def test_job_state_parses_ipp(monkeypatch):
    async def fake_run(self, args, *, stdin=None, timeout=30):
        assert "ipp://localhost/jobs/123" in args
        return 0, """
        job-state (enum) = completed
        job-state-reasons (keyword) = job-completed-successfully
        date-time-at-completed (dateTime) = 2026-12-11T18:33:15Z
        """, ""

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    state = asyncio.run(CupsPrinting().job_state("_1e_7Label", "_1e_7Label-123"))
    assert state.state == "completed"
    assert state.completed_at == "2026-12-11T18:33:15Z"


def test_success_with_unparseable_job_id_is_never_resubmitted(monkeypatch):
    from app.services.cups_printing import CupsError, CupsPrinter

    calls = []

    async def fake_list(self, *, label_only=False):
        return [CupsPrinter(id="_1e_7Label", name="1e 7Label", status="idle", accepting=True, default=False)]

    async def fake_run(self, args, *, stdin=None, timeout=30):
        calls.append(args)
        return 0, "", ""

    monkeypatch.setattr(CupsPrinting, "list_printers", fake_list)
    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    try:
        asyncio.run(CupsPrinting().submit("_1e_7Label", b"%PDF-fake", title="Wave test"))
    except CupsError as exc:
        assert "禁止重复提交" in str(exc)
    else:
        raise AssertionError("expected CupsError")
    assert len(calls) == 1


def test_label_detection_accepts_driverless_100x150mm_media(monkeypatch):
    async def fake_run(self, args, *, stdin=None, timeout=30):
        if args[-1] == "-e":
            return 0, "Driverless_Label\n", ""
        if args[-1] == "-a":
            return 0, "Driverless_Label accepting\n", ""
        if args[-1] == "-p":
            return 0, "printer Driverless_Label is idle. enabled\n", ""
        if args[-1] == "-d":
            return 0, "system default destination: Driverless_Label\n", ""
        if args[-1] == "-l":
            return 0, "PageSize/Media Size: Letter om_100x150mm_100x150mm\n", ""
        raise AssertionError(args)

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    printers = asyncio.run(CupsPrinting().list_printers(label_only=True))
    assert [p.id for p in printers] == ["Driverless_Label"]
    assert printers[0].media == "om_100x150mm_100x150mm"
    assert printers[0].page_size is None


def test_accepting_query_failure_does_not_mark_every_printer_unavailable(monkeypatch):
    async def fake_run(self, args, *, stdin=None, timeout=30):
        if args[-1] == "-e":
            return 0, "_1e_7Label\n", ""
        if args[-1] == "-a":
            return 1, "", "lpstat: Unable to connect to server"
        if args[-1] == "-p":
            return 0, "printer _1e_7Label is idle. enabled\n", ""
        if args[-1] == "-d":
            return 0, "system default destination: _1e_7Label\n", ""
        if args[-1] == "-l":
            return 0, "PageSize/Media Size: *w283h425\n", ""
        raise AssertionError(args)

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    cups = CupsPrinting()
    printers = asyncio.run(cups.list_printers(label_only=True))
    assert len(printers) == 1
    assert printers[0].available is True
    assert printers[0].accepting is True
    assert "无法确认" in (printers[0].reason or "")
    diagnostics = cups.diagnostics()
    assert any("lpstat -a 失败" in message for message in diagnostics["errors"])


def test_configured_printer_is_shown_even_when_cups_cannot_list_it(monkeypatch):
    from app.core.config import LabelPrinterConfig, LabelPrintingConfig

    async def fake_run(self, args, *, stdin=None, timeout=30):
        if args[-1] == "-e":
            return 0, "", ""
        if args[-1] == "-a":
            return 0, "", ""
        if args[-1] == "-p":
            return 0, "", ""
        if args[-1] == "-d":
            return 0, "", ""
        if args[-1] == "-l":
            return 1, "", "lpoptions: Unknown printer"
        raise AssertionError(args)

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    config = LabelPrintingConfig(printers=[
        LabelPrinterConfig(id="Shop_Label", name="门店标签机", media="100x150mm"),
    ])
    cups = CupsPrinting(config)
    printers = asyncio.run(cups.list_printers(label_only=True))
    assert [p.id for p in printers] == ["Shop_Label"]
    assert printers[0].name == "门店标签机"
    assert printers[0].source == "config"
    assert printers[0].available is False
    assert "未找到" in (printers[0].reason or "")
    assert cups.diagnostics()["configured_printers"] == ["Shop_Label"]


def test_configured_label_media_is_used_for_submit(monkeypatch):
    from app.core.config import LabelPrinterConfig, LabelPrintingConfig

    calls = []

    async def fake_run(self, args, *, stdin=None, timeout=30):
        calls.append(args)
        if args[-1] == "-e":
            return 0, "Label_Queue\n", ""
        if args[-1] == "-a":
            return 0, "Label_Queue accepting\n", ""
        if args[-1] == "-p":
            return 0, "printer Label_Queue is idle. enabled\n", ""
        if args[-1] == "-d":
            return 0, "system default destination: Label_Queue\n", ""
        if args[-1] == "-l":
            return 1, "", "lpoptions: no PPD"
        assert args[-1] == "-"
        return 0, "request id is Label_Queue-77 (1 file(s))\n", ""

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    config = LabelPrintingConfig(printers=[
        LabelPrinterConfig(id="Label_Queue", name="标签机", media="100x150mm"),
    ])
    cups = CupsPrinting(config)
    job = asyncio.run(cups.submit("Label_Queue", b"%PDF-fake", title="Wave test"))
    assert job == "Label_Queue-77"
    lp_args = calls[-1]
    assert "media=100x150mm" in lp_args
    assert not any(str(arg).startswith("PageSize=") for arg in lp_args)


def test_cups_server_is_used_for_cli_and_job_state(monkeypatch):
    from app.core.config import LabelPrintingConfig

    calls = []

    async def fake_run(self, args, *, stdin=None, timeout=30):
        calls.append(args)
        return 0, """
        job-state (enum) = completed
        job-state-reasons (keyword) = job-completed-successfully
        """, ""

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    cups = CupsPrinting(LabelPrintingConfig(cups_server="ipp://cups.local:631/printers"))
    state = asyncio.run(cups.job_state("Label", "Label-123"))
    assert state.state == "completed"
    ipp_args = next(args for args in calls if "-tv" in args)
    assert "ipp://cups.local:631/jobs/123" in ipp_args


def test_label_detection_prefers_exact_100x150_size_over_other_media():
    from app.services.cups_printing import _label_media_token

    options = "PageSize/Media Size: w283h411 *w283h425 w283h510"
    assert _label_media_token(options) == "w283h425"
    assert _label_media_token("PageSize/Media Size: w283h411 w283h510") is None
    assert _label_media_token("PageSize/Media Size: *om_100x150mm_100x150mm") == "om_100x150mm_100x150mm"


def test_empty_lpstat_a_output_does_not_disable_every_printer(monkeypatch):
    async def fake_run(self, args, *, stdin=None, timeout=30):
        if args[-1] == "-e":
            return 0, "_1e_7Label\n", ""
        if args[-1] == "-a":
            return 0, "", ""
        if args[-1] == "-p":
            return 0, "printer _1e_7Label is idle. enabled\n", ""
        if args[-1] == "-d":
            return 0, "system default destination: _1e_7Label\n", ""
        if args[-1] == "-l":
            return 0, "PageSize/Media Size: *w283h425\n", ""
        raise AssertionError(args)

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    printers = asyncio.run(CupsPrinting().list_printers(label_only=True))
    assert [p.id for p in printers] == ["_1e_7Label"]
    assert printers[0].available is True
    assert "无法确认" in (printers[0].reason or "")


def test_job_state_falls_back_to_lpstat_when_ipptool_is_missing(monkeypatch):
    from app.services.cups_printing import CupsError

    async def fake_run(self, args, *, stdin=None, timeout=30):
        if "-tv" in args:
            raise CupsError("缺少 CUPS 命令：/usr/bin/ipptool")
        if "-W" in args and "not-completed" in args:
            return 1, "", ""
        if "-W" in args and "completed" in args:
            return 0, "Label-123 user 1 Mon Dec 14 12:00:00 2026\n", ""
        raise AssertionError(args)

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    state = asyncio.run(CupsPrinting().job_state("Label", "Label-123"))
    assert state.state == "completed"


def test_chinese_lpstat_output_is_parsed_without_english_status_words(monkeypatch):
    async def fake_run(self, args, *, stdin=None, timeout=30):
        if args[-1] == "-e":
            return 0, "WanChen_QR_410P\n", ""
        if args[-1] == "-a":
            return 0, "打印机 WanChen_QR_410P 正在接受请求，自 2026年12月14日 起。\n", ""
        if args[-1] == "-p":
            return 0, "打印机 WanChen_QR_410P 空闲。自 2026年12月14日 起已启用。\n", ""
        if args[-1] == "-d":
            return 0, "系统默认目标：WanChen_QR_410P\n", ""
        if args[-1] == "-l":
            return 0, "PageSize/Media Size: *w283h425\n", ""
        raise AssertionError(args)

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    printers = asyncio.run(CupsPrinting().list_printers(label_only=True))
    assert len(printers) == 1
    printer = printers[0]
    assert printer.status == "idle"
    assert printer.accepting is True
    assert printer.available is True
    assert printer.default is True


def test_chinese_rejecting_and_disabled_printer_is_unavailable(monkeypatch):
    async def fake_run(self, args, *, stdin=None, timeout=30):
        if args[-1] == "-e":
            return 0, "WanChen_QR_410P\n", ""
        if args[-1] == "-a":
            return 0, "打印机 WanChen_QR_410P 不接受请求，自 2026年12月14日 起。\n", ""
        if args[-1] == "-p":
            return 0, "打印机 WanChen_QR_410P 已停用。\n", ""
        if args[-1] == "-d":
            return 0, "", ""
        if args[-1] == "-l":
            return 0, "PageSize/Media Size: *w283h425\n", ""
        raise AssertionError(args)

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    printers = asyncio.run(CupsPrinting().list_printers(label_only=True))
    assert len(printers) == 1
    assert printers[0].status == "disabled"
    assert printers[0].accepting is False
    assert printers[0].available is False


def test_configured_queue_survives_unparseable_localized_accepting_output(monkeypatch):
    from app.core.config import LabelPrinterConfig, LabelPrintingConfig

    async def fake_run(self, args, *, stdin=None, timeout=30):
        if args[-1] == "-e":
            return 0, "WanChen_QR_410P\n", ""
        if args[-1] == "-a":
            return 0, "完全无法识别的本地化状态输出\n", ""
        if args[-1] == "-p":
            return 0, "打印机 WanChen_QR_410P 状态未知\n", ""
        if args[-1] == "-d":
            return 0, "", ""
        if args[-1] == "-l":
            return 0, "PageSize/Media Size: *w283h425\n", ""
        raise AssertionError(args)

    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    config = LabelPrintingConfig(printers=[
        LabelPrinterConfig(id="WanChen_QR_410P", name="WanChen", media="w283h425"),
    ])
    printers = asyncio.run(CupsPrinting(config).list_printers(label_only=True))
    assert [p.id for p in printers] == ["WanChen_QR_410P"]
    assert printers[0].available is True
    assert "无法确认" in (printers[0].reason or "")


def test_cups_commands_force_c_locale(monkeypatch):
    import app.services.cups_printing as module

    captured = {}

    class FakeProcess:
        returncode = 0

        async def communicate(self, stdin):
            return b"printers\n", b""

    async def fake_exec(*args, **kwargs):
        captured.update(kwargs)
        return FakeProcess()

    monkeypatch.setattr(module.asyncio, "create_subprocess_exec", fake_exec)
    code, out, _err = asyncio.run(CupsPrinting()._run(["lpstat", "-e"]))
    assert code == 0
    assert out == "printers\n"
    assert captured["env"]["LC_ALL"] == "C"
    assert captured["env"]["LANG"] == "C"


def test_extract_request_id_handles_english_chinese_and_fallback():
    from app.services.cups_printing import _extract_request_id

    assert _extract_request_id("request id is _1e_7Label-123 (1 file(s))") == "_1e_7Label-123"
    assert _extract_request_id("请求id是WanChen_QR_410P-2473（0个文件）") == "WanChen_QR_410P-2473"
    assert _extract_request_id("请求 ID 为：WanChen_QR_410P-2473，共 1 个文件") == "WanChen_QR_410P-2473"
    assert _extract_request_id("提交成功，任务号为 _1e_7Label-88") == "_1e_7Label-88"
    assert _extract_request_id("已提交 WanChen_QR_410P-2473", "WanChen_QR_410P") == "WanChen_QR_410P-2473"
    assert _extract_request_id("请求处理中，未返回任务号", "WanChen_QR_410P") is None


def test_submit_parses_chinese_request_id_without_resubmitting(monkeypatch):
    from app.services.cups_printing import CupsPrinter

    calls = []

    async def fake_list(self, *, label_only=False):
        return [CupsPrinter(id="WanChen_QR_410P", name="WanChen", status="idle", accepting=True, default=False)]

    async def fake_run(self, args, *, stdin=None, timeout=30):
        calls.append(args)
        assert args[-1] == "-"
        return 0, "请求id是WanChen_QR_410P-2473（0个文件）\n", ""

    monkeypatch.setattr(CupsPrinting, "list_printers", fake_list)
    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    job = asyncio.run(CupsPrinting().submit("WanChen_QR_410P", b"%PDF-fake", title="Wave test"))
    assert job == "WanChen_QR_410P-2473"
    assert len(calls) == 1


def test_submit_retry_parses_chinese_request_id(monkeypatch):
    from app.services.cups_printing import CupsPrinter

    calls = []

    async def fake_list(self, *, label_only=False):
        return [CupsPrinter(id="WanChen_QR_410P", name="WanChen", status="idle", accepting=True, default=False)]

    async def fake_run(self, args, *, stdin=None, timeout=30):
        calls.append(list(args))
        if len(calls) == 1:
            return 1, "", "lp: PDF stdin unsupported"
        return 0, "请求id是WanChen_QR_410P-2474（0个文件）\n", ""

    monkeypatch.setattr(CupsPrinting, "list_printers", fake_list)
    monkeypatch.setattr(CupsPrinting, "_run", fake_run)
    job = asyncio.run(CupsPrinting().submit("WanChen_QR_410P", b"%PDF-fake", title="Wave test"))
    assert job == "WanChen_QR_410P-2474"
    assert len(calls) == 2
