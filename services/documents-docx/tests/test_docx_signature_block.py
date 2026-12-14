"""Тесты блока подписей (POST /docx/signature-block). Документы синтетические."""

from __future__ import annotations

import base64
import io
from typing import Any

import docx
import pytest
from docx.shared import Pt
from fastapi.testclient import TestClient

from documents.config import Settings
from pragmatika_documents.docx_signature_block import SignatureParty, add_signature_block

OWN = SignatureParty("ООО «Ромашка»", "Генеральный директор", "П. П. Петров")
OTHER = SignatureParty("ООО «Василёк»", "Директор", "И. И. Иванов")
EMPTY = SignatureParty(
    "[ЗАПОЛНИТЬ: наименование поставщика]",
    "[ЗАПОЛНИТЬ: должность подписанта поставщика]",
    "[ЗАПОЛНИТЬ: ФИО подписанта поставщика]",
)
FONT = "PT Serif"
SIZE = Pt(11)


def _limits() -> Any:
    return Settings().limits


def _save(document: Any) -> bytes:
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def _paragraph(document: Any, text: str) -> None:
    run = document.add_paragraph().add_run(text)
    run.font.name = FONT
    run.font.size = SIZE


def _contract(
    preamble: str, heading: str = "Подписи Сторон:", tail: tuple[str, ...] = ()
) -> Any:
    document = docx.Document()
    _paragraph(document, preamble)
    _paragraph(document, "Стороны обязуются сохранять подписи сторон в тайне и без изменений.")
    _paragraph(document, heading)
    for line in tail:
        _paragraph(document, line)
    return document


def _preamble(first: str, second: str, own: str = OWN.name, other: str = OTHER.name) -> str:
    return (
        f"{own}, именуемое в дальнейшем «{first}», в лице директора, и {other}, именуемое в "
        f"дальнейшем «{second}», вместе именуемые «Стороны», заключили настоящий Договор "
        "(далее – «Договор»)."
    )


def _cells(content: bytes, table: int = 0) -> list[list[str]]:
    """Строки колонок таблицы из готового файла (открытие результата разбором)."""
    document = docx.Document(io.BytesIO(content))
    return [[p.text for p in cell.paragraphs] for cell in document.tables[table].rows[0].cells]


@pytest.mark.parametrize(
    ("first", "second"),
    [
        ("Заказчик", "Исполнитель"),
        ("Покупатель", "Поставщик"),
        ("Заказчик", "Поставщик"),
        ("Раскрывающая сторона", "Получающая сторона"),
    ],
)
def test_block_added_with_roles_of_document(first: str, second: str) -> None:
    source = _save(_contract(_preamble(first, second)))
    result = add_signature_block(source, OWN, OTHER, _limits())
    assert result.report.headings == 1 and result.report.added == 1
    left, right = _cells(result.content)
    assert left == [
        f"{first}:",
        OWN.name,
        OWN.position,
        "",
        "____________________ / П. П. Петров",
        "М.П.",
    ]
    assert right[0] == f"{second}:" and right[1] == OTHER.name and right[-1] == "М.П."


def test_our_side_second_and_full_legal_form() -> None:
    preamble = (
        "Общество с ограниченной ответственностью «Василек», именуемое «Поставщик», и Общество "
        "с ограниченной ответственностью «РОМАШКА», именуемое «Покупатель», договорились."
    )
    result = add_signature_block(_save(_contract(preamble)), OWN, OTHER, _limits())
    left, right = _cells(result.content)
    assert left[:2] == ["Поставщик:", OTHER.name]
    assert right[:2] == ["Покупатель:", OWN.name]


def test_empty_counterparty_has_markers_and_no_seal_when_asked() -> None:
    preamble = _preamble("Заказчик", "Исполнитель", other="[ЗАПОЛНИТЬ: наименование поставщика]")
    result = add_signature_block(
        _save(_contract(preamble)), OWN, EMPTY, _limits(), counterparty_seal=False
    )
    left, right = _cells(result.content)
    assert left[-1] == "М.П."
    assert right == [
        "Исполнитель:",
        EMPTY.name,
        EMPTY.position,
        "",
        f"____________________ / {EMPTY.signatory}",
    ]


