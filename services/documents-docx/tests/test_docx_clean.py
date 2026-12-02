"""Невидимые данные прежней сделки в новой спецификации: что убирается и остаётся (синтетика)."""

from __future__ import annotations

import io
import zipfile
from dataclasses import replace
from typing import Any

import docx
import pytest
from docx.enum.style import WD_STYLE_TYPE
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.opc.packuri import PackURI
from docx.opc.part import Part
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import qn

from documents.limits import DocumentLimits
from pragmatika_documents.docx_amend import AmendError
from pragmatika_documents.docx_specification import RefillResult, refill_specification
from pragmatika_documents.limits import OWN_DOCUMENT_MARKER
from spec_fixtures import (
    add_items_table,
    all_text,
    content_control,
    supplier_contract,
    tiny_png,
    to_bytes,
    with_part,
)
from test_docx_specification import DEAL

LIMITS = DocumentLimits()
SECRET = "ПРЕЖНЯЯ-СДЕЛКА"
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
OFFICE_RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


def _refill(data: bytes, **changes: Any) -> RefillResult:
    return refill_specification(data, replace(DEAL, **changes), LIMITS)


def _code(data: bytes) -> str:
    with pytest.raises(AmendError) as caught:
        _refill(data)
    return caught.value.code


def _open(data: bytes) -> Any:
    return docx.Document(io.BytesIO(data))


def _terms(document: Any) -> Any:
    """Абзац условий спецификации: в него тесты кладут проверяемое."""
    return next(p for p in document.paragraphs if p.text.startswith("Срок поставки"))


def _everything(content: bytes) -> str:
    """Все части архива одной строкой: искать надо не только в видимом тексте."""
    with zipfile.ZipFile(io.BytesIO(content)) as archive:
        return "\n".join(
            f"{name}\n{archive.read(name).decode('utf-8', 'replace')}"
            for name in archive.namelist()
        )


def _run(paragraph: Any, *children: Any) -> None:
    run = OxmlElement("w:r")
    for child in children:
        run.append(child)
    paragraph._p.append(run)


def _node(tag: str, text: str = "", **attributes: str) -> Any:
    node = OxmlElement(tag)
    for name, value in attributes.items():
        node.set(qn(f"w:{name}"), value)
    if text:
        node.text = text
    return node


def _field(paragraph: Any, code: str, shown: str) -> None:
    """Составное поле Word: код и показанный результат."""
    _run(paragraph, _node("w:fldChar", fldCharType="begin"))
    _run(paragraph, _node("w:instrText", f" {code} "))
    _run(paragraph, _node("w:fldChar", fldCharType="separate"))
    _run(paragraph, _node("w:t", shown))
    _run(paragraph, _node("w:fldChar", fldCharType="end"))


# ---------------------------------------------------------------- суммы и условия


def test_total_in_words_is_never_left_from_the_old_deal() -> None:
    def body(document: Any) -> None:
        table = add_items_table(document)
        cells = table.add_row().cells
        cells[0].merge(cells[-1]).text = "Итого на сумму: Пятнадцать тысяч рублей 00 копеек"
        document.add_paragraph("Сумма прописью: (Пятнадцать тысяч) рублей 00 копеек")
        document.add_paragraph("Скидка составила две тысячи рублей")

    data = supplier_contract(body=body)
    text = all_text(_refill(data, total_words="Шесть тысяч девятьсот рублей 00 копеек").content)
    assert "Итого на сумму: Шесть тысяч девятьсот рублей 00 копеек" in text
    assert "Сумма прописью: Шесть тысяч девятьсот рублей 00 копеек" in text
    # Слов для прочих сумм ядро не передаёт.
    assert "Скидка составила [ЗАПОЛНИТЬ: сумма прописью]" in text
    bare = _refill(data)
    assert "Итого на сумму: [ЗАПОЛНИТЬ: общая сумма прописью]" in all_text(bare.content)
    assert "Пятнадцать тысяч" not in all_text(bare.content)
    assert "общая сумма прописью" in bare.report.gaps


