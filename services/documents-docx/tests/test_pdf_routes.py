"""Тесты POST /docx/pdf-layout и /docx/pdf-crop через приложение проекта (задача .63)."""

from __future__ import annotations

import base64

import pytest
from fastapi.testclient import TestClient

from pragmatika_documents.routes import DOCX_ROUTES, ROUTE_PDF_CROP, ROUTE_PDF_LAYOUT
from test_pdf_layout import grid_with_images


def _body(data: bytes, **extra: object) -> dict:
    return {"file_name": "k.pdf", "content_base64": base64.b64encode(data).decode(), **extra}


def test_routes_are_project_routes() -> None:
    assert ROUTE_PDF_LAYOUT in DOCX_ROUTES and ROUTE_PDF_CROP in DOCX_ROUTES


def test_layout_route(client: TestClient) -> None:
    response = client.post(ROUTE_PDF_LAYOUT, json=_body(grid_with_images()))
    assert response.status_code == 200
    page = response.json()["pages"][0]
    assert len(page["images"]) == 3
    assert any(line["text"].startswith("«ОДИН»") for line in page["lines"])


def test_crop_route(client: TestClient) -> None:
    regions = [{"id": "a", "page": 1, "x0": 60, "top": 140, "x1": 260, "bottom": 340}]
    response = client.post(ROUTE_PDF_CROP, json=_body(grid_with_images(), regions=regions))
    assert response.status_code == 200
    crop = response.json()["crops"][0]
    assert crop["status"] == "ok" and crop["mime_type"] == "image/png"
    assert base64.b64decode(crop["content_base64"])[:4] == b"\x89PNG"


def test_not_pdf_and_bad_base64_are_refused(client: TestClient) -> None:
    refused = client.post(ROUTE_PDF_LAYOUT, json=_body(b"plain text"))
    assert refused.status_code == 422
    assert refused.json()["detail"]["error"] == "unsupported_format"
    broken = client.post(ROUTE_PDF_LAYOUT, json={"file_name": "k.pdf", "content_base64": "!!"})
    assert broken.status_code == 422
    assert broken.json()["detail"]["error"] == "bad_request"


def test_crop_route_jpeg(client: TestClient) -> None:
    regions = [{"id": "a", "page": 1, "x0": 60, "top": 140, "x1": 260, "bottom": 340}]
    body = _body(grid_with_images(), regions=regions, format="jpeg")
    crop = client.post(ROUTE_PDF_CROP, json=body).json()["crops"][0]
    assert crop["mime_type"] == "image/jpeg"
    assert base64.b64decode(crop["content_base64"])[:3] == b"\xff\xd8\xff"


def test_crop_route_too_many_regions_is_bad_request(client: TestClient) -> None:
    regions = [
        {"id": str(i), "page": 1, "x0": 0, "top": 0, "x1": 50, "bottom": 50} for i in range(400)
    ]
    ok = client.post(ROUTE_PDF_CROP, json=_body(grid_with_images(), regions=regions))
    assert ok.status_code == 200


def test_crop_route_maps_module_refusals_to_contract_codes(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from pragmatika_documents import routes
    from pragmatika_documents.pdf_layout import PdfLayoutError

    def refuse(code: str):
        def run(*_args: object, **_kwargs: object) -> list:
            raise PdfLayoutError(code)

        return run

    regions = [{"id": "a", "page": 1, "x0": 60, "top": 140, "x1": 260, "bottom": 340}]
    body = _body(grid_with_images(), regions=regions)
    for code, expected in (
        ("crops_too_large", "crops_too_large"),
        ("conversion_failed", "conversion_failed"),
        ("bad_format", "bad_request"),
        ("too_many_regions", "bad_request"),
    ):
        monkeypatch.setattr(routes, "pdf_crop", refuse(code))
        response = client.post(ROUTE_PDF_CROP, json=body)
        assert response.status_code == 422
        assert response.json()["detail"]["error"] == expected
