"""Поля формы Excel: поиск по структуре и запись без пересборки книги.

Что считается полем: метки `{{...}}`, `{...}` и «[ЗАПОЛНИТЬ: ...]» и подчёркивания в тексте
ячейки; пустая ячейка справа от подписи (подпись с двоеточием, ячейка с рамкой, заливкой или
объединённая); пустая ячейка с рамкой под шапкой таблицы. Формулы, скрытые листы, строки и
столбцы, защищённые ячейки и текст с разным оформлением внутри ячейки не трогаются.

openpyxl только читает книгу. Пишет платформенный `write_cells` на уровне XML: формулы не
создаются никогда, ячейка с формулой не перезаписывается, остальные части архива остаются
прежними. Значение, похожее на формулу, отклоняется совсем: текст «=...» станет формулой, если
человек откроет ячейку на правку. После записи код сверяет все ячейки с исходными. У формул
убираются сохранённые результаты, и книге ставится пересчёт при открытии: просмотрщик, который
формулы не считает, показал бы итоги прежней сделки, а пустая ячейка никого не обманет.
"""

from __future__ import annotations

import io
import logging
import re
import zipfile
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from typing import Any

import openpyxl
from lxml import etree
from openpyxl.cell.rich_text import CellRichText

from documents.limits import Deadline, DocumentLimits, check_archive
from documents.models import CorruptDocumentError
from documents.source import read_all
from documents.xlsx_cells import CellEdit, write_cells
from pragmatika_documents.docx_amend import ERR_VERIFICATION, PLACEHOLDER_RUN, AmendError
from pragmatika_documents.form_model import (
    FORMAT_XLSX,
    KIND_BLANK,
    KIND_CELL,
    KIND_PLACEHOLDER,
    MAX_CURRENT_CHARS,
    MAX_FIELDS,
    MAX_LABEL_CHARS,
    MAX_OCCUPIED,
    PLACEHOLDER_TOKEN,
    REASON_FORMULA_LIKE,
    REASON_NOT_WRITTEN,
    SKIP_PROTECTED,
    SKIP_RICH_TEXT,
    SKIP_UNLABELLED,
    Accepted,
    FieldValue,
    FillReport,
    FillResult,
    FormField,
    FormScan,
    accept,
    clean_label,
    finish,
    has_letters,
    squeeze,
)
from pragmatika_documents.package_safety import assert_safe_package

logger = logging.getLogger(__name__)

SHEET_VISIBLE = "visible"
DATA_TYPE_FORMULA = "f"
TEXT_FORMAT = "@"
WORKBOOK_PART = "xl/workbook.xml"
SHEET_PREFIX = "xl/worksheets/"
XML_SUFFIX = ".xml"
FORMULA_MARK = b"<f"
CALC_TAG = "calcPr"
# Что по схеме книги идёт перед calcPr: после последнего из этих узлов он и вставляется.
BEFORE_CALC = frozenset(
    {
        "fileVersion", "fileSharing", "workbookPr", "workbookProtection", "bookViews", "sheets",
        "functionGroups", "externalReferences", "definedNames",
    }
)
GRID_MIN_COLUMNS = 3
# Форма умещается в этих пределах листа. Дальше лежат данные или случайное оформление, а
# openpyxl создаёт объект на каждую просмотренную ячейку, даже пустую.
MAX_SCAN_ROWS = 2000
MAX_SCAN_COLUMNS = 100
# Сколько строк под шапкой таблицы считаются местами для заполнения.
MAX_GRID_ROWS = 50
# Формула в Excel начинается с одного из этих знаков.
FORMULA_STARTS = ("=", "@", "+", "-")
# Телефон, число или отрицательная сумма начинаются с «+» и «-», но формулой не являются.
SIGNED_NUMBER = re.compile(r"[+-]\s?[\d\s().,-]+")
# Число пишется числом, чтобы формулы формы его увидели. Длинные ряды цифр и числа с ведущим
# нулём - это реквизиты (ИНН, БИК, счёт): как число они потеряли бы знаки.
NUMBER_VALUE = re.compile(
    r"-?(?:0|[1-9]\d{0,7}|[1-9]\d{0,2}(?:[   ]\d{3}){1,2})(?:[.,]\d{1,6})?"
)
SPACES = re.compile(r"[   ]")


@dataclass(frozen=True)
class _Place:
    """Ячейка и место в её тексте (`start` < 0 - значение занимает ячейку целиком)."""

    sheet: str
    row: int
    column: int
    start: int = -1
    end: int = -1


