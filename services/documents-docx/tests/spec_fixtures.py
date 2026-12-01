"""Построители синтетических договоров и форм для тестов спецификации и заполнения файлов.

Все названия, номера и суммы вымышлены; файлы собираются в памяти, в репозитории их нет.
"""

from __future__ import annotations

import io
import struct
import zipfile
import zlib
from collections.abc import Callable, Sequence
from typing import Any

import docx
from docx.enum.section import WD_SECTION
from docx.enum.text import WD_BREAK
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

ITEMS_TITLES = ("№ п/п", "Наименование", "Кол-во, шт.", "Цена, руб.", "Сумма, руб.")
OLD_ITEMS = (("1", "Кружка старая", "77", "111,00", "8 547,00"),
             ("2", "Блокнот старый", "33", "222,00", "7 326,00"))


def to_bytes(document: Any) -> bytes:
    """Байты документа python-docx."""
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def texts(content: bytes) -> list[str]:
    """Тексты всех абзацев тела, включая ячейки таблиц."""
    document = docx.Document(io.BytesIO(content))
    return [
        "".join(node.text or "" for node in paragraph.iter(qn("w:t")))
        for paragraph in document.element.body.iter(qn("w:p"))
    ]


def all_text(content: bytes) -> str:
    """Весь текст тела одной строкой."""
    return "\n".join(texts(content))


def table_rows(content: bytes, index: int = 0) -> list[list[str]]:
    """Строки таблицы: тексты ячеек без повторов объединённых."""
    document = docx.Document(io.BytesIO(content))
    table = document.element.body.findall(qn("w:tbl"))[index]
    return [
        ["".join(t.text or "" for t in cell.iter(qn("w:t"))) for cell in row.findall(qn("w:tc"))]
        for row in table.findall(qn("w:tr"))
    ]


def tiny_png(red: int = 10) -> bytes:
    """Картинка 1x1: нужна, чтобы проверить, что вложения чужой части не остаются."""

    def chunk(kind: bytes, body: bytes) -> bytes:
        tail = struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
        return struct.pack(">I", len(body)) + kind + body + tail

    header = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    pixels = zlib.compress(bytes([0, red, 20, 30]))
    body = chunk(b"IHDR", header) + chunk(b"IDAT", pixels) + chunk(b"IEND", b"")
    return b"\x89PNG\r\n\x1a\n" + body


def our_template(variant: str = "ready") -> bytes:
    """Шаблон по образцу наших: договор, Приложение № 1 (спецификация) и № 2 (ТЗ).

    Args:
        variant: `ready` (готовая продукция: срок поставки, условия оплаты по вариантам) или
            `contract` (контрактное производство: срок изготовления, другой вид таблицы).
    """
    document = docx.Document()
    document.sections[0].header.paragraphs[0].text = "Договор № {{number}}"
    document.add_paragraph("ДОГОВОР ПОСТАВКИ № {{number}}")
    document.add_paragraph("Секрет договора: штраф 999 999 руб.")
    document.add_picture(io.BytesIO(tiny_png()))
    document.add_paragraph("Приложения:")
    document.add_paragraph("Приложение № 1 - Спецификация")
    document.add_paragraph("Приложение № 2 - Техническое задание")
    document.add_paragraph("Генеральный директор Образцов О.О.")
    document.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
    document.add_paragraph("Приложение № 1", style="Heading 1")
    document.add_paragraph("к Договору № {{contract_number}} от {{issuedAt}}")
    document.add_paragraph("СПЕЦИФИКАЦИЯ № {{spec_number}} от {{spec_date}}")
    titles = ["№", "Наименование", "Количество", "Цена", "Сумма"]
    keys = ["_n", "name", "quantity", "unitPrice", "sum"]
    if variant == "contract":
        titles.insert(2, "Характеристики")
        keys.insert(2, "characteristics")
    table = document.add_table(rows=2, cols=len(titles), style="Table Grid")
    for column, (title, key) in enumerate(zip(titles, keys, strict=True)):
        table.cell(0, column).text = title
        table.cell(1, column).text = f"{{{{items.{key}}}}}"
    document.add_paragraph("Итого {{total_sum}}, в том числе НДС {{vat_rate}}%: {{vat_sum}}")
    if variant == "ready":
        document.add_paragraph("{{#if delivery_variant=pickup}}")
        document.add_paragraph("Самовывоз со склада")
        document.add_paragraph("{{/if}}")
        document.add_paragraph("Срок поставки: {{delivery_days}} рабочих дней")
    else:
        document.add_paragraph("Срок изготовления: {{production_days}} рабочих дней")
    signatures = document.add_table(rows=1, cols=2)
    signatures.cell(0, 0).text = "Исполнитель: {{seller}}"
    signatures.cell(0, 1).text = "Заказчик: ООО «Наша сторона»"
    document.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
    document.add_paragraph("Приложение № 2", style="Heading 1")
    document.add_paragraph("Техническое задание № {{tz_number}}")
    return to_bytes(document)


