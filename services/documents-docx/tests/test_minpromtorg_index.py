"""Индекс реестра Минпромторга по ИНН: разбор книги и ручки забора/загрузки. Данные синтетические."""

from __future__ import annotations

import base64
import io
from pathlib import Path
from typing import Any

import openpyxl
import pytest
from fastapi.testclient import TestClient

from pragmatika_documents import routes
from pragmatika_documents.minpromtorg_index import (
    RegistryFetchError,
    build_registry_index,
    normalize_inn,
)

FETCH_URL = "/docx/minpromtorg-fetch"
INDEX_URL = "/docx/minpromtorg-index"


def _registry_book() -> bytes:
    """Книга-реестр: строка-заголовок отчёта, шапка и строки продукции (синтетика).

    ИНН региона 02 (Башкортостан) хранится числом — у него теряется ведущий ноль, и разбор
    обязан его вернуть. У одного ИНН две записи с повтором названия: проверяется дедуп продукции.
    """
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Продукция"
    sheet.append(["Единый реестр российской промышленной продукции", None, None])
    sheet.append(["Предприятие", "ИНН", "Наименование продукции"])
    sheet.append(['ООО "Альфа"', 7714672850, "Рубашка-поло"])
    sheet.append(['ООО "Альфа"', 7714672850, "Рубашка-поло"])  # повтор продукции
    sheet.append(['ООО "Альфа"', 7714672850, "Свитшот"])
    sheet.append(['ООО "Башкир"', 216008900, "Валенки"])  # 9 цифр: регион 02, ведущий ноль
    sheet.append(["ИП Петров", 123456789012, "Носки"])  # 12 цифр — ИП
    sheet.append(["Пусто", None, "Без ИНН"])  # строка без ИНН — пропускается
    buffer = io.BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def test_normalize_inn_pads_region_leading_zero() -> None:
    """ИНН региона 01–09 числом дополняется ведущим нулём; текст и мусор — как есть."""
    assert normalize_inn(216008900) == "0216008900"  # юрлицо, потерян ведущий ноль
    assert normalize_inn(12345678901) == "012345678901"  # ИП, потерян ведущий ноль
    assert normalize_inn("0216008900") == "0216008900"  # текст уже с нулём
    assert normalize_inn(7714672850) == "7714672850"
    assert normalize_inn("ИНН: 7714672850") == "7714672850"
    assert normalize_inn("216008900") is None  # 9-значная строка — не дополняем
    assert normalize_inn(None) is None
    assert normalize_inn("123") is None


def test_build_registry_index_aggregates_by_inn() -> None:
    """Разбор книги: агрегат по ИНН, дедуп продукции, восстановленный ведущий ноль."""
    index = build_registry_index(io.BytesIO(_registry_book()))
    assert index.sheet == "Продукция"
    assert len(index.by_inn) == 3
    alpha = index.by_inn["7714672850"]
    assert alpha.name == 'ООО "Альфа"'
    assert alpha.product_count == 3
    assert alpha.products == ["Рубашка-поло", "Свитшот"]  # повтор не задвоился
    assert "0216008900" in index.by_inn  # ведущий ноль региона возвращён
    assert index.by_inn["123456789012"].name == "ИП Петров"


def test_index_route_parses_uploaded_registry(client: TestClient) -> None:
    """Ручка загрузки файла (запасной путь): присланный xlsx разбирается в индекс."""
    response = client.post(
        INDEX_URL,
        json={
            "file_name": "reestr.xlsx",
            "content_base64": base64.b64encode(_registry_book()).decode(),
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["inn_count"] == 3
    assert body["by_inn"]["7714672850"]["product_count"] == 3


def test_index_route_rejects_non_xlsx(client: TestClient) -> None:
    """Не-книга отклоняется машинным кодом `registry_format` (422), без значений наружу."""
    response = client.post(
        INDEX_URL,
        json={"file_name": "x.xlsx", "content_base64": base64.b64encode(b"not a book").decode()},
    )
    assert response.status_code == 422
    assert response.json()["detail"] == {"error": "registry_format"}


def test_fetch_route_returns_index(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """Ручка забора: источник подменён — проверяем разбор забранной книги в индекс."""
    book = _registry_book()

    def fake_fetch(dest: Path, **_kwargs: Any) -> int:
        dest.write_bytes(book)
        return len(book)

    monkeypatch.setattr(routes, "fetch_registry_file", fake_fetch)
    response = client.post(FETCH_URL, json={})
    assert response.status_code == 200, response.text
    assert response.json()["inn_count"] == 3


def test_fetch_route_maps_fetch_failure(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Источник не отдал книгу — 503 `registry_fetch_failed` (сбой временный)."""

    def fail_fetch(dest: Path, **_kwargs: Any) -> int:
        raise RegistryFetchError("источник молчит")

    monkeypatch.setattr(routes, "fetch_registry_file", fail_fetch)
    response = client.post(FETCH_URL, json={})
    assert response.status_code == 503
    assert response.json()["detail"] == {"error": "registry_fetch_failed"}
