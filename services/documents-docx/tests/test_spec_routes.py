"""Маршруты спецификаций и форм: ответы, отказы, пределы, два способа передачи файла (синтетика)."""

from __future__ import annotations

import base64
import io
import json
import zipfile
from typing import Any

import openpyxl
import pytest
from fastapi.testclient import TestClient

from documents.config import Settings
from documents.limits import DocumentLimits
from pragmatika_documents import routes
from pragmatika_documents.app import create_app
from spec_fixtures import all_text, our_template, supplier_contract, with_part

APPENDIX = "/docx/appendix-extract"
REFILL = "/docx/spec-refill"
FIELDS = "/docx/form-fields"
FILL = "/docx/form-fill"
PDF_SAMPLE = b"%PDF-1.4\n%%EOF"
RTF_SAMPLE = b"{\\rtf1\\ansi Form: ____}"
BOMB_BYTES = 20 * 1024 * 1024
SMALL_LIMIT = 10_000

LINE = {"name": "Термос", "quantity": "10", "unit_price": "500,00", "line_sum": "5 000,00"}
DEAL: dict[str, Any] = {
    "lines": [LINE],
    "total": "5 000,00",
    "total_text": "5 000 (Пять тысяч) рублей 00 копеек",
    "vat_rate": "22",
    "vat_sum": "901,64",
}
VALUE = {"id": "f1", "label": "Город", "value": "Вымышленск"}
# Обязательные параметры каждого маршрута, кроме имени и содержимого файла.
PARAMS: dict[str, dict[str, Any]] = {
    APPENDIX: {"number": 1},
    REFILL: DEAL,
    FIELDS: {},
    FILL: {"values": [VALUE]},
}


def _book() -> bytes:
    book = openpyxl.Workbook()
    book.active["A1"] = "Город:"
    buffer = io.BytesIO()
    book.save(buffer)
    return buffer.getvalue()


def _post(
    client: TestClient, path: str, data: bytes, name: str = "Файл.docx", **changes: Any
) -> Any:
    body = {
        "file_name": name,
        "content_base64": base64.b64encode(data).decode("ascii"),
        **PARAMS[path],
        **changes,
    }
    return client.post(path, json=body)


def _code(response: Any) -> str:
    assert response.status_code == 422, response.text
    return response.json()["detail"]["error"]


def _content(response: Any) -> bytes:
    assert response.status_code == 200, response.text
    return base64.b64decode(response.json()["content_base64"])


def test_appendix_is_returned_as_a_separate_file(client: TestClient) -> None:
    response = _post(client, APPENDIX, our_template(), "Шаблон МГ.docx")
    body = response.json()
    assert "Техническое задание" not in all_text(_content(response))
    assert body["appendix_number"] == 1
    assert body["file_name"].endswith(".docx")
    assert {"spec_number", "items.name"} <= set(body["placeholders"])


def test_specification_is_refilled_and_reported(client: TestClient) -> None:
    response = _post(client, REFILL, supplier_contract(), spec_number="9")
    body = response.json()
    text = all_text(_content(response))
    assert "СПЕЦИФИКАЦИЯ № 9" in text and "Блокнот старый" not in text
    assert "номер договора" in body["gaps"]
    assert "номер спецификации" in body["filled"]
    assert body["old_items_removed"] == 2
    assert body["converted_from"] is None
    for key in ("kept", "kept_total", "not_placed", "images_kept", "images_removed",
                "hidden_removed", "choices_kept", "old_names_left"):
        assert key in body


def test_form_is_scanned_and_filled(client: TestClient) -> None:
    source = _book()
    scan = _post(client, FIELDS, source, "Форма.xlsx").json()
    assert (scan["format"], scan["fields"][0]["label"]) == ("xlsx", "Город")
    assert "content_base64" not in scan
    response = _post(client, FILL, source, "Форма.xlsx")
    body = response.json()
    assert body["file_name"] == "Форма.xlsx"
    assert [item["label"] for item in body["filled"]] == ["Город"]
    assert body["remaining"] == []
    sheet = openpyxl.load_workbook(io.BytesIO(_content(response))).active
    assert sheet["B1"].value == "Вымышленск"


