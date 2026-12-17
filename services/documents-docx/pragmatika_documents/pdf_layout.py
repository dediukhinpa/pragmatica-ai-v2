"""Раскладка страниц PDF-каталога и вырезка областей (`/docx/pdf-layout`, `/docx/pdf-crop`).

Каталоги из дизайн-редакторов часто несут фото товаров одной сплошной картинкой на страницу, а
подписи лежат поверх неё текстом. Отдельных картинок товаров в файле тогда нет: фото получают
вырезкой области страницы над подписью. Сервис отдаёт только примитивы: строки текста с
координатами и рамки картинок (`pdf_layout`), а также вырезку заданных областей (`pdf_crop`).
Привязку названий к подписям и выбор областей делает вызывающий код (приложение); здесь никакого
угадывания нет. Координаты - пункты PDF (1/72 дюйма), начало слева сверху.
"""

from __future__ import annotations

import io
import logging
from dataclasses import dataclass, field
from typing import Any

import pdfplumber

logger = logging.getLogger(__name__)

# Пределы ответа и работы: защита памяти и времени сервиса.
MAX_PAGES = 200
MAX_LINES_PER_PAGE = 400
MAX_IMAGES_PER_PAGE = 100
MAX_LINE_CHARS = 300
MAX_REGIONS = 400
MAX_CROP_BYTES_TOTAL = 40 * 1024 * 1024
# Пикселей в одной вырезке до рендера: выше dpi понижается, ниже MIN_DPI область отклоняется.
MAX_CROP_PIXELS = 25_000_000
# Разрешение вырезки: не выше родного разрешения картинки под областью, в этих пределах.
MIN_DPI = 72
MAX_DPI = 300
# Если картинки под областью нет (подпись и фон - векторные), берётся это разрешение.
DEFAULT_DPI = 144
# Слова одной строки: вертикальный допуск и разрыв, после которого это уже другая подпись.
LINE_TOP_TOLERANCE = 3.0
LINE_GAP_FACTOR = 0.8
# Обрезка светлой подложки: пиксель светлее порога считается подложкой, поля после обрезки.
TRIM_LIGHT_LEVEL = 238
TRIM_MARGIN_PX = 2
# Обрезка применяется, только если остаётся не меньше этой доли площади (иначе область пустая).
TRIM_MIN_KEEP_SHARE = 0.1
FORMAT_PNG = "png"
FORMAT_JPEG = "jpeg"
MIME_BY_FORMAT = {FORMAT_PNG: "image/png", FORMAT_JPEG: "image/jpeg"}
JPEG_QUALITY = 90
POINTS_PER_INCH = 72.0


class PdfLayoutError(Exception):
    """PDF не читается или запрос выходит за пределы (код в `args[0]`)."""


@dataclass(frozen=True)
class Region:
    """Область страницы для вырезки (пункты, начало слева сверху)."""

    region_id: str
    page: int
    x0: float
    top: float
    x1: float
    bottom: float


@dataclass
class Crop:
    """Результат вырезки одной области."""

    region_id: str
    status: str
    content: bytes = b""
    width: int = 0
    height: int = 0
    dpi: int = 0
    mime_type: str = "image/png"
    reason: str = ""
    extra: dict[str, Any] = field(default_factory=dict)


def _round(value: float) -> float:
    return round(float(value), 1)


def _open(data: bytes) -> pdfplumber.PDF:
    try:
        return pdfplumber.open(io.BytesIO(data))
    except Exception as exc:  # noqa: BLE001 - любой отказ разбора - один код
        raise PdfLayoutError("conversion_failed") from exc


