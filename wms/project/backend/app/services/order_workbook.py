"""订单工作簿边界：按订单号、SKU 合并库位明细，校验后原子发布单表文件。"""
from __future__ import annotations

import logging
import math
import os
import re
from pathlib import Path
from uuid import uuid4

from openpyxl import Workbook, load_workbook
from openpyxl.cell import WriteOnlyCell


def normalized(value: object) -> str:
    return re.sub(r"\s+", "", str(value or "")).lower()


ORDER = "outboundorderno/出库单号"
REQUIRED = {ORDER, "shippingcarrier/物流承运商", "typeofordervariety/订单品种类型",
            "package1trackingno./物流跟踪号", "sku1sku", "totalqtyofsku/总数量"}
SKU = re.compile(r"^sku(\d+)sku$")
FIELD = re.compile(r"^sku(\d+)(.+)$")
QTY = "outboundqty/出库数量"
LOCATION = "recommendedpickinglocation/推荐拣货库位"


def _read_sheet(sheet) -> tuple[list[str], dict[str, tuple]]:
    rows = sheet.iter_rows()
    headers = [str(c.value or "").strip() for c in next(rows, [])]
    keys = list(map(normalized, headers))
    if ORDER not in keys or "" in keys or len(set(keys)) != len(keys):
        raise ValueError(f"{sheet.title} 表头缺失或重复")
    index = keys.index(ORDER)
    orders = {}
    for number, cells in enumerate(rows, 2):
        values = tuple(None if c.value == "" else c.value for c in cells)
        # write-only XLSX 会省略行末空单元格；恢复到表头宽度以保证逐列校验一致。
        values += (None,) * (len(headers) - len(values))
        if all(v is None for v in values):
            continue
        if any(c.data_type == "f" for c in cells):
            raise ValueError(f"{sheet.title} 含公式，无法确认订单原始值")
        raw = values[index]
        if not isinstance(raw, str) or not raw.strip():
            raise ValueError(f"{sheet.title} 第 {number} 行缺少文本出库单号")
        key = raw.strip()
        if key in orders:
            raise ValueError(f"{sheet.title} 内出库单号重复，不符合一行一单约定")
        orders[key] = values
    return headers, orders


def _quantity(value, label: str) -> int:
    try:
        n = float(value)
    except (ValueError, TypeError):
        raise ValueError(f"{label} 数量无效") from None
    if isinstance(value, bool) or not math.isfinite(n) or n < 0 or not n.is_integer():
        raise ValueError(f"{label} 数量无效")
    return int(n)


def _sku_columns(keys):
    return {int(m[1]): i for i, k in enumerate(keys) if (m := SKU.fullmatch(k))}


def _sku_values(row, columns, label):
    result = {}
    for slot, index in columns.items():
        value = row[index]
        if value is None:
            continue
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"{label} SKU 必须是非空文本")
        sku = value.strip()
        if sku in result:
            raise ValueError(f"{label} SKU 重复，无法唯一对应库位")
        result[sku] = slot
    return result


