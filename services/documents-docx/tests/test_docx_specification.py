"""Спецификация по форме из присланного договора: замена значений прежней сделки (синтетика)."""

from __future__ import annotations

import io
import zipfile
from dataclasses import replace
from typing import Any

import docx
import pytest
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

from documents.limits import DocumentLimits
from pragmatika_documents.docx_amend import AmendError
from pragmatika_documents.docx_specification import (
    RefillResult,
    SpecificationDeal,
    SpecificationLine,
    refill_specification,
)
from spec_fixtures import (
    ITEMS_TITLES,
    add_items_table,
    all_text,
    supplier_contract,
    table_rows,
    to_bytes,
    with_part,
)

LIMITS = DocumentLimits()
DEAL = SpecificationDeal(
    lines=(
        SpecificationLine("Термос новый", "10", "500,00", "5 000,00", "сталь, 0,5 л"),
        SpecificationLine("Ручка новая", "20", "50,00", "1 000,00"),
        SpecificationLine("Флешка новая", "1", "900,00", "900,00"),
    ),
    total="6 900,00",
    total_text="6 900 (Шесть тысяч девятьсот) рублей 00 копеек",
    vat_rate="22",
    vat_sum="1 244,26",
    spec_number="9",
    spec_date="«01» декабря 2026 года",
)
# Всё, что относится к прежней сделке и не должно остаться в новом документе.
OLD_VALUES = (
    "55/ОЛД", "03.02.2025", "05.03.2025", "марта 2025", "10.04.2025", "Блокнот старый",
    "111,00", "222,00", "8 547", "7 326", "15 873", "2 645", "7 000", "НДС 20%",
    "Пятнадцать тысяч", "СПЕЦИФИКАЦИЯ № 4",
)


def _refill(data: bytes, deal: SpecificationDeal = DEAL, **options: Any) -> RefillResult:
    return refill_specification(data, deal, LIMITS, **options)


def _code(data: bytes, deal: SpecificationDeal = DEAL, **options: Any) -> str:
    with pytest.raises(AmendError) as caught:
        _refill(data, deal, **options)
    return caught.value.code


def _header_text(content: bytes) -> str:
    return docx.Document(io.BytesIO(content)).sections[0].header.paragraphs[0].text


@pytest.mark.parametrize("section", [False, True])
def test_old_deal_values_do_not_remain(section: bool) -> None:
    result = _refill(supplier_contract(section=section))
    text = f"{all_text(result.content)}\n{_header_text(result.content)}"
    for value in OLD_VALUES:
        assert value not in text, value
    assert "Секрет договора" not in text and "Макет прежнего заказа" not in text


def test_new_items_and_totals_are_written() -> None:
    rows = table_rows(_refill(supplier_contract()).content)
    assert rows[0] == list(ITEMS_TITLES)
    # Отдельного столбца для характеристик нет: они стоят после наименования.
    assert rows[1] == ["1", "Термос новый, сталь, 0,5 л", "10", "500,00", "5 000,00"]
    assert rows[2] == ["2", "Ручка новая", "20", "50,00", "1 000,00"]
    assert rows[3][0] == "3"
    assert rows[4] == ["Итого:", "6 900,00"]
    assert rows[5] == ["в том числе НДС 22%:", "1 244,26"]
    assert len(rows) == 6


def test_text_values_numbers_and_dates() -> None:
    result = _refill(supplier_contract())
    text = all_text(result.content)
    assert "СПЕЦИФИКАЦИЯ № 9 от «01» декабря 2026 года" in text
    assert "г. Вымышленск, «01» декабря 2026 года" in text
    # Договор сотрудник не назвал: номер и дата не переносятся из старого файла.
    assert "№ [ЗАПОЛНИТЬ: номер договора] от [ЗАПОЛНИТЬ: дата договора]" in text
    assert "Общая стоимость: 6 900 (Шесть тысяч девятьсот) рублей 00 копеек" in text
    assert "НДС 22% - 1 244,26 руб." in text
    assert "Аванс в размере [ЗАПОЛНИТЬ: сумма] оплачивается до [ЗАПОЛНИТЬ: дата]." in text
    header = _header_text(result.content)
    assert header == "Договор № [ЗАПОЛНИТЬ: номер договора] от [ЗАПОЛНИТЬ: дата договора]"
    assert {"номер договора", "дата договора", "сумма", "дата"} <= set(result.report.gaps)
    assert {"номер спецификации", "дата спецификации", "общая сумма"} <= set(result.report.filled)


def test_named_contract_is_written_everywhere() -> None:
    deal = replace(DEAL, contract_number="77-Н", contract_date="«02» ноября 2026 года")
    result = _refill(supplier_contract(), deal)
    assert "№ 77-Н от «02» ноября 2026 года" in all_text(result.content)
    assert _header_text(result.content) == "Договор № 77-Н от «02» ноября 2026 года"
    assert "номер договора" not in result.report.gaps


