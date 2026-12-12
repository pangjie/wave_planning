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
