"""Перевод .xls в .xlsx: настоящий LibreOffice Calc на синтетическом прайсе и сверка."""

from __future__ import annotations

import base64
import dataclasses
import io
import shutil
import struct
import subprocess
import threading
import tracemalloc
import zipfile
import zlib
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import openpyxl
import pytest
from fastapi.testclient import TestClient
from openpyxl.drawing.image import Image
from openpyxl.styles import Font, PatternFill

from documents.config import load_settings
from documents.models import DocumentTooLargeError
from documents.office_convert import ConversionError
from pragmatika_documents import xls_convert
from pragmatika_documents.app import create_app
from pragmatika_documents.routes import DOCX_ROUTES
from pragmatika_documents.xls_convert import (
    ConversionMismatch,
    check_xlsx,
    xls_facts,
    xls_to_xlsx,
)

URL = "/docx/xls-to-xlsx"
ROWS = 60
PICTURES = 40
# Одна ячейка в конце листа не должна разворачивать весь лист: замер до правки - 3,7 ГБ.
FAR_CELL_PEAK_BYTES = 100_000_000
CALC_FILTERS = Path("/usr/lib/libreoffice/program/libscfiltlo.so")

needs_calc = pytest.mark.skipif(
    shutil.which("soffice") is None or not CALC_FILTERS.exists(), reason="нет LibreOffice Calc"
)


def _png(seed: int) -> bytes:
    def chunk(kind: bytes, body: bytes) -> bytes:
        crc = zlib.crc32(kind + body)
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", crc)

    head = struct.pack(">IIBBBBB", 4, 4, 8, 2, 0, 0, 0)
    rows = b"".join(b"\0" + bytes([seed, 90, 200]) * 4 for _ in range(4))
    return (
        b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", head)
        + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")
    )


def _soffice(source: Path, target: str, out: Path, profile: Path) -> bytes:
    subprocess.run(
        ["soffice", "--headless", f"-env:UserInstallation={profile.as_uri()}",
         "--convert-to", target, "--outdir", str(out), str(source)],
        check=True, capture_output=True, timeout=90,
    )
    return (out / f"{source.stem}.{target.split(':')[0]}").read_bytes()


@pytest.fixture(scope="module")
def old_xls(tmp_path_factory: pytest.TempPathFactory) -> bytes:
    """Прайс .xls: шапка, объединение, заливка, формулы, проценты, фото в строках."""
    root = tmp_path_factory.mktemp("xls")
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Прайс"
    sheet["A1"] = "ООО Пример\nопт"
    sheet.merge_cells("A1:D1")
    for col, title in enumerate(["Фото", "Наименование", "НДС", "Цена", "РРЦ"], start=1):
        cell = sheet.cell(2, col, title)
        cell.font = Font(bold=True, name="Arial", size=12)
        cell.fill = PatternFill("solid", fgColor="FFFF00")
    for index in range(ROWS):
        row = index + 3
        sheet.cell(row, 2, f"Товар {index}")
        sheet.cell(row, 3, 0.1 if index % 2 else 0.22).number_format = "0%"
        sheet.cell(row, 4, 100.5 + index)
        sheet.cell(row, 5, f"=D{row}*1.7")
        if index < PICTURES:
            sheet.add_image(Image(io.BytesIO(_png(index))), f"A{row}")
    sheet.column_dimensions["B"].width = 41
    source = root / "price.xlsx"
    book.save(source)
    return _soffice(source, "xls:MS Excel 97", root / "out", root / "profile")


@needs_calc
def test_old_price_becomes_xlsx_with_everything(old_xls: bytes) -> None:
    result = xls_to_xlsx(old_xls, load_settings().limits)
    assert (result.pictures, result.formulas, result.warnings) == (PICTURES, ROWS, [])
    sheet = openpyxl.load_workbook(io.BytesIO(result.content))["Прайс"]
    assert sheet["D3"].value == 100.5
    assert sheet["E3"].value == "=D3*1.7"
    assert "A1:D1" in {str(item) for item in sheet.merged_cells.ranges}
    assert sheet["B2"].font.b and sheet["B2"].font.name == "Arial"
    assert sheet["B2"].fill.fgColor.rgb == "FFFFFF00"
    assert abs(sheet.column_dimensions["B"].width - 41) < 1


@needs_calc
def test_counts_of_the_source_are_independent(old_xls: bytes) -> None:
    facts = xls_facts(old_xls)
    assert (facts.pictures, facts.formulas, facts.macros) == (PICTURES, ROWS, False)


def _without(content: bytes, change: str) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(content)) as old, zipfile.ZipFile(out, "w") as new:
        for item in old.infolist():
            data = old.read(item)
            if change == "pictures" and item.filename == "xl/drawings/drawing1.xml":
                data = data.replace(b"<xdr:pic>", b"<xdr:lost>", 1)
                data = data.replace(b"</xdr:pic>", b"</xdr:lost>", 1)
            if change == "cells" and item.filename == "xl/worksheets/sheet1.xml":
                assert b"<v>100.5</v>" in data
                data = data.replace(b"<v>100.5</v>", b"<v>100.6</v>", 1)
            new.writestr(item, data)
    return out.getvalue()