def test_missing_numbers_become_markers_not_defaults() -> None:
    deal = replace(DEAL, spec_number=None, spec_date=None, vat_rate=None, vat_sum=None)
    result = _refill(supplier_contract(), deal)
    text = all_text(result.content)
    assert "СПЕЦИФИКАЦИЯ № [ЗАПОЛНИТЬ: номер спецификации] от [ЗАПОЛНИТЬ: дата" in text
    assert "НДС [ЗАПОЛНИТЬ: ставка НДС]" in text
    assert {"номер спецификации", "дата спецификации", "ставка НДС", "сумма НДС"} <= set(
        result.report.gaps
    )


def test_kept_text_is_reported_not_hidden() -> None:
    report = _refill(supplier_contract()).report
    kept = "\n".join(report.kept)
    assert "Срок поставки 14 рабочих дней" in kept
    assert "Доверенность № 12 от 01.01.2025" in kept
    assert report.old_items_removed == 2
    # Прежний товар назван в условиях об упаковке: код его не стирает, но сообщает.
    assert report.old_names_left == 1
    assert "1111111111" not in kept
    assert report.kept_total == len(report.kept)


def test_value_without_a_place_is_reported() -> None:
    def body(document: Any) -> None:
        add_items_table(document)

    data = supplier_contract(body=body)
    document = docx.Document(io.BytesIO(data))
    for paragraph in document.paragraphs:
        if paragraph.text.startswith("СПЕЦИФИКАЦИЯ"):
            paragraph.runs[0].text = "СПЕЦИФИКАЦИЯ"
    report = _refill(to_bytes(document)).report
    assert report.not_placed == ["номер спецификации"]


def test_price_column_without_vat_gets_a_marker() -> None:
    titles = ("№", "Наименование", "Кол-во", "Цена без НДС", "Сумма с НДС")

    def body(document: Any) -> None:
        add_items_table(document, titles=titles)

    result = _refill(supplier_contract(body=body))
    row = table_rows(result.content)[1]
    assert row[3] == "[ЗАПОЛНИТЬ: Цена без НДС]"
    assert row[4] == "5 000,00"
    assert "Цена без НДС" in result.report.gaps


def test_unknown_column_gets_a_marker() -> None:
    titles = ("№", "Наименование", "Кол-во", "Цена", "Сумма", "Артикул")

    def body(document: Any) -> None:
        table = add_items_table(document, titles=titles)
        table.cell(1, 5).text = "АРТ-СТАРЫЙ-1"

    result = _refill(supplier_contract(body=body))
    assert table_rows(result.content)[1][5] == "[ЗАПОЛНИТЬ: Артикул]"
    assert "АРТ-СТАРЫЙ-1" not in all_text(result.content)


def test_two_row_header_with_merged_cells() -> None:
    def body(document: Any) -> None:
        table = document.add_table(rows=4, cols=5)
        for column, title in ((0, "№"), (1, "Наименование"), (2, "Кол-во")):
            table.cell(0, column).merge(table.cell(1, column)).text = title
        table.cell(0, 3).merge(table.cell(0, 4)).text = "Стоимость с НДС, руб."
        table.cell(1, 3).text = "Цена"
        table.cell(1, 4).text = "Сумма"
        for column, value in enumerate(("1", "Кружка старая", "77", "111,00", "8 547,00")):
            table.cell(2, column).text = value
        table.cell(3, 0).merge(table.cell(3, 3)).text = "Итого"
        table.cell(3, 4).text = "8 547,00"

    data = supplier_contract(body=body)
    # Заголовки «Стоимость ... Цена» и «Стоимость ... Сумма» кодом не различить: столбцы
    # повторяются по смыслу, поэтому вместо догадки - отказ.
    assert _code(data) == "items_table_ambiguous"


def test_merged_item_cells_are_refused() -> None:
    def body(document: Any) -> None:
        table = document.add_table(rows=2, cols=5)
        for column, title in enumerate(ITEMS_TITLES):
            table.cell(0, column).text = title
        table.cell(1, 3).merge(table.cell(1, 4)).text = "111,00"
        table.cell(1, 1).text = "Кружка старая"

    assert _code(supplier_contract(body=body)) == "items_table_merged"


def test_vertical_merge_between_items_is_not_copied() -> None:
    def body(document: Any) -> None:
        table = add_items_table(document)
        table.cell(1, 2).merge(table.cell(2, 2))

    rows = table_rows(_refill(supplier_contract(body=body)).content)
    assert [row[2] for row in rows[1:4]] == ["10", "20", "1"]