def _open_book(data: bytes) -> Any:
    try:
        return openpyxl.load_workbook(io.BytesIO(data), rich_text=True)
    except Exception as exc:  # noqa: BLE001 - любая ошибка openpyxl: файл не читается
        raise CorruptDocumentError("xlsx не читается") from exc


def _is_formula(cell: Any) -> bool:
    return bool(cell.data_type == DATA_TYPE_FORMULA)


def _plain_text(cell: Any) -> str:
    """Видимое значение ячейки строкой; пусто у пустой ячейки и формулы."""
    if cell.value is None or _is_formula(cell):
        return ""
    return squeeze(str(cell.value))


def _is_framed(cell: Any) -> bool:
    """У ячейки есть рамка или заливка: место под значение видно человеку."""
    border = cell.border
    sides = (border.left, border.right, border.top, border.bottom)
    if any(side is not None and side.style for side in sides):
        return True
    return bool(cell.fill is not None and cell.fill.fill_type)


class _SheetScan:
    """Один лист: объединения, скрытые строки и столбцы, защита."""

    def __init__(self, sheet: Any) -> None:
        self.sheet = sheet
        self.title = str(sheet.title)
        self.last_row = min(int(sheet.max_row), MAX_SCAN_ROWS)
        self.last_column = min(int(sheet.max_column), MAX_SCAN_COLUMNS)
        self.cut = sheet.max_row > MAX_SCAN_ROWS or sheet.max_column > MAX_SCAN_COLUMNS
        self.areas: dict[tuple[int, int], Any] = {}
        self.covered: set[tuple[int, int]] = set()
        for area in sheet.merged_cells.ranges:
            anchor = (area.min_row, area.min_col)
            self.areas[anchor] = area
            # Объединение может тянуться за пределы данных: перебираются только занятые строки.
            for row in range(area.min_row, min(area.max_row, self.last_row) + 1):
                for column in range(area.min_col, min(area.max_col, self.last_column + 1) + 1):
                    if (row, column) != anchor:
                        self.covered.add((row, column))

    def cell(self, row: int, column: int) -> Any:
        return self.sheet.cell(row=row, column=column)

    def next_column(self, row: int, column: int) -> int:
        """Столбец справа от ячейки с учётом её объединения."""
        area = self.areas.get((row, column))
        return column + 1 if area is None else int(area.max_col) + 1

    def is_hidden(self, row: int, column: int) -> bool:
        letter = openpyxl.utils.get_column_letter(column)
        rows, columns = self.sheet.row_dimensions, self.sheet.column_dimensions
        return bool(
            (row in rows and rows[row].hidden) or (letter in columns and columns[letter].hidden)
        )

    def is_protected(self, cell: Any) -> bool:
        return bool(self.sheet.protection.sheet and cell.protection.locked)