def group_lines(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Склеивает слова в строки подписей: одна строка - один визуальный блок.

    Слова одного ряда (близкий `top`) идут слева направо; разрыв шире `LINE_GAP_FACTOR` высот
    слова начинает новую строку, поэтому две подписи одного ряда не сливаются.
    """
    rows: list[list[dict[str, Any]]] = []
    for word in sorted(words, key=lambda w: (round(w["top"]), w["x0"])):
        for row in rows:
            if abs(row[0]["top"] - word["top"]) <= LINE_TOP_TOLERANCE:
                row.append(word)
                break
        else:
            rows.append([word])
    lines: list[dict[str, Any]] = []
    for row in rows:
        row.sort(key=lambda w: w["x0"])
        current = [row[0]]
        for word in row[1:]:
            height = max(1.0, current[-1]["bottom"] - current[-1]["top"])
            if word["x0"] - current[-1]["x1"] > LINE_GAP_FACTOR * height:
                lines.append(_line(current))
                current = [word]
            else:
                current.append(word)
        lines.append(_line(current))
    lines.sort(key=lambda line: (line["top"], line["x0"]))
    return lines


def _line(words: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "text": " ".join(w["text"] for w in words)[:MAX_LINE_CHARS],
        "x0": _round(min(w["x0"] for w in words)),
        "top": _round(min(w["top"] for w in words)),
        "x1": _round(max(w["x1"] for w in words)),
        "bottom": _round(max(w["bottom"] for w in words)),
    }


def pdf_layout(data: bytes) -> dict[str, Any]:
    """Страницы: размер, строки текста с рамками, рамки картинок с размером в пикселях."""
    with _open(data) as pdf:
        total = len(pdf.pages)
        pages: list[dict[str, Any]] = []
        truncated = total > MAX_PAGES
        for index, page in enumerate(pdf.pages[:MAX_PAGES], start=1):
            words = page.extract_words(keep_blank_chars=False, use_text_flow=False)
            lines = group_lines(words)
            images = [
                {
                    "x0": _round(img["x0"]),
                    "top": _round(img["top"]),
                    "x1": _round(img["x1"]),
                    "bottom": _round(img["bottom"]),
                    "width_px": int(img.get("srcsize", (0, 0))[0] or 0),
                    "height_px": int(img.get("srcsize", (0, 0))[1] or 0),
                }
                for img in page.images
            ]
            if len(lines) > MAX_LINES_PER_PAGE or len(images) > MAX_IMAGES_PER_PAGE:
                truncated = True
            pages.append(
                {
                    "number": index,
                    "width": _round(page.width),
                    "height": _round(page.height),
                    "lines": lines[:MAX_LINES_PER_PAGE],
                    "images": images[:MAX_IMAGES_PER_PAGE],
                }
            )
    return {"page_count": total, "pages": pages, "truncated": truncated}


def _native_dpi(page: Any, box: tuple[float, float, float, float]) -> int:
    """Родное разрешение картинок под областью: больше него рендерить нет смысла."""
    best = 0.0
    x0, top, x1, bottom = box
    for img in page.images:
        width_px = float((img.get("srcsize") or (0, 0))[0] or 0)
        img_width = float(img["x1"]) - float(img["x0"])
        overlap = min(x1, float(img["x1"])) - max(x0, float(img["x0"]))
        overlap_v = min(bottom, float(img["bottom"])) - max(top, float(img["top"]))
        if width_px <= 0 or img_width <= 0 or overlap <= 0 or overlap_v <= 0:
            continue
        best = max(best, width_px / img_width * POINTS_PER_INCH)
    if best <= 0:
        return DEFAULT_DPI
    return int(min(MAX_DPI, max(MIN_DPI, round(best))))


def trim_light_margins(image: Any) -> Any:
    """Обрезает светлую подложку вокруг снимка; пустую или почти целиком светлую - не трогает."""
    gray = image.convert("L")
    mask = gray.point(lambda value: 255 if value < TRIM_LIGHT_LEVEL else 0)
    box = mask.getbbox()
    if box is None:
        return image
    left, top, right, bottom = box
    left = max(0, left - TRIM_MARGIN_PX)
    top = max(0, top - TRIM_MARGIN_PX)
    right = min(image.width, right + TRIM_MARGIN_PX)
    bottom = min(image.height, bottom + TRIM_MARGIN_PX)
    kept = (right - left) * (bottom - top)
    if kept < TRIM_MIN_KEEP_SHARE * image.width * image.height:
        return image
    return image.crop((left, top, right, bottom))


def pdf_crop(
    data: bytes, regions: list[Region], *, trim: bool = True, image_format: str = FORMAT_PNG
) -> list[Crop]:
    """Вырезает области страниц в PNG; сбой одной области не мешает остальным."""
    if len(regions) > MAX_REGIONS:
        raise PdfLayoutError("too_many_regions")
    if image_format not in MIME_BY_FORMAT:
        raise PdfLayoutError("bad_format")
    crops: list[Crop] = []
    total = 0
    with _open(data) as pdf:
        for region in regions:
            crop = _one(pdf, region, trim, image_format)
            total += len(crop.content)
            if total > MAX_CROP_BYTES_TOTAL:
                raise PdfLayoutError("crops_too_large")
            crops.append(crop)
    return crops


def _pixels(width_pt: float, height_pt: float, dpi: int) -> float:
    scale = dpi / POINTS_PER_INCH
    return width_pt * scale * height_pt * scale


def _one(pdf: pdfplumber.PDF, region: Region, trim: bool, image_format: str) -> Crop:
    if not 1 <= region.page <= len(pdf.pages):
        return Crop(region.region_id, "failed", reason="page_out_of_range")
    page = pdf.pages[region.page - 1]
    x0, x1 = max(0.0, region.x0), min(float(page.width), region.x1)
    top, bottom = max(0.0, region.top), min(float(page.height), region.bottom)
    if x1 - x0 < 8 or bottom - top < 8:
        return Crop(region.region_id, "failed", reason="region_too_small")
    box = (x0, top, x1, bottom)
    try:
        dpi = _native_dpi(page, box)
        # Пикселей по площади области: огромная страница не должна рендериться в гигантский растр.
        width_pt, height_pt = x1 - x0, bottom - top
        while dpi > MIN_DPI and _pixels(width_pt, height_pt, dpi) > MAX_CROP_PIXELS:
            dpi = max(MIN_DPI, int(dpi * 0.8))
        if _pixels(width_pt, height_pt, dpi) > MAX_CROP_PIXELS:
            return Crop(region.region_id, "failed", reason="region_too_large")
        rendered = page.crop(box).to_image(resolution=dpi).original.convert("RGB")
        if trim:
            rendered = trim_light_margins(rendered)
        buffer = io.BytesIO()
        # JPEG без альфы; подложка у страницы и так белая (RGB-рендер).
        if image_format == FORMAT_JPEG:
            rendered.save(buffer, format="JPEG", quality=JPEG_QUALITY)
        else:
            rendered.save(buffer, format="PNG")
    except Exception:  # noqa: BLE001 - одна область не должна ронять запрос
        logger.warning("вырезка области не удалась", exc_info=True)
        return Crop(region.region_id, "failed", reason="render_failed")
    return Crop(
        region.region_id,
        "ok",
        buffer.getvalue(),
        rendered.width,
        rendered.height,
        dpi,
        MIME_BY_FORMAT[image_format],
    )