def test_words_after_the_number_are_replaced_together_with_it() -> None:
    def body(document: Any) -> None:
        add_items_table(document)
        document.add_paragraph("Всего: 15 873,00 руб., пятнадцать тысяч рублей 00 коп.")

    text = all_text(_refill(supplier_contract(body=body)).content)
    assert "Всего: 6 900 (Шесть тысяч девятьсот) рублей 00 копеек" in text
    assert "пятнадцать" not in text.lower()


@pytest.mark.parametrize("amount", ["500 USD", "$300", "1 200 евро", "40 долларов", "¥ 700"])
def test_foreign_amounts_become_markers(amount: str) -> None:
    def body(document: Any) -> None:
        add_items_table(document)
        document.add_paragraph(f"Стоимость образца {amount}")

    text = all_text(_refill(supplier_contract(body=body)).content)
    assert "Стоимость образца [ЗАПОЛНИТЬ: сумма]" in text


def test_delivery_place_and_links_are_reported() -> None:
    def body(document: Any) -> None:
        add_items_table(document)
        document.add_paragraph("Адрес доставки: 170000, г. Вымышленск, ул. Старая, д. 5")
        document.add_paragraph("Место поставки: склад заказчика")
        document.add_paragraph("Макет: https://files.example.test/maket")
        document.add_paragraph("Адрес: 170000, г. Вымышленск, ул. Своя, д. 1")

    kept = "\n".join(_refill(supplier_contract(body=body)).report.kept)
    assert "ул. Старая" in kept
    assert "Место поставки" in kept
    assert "files.example.test" in kept
    # Юридический адрес - реквизит стороны, о нём отчёт говорит одной фразой.
    assert "ул. Своя" not in kept


# ---------------------------------------------------------------- свойства и части файла


def test_properties_thumbnail_bindings_and_variables_are_dropped() -> None:
    document = _open(supplier_contract())
    properties = document.core_properties
    properties.author = properties.title = properties.keywords = SECRET
    properties.comments = properties.last_modified_by = SECRET
    package = document.part.package
    for name, kind in (
        ("/docProps/custom.xml", f"{OFFICE_RELS}/custom-properties"),
        ("/docProps/preview.xml", RT.THUMBNAIL),
    ):
        part = Part(PackURI(name), "application/xml", f"<a>{SECRET}</a>".encode(), package)
        package.relate_to(part, kind)
    for name, kind in (
        ("/customXml/item9.xml", RT.CUSTOM_XML),
        ("/word/glossary/document.xml", RT.GLOSSARY_DOCUMENT),
    ):
        part = Part(PackURI(name), "application/xml", f"<a>{SECRET}</a>".encode(), package)
        document.part.relate_to(part, kind)
    variables = _node("w:docVars")
    variables.append(_node("w:docVar", name=SECRET, val=SECRET))
    document.settings.element.append(variables)
    merge = _node("w:mailMerge")
    merge.append(_node("w:query", val=SECRET))
    document.settings.element.append(merge)
    source = to_bytes(document)
    assert _everything(source).count(SECRET) >= 8
    content = _refill(source).content
    assert SECRET not in _everything(content)
    names = zipfile.ZipFile(io.BytesIO(content)).namelist()
    assert not any(name.startswith(("docProps/", "customXml/", "word/glossary")) for name in names)
    assert "Термос новый" in all_text(content)


def test_marker_of_our_own_document_survives() -> None:
    document = _open(supplier_contract())
    document.core_properties.category = f"{OWN_DOCUMENT_MARKER} {SECRET}"
    document.core_properties.author = SECRET
    content = _refill(to_bytes(document)).content
    assert _open(content).core_properties.category == OWN_DOCUMENT_MARKER
    assert SECRET not in _everything(content)


def test_bound_control_does_not_bring_the_old_value_back() -> None:
    document = _open(supplier_contract())
    control = content_control(alias="Срок", text="14 дней", placeholder=False, bound=True)
    date = _node("w:date", fullDate="2025-03-05T00:00:00Z")
    control.find(qn("w:sdtPr")).append(date)
    _terms(document)._p.append(control)
    body = _open(_refill(to_bytes(document)).content).element.body
    assert next(body.iter(qn("w:dataBinding")), None) is None
    assert all(node.get(qn("w:fullDate")) is None for node in body.iter(qn("w:date")))


