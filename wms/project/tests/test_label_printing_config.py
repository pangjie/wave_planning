import json
from types import SimpleNamespace

import pytest

from app.core.config import LabelPrintingConfig
from app.main import _load_label_printing_config


def test_local_label_printer_config_overrides_automation_config(tmp_path):
    automation_config = SimpleNamespace(label_printing=LabelPrintingConfig())
    settings = SimpleNamespace(automation_config_path=tmp_path / "automation.json")
    local = tmp_path / "label-printers.local.json"
    local.write_text(json.dumps({
        "default_printer": "Label_B",
        "printers": [
            {"id": "Label_A", "name": "A 标签机", "media": "w283h425"},
            {"id": "Label_B", "name": "B 标签机", "media": "100x150mm"},
        ],
    }), "utf-8")

    config, path = _load_label_printing_config(settings, automation_config)

    assert path == local
    assert config.default_printer == "Label_B"
    assert [p.id for p in config.printers] == ["Label_A", "Label_B"]
    assert config.printers[1].media == "100x150mm"


def test_invalid_local_label_printer_config_fails_before_startup(tmp_path):
    automation_config = SimpleNamespace(label_printing=LabelPrintingConfig())
    settings = SimpleNamespace(automation_config_path=tmp_path / "automation.json")
    local = tmp_path / "label-printers.local.json"
    local.write_text("{not-json", "utf-8")

    with pytest.raises(RuntimeError, match="面单打印机本地配置无效"):
        _load_label_printing_config(settings, automation_config)


def test_tracked_label_printer_example_is_valid():
    from pathlib import Path

    example = Path(__file__).resolve().parents[1] / "config" / "label-printers.example.json"
    config = LabelPrintingConfig.model_validate_json(example.read_text("utf-8"))
    assert config.printers
    assert config.default_printer == config.printers[0].id
