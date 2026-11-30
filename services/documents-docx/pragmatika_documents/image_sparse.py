"""Вторая проверка ответа «текста нет» на фото: режим разрозненного текста.

Обычный режим Tesseract ищет страницу с абзацами и на фото визитки может не найти ни одного слова
(живой случай 25.11: фото с телефоном и почтой ушло внешней модели без маскировки). Режим
`--psm 11` собирает отдельные слова, но на текстуре товара даёт шум, поэтому порог выше обычного.
Замер 30.11 на фото 1568 px: визитка - 21 слово, 34 фото без текста - не больше 10.

Порог превышен или проверка не удалась - ответ `not_recognized`: утверждать, что текста нет,
нельзя. Это защита от известного случая, а не гарантия: выборка мала. Текст не логируется.
"""

from __future__ import annotations

import logging
import subprocess

import documents.api as platform_api
from documents.image_text_rotation import _rotate_png
from labops_pii.media.gate.detect import (
    MS_IN_SECOND,
    RESULT_NO_TEXT,
    RESULT_NOT_RECOGNIZED,
    OcrSettings,
    _child_env,
    _prepare_png,
    count_significant_words,
)
from labops_pii.media.gate.normalize import ImageLimits

logger = logging.getLogger(__name__)

PSM_SPARSE = "11"
# Слов в одном положении снимка, с которых «текста нет» не утверждается.
SPARSE_MIN_WORDS = 12
ROTATIONS = (0, 90, 180, 270)

_platform_detect = platform_api.detect_text_with_rotation


def _run_sparse(png: bytes, settings: OcrSettings) -> str | None:
    """Запускает Tesseract в режиме разрозненного текста; None при любом сбое."""
    cmd = [settings.binary, "stdin", "stdout", "--psm", PSM_SPARSE, "-l", settings.langs, "tsv"]
    try:
        proc = subprocess.run(  # noqa: S603 - shell не используется, аргументы фиксированы
            cmd, input=png, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=_child_env(), timeout=settings.timeout_ms / MS_IN_SECOND, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return proc.stdout.decode("utf-8", errors="replace") if proc.returncode == 0 else None


def looks_like_text(data: bytes, limits: ImageLimits, settings: OcrSettings) -> bool | None:
    """Похоже ли, что на снимке есть разрозненный текст; None - проверить не удалось."""
    try:
        png = _prepare_png(data, limits, settings)
        for degrees in ROTATIONS:
            tsv = _run_sparse(_rotate_png(png, degrees) if degrees else png, settings)
            if tsv is None:
                return None
            if count_significant_words(tsv, settings) >= SPARSE_MIN_WORDS:
                return True
    except Exception as exc:  # noqa: BLE001 - любой сбой здесь не доказывает, что текста нет
        logger.warning("вторая проверка фото не удалась: %s", type(exc).__name__)
        return None
    return False


def detect_text_checked(
    data: bytes, limits: ImageLimits, settings: OcrSettings, *, check_rotation: bool = True
) -> str:
    """Платформенная проверка фото, где «текста нет» подтверждается вторым режимом.

    Args:
        data: Байты картинки.
        limits: Лимиты картинок.
        settings: Настройки детектора.
        check_rotation: Флаг платформенной проверки поворота.

    Returns:
        `text`, `no_text` или `not_recognized`.
    """
    result = _platform_detect(data, limits, settings, check_rotation=check_rotation)
    if result != RESULT_NO_TEXT:
        return result
    found = looks_like_text(data, limits, settings)
    return RESULT_NO_TEXT if found is False else RESULT_NOT_RECOGNIZED


def install_sparse_check() -> None:
    """Подменяет проверку в платформенной ручке `/images/detect-text`; повтор безопасен."""
    platform_api.detect_text_with_rotation = detect_text_checked  # type: ignore[assignment]