def test_nothing_written_means_no_file(client: TestClient) -> None:
    response = _post(
        client, FILL, _book(), "Форма.xlsx", values=[{**VALUE, "label": "Другая подпись"}]
    )
    body = response.json()
    assert response.status_code == 200
    assert "content_base64" not in body
    assert body["skipped"][0]["reason"] == "label_mismatch"
    assert [item["label"] for item in body["remaining"]] == ["Город"]


def test_multipart_request_works(client: TestClient) -> None:
    response = client.post(
        FIELDS,
        files={"file": ("Форма.xlsx", _book())},
        data={"params": json.dumps({"file_name": "Форма.xlsx"})},
    )
    assert response.status_code == 200, response.text


@pytest.mark.parametrize("path", [FIELDS, FILL])
def test_pdf_has_its_own_code(client: TestClient, path: str) -> None:
    assert _code(_post(client, path, PDF_SAMPLE, "Скан.pdf")) == "pdf_not_fillable"


@pytest.mark.parametrize("path", list(PARAMS))
def test_other_formats_are_refused(client: TestClient, path: str) -> None:
    assert _code(_post(client, path, b"plain text", "Файл.txt")) == "unsupported_format"


@pytest.mark.parametrize("path", [REFILL, FIELDS])
def test_rtf_is_converted_or_the_reason_is_named(client: TestClient, path: str) -> None:
    """В образе есть LibreOffice, на хосте его нет: оба ответа понятны вызывающему коду."""
    response = _post(client, path, RTF_SAMPLE, "Форма.rtf")
    if response.status_code == 200:
        assert response.json()["converted_from"] == "rtf"
    else:
        assert _code(response) in {
            "conversion_unavailable", "conversion_failed", "appendix_not_found"
        }


@pytest.mark.parametrize("path", [REFILL, FIELDS, FILL])
def test_macros_are_refused_on_every_route(client: TestClient, path: str) -> None:
    data = with_part(supplier_contract(), "word/vbaProject.bin", b"x")
    assert _code(_post(client, path, data)) == "macros_not_allowed"


@pytest.mark.parametrize("path", list(PARAMS))
def test_damaged_archive_is_a_refusal_not_a_failure(client: TestClient, path: str) -> None:
    broken = supplier_contract()[:2000]
    assert _post(client, path, broken).status_code in (413, 422)


@pytest.mark.parametrize("path", list(PARAMS))
def test_zip_bomb_is_refused(client: TestClient, path: str) -> None:
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(supplier_contract())) as source:
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target:
            for info in source.infolist():
                target.writestr(info.filename, source.read(info.filename))
            target.writestr("word/bomb.xml", b"<a>" + b" " * BOMB_BYTES + b"</a>")
    bomb = out.getvalue()
    assert len(bomb) < BOMB_BYTES // 50
    assert _post(client, path, bomb).status_code == 413


@pytest.mark.parametrize("path", list(PARAMS))
def test_file_over_the_limit_is_refused(docs_root: Any, path: str) -> None:
    limits = DocumentLimits(max_uncompressed_bytes=SMALL_LIMIT)
    app = create_app(Settings(documents_root=docs_root, limits=limits))
    assert _post(TestClient(app), path, supplier_contract()).status_code == 413


@pytest.mark.parametrize(
    ("path", "changes"),
    [
        (REFILL, {"lines": []}),
        (REFILL, {"lines": [LINE] * (routes.MAX_SPEC_LINES + 1)}),
        (REFILL, {"unexpected": "x"}),
        (REFILL, {"lines": [{**LINE, "extra": "x"}]}),
        (FILL, {"values": []}),
        (FILL, {"values": [VALUE] * (routes.MAX_FORM_VALUES + 1)}),
        (FILL, {"values": [{**VALUE, "extra": "x"}]}),
        (APPENDIX, {"number": "первое"}),
    ],
)
def test_wrong_parameters_are_refused(
    client: TestClient, path: str, changes: dict[str, Any]
) -> None:
    assert _post(client, path, supplier_contract(), **changes).status_code == 422


def test_all_new_routes_are_registered() -> None:
    assert set(PARAMS) <= set(routes.DOCX_ROUTES)
