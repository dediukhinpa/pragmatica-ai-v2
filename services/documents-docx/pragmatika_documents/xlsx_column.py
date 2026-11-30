"""Новая колонка с пересчитанной ценой в xlsx: «добавь РРЦ = цена × 1,7 на каждом листе».

openpyxl только читает книгу. Значения пишет платформенный `write_cells` на уровне XML, поэтому
картинки, формулы и оформление исходных ячеек не меняются. Колонка добавляется справа от всех
данных листа: ничего не сдвигается, ссылки формул остаются верными. Оформление новых ячеек
копируется с ячеек цены той же строки (`_apply_styles`).
"""

from __future__ import annotations

import io
import re
import zipfile
from dataclasses import asdict, dataclass, field
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

import openpyxl
from openpyxl.utils import get_column_letter

from documents.limits import DocumentLimits, check_archive
from documents.models import CorruptDocumentError
from documents.source import read_all
from documents.xlsx_cells import CellEdit, write_cells

STATUS_ADDED = "added"
STATUS_NO_PRICES = "no_prices"
STATUS_AMBIGUOUS = "several_price_columns"
STATUS_EXISTS = "column_exists"

# Заголовок цены начинается с этого слова: «Драже ... Цена за 1 кг» - название, а не заголовок.
_PRICE_HEADER_RE = re.compile(r"^\s*цена(?![а-яё])", re.IGNORECASE)
_NO_VAT_RE = re.compile(r"без\s+ндс", re.IGNORECASE)
_VAT_RE = re.compile(r"ндс", re.IGNORECASE)
_TOTAL_RE = re.compile(r"^\s*(?:итог|всего)", re.IGNORECASE)
_CENT = Decimal("0.01")
_SHEET_VISIBLE = "visible"


@dataclass
class SheetOutcome:
    """Итог по листу: сколько цен записано и где НДС в исходной цене не подтверждён.

    Attributes:
        sheet: Имя листа.
        status: Код итога (`STATUS_*`).
        column: Буква новой колонки, если она добавлена.
        written: Сколько цен записано.
        without_vat_rows: Строки под заголовком цены «без НДС».
        vat_unknown_rows: Строки под заголовком цены без слова «НДС».
    """

    sheet: str
    status: str
    column: str = ""
    written: int = 0
    without_vat_rows: list[int] = field(default_factory=list)
    vat_unknown_rows: list[int] = field(default_factory=list)


@dataclass(frozen=True)
class ColumnResult:
    """Файл с новой колонкой и итоги по листам."""

    content: bytes
    sheets: list[SheetOutcome]

    def sheets_as_dicts(self) -> list[dict[str, Any]]:
        """Итоги по листам для JSON-ответа."""
        return [asdict(item) for item in self.sheets]


@dataclass(frozen=True)
class _NewCell:
    """Новая ячейка и ячейка цены, с которой копируется оформление."""

    sheet: str
    ref: str
    value: float | int | str
    style_from: str


