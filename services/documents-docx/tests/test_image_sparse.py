"""Вторая проверка «текста нет» на фото. Tesseract подменён, картинки синтетические."""

from __future__ import annotations

import io

import documents.api as platform_api
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from labops_pii.media.gate.detect import RESULT_NO_TEXT, RESULT_NOT_RECOGNIZED, RESULT_TEXT
from pragmatika_documents import image_sparse

SIDE_PX = 40
CONFIDENT = "90"


def _png() -> bytes:
    """Пустая картинка."""
    out = io.BytesIO()
    Image.new("RGB", (SIDE_PX, SIDE_PX), "white").save(out, "PNG")
    return out.getvalue()


def _tsv(words: int) -> str:
    """Вывод Tesseract с заданным числом уверенных слов."""
    return "\n".join("\t".join(["5", *["0"] * 9, CONFIDENT, "слово"]) for _ in range(words))


def _detect(client: TestClient) -> str:
    """Ответ платформенной ручки проверки фото."""
    response = client.post("/images/detect-text", files={"file": ("a.png", _png(), "image/png")})
    assert response.status_code == 200, response.text
    return response.json()["result"]


@pytest.mark.parametrize(
    ("outputs", "expected"),
    [
        ([_tsv(0)] * 4, RESULT_NO_TEXT),
        ([_tsv(image_sparse.SPARSE_MIN_WORDS - 1)] * 4, RESULT_NO_TEXT),
        ([_tsv(0), _tsv(image_sparse.SPARSE_MIN_WORDS)], RESULT_NOT_RECOGNIZED),
        ([None], RESULT_NOT_RECOGNIZED),
    ],
)
def test_no_text_is_confirmed(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    outputs: list[str | None],
    expected: str,
) -> None:
    """«Текста нет» остаётся, только если второй режим слов не нашёл и не сбоил."""
    queue = list(outputs)
    monkeypatch.setattr(image_sparse, "_platform_detect", lambda *a, **k: RESULT_NO_TEXT)
    monkeypatch.setattr(image_sparse, "_run_sparse", lambda *a: queue.pop(0))
    assert _detect(client) == expected
    assert queue == []


def test_found_text_skips_second_check(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Найденный текст вторую проверку не запускает."""
    monkeypatch.setattr(image_sparse, "_platform_detect", lambda *a, **k: RESULT_TEXT)
    monkeypatch.setattr(image_sparse, "_run_sparse", lambda *a: pytest.fail("лишний запуск"))
    assert platform_api.detect_text_with_rotation is image_sparse.detect_text_checked
    assert _detect(client) == RESULT_TEXT