# ---------------------------------------------------------------- поля и скрытый текст


def test_fields_become_text_and_lose_their_codes() -> None:
    document = _open(supplier_contract())
    paragraph = _terms(document)
    _field(paragraph, f'DOCPROPERTY "{SECRET}"', " показано")
    simple = _node("w:fldSimple", instr=f" DOCVARIABLE {SECRET} ")
    simple.append(_node("w:r"))
    simple[0].append(_node("w:t", " простое"))
    paragraph._p.append(simple)
    footer = document.sections[0].footer.paragraphs[0]
    _field(footer, "PAGE", "7")
    content = _refill(to_bytes(document)).content
    assert "показано простое" in all_text(content)
    assert SECRET not in _everything(content)
    # Номер страницы остаётся полем: он считается по новому файлу.
    footer_xml = _open(content).sections[0].footer._element
    assert [node.text.strip() for node in footer_xml.iter(qn("w:instrText"))] == ["PAGE"]
    body = _open(content).element.body
    assert next(body.iter(qn("w:fldChar"), qn("w:instrText"), qn("w:fldSimple")), None) is None


def test_text_inside_a_field_code_is_not_shown() -> None:
    """Результат поля, вложенного в код, Word не показывает: он не должен стать видимым."""
    document = _open(supplier_contract())
    paragraph = _terms(document)
    _run(paragraph, _node("w:fldChar", fldCharType="begin"))
    _run(paragraph, _node("w:instrText", " IF "))
    _field(paragraph, "MERGEFIELD name", SECRET)
    _run(paragraph, _node("w:instrText", ' = "1" "да" "нет" '))
    _run(paragraph, _node("w:fldChar", fldCharType="separate"))
    _run(paragraph, _node("w:t", " итог поля"))
    _run(paragraph, _node("w:fldChar", fldCharType="end"))
    content = _refill(to_bytes(document)).content
    assert "итог поля" in all_text(content)
    assert SECRET not in _everything(content)


def test_checkbox_is_kept_and_counted() -> None:
    document = _open(supplier_contract())
    _field(_terms(document), "FORMCHECKBOX", "")
    result = _refill(to_bytes(document))
    assert result.report.choices_kept == 1
    assert "FORMCHECKBOX" in _everything(result.content)


def test_hidden_text_is_removed_however_it_is_hidden() -> None:
    document = _open(supplier_contract())
    paragraph = _terms(document)
    paragraph.add_run(f" {SECRET}-1").font.hidden = True
    character = document.styles.add_style("Скрытый знак", WD_STYLE_TYPE.CHARACTER)
    character.font.hidden = True
    heir = document.styles.add_style("Наследник", WD_STYLE_TYPE.CHARACTER)
    heir.base_style = character
    paragraph.add_run(f" {SECRET}-2", style="Наследник")
    block = document.styles.add_style("Скрытый абзац", WD_STYLE_TYPE.PARAGRAPH)
    block.font.hidden = True
    paragraph.insert_paragraph_before(f"{SECRET}-3", style="Скрытый абзац")
    shown = paragraph.add_run(" виден", style="Наследник")
    shown.font.hidden = False
    result = _refill(to_bytes(document))
    assert SECRET not in _everything(result.content)
    assert result.report.hidden_removed == 3
    # Скрытие выключено прямо у текста: человек его видит, поэтому он остаётся.
    assert " виден" in all_text(result.content)


# ---------------------------------------------------------------- картинки, ссылки, сноски


def test_stamps_are_removed_and_the_header_logo_is_counted() -> None:
    document = _open(supplier_contract())
    document.sections[0].header.paragraphs[0].add_run().add_picture(io.BytesIO(tiny_png(50)))
    _terms(document).add_run().add_picture(io.BytesIO(tiny_png(60)))
    for node in document.element.body.iter(qn("wp:docPr")):
        node.set("descr", SECRET)
        node.set("name", SECRET)
    source = to_bytes(document)
    result = _refill(source)
    assert (result.report.images_removed, result.report.images_kept) == (1, 1)
    assert SECRET not in _everything(result.content)
    names = zipfile.ZipFile(io.BytesIO(result.content)).namelist()
    # В файле одна картинка: логотип колонтитула.
    assert len([name for name in names if name.startswith("word/media/")]) == 1