def test_font_taken_from_document_and_block_follows_heading() -> None:
    source = _save(_contract(_preamble("Заказчик", "Исполнитель")))
    result = add_signature_block(source, OWN, OTHER, _limits())
    document = docx.Document(io.BytesIO(result.content))
    run = document.tables[0].rows[0].cells[0].paragraphs[1].runs[0]
    assert run.font.name == FONT and run.font.size == SIZE and not run.bold
    body = list(document.element.body.iterchildren())
    heading = document.paragraphs[2]
    assert heading.text == "Подписи Сторон:"
    assert body[body.index(heading._p) + 1] is document.tables[0]._tbl
    assert heading.paragraph_format.keep_with_next


@pytest.mark.parametrize(
    "heading",
    ["ПОДПИСИ СТОРОН", "12. Реквизиты и подписи Сторон:", "Адреса, реквизиты и подписи сторон"],
)
def test_heading_forms(heading: str) -> None:
    source = _save(_contract(_preamble("Заказчик", "Исполнитель"), heading))
    assert add_signature_block(source, OWN, OTHER, _limits()).report.added == 1


@pytest.mark.parametrize(
    "tail",
    [
        ("Заказчик:", "________ / П. П. Петров"),
        ("", "Генеральный директор Петров П.П."),
        ("От Заказчика:",),
        ("ИНН 7700000000",),
        ("М.П.",),
    ],
)
def test_existing_lines_not_touched(tail: tuple[str, ...]) -> None:
    source = _save(_contract(_preamble("Заказчик", "Исполнитель"), tail=tail))
    result = add_signature_block(source, OWN, OTHER, _limits())
    assert result.report.added == 0 and result.content == source


def test_existing_table_not_touched() -> None:
    document = _contract(_preamble("Заказчик", "Исполнитель"), tail=("",))
    document.add_table(rows=1, cols=2).rows[0].cells[0].text = "Заказчик"
    source = _save(document)
    assert add_signature_block(source, OWN, OTHER, _limits()).content == source


def test_heading_inside_table_with_block_not_touched() -> None:
    document = docx.Document()
    _paragraph(document, _preamble("Заказчик", "Исполнитель"))
    table = document.add_table(rows=2, cols=2)
    table.rows[0].cells[0].text = "Подписи Сторон:"
    table.rows[1].cells[0].text = "Заказчик"
    source = _save(document)
    assert add_signature_block(source, OWN, OTHER, _limits()).content == source


def test_appendix_block_kept_and_main_block_added() -> None:
    document = _contract(_preamble("Заказчик", "Исполнитель"))
    _paragraph(document, "Приложение № 1 к Договору")
    _paragraph(document, "Подписи Сторон:")
    document.add_table(rows=1, cols=2).rows[0].cells[0].text = "Заказчик"
    result = add_signature_block(_save(document), OWN, OTHER, _limits())
    assert result.report.headings == 2 and result.report.added == 1
    opened = docx.Document(io.BytesIO(result.content))
    assert len(opened.tables) == 2
    assert _cells(result.content)[0][1] == OWN.name
    # Повторный прогон ничего не добавляет.
    assert add_signature_block(result.content, OWN, OTHER, _limits()).report.added == 0


def test_no_heading_no_change() -> None:
    source = _save(_contract(_preamble("Заказчик", "Исполнитель"), "Прочие условия"))
    result = add_signature_block(source, OWN, OTHER, _limits())
    assert result.report.headings == 0 and result.content == source


def test_route(client: TestClient) -> None:
    source = _save(_contract(_preamble("Заказчик", "Исполнитель")))
    party = {"name": OWN.name, "position": OWN.position, "signatory": OWN.signatory}
    response = client.post(
        "/docx/signature-block",
        json={
            "content_base64": base64.b64encode(source).decode(),
            "own": party,
            "counterparty": party,
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["added"] == 1 and body["headings"] == 1
    assert len(docx.Document(io.BytesIO(base64.b64decode(body["content_base64"]))).tables) == 1
