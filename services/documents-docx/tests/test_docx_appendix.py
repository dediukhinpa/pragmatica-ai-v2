"""Вырезание приложения из шаблона договора: границы, оформление, отказы (синтетика)."""

from __future__ import annotations

import io
import zipfile

import docx
import pytest
from docx.enum.section import WD_SECTION
from docx.enum.text import WD_BREAK
from docx.oxml.ns import qn

from documents.limits import DocumentLimits
from pragmatika_documents.docx_amend import AmendError
from pragmatika_documents.docx_appendix import extract_appendix
from spec_fixtures import all_text, our_template, table_rows, texts, tiny_png, to_bytes

LIMITS = DocumentLimits()


def _page_break(document: docx.document.Document) -> None:
    document.add_paragraph().add_run().add_break(WD_BREAK.PAGE)


def _code(data: bytes, number: int = 1) -> str:
    with pytest.raises(AmendError) as caught:
        extract_appendix(data, number, LIMITS)
    return caught.value.code


@pytest.mark.parametrize("variant", ["ready", "contract"])
def test_only_first_appendix_is_kept(variant: str) -> None:
    result = extract_appendix(our_template(variant), 1, LIMITS)
    lines = [line for line in texts(result.content) if line.strip()]
    text = "\n".join(lines)
    assert lines[0] == "Приложение № 1"
    assert "Секрет договора" not in text
    assert "Техническое задание" not in text
    assert "Заказчик: ООО «Наша сторона»" in text
    assert result.number == 1
    assert table_rows(result.content)[1][1] == "{{items.name}}"


def test_placeholders_differ_by_product_type() -> None:
    ready = extract_appendix(our_template("ready"), 1, LIMITS).placeholders
    contract = extract_appendix(our_template("contract"), 1, LIMITS).placeholders
    assert {"delivery_variant", "delivery_days", "spec_number", "items.name"} <= set(ready)
    # Метка колонтитула тоже в списке: её придётся заполнять.
    assert "number" in ready
    assert "tz_number" not in ready
    assert "production_days" in contract and "items.characteristics" in contract
    assert "delivery_variant" not in contract


def test_styles_header_and_table_format_are_kept() -> None:
    document = docx.Document(io.BytesIO(extract_appendix(our_template(), 1, LIMITS).content))
    assert document.paragraphs[0].style.name == "Heading 1"
    assert document.sections[0].header.paragraphs[0].text == "Договор № {{number}}"
    assert document.tables[0].style.name == "Table Grid"


def test_pictures_of_the_contract_do_not_travel() -> None:
    source = our_template()
    assert any("media/" in name for name in zipfile.ZipFile(io.BytesIO(source)).namelist())
    result = extract_appendix(source, 1, LIMITS).content
    assert not any("media/" in name for name in zipfile.ZipFile(io.BytesIO(result)).namelist())


def test_no_blank_pages_around_the_appendix() -> None:
    body = docx.Document(
        io.BytesIO(extract_appendix(our_template(), 1, LIMITS).content)
    ).element.body
    breaks = [node for node in body.iter(qn("w:br")) if node.get(qn("w:type")) == "page"]
    assert breaks == []


def test_section_keeps_orientation_and_inherited_header() -> None:
    document = docx.Document()
    document.sections[0].header.paragraphs[0].text = "Шапка первого раздела"
    document.add_paragraph("Договор")
    landscape = document.add_section(WD_SECTION.NEW_PAGE)
    width, height = landscape.page_width, landscape.page_height
    landscape.page_width, landscape.page_height = height, width
    document.add_paragraph("Приложение № 1")
    document.add_paragraph("Текст приложения")
    portrait = document.add_section(WD_SECTION.NEW_PAGE)
    portrait.page_width, portrait.page_height = width, height
    document.add_paragraph("Приложение № 2")
    document.add_paragraph("Чужой текст")
    result = docx.Document(
        io.BytesIO(extract_appendix(to_bytes(document), 1, LIMITS).content)
    )
    assert len(result.sections) == 1
    assert (result.sections[0].page_width, result.sections[0].page_height) == (height, width)
    # Колонтитул наследовался от вырезанного раздела: он не пропал.
    assert result.sections[0].header.paragraphs[0].text == "Шапка первого раздела"
    assert "Чужой текст" not in "\n".join(p.text for p in result.paragraphs)