def test_text_box_keeps_its_text_without_old_values() -> None:
    document = _open(supplier_contract())
    box = parse_xml(
        f'<w:r xmlns:w="{W_NS}" xmlns:v="urn:schemas-microsoft-com:vml"><w:pict><v:shape '
        f'alt="{SECRET}"><v:textbox><w:txbxContent><w:p><w:r><w:t>Договор № 55/ОЛД</w:t></w:r>'
        "</w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r>"
    )
    _terms(document)._p.append(box)
    content = _refill(to_bytes(document)).content
    assert "Договор № [ЗАПОЛНИТЬ: номер договора]" in all_text(content)
    assert "55/ОЛД" not in _everything(content)
    assert SECRET not in _everything(content)


def test_hidden_link_target_is_dropped_and_its_text_stays() -> None:
    document = _open(supplier_contract())
    paragraph = _terms(document)
    target = document.part.relate_to(f"https://{SECRET}.test", RT.HYPERLINK, is_external=True)
    link = _node("w:hyperlink", tooltip=SECRET)
    link.set(qn("r:id"), target)
    link.append(_node("w:r"))
    link[0].append(_node("w:t", " макет изделия"))
    paragraph._p.append(link)
    content = _refill(to_bytes(document)).content
    assert "макет изделия" in all_text(content)
    assert SECRET not in _everything(content)


def test_watermark_text_is_reported() -> None:
    document = _open(supplier_contract())
    mark = parse_xml(
        f'<w:r xmlns:w="{W_NS}" xmlns:v="urn:schemas-microsoft-com:vml"><w:pict><v:shape>'
        '<v:textpath string="Экземпляр 5"/></v:shape></w:pict></w:r>'
    )
    document.sections[0].header.paragraphs[0]._p.append(mark)
    assert "Экземпляр 5" in _refill(to_bytes(document)).report.kept


def _with_footnotes(document: Any, *notes: tuple[int, str]) -> None:
    """Добавляет часть со сносками: python-docx своей не создаёт."""
    items = "".join(
        f'<w:footnote w:id="{number}"><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:footnote>'
        for number, text in notes
    )
    body = f'<w:footnotes xmlns:w="{W_NS}">{items}</w:footnotes>'.encode()
    kind = "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"
    part = Part(PackURI("/word/footnotes.xml"), kind, body, document.part.package)
    document.part.relate_to(part, RT.FOOTNOTES)


def test_footnotes_are_scrubbed_like_the_text() -> None:
    document = _open(supplier_contract())
    _with_footnotes(document, (2, f"{SECRET} из договора"), (3, "Доплата 4 321 руб. за 3 дня"))
    _run(document.paragraphs[0], _node("w:footnoteReference", id="2"))
    _run(_terms(document), _node("w:footnoteReference", id="3"))
    result = _refill(to_bytes(document))
    everything = _everything(result.content)
    assert SECRET not in everything
    assert "Доплата [ЗАПОЛНИТЬ: сумма] за 3 дня" in everything
    assert any("за 3 дня" in line for line in result.report.kept)


# ---------------------------------------------------------------- небезопасные файлы


def test_tracked_change_in_the_header_is_refused() -> None:
    document = _open(supplier_contract())
    document.sections[0].header.paragraphs[0]._p.append(_node("w:del", id="1"))
    assert _code(to_bytes(document)) == "tracked_changes"


def test_dde_field_is_refused() -> None:
    document = _open(supplier_contract())
    _field(_terms(document), "DDEAUTO excel", "1")
    assert _code(to_bytes(document)) == "external_links_not_allowed"


def test_embedded_document_is_refused() -> None:
    relations = (
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/'
        f'2006/relationships"><Relationship Id="r1" Target="a.html" Type="{OFFICE_RELS}/aFChunk"/>'
        "</Relationships>"
    ).encode()
    data = with_part(supplier_contract(), "word/_rels/extra.xml.rels", relations)
    assert _code(data) == "embedded_document_not_allowed"