class _Scanner:
    """Обходит видимые листы по порядку и нумерует поля."""

    def __init__(self, book: Any, deadline: Deadline) -> None:
        self.scan = FormScan(FORMAT_XLSX)
        self.places: dict[str, _Place] = {}
        self._deadline = deadline
        self._count = 0
        self._seen: set[tuple[str, int, int]] = set()
        for sheet in book.worksheets:
            if sheet.sheet_state == SHEET_VISIBLE:
                view = _SheetScan(sheet)
                self.scan.truncated = self.scan.truncated or view.cut
                self._tokens(view)
                self._grids(view)
                self._pairs(view)

    def _add(self, view: _SheetScan, place: _Place, label: str, kind: str, current: str) -> None:
        name = clean_label(label)
        cell = view.cell(place.row, place.column)
        if view.is_hidden(place.row, place.column):
            return
        if not has_letters(name):
            if not current:
                self.scan.skip(SKIP_UNLABELLED)
            return
        if view.is_protected(cell):
            self.scan.skip(SKIP_PROTECTED)
            return
        store, limit = (
            (self.scan.occupied, MAX_OCCUPIED) if current else (self.scan.fields, MAX_FIELDS)
        )
        if len(store) >= limit:
            self.scan.truncated = True
            return
        self._count += 1
        field_id = f"f{self._count}"
        store.append(FormField(field_id, name, kind, current))
        self.places[field_id] = place

    def _texts(self, view: _SheetScan) -> Iterator[tuple[int, int, Any]]:
        """Ячейки с текстом, не формулы."""
        for row in view.sheet.iter_rows(max_row=view.last_row, max_col=view.last_column):
            self._deadline.check()
            for cell in row:
                if isinstance(cell.value, (str, CellRichText)) and not _is_formula(cell):
                    yield cell.row, cell.column, cell

    def _tokens(self, view: _SheetScan) -> None:
        for row, column, cell in self._texts(view):
            text = str(cell.value)
            found: list[tuple[int, int, str, str]] = []
            for match in PLACEHOLDER_TOKEN.finditer(text):
                name = next(value for value in match.groups() if value is not None)
                found.append((*match.span(), KIND_PLACEHOLDER, name.replace("_", " ")))
            for match in PLACEHOLDER_RUN.finditer(text):
                if all(match.end() <= low or match.start() >= high for low, high, _, _ in found):
                    found.append((*match.span(), KIND_BLANK, ""))
            if not found:
                continue
            self._seen.add((view.title, row, column))
            if isinstance(cell.value, CellRichText):
                # Запись строкой сбила бы оформление части текста.
                self.scan.skip(SKIP_RICH_TEXT)
                continue
            position = 0
            for start, end, kind, name in sorted(found):
                before = text[position:start]
                position = end
                left = self._left_text(view, row, column)
                label = name or (before if has_letters(before) else left)
                self._add(view, _Place(view.title, row, column, start, end), label, kind, "")

    @staticmethod
    def _left_text(view: _SheetScan, row: int, column: int) -> str:
        for position in range(column - 1, 0, -1):
            if (row, position) not in view.covered:
                return _plain_text(view.cell(row, position))
        return ""

    def _is_target(self, view: _SheetScan, row: int, column: int) -> bool:
        cell = view.cell(row, column)
        return (
            (view.title, row, column) not in self._seen
            and (row, column) not in view.covered
            and not _is_formula(cell)
            and not isinstance(cell.value, CellRichText)
        )

    def _grids(self, view: _SheetScan) -> None:
        """Таблицы данных: шапка из нескольких слов подряд и строки с рамками под ней."""
        row = 1
        while row < view.last_row:
            self._deadline.check()
            titles = self._header_at(view, row)
            if not titles:
                row += 1
                continue
            row = self._grid_rows(view, row, titles)

    def _header_at(self, view: _SheetScan, row: int) -> dict[int, str]:
        best: dict[int, str] = {}
        current: dict[int, str] = {}
        for column in range(1, view.last_column + 2):
            cell = view.cell(row, column) if column <= view.last_column else None
            text = "" if cell is None else _plain_text(cell)
            if (
                cell is not None
                and isinstance(cell.value, str)
                and text
                and not text.endswith(":")
                and len(text) <= MAX_LABEL_CHARS
                and (row, column) not in view.areas
                and (view.title, row, column) not in self._seen
                and _is_framed(cell)
            ):
                current[column] = text
                continue
            best = max(best, current, key=len)
            current = {}
        named = [text for text in best.values() if has_letters(text)]
        enough = len(best) >= GRID_MIN_COLUMNS and len(named) >= len(best) - 1
        below = enough and all(_is_framed(view.cell(row + 1, column)) for column in best)
        return best if below else {}

    def _grid_rows(self, view: _SheetScan, header: int, titles: dict[int, str]) -> int:
        """Поля под шапкой; возвращает строку, с которой продолжается поиск."""
        row = header + 1
        for column in titles:
            self._seen.add((view.title, header, column))
        while row <= view.last_row and row - header <= MAX_GRID_ROWS:
            if not all(_is_framed(view.cell(row, column)) for column in titles):
                break
            texts = {column: _plain_text(view.cell(row, column)) for column in titles}
            own = next((text for text in texts.values() if has_letters(text)), "")
            for column, title in titles.items():
                if not self._is_target(view, row, column):
                    continue
                self._seen.add((view.title, row, column))
                if len(texts[column]) > MAX_CURRENT_CHARS:
                    continue
                named = own and own != texts[column]
                label = f"{title}: {own}" if named else f"{title}, строка {row}"
                place = _Place(view.title, row, column)
                self._add(view, place, label, KIND_CELL, texts[column])
            row += 1
        return row

    def _pairs(self, view: _SheetScan) -> None:
        """Подпись и ячейка справа от неё."""
        for row, column, cell in list(self._texts(view)):
            label = squeeze(str(cell.value))
            if (view.title, row, column) in self._seen:
                continue
            if not has_letters(label) or len(label) > MAX_LABEL_CHARS:
                continue
            target_column = view.next_column(row, column)
            if not self._is_target(view, row, target_column):
                continue
            target = view.cell(row, target_column)
            text = _plain_text(target)
            explicit = label.endswith(":")
            shaped = _is_framed(target) or (row, target_column) in view.areas
            if (text and not explicit) or not (explicit or shaped):
                continue
            if len(text) > MAX_CURRENT_CHARS:
                continue
            self._seen.add((view.title, row, target_column))
            place = _Place(view.title, row, target_column)
            self._add(view, place, label, KIND_CELL, text)


