"""Новая колонка «цена × коэффициент» в xlsx. Данные синтетические."""

from __future__ import annotations

import base64
import io
from typing import Any

import openpyxl
from fastapi.testclient import TestClient
from openpyxl.styles import Font

URL = "/docx/xlsx-price-column"
TITLE = "РРЦ с НДС"
FACTOR = 1.7


def _book() -> bytes:
    """Книга: две секции, строка «Итого», цена без НДС, лист без цен и лист с двумя ценами."""
    book = openpyxl.Workbook()
    main = book.active
    main.title = "Шоколад"
    for row in (
        ["Набор", "Цена, руб. в т.ч. НДС", "Сумма"],
        ["Плитка", 998, "=B2*2"],
        ["Драже «Фундук» Цена за 1 кг", 10.35, None],
        ["Итого", 500, None],
        ["Орехи", "Цена, руб, без НДС", "Сумма"],
        ["Кешью", 100, None],
    ):
        main.append(row)
    main["B2"].number_format = "#,##0.00"
    main["B2"].font = Font(bold=True)
    book.create_sheet("Оглавление").append(["Раздел", "Итого"])
    double = book.create_sheet("Опт")
    double.append(["Товар", "Цена опт", "Цена розница"])
    double.append(["Чай", 10, 20])
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def _add(client: TestClient, content: bytes) -> dict[str, Any]:
    """Вызвать ручку и вернуть JSON."""
    response = client.post(
        URL,
        json={
            "file_name": "прайс.xlsx",
            "title": TITLE,
            "factor": FACTOR,
            "content_base64": base64.b64encode(content).decode(),
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


def test_column_added_right_of_data(client: TestClient) -> None:
    """Цены посчитаны по секциям, «Итого» пропущено, формулы и оформление на месте."""
    body = _add(client, _book())
    content = base64.b64decode(body["content_base64"])
    sheet = openpyxl.load_workbook(io.BytesIO(content))["Шоколад"]
    values = [sheet[f"D{row}"].value for row in range(1, 7)]
    assert values == [TITLE, 1696.6, 17.6, None, TITLE, 170]
    assert sheet["C2"].value == "=B2*2"
    assert sheet["D2"].number_format == "#,##0.00"
    assert sheet["D2"].font.bold is True
    by_sheet = {item["sheet"]: item for item in body["sheets"]}
    assert by_sheet["Шоколад"]["without_vat_rows"] == [6]
    assert by_sheet["Оглавление"]["status"] == "no_prices"
    assert by_sheet["Опт"]["status"] == "several_price_columns"


def test_repeat_does_not_add_second_column(client: TestClient) -> None:
    """Повтор на готовом файле не добавляет колонку ещё раз и файл не возвращает."""
    first = base64.b64decode(_add(client, _book())["content_base64"])
    body = _add(client, first)
    assert body["sheets"][0]["status"] == "column_exists"
    assert "content_base64" not in body


def test_broken_file_is_refused(client: TestClient) -> None:
    """Не xlsx - отказ 422, а не сбой сервиса."""
    response = client.post(
        URL,
        json={
            "file_name": "a.xlsx",
            "title": TITLE,
            "factor": FACTOR,
            "content_base64": base64.b64encode(b"not a zip").decode(),
        },
    )
    assert response.status_code == 422