def _is_price(value: object) -> bool:
    """Число больше нуля (логическое значение - не цена)."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0


def _multiply(price: float, factor: Decimal) -> float | int:
    """Цена × коэффициент с округлением до копейки (половина - вверх)."""
    result = (Decimal(str(price)) * factor).quantize(_CENT, ROUND_HALF_UP)
    return int(result) if result == result.to_integral_value() else float(result)


def _last_used_column(sheet: Any) -> int:
    """Последний занятый столбец: значения, объединения и картинки."""
    last = 1
    for row in sheet.iter_rows():
        for cell in row:
            if cell.value is not None:
                last = max(last, cell.column)
    for merged in sheet.merged_cells.ranges:
        last = max(last, merged.max_col)
    for image in getattr(sheet, "_images", []):
        end = getattr(image.anchor, "to", None) or getattr(image.anchor, "_from", None)
        if end is not None:
            last = max(last, end.col + 1)
    return last


def _plan_sheet(
    sheet: Any, title: str, factor: Decimal
) -> tuple[SheetOutcome, list[_NewCell]]:
    """Найти заголовки и цены листа и собрать новые ячейки."""
    outcome = SheetOutcome(sheet=sheet.title, status=STATUS_NO_PRICES)
    column = get_column_letter(_last_used_column(sheet) + 1)
    cells: list[_NewCell] = []
    header: Any = None
    pending_header: _NewCell | None = None
    for row in sheet.iter_rows():
        texts = [cell for cell in row if isinstance(cell.value, str)]
        if any(cell.value.strip().lower() == title.strip().lower() for cell in texts):
            return SheetOutcome(sheet=sheet.title, status=STATUS_EXISTS), []
        headers = [cell for cell in texts if _PRICE_HEADER_RE.match(cell.value)]
        if len(headers) > 1:
            # Какую из цен умножать, решает сотрудник, а не код.
            return SheetOutcome(sheet=sheet.title, status=STATUS_AMBIGUOUS), []
        if headers:
            header = headers[0]
            pending_header = _NewCell(
                sheet.title, f"{column}{header.row}", title, header.coordinate
            )
            continue
        if header is None or any(_TOTAL_RE.match(cell.value) for cell in texts):
            continue
        price = sheet.cell(row=row[0].row, column=header.column)
        if not texts or not _is_price(price.value):
            continue
        if pending_header is not None:
            cells.append(pending_header)
            pending_header = None
        value = _multiply(price.value, factor)
        cells.append(_NewCell(sheet.title, f"{column}{price.row}", value, price.coordinate))
        outcome.written += 1
        if _NO_VAT_RE.search(header.value):
            outcome.without_vat_rows.append(price.row)
        elif not _VAT_RE.search(header.value):
            outcome.vat_unknown_rows.append(price.row)
    if cells:
        outcome.status = STATUS_ADDED
        outcome.column = column
    return outcome, cells


def _sheet_parts(content: bytes) -> dict[str, str]:
    """Имя листа -> путь его части в архиве."""
    book = openpyxl.load_workbook(io.BytesIO(content), read_only=True)
    try:
        return {sheet.title: sheet._worksheet_path for sheet in book.worksheets}
    finally:
        book.close()


def _style_of(xml: str, ref: str) -> str | None:
    """Номер стиля ячейки из XML листа."""
    tag = re.search(rf'<(?:\w+:)?c\b(?=[^>]*\br="{ref}")[^>]*>', xml)
    found = re.search(r'\ss="(\d+)"', tag.group(0)) if tag else None
    return found.group(1) if found else None


def _with_style(xml: str, cell: _NewCell) -> str:
    """Поставить новой ячейке стиль ячейки цены."""
    style = _style_of(xml, cell.style_from)
    if style is None:
        return xml

    def replace(match: re.Match[str]) -> str:
        tag = re.sub(r'\ss="\d+"', "", match.group(0))
        return re.sub(r'(\sr="[A-Z]+\d+")', rf'\1 s="{style}"', tag, count=1)

    return re.sub(rf'<(?:\w+:)?c\b(?=[^>]*\br="{cell.ref}")[^>]*>', replace, xml, count=1)


def _apply_styles(content: bytes, cells: list[_NewCell]) -> bytes:
    """Скопировать оформление цены в новую колонку; остальные части архива не меняются."""
    parts = _sheet_parts(content)
    by_part: dict[str, list[_NewCell]] = {}
    for cell in cells:
        by_part.setdefault(parts[cell.sheet].lstrip("/"), []).append(cell)
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(content)) as source, zipfile.ZipFile(out, "w") as target:
        for info in source.infolist():
            data = source.read(info.filename)
            if info.filename in by_part:
                xml = data.decode("utf-8")
                for cell in by_part[info.filename]:
                    xml = _with_style(xml, cell)
                data = xml.encode("utf-8")
            target.writestr(info, data, compress_type=info.compress_type)
    return out.getvalue()


def add_price_column(
    content: bytes, title: str, factor: float, limits: DocumentLimits
) -> ColumnResult:
    """Добавить на видимые листы колонку `title` = цена × `factor`.

    Args:
        content: Байты xlsx.
        title: Заголовок новой колонки.
        factor: Коэффициент.
        limits: Пределы сервиса документов.

    Returns:
        Новый файл и итоги по листам; без найденных цен файл не меняется.

    Raises:
        CorruptDocumentError: Книга не читается.
        DocumentTooLargeError: Книга больше пределов сервиса.
    """
    check_archive(io.BytesIO(content), limits)
    try:
        book = openpyxl.load_workbook(io.BytesIO(content), data_only=True)
    except Exception as exc:  # noqa: BLE001 - любая ошибка openpyxl: файл не читается
        raise CorruptDocumentError("xlsx не читается") from exc
    outcomes: list[SheetOutcome] = []
    cells: list[_NewCell] = []
    multiplier = Decimal(str(factor))
    for sheet in book.worksheets:
        if sheet.sheet_state != _SHEET_VISIBLE:
            continue
        outcome, planned = _plan_sheet(sheet, title, multiplier)
        outcomes.append(outcome)
        cells.extend(planned)
    if not cells:
        return ColumnResult(content, outcomes)
    edits = [CellEdit(cell.sheet, cell.ref, cell.value) for cell in cells]
    result = write_cells(content, edits, limits)
    if result.skipped:
        # Частично заполненная колонка хуже отказа: цены без РРЦ легко не заметить.
        raise CorruptDocumentError("не все ячейки новой колонки записаны")
    return ColumnResult(_apply_styles(read_all(result.content), cells), outcomes)
