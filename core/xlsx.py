# -*- coding: utf-8 -*-
"""极简 xlsx 读取器（纯标准库，zipfile + ElementTree）。

只为读账单表格服务，因此不做样式、公式、多工作表合并等复杂处理：
取第一个工作表，单元格一律转成字符串，保持行列对齐。
"""
import io
import re
import zipfile
from xml.etree import ElementTree as ET

NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_COL_RE = re.compile(r"([A-Z]+)")


def _col_index(ref: str) -> int:
    """A1 -> 0, B1 -> 1, AA1 -> 26"""
    m = _COL_RE.match(ref or "")
    if not m:
        return 0
    idx = 0
    for ch in m.group(1):
        idx = idx * 26 + (ord(ch) - 64)
    return idx - 1


def _norm_number(raw: str) -> str:
    """把 xlsx 里的数字文本还原成人看的形态：23.5 -> 23.5, 1.2E3 -> 1200"""
    try:
        f = float(raw)
    except (TypeError, ValueError):
        return raw
    if f.is_integer():
        return str(int(f))
    return ("%.10f" % f).rstrip("0").rstrip(".")


def read_xlsx(data: bytes) -> list:
    """返回 [ [cell, cell, ...], ... ]"""
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:  # pragma: no cover - 用户传了假 xlsx
        raise ValueError("文件不是有效的 xlsx（zip 结构损坏），请确认是账单原件") from exc

    names = zf.namelist()

    # 1) 共享字符串表
    shared = []
    if "xl/sharedStrings.xml" in names:
        try:
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root.findall(NS + "si"):
                shared.append("".join(t.text or "" for t in si.iter(NS + "t")))
        except ET.ParseError:
            shared = []

    # 2) 找第一个工作表
    sheet_name = None
    for cand in ("xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"):
        if cand in names:
            sheet_name = cand
            break
    if sheet_name is None:
        sheets = sorted(n for n in names if n.startswith("xl/worksheets/sheet"))
        if not sheets:
            raise ValueError("xlsx 内没有工作表")
        sheet_name = sheets[0]

    root = ET.fromstring(zf.read(sheet_name))
    rows = []
    for row in root.iter(NS + "row"):
        cells = {}
        for c in row.findall(NS + "c"):
            idx = _col_index(c.get("r"))
            ctype = c.get("t")
            v = c.find(NS + "v")
            if ctype == "s" and v is not None:
                try:
                    val = shared[int(v.text)]
                except (ValueError, IndexError):
                    val = ""
            elif ctype == "inlineStr":
                inline = c.find(NS + "is")
                val = "".join(t.text or "" for t in inline.iter(NS + "t")) if inline is not None else ""
            elif v is not None:
                val = _norm_number(v.text) if ctype in (None, "n") else (v.text or "")
            else:
                val = ""
            cells[idx] = (val or "").strip()
        if cells:
            width = max(cells) + 1
            rows.append([cells.get(i, "") for i in range(width)])
        else:
            rows.append([])
    return rows


def write_xlsx(rows: list) -> bytes:
    """生成一个最小可用的 xlsx（inlineStr），仅用于造样例账单自测。"""
    def esc(text: str) -> str:
        return (
            str(text)
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
        )

    def col_name(i: int) -> str:
        name = ""
        i += 1
        while i:
            i, rem = divmod(i - 1, 26)
            name = chr(65 + rem) + name
        return name

    xml_rows = []
    for r, row in enumerate(rows, start=1):
        cell_xml = []
        for c, val in enumerate(row):
            if val is None or val == "":
                continue
            cell_xml.append(
                '<c r="%s%d" t="inlineStr"><is><t xml:space="preserve">%s</t></is></c>'
                % (col_name(c), r, esc(val))
            )
        xml_rows.append('<row r="%d">%s</row>' % (r, "".join(cell_xml)))

    sheet = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        "<sheetData>%s</sheetData></worksheet>" % "".join(xml_rows)
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            "</Types>",
        )
        zf.writestr(
            "_rels/.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
            "</Relationships>",
        )
        zf.writestr(
            "xl/workbook.xml",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
        )
        zf.writestr(
            "xl/_rels/workbook.xml.rels",
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
            "</Relationships>",
        )
        zf.writestr("xl/worksheets/sheet1.xml", sheet)
    return buf.getvalue()