def add_items_table(document: Any, *, titles: Sequence[str] = ITEMS_TITLES) -> Any:
    """Таблица прежних позиций с объединёнными ячейками в строках итогов."""
    table = document.add_table(rows=1, cols=len(titles), style="Table Grid")
    for column, title in enumerate(titles):
        table.cell(0, column).text = title
    for item in OLD_ITEMS:
        cells = table.add_row().cells
        for column, value in enumerate(item[: len(titles)]):
            cells[column].text = value
    for label, value in (("Итого:", "15 873,00"), ("в том числе НДС 20%:", "2 645,50")):
        cells = table.add_row().cells
        merged = cells[0].merge(cells[len(titles) - 2])
        merged.text = label
        cells[-1].text = value
    return table


def supplier_contract(
    *,
    number: int = 1,
    with_next: bool = True,
    section: bool = False,
    body: Callable[[Any], None] | None = None,
) -> bytes:
    """Договор поставщика с заполненной спецификацией прежней сделки.

    Args:
        number: Номер приложения со спецификацией.
        with_next: Есть ли следующее приложение.
        section: Отделять ли приложение разделом (альбомная страница), а не разрывом.
        body: Чем заполнить середину спецификации; None - таблица прежних позиций.
    """
    document = docx.Document()
    document.sections[0].header.paragraphs[0].text = "Договор № 55/ОЛД от 03.02.2025"
    document.add_paragraph("ДОГОВОР № 55/ОЛД от 03.02.2025")
    document.add_paragraph("Секрет договора: неустойка 12 345 руб.")
    document.add_picture(io.BytesIO(tiny_png(200)))
    if section:
        added = document.add_section(WD_SECTION.NEW_PAGE)
        added.page_width, added.page_height = added.page_height, added.page_width
    else:
        document.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
    document.add_paragraph(f"Приложение № {number}")
    document.add_paragraph("к Договору поставки")
    document.add_paragraph("№ 55/ОЛД от 03.02.2025")
    document.add_paragraph("СПЕЦИФИКАЦИЯ № 4 от «05» марта 2025 г.")
    document.add_paragraph("г. Вымышленск, 05.03.2025")
    if body is None:
        add_items_table(document)
    else:
        body(document)
    document.add_paragraph(
        "Общая стоимость: 15 873 (Пятнадцать тысяч восемьсот семьдесят три) рубля 00 копеек, "
        "в том числе НДС 20% - 2 645,50 руб."
    )
    document.add_paragraph("Аванс в размере 7 000 руб. оплачивается до 10.04.2025.")
    document.add_paragraph("Срок поставки 14 рабочих дней. Упаковка: Кружка старая в коробке.")
    document.add_paragraph("Доверенность № 12 от 01.01.2025")
    signatures = document.add_table(rows=1, cols=2)
    signatures.cell(0, 0).text = "Исполнитель: ООО «Тестовый поставщик» ИНН 1111111111"
    signatures.cell(0, 1).text = "Заказчик: ООО «Наша сторона»"
    if with_next:
        document.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
        document.add_paragraph(f"Приложение № {number + 1}")
        document.add_paragraph("Макет прежнего заказа")
    return to_bytes(document)


def content_control(
    *, alias: str, text: str, placeholder: bool, items: Sequence[str] = (), bound: bool = False
) -> Any:
    """Элемент управления содержимым внутри строки (`w:sdt`)."""
    control = OxmlElement("w:sdt")
    properties = OxmlElement("w:sdtPr")
    name = OxmlElement("w:alias")
    name.set(qn("w:val"), alias)
    properties.append(name)
    if placeholder:
        properties.append(OxmlElement("w:showingPlcHdr"))
    if bound:
        binding = OxmlElement("w:dataBinding")
        binding.set(qn("w:xpath"), "/root/value")
        properties.append(binding)
    if items:
        listing = OxmlElement("w:dropDownList")
        for item in items:
            entry = OxmlElement("w:listItem")
            entry.set(qn("w:displayText"), item)
            entry.set(qn("w:value"), item)
            listing.append(entry)
        properties.append(listing)
    control.append(properties)
    content = OxmlElement("w:sdtContent")
    run = OxmlElement("w:r")
    node = OxmlElement("w:t")
    node.text = text
    run.append(node)
    content.append(run)
    control.append(content)
    return control


def with_part(data: bytes, name: str, body: bytes) -> bytes:
    """Копия архива с добавленной или заменённой частью."""
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(data)) as source, zipfile.ZipFile(out, "w") as target:
        for info in source.infolist():
            if info.filename != name:
                target.writestr(info, source.read(info.filename))
        target.writestr(name, body)
    return out.getvalue()