@needs_calc
@pytest.mark.parametrize("change", ["pictures", "cells"])
def test_any_loss_is_a_refusal(old_xls: bytes, change: str) -> None:
    good = xls_to_xlsx(old_xls, load_settings().limits).content
    with pytest.raises(ConversionMismatch) as caught:
        check_xlsx(old_xls, _without(good, change), load_settings().limits)
    assert caught.value.codes == [change]


@needs_calc
def test_route_returns_file_and_refuses_loss(
    old_xls: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = TestClient(create_app())
    body = {"content_base64": base64.b64encode(old_xls).decode()}
    answer = client.post(URL, json=body)
    assert answer.status_code == 200
    assert answer.json()["pictures"] == PICTURES
    assert base64.b64decode(answer.json()["content_base64"])[:2] == b"PK"

    def lossy(*_args: object) -> object:
        raise ConversionMismatch(["pictures"])

    monkeypatch.setattr(xls_convert, "check_xlsx", lossy)
    refused = client.post(URL, json=body)
    assert refused.status_code == 422
    assert refused.json()["detail"] == {"error": "conversion_mismatch", "codes": ["pictures"]}


@needs_calc
def test_value_in_the_last_cell_costs_no_memory(tmp_path: Path) -> None:
    book = openpyxl.Workbook()
    book.active["A1"] = 5
    book.active["IV65536"] = 7
    book.save(tmp_path / "far.xlsx")
    data = _soffice(tmp_path / "far.xlsx", "xls:MS Excel 97", tmp_path / "out", tmp_path / "p")
    limits = load_settings().limits
    tracemalloc.start()
    result = xls_to_xlsx(data, limits)
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert result.cells == 2
    assert peak < FAR_CELL_PEAK_BYTES
    # Лист крупнее предела сервиса отклоняется до перевода
    with pytest.raises(DocumentTooLargeError):
        xls_to_xlsx(data, dataclasses.replace(limits, max_cells=1))


@needs_calc
def test_huge_merged_area_is_refused_before_loading(tmp_path: Path) -> None:
    book = openpyxl.Workbook()
    book.active["A1"] = 5
    book.active["C3"] = "x"
    book.save(tmp_path / "small.xlsx")
    # Область дописывается в XML: openpyxl сам развернул бы её в миллионы ячеек
    with zipfile.ZipFile(tmp_path / "small.xlsx") as old:
        parts = {item.filename: old.read(item) for item in old.infolist()}
    name = "xl/worksheets/sheet1.xml"
    merge = b'</sheetData><mergeCells count="1"><mergeCell ref="C3:IV16000"/></mergeCells>'
    parts[name] = parts[name].replace(b"</sheetData>", merge)
    with zipfile.ZipFile(tmp_path / "merged.xlsx", "w") as new:
        for part, content in parts.items():
            new.writestr(part, content)
    data = _soffice(tmp_path / "merged.xlsx", "xls:MS Excel 97", tmp_path / "out", tmp_path / "p")
    limits = load_settings().limits
    assert xls_facts(data).cells > limits.max_cells
    with pytest.raises(DocumentTooLargeError):
        xls_to_xlsx(data, limits)
    # То же по готовому xlsx: предел действует и без записей исходного файла
    with pytest.raises(DocumentTooLargeError):
        check_xlsx(data, (tmp_path / "merged.xlsx").read_bytes(), limits)


LINKED_PICTURE = """<?xml version="1.0"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
 xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
 xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
 xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
 xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"
 xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.2"
 office:mimetype="application/vnd.oasis.opendocument.spreadsheet"><office:body>
<office:spreadsheet><table:table table:name="A"><table:table-row>
<table:table-cell office:value-type="string"><text:p>p</text:p>
<draw:frame svg:width="2cm" svg:height="2cm"><draw:image xlink:type="simple"
 xlink:href="http://127.0.0.1:%d/pic.png"/></draw:frame></table:table-cell>
</table:table-row></table:table></office:spreadsheet></office:body></office:document>"""


@needs_calc
def test_linked_picture_is_not_fetched(tmp_path: Path) -> None:
    hits: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 - имя задаёт http.server
            hits.append(self.path)
            self.send_response(200)
            self.end_headers()

        do_HEAD = do_OPTIONS = do_PROPFIND = do_GET

        def log_message(self, *_args: object) -> None:
            return

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        source = tmp_path / "linked.fods"
        source.write_text(LINKED_PICTURE % server.server_port, encoding="utf-8")
        old = _soffice(source, "xls:MS Excel 97", tmp_path / "out", tmp_path / "profile")
        assert hits, "стенд не видит обращений: проверка ничего не доказывает"
        hits.clear()
        xls_to_xlsx(old, load_settings().limits)
        assert hits == []
    finally:
        server.shutdown()


def test_other_formats_are_refused() -> None:
    assert URL in DOCX_ROUTES
    for data in (b"PK\x03\x04", b"%PDF-1.4", b"text"):
        with pytest.raises(ConversionError):
            xls_to_xlsx(data, load_settings().limits)