def test_no_items_table_is_refused() -> None:
    def body(document: Any) -> None:
        document.add_paragraph("Поставляется кружка старая, 77 шт.")

    assert _code(supplier_contract(body=body)) == "items_table_not_found"


def test_two_items_tables_are_refused() -> None:
    def body(document: Any) -> None:
        add_items_table(document)
        document.add_paragraph("Вторая партия")
        add_items_table(document)

    assert _code(supplier_contract(body=body)) == "items_table_ambiguous"


def test_items_after_total_are_refused() -> None:
    def body(document: Any) -> None:
        table = add_items_table(document)
        cells = table.add_row().cells
        for column, value in enumerate(("3", "Зонт старый", "5", "10,00", "50,00")):
            cells[column].text = value

    assert _code(supplier_contract(body=body)) == "items_table_ambiguous"


def test_specification_is_found_under_another_number() -> None:
    result = _refill(supplier_contract(number=3, with_next=False))
    assert result.report.appendix_number == 3


def test_several_specifications_need_a_number() -> None:
    document = docx.Document()
    document.add_paragraph("Договор")
    for number in (1, 2):
        document.add_page_break()
        document.add_paragraph(f"Приложение № {number}")
        document.add_paragraph("Спецификация")
        add_items_table(document)
    data = to_bytes(document)
    assert _code(data) == "appendix_ambiguous"
    assert _refill(data, number=2).report.appendix_number == 2
    assert _code(data, number=5) == "appendix_not_found"


def test_separate_specification_file_without_a_contract() -> None:
    document = docx.Document()
    document.add_paragraph("СПЕЦИФИКАЦИЯ № 4 от 05.03.2025")
    add_items_table(document)
    result = _refill(to_bytes(document))
    assert "СПЕЦИФИКАЦИЯ № 9" in all_text(result.content)


def test_contract_without_specification_is_refused() -> None:
    document = docx.Document()
    document.add_paragraph("Договор")
    add_items_table(document)
    assert _code(to_bytes(document)) == "appendix_not_found"


def test_split_run_value_is_replaced() -> None:
    document = docx.Document(io.BytesIO(supplier_contract()))
    paragraph = next(p for p in document.paragraphs if p.text.startswith("№ 55/ОЛД"))
    for run in list(paragraph.runs):
        run._r.getparent().remove(run._r)
    for piece in ("№ 5", "5/ОЛД о", "т 03.0", "2.2025"):
        paragraph.add_run(piece).bold = True
    text = all_text(_refill(to_bytes(document)).content)
    assert "№ [ЗАПОЛНИТЬ: номер договора] от [ЗАПОЛНИТЬ: дата договора]" in text


def test_new_row_keeps_cell_format_and_drops_old_picture() -> None:
    from spec_fixtures import tiny_png

    def body(document: Any) -> None:
        table = add_items_table(document)
        run = table.cell(1, 1).paragraphs[0].runs[0]
        run.bold = True
        run.add_picture(io.BytesIO(tiny_png(99)))

    content = _refill(supplier_contract(body=body)).content
    table = docx.Document(io.BytesIO(content)).tables[0]
    assert table.cell(1, 1).paragraphs[0].runs[0].bold is True
    assert not any("media/" in name for name in zipfile.ZipFile(io.BytesIO(content)).namelist())


def test_tracked_changes_are_refused() -> None:
    document = docx.Document(io.BytesIO(supplier_contract()))
    deleted = OxmlElement("w:del")
    deleted.set(qn("w:id"), "1")
    document.paragraphs[-1]._p.append(deleted)
    assert _code(to_bytes(document)) == "tracked_changes"


def test_macros_and_external_links_are_refused() -> None:
    source = supplier_contract()
    assert _code(with_part(source, "word/vbaProject.bin", b"x")) == "macros_not_allowed"
    relations = (
        b'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/'
        b'2006/relationships"><Relationship Id="r1" TargetMode="External" Target="http://x.test/a"'
        b' Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"/>'
        b"</Relationships>"
    )
    linked = with_part(source, "word/_rels/extra.xml.rels", relations)
    assert _code(linked) == "external_links_not_allowed"
    hyperlink = relations.replace(b"relationships/image", b"relationships/hyperlink")
    assert _refill(with_part(source, "word/_rels/extra.xml.rels", hyperlink)).content


@pytest.mark.parametrize(
    "deal",
    [
        replace(DEAL, lines=()),
        replace(DEAL, lines=(SpecificationLine(" ", "1", "1", "1"),)),
        replace(DEAL, total_text="я" * 3000),
    ],
)
def test_bad_request_is_refused(deal: SpecificationDeal) -> None:
    assert _code(supplier_contract(), deal) == "bad_request"


def test_source_bytes_are_not_changed() -> None:
    source = supplier_contract()
    before = bytes(source)
    _refill(source)
    assert source == before