# ---------------------------------------------------------------- запись


def _looks_like_formula(value: str) -> bool:
    """Значение станет формулой, если человек откроет ячейку на правку."""
    return value.startswith(FORMULA_STARTS) and SIGNED_NUMBER.fullmatch(value) is None


def _typed(value: str, number_format: str) -> str | int | float:
    """Число - числом, остальное (в том числе реквизиты и текстовые ячейки) - строкой."""
    if number_format == TEXT_FORMAT or NUMBER_VALUE.fullmatch(value) is None:
        return value
    number = float(SPACES.sub("", value).replace(",", "."))
    return int(number) if number.is_integer() else number


def _snapshot(book: Any) -> dict[tuple[str, int, int], str]:
    """Значения и формулы всех ячеек книги, включая скрытые листы."""
    # Обход через iter_rows создал бы объекты для всех пустых ячеек до последней занятой.
    return {
        (str(sheet.title), cell.row, cell.column): f"{cell.data_type}:{_content(cell.value)}"
        for sheet in book.worksheets
        for cell in list(sheet._cells.values())  # noqa: SLF001
        if cell.value is not None
    }


def _content(value: Any) -> str:
    """Значение для сверки; у формулы массива openpyxl отдаёт объект, а не текст."""
    text = getattr(value, "text", None)
    return f"{getattr(value, 'ref', '')}:{text}" if isinstance(text, str) else str(value)


def _force_recalculation(content: bytes) -> bytes:
    """Убирает сохранённые результаты формул и ставит книге пересчёт при открытии."""
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(content)) as source, zipfile.ZipFile(out, "w") as target:
        for info in source.infolist():
            data = source.read(info.filename)
            if info.filename == WORKBOOK_PART:
                data = _with_recalculation(data)
            elif _is_sheet(info.filename) and FORMULA_MARK in data:
                data = _without_results(data)
            target.writestr(info, data, compress_type=info.compress_type)
    return out.getvalue()


def _is_sheet(name: str) -> bool:
    return name.startswith(SHEET_PREFIX) and name.endswith(XML_SUFFIX)


def _without_results(raw: bytes) -> bytes:
    """Лист, в котором у ячеек с формулами нет сохранённых значений."""
    parser = etree.XMLParser(resolve_entities=False, no_network=True)
    root = etree.fromstring(raw, parser)
    for cell in root.iter("{*}c"):
        if cell.find("{*}f") is None:
            continue
        for result in cell.findall("{*}v"):
            cell.remove(result)
        # Тип относится к сохранённому значению; без значения он только мешает чтению.
        cell.attrib.pop("t", None)
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)


def _with_recalculation(raw: bytes) -> bytes:
    parser = etree.XMLParser(resolve_entities=False, no_network=True)
    root = etree.fromstring(raw, parser)
    namespace = etree.QName(root).namespace
    tag = f"{{{namespace}}}{CALC_TAG}" if namespace else CALC_TAG
    node = root.find(tag)
    if node is None:
        position = 0
        for index, child in enumerate(root):
            if isinstance(child.tag, str) and etree.QName(child).localname in BEFORE_CALC:
                position = index + 1
        node = etree.Element(tag)
        root.insert(position, node)
    node.set("fullCalcOnLoad", "1")
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)


def _edits(
    book: Any, places: dict[str, _Place], accepted: list[Accepted]
) -> dict[tuple[str, int, int], str | int | float]:
    """Новое значение каждой ячейки; несколько мест одной ячейки собираются в одну строку."""
    whole: dict[tuple[str, int, int], str | int | float] = {}
    parts: dict[tuple[str, int, int], list[tuple[_Place, str]]] = {}
    for item in accepted:
        place = places[item.field.id]
        key = (place.sheet, place.row, place.column)
        if place.start < 0:
            cell = book[place.sheet].cell(row=place.row, column=place.column)
            whole[key] = _typed(item.value, cell.number_format)
        else:
            parts.setdefault(key, []).append((place, item.value))
    for key, pieces in parts.items():
        cell = book[key[0]].cell(row=key[1], column=key[2])
        text = str(cell.value)
        for place, value in sorted(pieces, key=lambda pair: pair[0].start, reverse=True):
            text = text[: place.start] + value + text[place.end :]
        # Метка занимала всю ячейку: число пишется числом, как в обычной пустой ячейке.
        only = len(pieces) == 1 and text == pieces[0][1]
        whole[key] = _typed(text, cell.number_format) if only else text
    return whole


