"""Поля присланной формы Excel: формулы, рамки, защита, замена значений (синтетика)."""

from __future__ import annotations

import io
import zipfile
from typing import Any

import openpyxl
import pytest
from openpyxl.cell.rich_text import CellRichText, TextBlock
from openpyxl.cell.text import InlineFont
from openpyxl.styles import Border, Protection, Side

from documents.limits import DocumentLimits
from pragmatika_documents.docx_amend import AmendError
from pragmatika_documents.form_model import FieldValue, FillResult, FormScan
from pragmatika_documents.form_xlsx import fill_xlsx, scan_xlsx
from spec_fixtures import with_part

LIMITS = DocumentLimits()
THIN = Side(style="thin")
FRAME = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)


def _bytes(book: Any) -> bytes:
    buffer = io.BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def _form() -> bytes:
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Заявка"
    sheet["A1"] = "Заказчик:"
    sheet["A2"] = "ИНН:"
    sheet["A3"] = "Страна:"
    sheet["B3"] = "Россия"
    sheet["A4"] = "Договор {{contract}} от ________"
    sheet["A5"] = "Просто текст"
    for column, title in enumerate(("Товар", "Количество", "Цена", "Сумма"), start=1):
        sheet.cell(7, column, title).border = FRAME
    for row in (8, 9):
        for column in range(1, 5):
            sheet.cell(row, column).border = FRAME
        sheet.cell(row, 4, f"=B{row}*C{row}")
    sheet["A8"] = "Кружка"
    sheet["C11"] = "Итого:"
    sheet["D11"] = "=SUM(D8:D9)"
    hidden = book.create_sheet("Скрытый")
    hidden["A1"] = "Секрет:"
    hidden.sheet_state = "hidden"
    return _bytes(book)


def _value(scan: FormScan, label: str, value: str, replace: str | None = None) -> FieldValue:
    found = next(item for item in [*scan.fields, *scan.occupied] if item.label == label)
    return FieldValue(found.id, found.label, value, replace)


def _fill(data: bytes, *values: tuple[str, str]) -> FillResult:
    scan = scan_xlsx(data, LIMITS)
    return fill_xlsx(data, [_value(scan, label, value) for label, value in values], LIMITS)


def _sheet(result: FillResult) -> Any:
    assert result.content is not None
    return openpyxl.load_workbook(io.BytesIO(result.content))["Заявка"]


def test_fields_are_found_by_structure() -> None:
    scan = scan_xlsx(_form(), LIMITS)
    labels = [item.label for item in scan.fields]
    assert labels == [
        "contract", "от", "Количество: Кружка", "Цена: Кружка", "Товар, строка 9",
        "Количество, строка 9", "Цена, строка 9", "Заказчик", "ИНН",
    ]
    occupied = {item.label: item.current for item in scan.occupied}
    assert occupied == {"Товар, строка 8": "Кружка", "Страна": "Россия"}
    assert "Секрет" not in labels


def test_values_formulas_and_types() -> None:
    source = _form()
    result = _fill(
        source,
        ("Количество: Кружка", "1 500"),
        ("Цена: Кружка", "12,5"),
        ("ИНН", "0123456789"),
        ("contract", "К-7"),
        ("от", "01.12.2026"),
    )
    sheet = _sheet(result)
    assert (sheet["B8"].value, sheet["C8"].value) == (1500, 12.5)
    # Реквизит остаётся строкой: у числа пропал бы ведущий ноль.
    assert (sheet["B2"].value, sheet["B2"].data_type) == ("0123456789", "s")
    assert sheet["A4"].value == "Договор К-7 от 01.12.2026"
    assert (sheet["D8"].value, sheet["D11"].value) == ("=B8*C8", "=SUM(D8:D9)")
    assert sheet["B8"].border.left.style == "thin"


def test_formulas_are_recalculated_on_open() -> None:
    result = _fill(_form(), ("Количество: Кружка", "5"))
    assert result.content is not None
    raw = zipfile.ZipFile(io.BytesIO(result.content)).read("xl/workbook.xml")
    assert raw.count(b'fullCalcOnLoad="1"') == 1


def test_saved_results_of_formulas_are_dropped() -> None:
    """Просмотрщик без пересчёта не должен показать итог прежней сделки."""
    name = "xl/worksheets/sheet1.xml"
    source = _form()
    raw = zipfile.ZipFile(io.BytesIO(source)).read(name)
    # openpyxl результатов не хранит: ставим их так, как их сохраняет Excel.
    stale = raw.replace(b"<f>B8*C8</f><v></v>", b"<f>B8*C8</f><v>98765</v>").replace(
        b"<f>B8*C8</f><v/>", b"<f>B8*C8</f><v>98765</v>"
    )
    assert b"98765" in stale
    prepared = with_part(source, name, stale)
    assert openpyxl.load_workbook(io.BytesIO(prepared), data_only=True)["Заявка"]["D8"].value
    result = _fill(prepared, ("Количество: Кружка", "5"))
    assert result.content is not None
    assert b"98765" not in zipfile.ZipFile(io.BytesIO(result.content)).read(name)
    assert _sheet(result)["D8"].value == "=B8*C8"
    assert _sheet(result)["B8"].value == 5