def test_heading_inside_a_table_starts_the_appendix() -> None:
    document = docx.Document()
    document.add_paragraph("Договор")
    _page_break(document)
    table = document.add_table(rows=1, cols=2)
    table.cell(0, 1).text = "Приложение № 1"
    document.add_paragraph("Текст приложения")
    assert "Текст приложения" in all_text(
        extract_appendix(to_bytes(document), 1, LIMITS).content
    )


def test_heading_without_page_break_works_when_it_is_the_only_one() -> None:
    document = docx.Document()
    for line in ("Договор", "Приложение № 1", "Текст один", "Приложение № 2", "Текст два"):
        document.add_paragraph(line)
    text = all_text(extract_appendix(to_bytes(document), 1, LIMITS).content)
    assert "Текст один" in text and "Текст два" not in text


def test_no_appendix_is_refused() -> None:
    document = docx.Document()
    document.add_paragraph("Договор")
    document.add_paragraph("Приложение № 1 является неотъемлемой частью договора.")
    assert _code(to_bytes(document)) == "appendix_not_found"
    assert _code(our_template(), 7) == "appendix_not_found"


def test_appendix_without_content_is_refused() -> None:
    document = docx.Document()
    document.add_paragraph("Договор")
    _page_break(document)
    document.add_paragraph("Приложение № 1")
    assert _code(to_bytes(document)) == "appendix_not_found"


def test_two_equal_appendices_are_ambiguous() -> None:
    document = docx.Document()
    document.add_paragraph("Договор")
    for _ in range(2):
        _page_break(document)
        document.add_paragraph("Приложение № 1")
        document.add_paragraph("Текст")
    assert _code(to_bytes(document)) == "appendix_ambiguous"


def test_other_document_after_the_appendix_is_ambiguous() -> None:
    document = docx.Document()
    document.add_paragraph("Договор")
    _page_break(document)
    document.add_paragraph("Приложение № 1")
    document.add_paragraph("Текст")
    _page_break(document)
    document.add_paragraph("АКТ приёмки")
    assert _code(to_bytes(document)) == "appendix_ambiguous"


def test_unclear_mention_of_the_next_appendix_is_ambiguous() -> None:
    document = docx.Document()
    document.add_paragraph("Договор")
    _page_break(document)
    for line in ("Приложение № 1", "Текст", "Приложение № 2 (макет)", "Ещё текст"):
        document.add_paragraph(line)
    assert _code(to_bytes(document)) == "appendix_ambiguous"


def test_heading_in_the_middle_of_a_paragraph_is_ambiguous() -> None:
    document = docx.Document()
    paragraph = document.add_paragraph("Конец договора")
    paragraph.add_run().add_break(WD_BREAK.PAGE)
    paragraph.add_run("Приложение № 1")
    document.add_paragraph("Текст")
    assert _code(to_bytes(document)) == "appendix_ambiguous"


def test_condition_crossing_the_border_is_refused() -> None:
    document = docx.Document()
    document.add_paragraph("{{#if delivery_variant=pickup}}")
    _page_break(document)
    document.add_paragraph("Приложение № 1")
    document.add_paragraph("Текст")
    document.add_paragraph("{{/if}}")
    assert _code(to_bytes(document)) == "appendix_unbalanced"


def test_split_run_placeholder_is_listed() -> None:
    document = docx.Document()
    document.add_paragraph("Договор")
    _page_break(document)
    document.add_paragraph("Приложение № 1")
    paragraph = document.add_paragraph("Номер ")
    for piece in ("{{spec", "_num", "ber}}"):
        paragraph.add_run(piece).bold = True
    assert extract_appendix(to_bytes(document), 1, LIMITS).placeholders == ("spec_number",)


def test_source_bytes_are_not_changed() -> None:
    source = our_template()
    before = bytes(source)
    extract_appendix(source, 1, LIMITS)
    assert source == before


def test_picture_inside_the_appendix_is_kept() -> None:
    document = docx.Document()
    document.add_paragraph("Договор")
    _page_break(document)
    document.add_paragraph("Приложение № 1")
    document.add_picture(io.BytesIO(tiny_png()))
    result = extract_appendix(to_bytes(document), 1, LIMITS).content
    assert any("media/" in name for name in zipfile.ZipFile(io.BytesIO(result)).namelist())