def _load(data: bytes, limits: DocumentLimits) -> tuple[Any, _Scanner]:
    check_archive(data, limits, count_cells=True)
    assert_safe_package(data)
    book = _open_book(data)
    return book, _Scanner(book, Deadline(limits.max_ooxml_seconds))


def scan_xlsx(data: bytes, limits: DocumentLimits) -> FormScan:
    """Находит поля формы в xlsx.

    Raises:
        AmendError: Макросы или внешние связи.
        CorruptDocumentError / DocumentTooLargeError: Файл не читается / слишком большой.
    """
    return _load(data, limits)[1].scan


def fill_xlsx(data: bytes, values: Iterable[FieldValue], limits: DocumentLimits) -> FillResult:
    """Записывает значения в поля копии xlsx.

    Args:
        data: Исходная книга (не изменяется).
        values: Значения по номерам найденных полей.
        limits: Лимиты разбора.

    Raises:
        AmendError: Как у `scan_xlsx`, а также `verification_failed`.
        CorruptDocumentError / DocumentTooLargeError: Файл не читается / слишком большой.
    """
    book, scanner = _load(data, limits)
    report = FillReport()
    accepted: list[Accepted] = []
    for item in accept(scanner.scan, values, report):
        place = scanner.places[item.field.id]
        # Внутри текста ячейки значение формулу не начнёт, если оно стоит не первым.
        if place.start <= 0 and _looks_like_formula(item.value):
            report.skipped.append(
                {"id": item.field.id, "label": item.field.label, "reason": REASON_FORMULA_LIKE}
            )
        else:
            accepted.append(item)
    if not accepted:
        finish(scanner.scan, report)
        return FillResult(None, report)
    before = _snapshot(book)
    planned = _edits(book, scanner.places, accepted)
    edits = [CellEdit(sheet, (row, column), v) for (sheet, row, column), v in planned.items()]
    result = write_cells(data, edits, limits)
    refused = {
        (skip.edit.sheet, *skip.edit.ref)
        for skip in result.skipped
        if isinstance(skip.edit.ref, tuple)
    }
    for item in accepted:
        place = scanner.places[item.field.id]
        entry = {"id": item.field.id, "label": item.field.label}
        if (place.sheet, place.row, place.column) in refused:
            report.skipped.append({**entry, "reason": REASON_NOT_WRITTEN})
        else:
            report.filled.append(entry)
    finish(scanner.scan, report)
    if not report.filled:
        return FillResult(None, report)
    content = read_all(result.content)
    if any(value.startswith(f"{DATA_TYPE_FORMULA}:") for value in before.values()):
        content = _force_recalculation(content)
    _verify(before, _snapshot(_open_book(content)), planned, refused)
    logger.info(
        "форма xlsx: заполнено %d, пропущено %d, осталось %d",
        len(report.filled),
        len(report.skipped),
        len(report.remaining),
    )
    return FillResult(content, report)


def _verify(
    before: dict[tuple[str, int, int], str],
    after: dict[tuple[str, int, int], str],
    planned: dict[tuple[str, int, int], str | int | float],
    refused: set[tuple[Any, ...]],
) -> None:
    """Изменились только записанные ячейки, и формул среди них нет.

    Raises:
        AmendError: `verification_failed`.
    """
    written = {key for key in planned if key not in refused}
    for key in written:
        if after.get(key, "").startswith(f"{DATA_TYPE_FORMULA}:"):
            raise AmendError(ERR_VERIFICATION, "значение записалось формулой")
        if after.get(key, "").partition(":")[2] != str(planned[key]):
            raise AmendError(ERR_VERIFICATION, "значение записалось не полностью")
    for key in before.keys() | after.keys():
        if key not in written and before.get(key) != after.get(key):
            raise AmendError(ERR_VERIFICATION, "изменилась ячейка вне заполненных полей")


__all__ = ["fill_xlsx", "scan_xlsx"]
