"""Тесты раскладки страниц PDF и вырезки областей (`pdf_layout`, задача .63).

Файлы собираются reportlab по раскладкам каталогов: сплошная картинка на страницу с подписями
поверх, сетка подписей под отдельными картинками, подпись над картинкой.
"""

from __future__ import annotations

import io

import pytest
from PIL import Image
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

from pragmatika_documents.pdf_layout import (
    PdfLayoutError,
    Region,
    group_lines,
    pdf_crop,
    pdf_layout,
    trim_light_margins,
)

PAGE_W, PAGE_H = 842.0, 595.0
FONT = "DejaVu"
FONT_FILE = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"


def _font() -> str:
    try:
        pdfmetrics.getFont(FONT)
    except KeyError:
        pdfmetrics.registerFont(TTFont(FONT, FONT_FILE))
    return FONT


def _photo(color: tuple[int, int, int], size: tuple[int, int] = (600, 400)) -> ImageReader:
    """Снимок: цветной прямоугольник на светлой подложке."""
    image = Image.new("RGB", size, (250, 250, 250))
    inner = Image.new("RGB", (size[0] * 6 // 10, size[1] * 6 // 10), color)
    image.paste(inner, (size[0] * 2 // 10, size[1] * 2 // 10))
    return ImageReader(image)


def _pdf(draw) -> bytes:
    buf = io.BytesIO()
    pdf = canvas.Canvas(buf, pagesize=(PAGE_W, PAGE_H))
    pdf.setFont(_font(), 10)
    draw(pdf)
    pdf.showPage()
    pdf.save()
    return buf.getvalue()


def single_image_with_captions() -> bytes:
    """Одна сплошная картинка на страницу, три подписи в ряду (две строки: заголовок и название)."""

    def draw(pdf: canvas.Canvas) -> None:
        pdf.drawImage(_photo((200, 40, 40), (1500, 850)), 40, 60, 760, 430)
        for index, name in enumerate(["АЛЬФА", "БЕТА", "ГАММА"]):
            x = 100 + index * 250
            pdf.drawString(x, 300, "Подарочный набор")
            pdf.drawString(x - 8, 286, f"«{name}» 500 г")

    return _pdf(draw)


def grid_with_images() -> bytes:
    """Три отдельные картинки, подпись под каждой."""

    def draw(pdf: canvas.Canvas) -> None:
        for index, name in enumerate(["ОДИН", "ДВА", "ТРИ"]):
            x = 60 + index * 250
            pdf.drawImage(_photo((40 + index * 60, 120, 200)), x, 250, 200, 200)
            pdf.drawString(x + 20, 230, f"«{name}» 100 г")

    return _pdf(draw)


def test_layout_single_image_page() -> None:
    result = pdf_layout(single_image_with_captions())
    assert result["page_count"] == 1
    assert result["truncated"] is False
    page = result["pages"][0]
    assert page["width"] == PAGE_W and page["height"] == PAGE_H
    assert len(page["images"]) == 1
    assert page["images"][0]["width_px"] == 1500 and page["images"][0]["height_px"] == 850
    texts = [line["text"] for line in page["lines"]]
    # Три подписи одного ряда не сливаются в одну строку.
    assert texts.count("Подарочный набор") == 3
    assert "«АЛЬФА» 500 г" in texts and "«ГАММА» 500 г" in texts


def test_layout_lines_sorted_top_to_bottom_with_boxes() -> None:
    page = pdf_layout(single_image_with_captions())["pages"][0]
    tops = [line["top"] for line in page["lines"]]
    assert tops == sorted(tops)
    for line in page["lines"]:
        assert line["x1"] > line["x0"] and line["bottom"] > line["top"]


def test_group_lines_splits_wide_gap_and_keeps_words_together() -> None:
    def word(text: str, x0: float, x1: float) -> dict:
        return {"text": text, "x0": x0, "x1": x1, "top": 100.0, "bottom": 110.0}

    lines = group_lines(
        [word("Набор", 10, 40), word("«А»", 43, 60), word("Набор", 200, 230), word("«Б»", 233, 250)]
    )
    assert [line["text"] for line in lines] == ["Набор «А»", "Набор «Б»"]


def test_crop_native_resolution_and_trim() -> None:
    data = grid_with_images()
    page = pdf_layout(data)["pages"][0]
    first = page["images"][0]
    regions = [Region("a", 1, first["x0"], first["top"], first["x1"], first["bottom"])]
    crop = pdf_crop(data, regions)[0]
    assert crop.status == "ok"
    # Картинка 600 px на 200 пунктов = 216 dpi; выше родного разрешения не рендерим.
    assert crop.dpi == 216
    image = Image.open(io.BytesIO(crop.content))
    assert image.format == "PNG"
    # Светлая подложка обрезана: остался цветной снимок (60% стороны) с полем.
    assert image.width < 0.7 * 200 / 72 * 216
    untrimmed = pdf_crop(data, regions, trim=False)[0]
    assert untrimmed.width > crop.width


def test_crop_failures_do_not_break_other_regions() -> None:
    data = grid_with_images()
    regions = [
        Region("ok", 1, 60, 140, 260, 340),
        Region("page", 5, 0, 0, 100, 100),
        Region("tiny", 1, 10, 10, 12, 12),
    ]
    crops = {crop.region_id: crop for crop in pdf_crop(data, regions)}
    assert crops["ok"].status == "ok"
    assert crops["page"].reason == "page_out_of_range"
    assert crops["tiny"].reason == "region_too_small"


def test_trim_keeps_empty_and_light_images() -> None:
    white = Image.new("RGB", (50, 50), (255, 255, 255))
    assert trim_light_margins(white).size == (50, 50)


def test_not_pdf_and_too_many_regions() -> None:
    with pytest.raises(PdfLayoutError):
        pdf_layout("это не PDF".encode())
    with pytest.raises(PdfLayoutError):
        pdf_crop(grid_with_images(), [Region(str(i), 1, 0, 0, 50, 50) for i in range(401)])


def test_group_lines_splits_captions_with_narrow_gap() -> None:
    """Подписи ряда на расстоянии 12-30 пунктов при кегле 11 не сливаются (с. 14, 25 шоколада)."""

    def word(text: str, x0: float, x1: float) -> dict:
        return {"text": text, "x0": x0, "x1": x1, "top": 505.0, "bottom": 516.0}

    lines = group_lines(
        [
            word("«МАНГО,", 308, 350),
            word("ФУНДУК,", 353, 395),
            word("«МАЛИНА,", 408, 455),
            word("КЛУБНИКА,", 458, 510),
        ]
    )
    assert [line["text"] for line in lines] == ["«МАНГО, ФУНДУК,", "«МАЛИНА, КЛУБНИКА,"]


def test_crop_jpeg_format() -> None:
    data = grid_with_images()
    crop = pdf_crop(data, [Region("a", 1, 60, 140, 260, 340)], image_format="jpeg")[0]
    assert crop.status == "ok" and crop.mime_type == "image/jpeg"
    assert crop.content[:3] == b"\xff\xd8\xff"
    with pytest.raises(PdfLayoutError):
        pdf_crop(data, [], image_format="gif")


def _huge_page_pdf(side: float) -> bytes:
    buf = io.BytesIO()
    pdf = canvas.Canvas(buf, pagesize=(side, side))
    pdf.setFont(_font(), 10)
    pdf.drawString(100, 100, "большая страница")
    pdf.showPage()
    pdf.save()
    return buf.getvalue()


def test_crop_huge_region_lowers_dpi_or_refuses_before_render() -> None:
    from pragmatika_documents.pdf_layout import MAX_CROP_PIXELS

    # Страница 8000 пт: при 144 dpi область 16000 px по стороне (256 млн) - dpi падает.
    data = _huge_page_pdf(8000)
    crop = pdf_crop(data, [Region("a", 1, 0, 0, 3000, 3000)])[0]
    assert crop.status == "ok"
    assert crop.width * crop.height <= MAX_CROP_PIXELS * 1.05
    # Вся страница даже при 72 dpi (8000x8000 = 64 млн) больше предела: отказ без рендера.
    refused = pdf_crop(data, [Region("b", 1, 0, 0, 8000, 8000)])[0]
    assert refused.status == "failed" and refused.reason == "region_too_large"
