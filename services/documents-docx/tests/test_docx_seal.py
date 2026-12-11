"""Тесты отметки «М.П.» стороны поставщика (POST /docx/remove-seal).

Шаблоны строятся программно (синтетика) в разных вёрстках: две колонки таблицы, шапка таблицы
над реквизитами, блоки под заголовками, обе подписи в одной строке через табуляцию, отметка
отдельной строкой, приложение «______/ФИО», отметка разбита на run, в скобках, с пробелом.
Сторона поставщика - метки шаблона, наша сторона напечатана («Зотов И.П.»).
"""

from __future__ import annotations

import base64
import io
from typing import Any

import docx
import pytest
from docx.text.paragraph import Paragraph
from fastapi.testclient import TestClient

from documents.config import Settings
from pragmatika_documents.docx_amend import AmendError, _body_paragraphs
from pragmatika_documents.docx_seal import (
    ERR_SEAL_AMBIGUOUS,
    remove_supplier_seal,
)

OUR_SIGNATURE = "Генеральный директор\tЗотов И.П.\tМ.П."
SUPPLIER_SIGNATURE = "{{seller_position}}\t{{seller_directorName}}\tМ.П."
PREAMBLE = (
    "ООО «Тест», именуемое «Заказчик», в лице генерального директора Зотова Ивана Петровича, "
    "действующего на основании Устава, и {{seller}}, именуемое «Поставщик», в лице "
    "{{seller_representative}}, действующего на основании {{seller_authority_basis}}."
)


def _limits() -> Any:
    return Settings().limits


def _save(document: Any) -> bytes:
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def _texts(content: bytes) -> list[str]:
    """Все абзацы документа по порядку, включая ячейки таблиц."""
    document = docx.Document(io.BytesIO(content))
    # Текст python-docx: с табуляциями (в тексте сервиса их нет).
    return [Paragraph(p, document).text for p in _body_paragraphs(document.element.body)]


def _two_columns() -> bytes:
    """Реквизиты в таблице: слева наша сторона, справа поставщик."""
    document = docx.Document()
    document.add_paragraph(PREAMBLE)
    table = document.add_table(rows=1, cols=2)
    left, right = table.rows[0].cells
    left.paragraphs[0].text = "Заказчик:"
    for line in ["ООО «Тест»", "ИНН 7700000000", "Юридический адрес: г. Тест", OUR_SIGNATURE]:
        left.add_paragraph(line)
    right.paragraphs[0].text = "Поставщик:"
    for line in ["{{seller}}", "ИНН {{seller_inn}}", "{{seller_legalAddress}}", SUPPLIER_SIGNATURE]:
        right.add_paragraph(line)
    document.add_paragraph("Приложение № 1. Спецификация.")
    document.add_paragraph("Генеральный директор ______/Зотов И.П.")
    document.add_paragraph("М.П.")
    document.add_paragraph("{{seller_position}} ______/{{seller_directorName}}")
    document.add_paragraph("М.П.")
    return _save(document)


def test_two_columns_supplier_seals_removed_customer_kept() -> None:
    result = remove_supplier_seal(_two_columns(), _limits())
    texts = _texts(result.content)
    assert result.report.removed == 2 and result.report.customer == 2
    assert OUR_SIGNATURE in texts
    assert "{{seller_position}}\t{{seller_directorName}}\t" in texts
    # Наша отметка в приложении на месте, отметка поставщика под его строкой - пустая строка.
    tail = texts[-4:]
    assert tail == [
        "Генеральный директор ______/Зотов И.П.",
        "М.П.",
        "{{seller_position}} ______/{{seller_directorName}}",
        "",
    ]
    # Остальной текст не тронут.
    assert PREAMBLE in texts and "ИНН {{seller_inn}}" in texts


def test_header_row_and_cell_without_labels_on_signature_line() -> None:
    """Шапка «Заказчик | Поставщик», реквизиты строкой ниже; подпись поставщика без меток."""
    document = docx.Document()
    document.add_paragraph(PREAMBLE)
    table = document.add_table(rows=2, cols=2)
    table.rows[0].cells[0].text = "Заказчик"
    table.rows[0].cells[1].text = "Поставщик"
    ours, theirs = table.rows[1].cells
    ours.paragraphs[0].text = "ООО «Тест»"
    ours.add_paragraph("_____________ /Зотов И.П./ М.П.")
    theirs.paragraphs[0].text = "{{seller}} ИНН {{seller_inn}}"
    theirs.add_paragraph("Директор")
    theirs.add_paragraph("_____________ М.П.")
    result = remove_supplier_seal(_save(document), _limits())
    texts = _texts(result.content)
    assert result.report.removed == 1
    assert "_____________ /Зотов И.П./ М.П." in texts
    assert "_____________ " in texts


def test_sequential_blocks_under_headings() -> None:
    document = docx.Document()
    document.add_paragraph(PREAMBLE)
    for line in [
        "Заказчик:",
        "ООО «Тест»",
        "Генеральный директор __________",
        "М.П.",
        "Поставщик:",
        "Наименование: __________",
        "Директор __________",
        "М. П.",
    ]:
        document.add_paragraph(line)
    result = remove_supplier_seal(_save(document), _limits())
    texts = _texts(result.content)
    assert result.report.removed == 1 and result.report.customer == 1
    assert texts[4] == "М.П." and texts[-1] == ""