def test_book_without_formulas_keeps_its_settings() -> None:
    book = openpyxl.Workbook()
    book.active.title = "Заявка"
    book.active["A1"] = "Город:"
    source = _bytes(book)
    result = _fill(source, ("Город", "Вымышленск"))
    assert result.content is not None
    name = "xl/workbook.xml"
    before = zipfile.ZipFile(io.BytesIO(source)).read(name)
    assert zipfile.ZipFile(io.BytesIO(result.content)).read(name) == before


@pytest.mark.parametrize(
    "value", ["=1+1", "=HYPERLINK(\"http://x.test\")", "@SUM(A1)", "+cmd|' /C calc'!A0", "-A1"]
)
def test_formula_like_values_are_refused(value: str) -> None:
    result = _fill(_form(), ("Заказчик", value), ("contract", "К-7"))
    assert [item["reason"] for item in result.report.skipped] == ["formula_like"]
    assert _sheet(result)["B1"].value is None


@pytest.mark.parametrize("value", ["+7 (900) 000-00-00", "-5"])
def test_phone_and_negative_number_are_not_formulas(value: str) -> None:
    result = _fill(_form(), ("Заказчик", value))
    assert str(_sheet(result)["B1"].value) == value
    assert _sheet(result)["B1"].data_type != "f"


def test_occupied_cell_changes_only_on_exact_replace() -> None:
    source = _form()
    scan = scan_xlsx(source, LIMITS)
    refused = fill_xlsx(source, [_value(scan, "Страна", "Казахстан")], LIMITS)
    assert refused.content is None and refused.report.skipped[0]["reason"] == "not_empty"
    result = fill_xlsx(source, [_value(scan, "Страна", "Казахстан", "Россия")], LIMITS)
    assert _sheet(result)["B3"].value == "Казахстан"


def test_merged_target_cell_is_filled_at_its_anchor() -> None:
    book = openpyxl.Workbook()
    book.active.title = "Заявка"
    book.active["A1"] = "Адрес"
    book.active.merge_cells("A1:B1")
    book.active.merge_cells("C1:E1")
    assert _sheet(_fill(_bytes(book), ("Адрес", "Вымышленск")))["C1"].value == "Вымышленск"


def test_rich_text_protected_and_hidden_cells_are_left_alone() -> None:
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Заявка"
    sheet["A1"] = CellRichText("Номер ", TextBlock(InlineFont(b=True), "{{number}}"))
    sheet["A2"] = "Защищено:"
    sheet["A3"] = "Открыто:"
    sheet["B3"].protection = Protection(locked=False)
    sheet["A4"] = "Скрытая строка:"
    sheet["B4"].protection = Protection(locked=False)
    sheet.row_dimensions[4].hidden = True
    sheet.protection.sheet = True
    scan = scan_xlsx(_bytes(book), LIMITS)
    assert [item.label for item in scan.fields] == ["Открыто"]
    assert scan.unsupported == {"rich_text": 1, "protected": 1}


def test_far_cell_does_not_blow_up_the_scan() -> None:
    book = openpyxl.Workbook()
    book.active.title = "Заявка"
    book.active["A1"] = "Город:"
    book.active["A1000000"] = "Далеко:"
    scan = scan_xlsx(_bytes(book), LIMITS)
    assert [item.label for item in scan.fields] == ["Город"]
    assert scan.truncated is True


def test_unsafe_books_are_refused() -> None:
    for part, code in (
        ("xl/vbaProject.bin", "macros_not_allowed"),
        ("xl/externalLinks/_rels/externalLink1.xml.rels", "external_links_not_allowed"),
    ):
        body = (
            b'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/'
            b'package/2006/relationships"><Relationship Id="r1" TargetMode="External" '
            b'Target="file:///x.xlsx" Type="http://schemas.openxmlformats.org/officeDocument/'
            b'2006/relationships/externalLinkPath"/></Relationships>'
        )
        with pytest.raises(AmendError) as caught:
            scan_xlsx(with_part(_form(), part, body), LIMITS)
        assert caught.value.code == code


@pytest.mark.parametrize("part", ["xl/externalLinks/externalLink1.xml", "xl/connections.xml"])
def test_links_to_other_data_are_refused_without_relations(part: str) -> None:
    """У связи DDE и подключения к базе внешней ссылки в .rels нет."""
    with pytest.raises(AmendError) as caught:
        scan_xlsx(with_part(_form(), part, b"<a/>"), LIMITS)
    assert caught.value.code == "external_links_not_allowed"