def _join_details(headers, orders, detail_headers, details, notices=None):
    keys = list(map(normalized, headers))
    detail_keys = list(map(normalized, detail_headers))
    main_slots = _sku_columns(keys)
    detail_order_index = detail_keys.index(ORDER)
    # 明细字段以 suffix 聚合；不要求每个 SKU 槽位都完整。真实 WMS 导出
    # 会把第二个 SKU/额外库位写到下一个槽位的任意列，必须按主表 SKU 锚定。
    fields, field_labels = [], {}
    for index, key in enumerate(detail_keys):
        if key == ORDER or SKU.fullmatch(key):
            continue
        match = FIELD.fullmatch(key)
        if not match:
            raise ValueError(f"未支持的库位明细列：{detail_headers[index]}")
        suffix = match.group(2)
        if suffix not in field_labels:
            label = re.sub(r"^SKU\s*\d+\s*", "", detail_headers[index], flags=re.I)
            field_labels[suffix] = label
            fields.append((suffix, label))
    if QTY not in field_labels:
        raise ValueError("库位明细缺少出库数量列")
    location_suffixes = [suffix for suffix, _ in fields if suffix.startswith(LOCATION)]
    if not location_suffixes:
        raise ValueError("库位明细缺少推荐拣货库位列")
    total_index = keys.index("totalqtyofsku/总数量")
    parsed = {}
    max_locations = len(location_suffixes)
    for order, row in orders.items():
        detail = details.get(order)
        main_skus = _sku_values(row, main_slots, order)
        if not main_skus:
            continue
        positions = []
        if detail is not None:
            for sku in main_skus:
                index = None
                for ci, value in enumerate(detail):
                    if ci == detail_order_index:
                        continue
                    if isinstance(value, str) and value.strip() == sku:
                        index = ci
                        break
                if index is None:
                    continue
                positions.append((index, sku))
            positions.sort()
        sku_data = {}
        detail_total = 0
        for pi, (index, sku) in enumerate(positions):
            end = positions[pi + 1][0] if pi + 1 < len(positions) else len(detail)
            values = [detail[ci] for ci in range(index + 1, end) if detail[ci] not in (None, "")]
            qty = None
            locations = []
            if values:
                try:
                    qty = _quantity(values[0], f"订单 {order} SKU {sku}")
                    locations = values[1:]
                except ValueError:
                    # 明细里的首格不是合法数量时，整个后续片段都当库位补充；
                    # 第二张表不完整不能阻断主表。
                    locations = values
            sku_data[sku] = {"qty": qty, "locations": locations}
            if qty is not None:
                detail_total += qty
            max_locations = max(max_locations, len(locations))
        main_total = _quantity(row[total_index], f"订单 {order}")
        # 明细数量只用于补充字段；与主表不一致不告警、不影响主表。
        parsed[order] = (main_skus, sku_data, row)
    # 额外库位写成动态列，不能因为原明细只有 loc1 就丢掉 loc3/loc4。
    while len(location_suffixes) < max_locations:
        number = len(location_suffixes) + 1
        base = field_labels[location_suffixes[0]]
        label = re.sub(r"\d+$", "", base) + str(number)
        suffix = normalized(label)
        if suffix not in field_labels:
            field_labels[suffix] = label
            fields.append((suffix, label))
        location_suffixes.append(suffix)
    output_headers, mapping = [], []
    for index, (name, key) in enumerate(zip(headers, keys)):
        output_headers.append(name)
        mapping.append((index, None, None))
        match = SKU.fullmatch(key)
        if match:
            for suffix, label in fields:
                if f"sku{match.group(1)}{suffix}" in keys:
                    raise ValueError("出库单已含库位字段却仍有明细表，无法确定数据来源")
                output_headers.append(f"SKU {match.group(1)}\n{label}")
                mapping.append((None, int(match.group(1)), suffix))
    joined = {}
    for order, (main_skus, sku_data, row) in parsed.items():
        slot_values = {}
        for sku, slot in main_skus.items():
            values = sku_data.get(sku)
            if not values:
                continue
            slot_values[slot] = {QTY: values.get("qty")}
            for index, suffix in enumerate(location_suffixes):
                slot_values[slot][suffix] = (
                    values["locations"][index] if index < len(values["locations"]) else None
                )
        out = []
        for original, slot, suffix in mapping:
            if original is not None:
                out.append(row[original])
            elif slot in slot_values:
                out.append(slot_values[slot].get(suffix))
            else:
                out.append(None)
        joined[order] = tuple(out)
    return output_headers, joined


def read_orders(path: Path, *, require_locations: bool = False, notices: list[str] | None = None) -> tuple[list[str], dict[str, tuple]]:
    """兼容旧单表与新双表；新导出必须有明细或已合并字段，不能静默遗漏库位。"""
    book = load_workbook(path, read_only=True, data_only=False)
    try:
        if "出库单" not in book.sheetnames:
            raise ValueError(f"{path.name} 缺少出库单工作表")
        headers, orders = _read_sheet(book["出库单"])
        keys = list(map(normalized, headers))
        if not REQUIRED.issubset(keys):
            raise ValueError(f"{path.name} 表头缺失或重复")
        total_index = keys.index("totalqtyofsku/总数量")
        for order, row in orders.items():
            _quantity(row[total_index], f"订单 {order}")
        if "拣货库位明细" in book.sheetnames:
            try:
                detail_headers, detail_orders = _read_sheet(book["拣货库位明细"])
                return _join_details(headers, orders, detail_headers, detail_orders, notices)
            except (OSError, ValueError) as exc:
                # 第二张表只是补充；表头/重复订单/字段/数量等异常都不能阻断主表。
                message = f"库位明细不完整，已忽略异常部分并继续导入：{exc}"
                logging.getLogger(__name__).warning(message)
                if notices is not None:
                    notices.append(message)
        return headers, orders
    finally:
        book.close()


def write_orders(target: Path, headers: list[str], orders: dict[str, tuple]) -> None:
    """保持文本标识及原值；完整回读成功后才替换目标，失败保留原始下载。"""
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.stem}-{uuid4().hex}.xlsx")
    book = Workbook(write_only=True)
    sheet = book.create_sheet("出库单")
    try:
        sheet.append(headers)
        for values in orders.values():
            cells = []
            for value in values:
                cell = WriteOnlyCell(sheet, value=value)
                if isinstance(value, str):
                    cell.data_type = "s"
                cells.append(cell)
            sheet.append(cells)
        book.save(tmp)
        if read_orders(tmp) != (headers, orders):
            raise ValueError("订单文件回读校验失败")
        os.replace(tmp, target)
    finally:
        book.close()
        tmp.unlink(missing_ok=True)


def normalize_order_file(path: Path, notices: list[str] | None = None) -> int:
    headers, orders = read_orders(path, require_locations=False, notices=notices)
    write_orders(path, headers, orders)
    return len(orders)