def test_both_signatures_in_one_line() -> None:
    document = docx.Document()
    document.add_paragraph(PREAMBLE)
    document.add_paragraph(f"{OUR_SIGNATURE}\t\t{SUPPLIER_SIGNATURE}")
    result = remove_supplier_seal(_save(document), _limits())
    texts = _texts(result.content)
    assert result.report.removed == 1
    assert texts[-1] == f"{OUR_SIGNATURE}\t\t{{{{seller_position}}}}\t{{{{seller_directorName}}}}\t"


def test_seal_split_into_runs_in_brackets_and_single_braces() -> None:
    document = docx.Document()
    document.add_paragraph(PREAMBLE)
    document.add_paragraph(OUR_SIGNATURE)
    paragraph = document.add_paragraph()
    paragraph.add_run("{seller_position} ____ /{seller_directorName}/ (")
    bold = paragraph.add_run("М.")
    bold.bold = True
    paragraph.add_run("П.)")
    result = remove_supplier_seal(_save(document), _limits())
    texts = _texts(result.content)
    assert result.report.removed == 1
    assert texts[-1] == "{seller_position} ____ /{seller_directorName}/ "
    assert texts[-2] == OUR_SIGNATURE


def test_metre_abbreviation_and_body_text_untouched() -> None:
    document = docx.Document()
    document.add_paragraph("Профиль 100 м.п., кабель 20 м.п.")
    document.add_paragraph(OUR_SIGNATURE)
    document.add_paragraph(SUPPLIER_SIGNATURE)
    result = remove_supplier_seal(_save(document), _limits())
    texts = _texts(result.content)
    assert texts[0] == "Профиль 100 м.п., кабель 20 м.п."
    assert result.report.removed == 1


def test_no_supplier_seal_is_noop_and_bytes_identical() -> None:
    document = docx.Document()
    document.add_paragraph(PREAMBLE)
    document.add_paragraph(OUR_SIGNATURE)
    document.add_paragraph("{{seller_position}}\t{{seller_directorName}}")
    source = _save(document)
    result = remove_supplier_seal(source, _limits())
    assert result.report.unchanged is True and result.content == source


@pytest.mark.parametrize(
    "lines",
    [
        # Отметка без строки подписи и без блока стороны: чья - не понять.
        [OUR_SIGNATURE, "", "М.П."],
        # Метка поставщика в блоке «Заказчик»: признаки обеих сторон.
        ["Заказчик:", "{{seller_position}} ____ М.П."],
        # Ни меток, ни ФИО, ни заголовка стороны.
        ["Директор ____________ М.П."],
    ],
)
def test_unclear_seal_refused_without_changes(lines: list[str]) -> None:
    document = docx.Document()
    for line in lines:
        document.add_paragraph(line)
    with pytest.raises(AmendError) as raised:
        remove_supplier_seal(_save(document), _limits())
    assert raised.value.code == ERR_SEAL_AMBIGUOUS


def test_route_returns_file_and_counts(client: TestClient) -> None:
    body = {"content_base64": base64.b64encode(_two_columns()).decode()}
    response = client.post("/docx/remove-seal", json=body)
    assert response.status_code == 200, response.text
    data = response.json()
    assert (data["removed"], data["customer"], data["unchanged"]) == (2, 2, False)
    texts = _texts(base64.b64decode(data["content_base64"]))
    assert OUR_SIGNATURE in texts


def test_route_refusal_is_422_with_code(client: TestClient) -> None:
    document = docx.Document()
    document.add_paragraph("Директор ____________ М.П.")
    body = {"content_base64": base64.b64encode(_save(document)).decode()}
    response = client.post("/docx/remove-seal", json=body)
    assert response.status_code == 422
    assert response.json()["detail"] == {"error": ERR_SEAL_AMBIGUOUS}


def test_supplier_column_first_and_nda_roles() -> None:
    """Поставщик слева, «Исполнитель»/«Заказчик» как в NDA; подписи «____/ФИО/ М.П.»."""
    document = docx.Document()
    document.add_paragraph("Соглашение о неразглашении. {{seller}} и ООО «Тест».")
    table = document.add_table(rows=1, cols=2)
    theirs, ours = table.rows[0].cells
    theirs.paragraphs[0].text = "Исполнитель:"
    theirs.add_paragraph("{{seller}}")
    theirs.add_paragraph("______________/{{seller_directorName}}/")
    theirs.add_paragraph("М.П.")
    ours.paragraphs[0].text = "Заказчик:"
    ours.add_paragraph("ООО «Тест»")
    ours.add_paragraph("______________/И.П. Зотов/")
    ours.add_paragraph("М.П.")
    result = remove_supplier_seal(_save(document), _limits())
    texts = _texts(result.content)
    assert (result.report.removed, result.report.customer) == (1, 1)
    assert texts.count("М.П.") == 1 and texts[-1] == "М.П."


def test_rendered_document_with_role_headings_only() -> None:
    """Уже заполненный документ без меток: сторона только по заголовкам «Продавец/Покупатель»."""
    document = docx.Document()
    for line in [
        "Покупатель:",
        "ООО «Тест»",
        "Директор ________ М.П.",
        "Продавец:",
        "ИП Петров",
        "________ М.П.",
    ]:
        document.add_paragraph(line)
    result = remove_supplier_seal(_save(document), _limits())
    texts = _texts(result.content)
    assert (result.report.removed, result.report.customer) == (1, 1)
    assert texts[2] == "Директор ________ М.П." and texts[-1] == "________ "
