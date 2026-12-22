"""Старый .xls сотрудника -> .xlsx с фото и оформлением (LibreOffice Calc) и сверка результата.

Править .xls на месте нечем, а просить сотрудника пересохранить файл нельзя (просьба владельца
22.12). Перевод делает чужой движок, поэтому результат сверяется с исходным файлом независимым
чтением: xlrd и записи BIFF против openpyxl и частей пакета. Не совпали листы, значения ячеек,
число формул, видимых картинок или диаграмм - отказ, а не молчаливая потеря.
"""

from __future__ import annotations

import datetime
import io
import re
import struct
import zipfile
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any

import olefile
import openpyxl
import xlrd
from openpyxl.utils.cell import range_boundaries
from openpyxl.utils.datetime import to_excel

from documents import office_convert
from documents.convert_cache import convert_cached
from documents.format_sniff import KIND_OLE, actual_extension, sniff_kind
from documents.limits import REASON_CELLS, DocumentLimits, check_archive
from documents.models import DocumentTooLargeError
from documents.office_convert import (
    ERR_CONVERSION_FAILED,
    ERR_UNSUPPORTED,
    ConversionError,
    ConvertTarget,
    _cacheable_failure,
    _cached_failure,
    _check_convert_input,
    _convert,
)

XLS_EXTENSION = ".xls"
XLSX_TARGET = ConvertTarget("xlsx:Calc MS Excel 2007 XML", ".xlsx")
# Код отказа сверки: файл переведён, но не совпал с исходным.
ERR_MISMATCH = "conversion_mismatch"
# Макросы в xlsx не переносятся: сотруднику об этом говорят.
WARNING_MACROS = "macros_dropped"

# Картинку, вставленную ссылкой, LibreOffice скачивает при переводе даже с запретом ссылок из
# недоверенных документов (проверено на .xls: три запроса), а сервис стоит в одной сети с базой.
# Прокси профиля ведёт в никуда: любой http, https и ftp адрес из файла обрывается на месте.
_DEAD_PROXY_HOST = "127.0.0.1"
_DEAD_PROXY_PORT = 9
_MANUAL_PROXY = 2


def _inet_item(name: str, value: str | int) -> str:
    return (
        '<item oor:path="/org.openoffice.Inet/Settings">'
        f'<prop oor:name="{name}" oor:op="fuse"><value>{value}</value></prop></item>'
    )


def install_offline_profile() -> None:
    """Дописывает в профиль конвертации мёртвый прокси; повторный вызов ничего не меняет."""
    if "ooInetProxyType" in office_convert.PROFILE_CONFIG:
        return
    items = [_inet_item("ooInetProxyType", _MANUAL_PROXY), _inet_item("ooInetNoProxy", "")]
    for scheme in ("HTTP", "HTTPS", "FTP"):
        items.append(_inet_item(f"ooInet{scheme}ProxyName", _DEAD_PROXY_HOST))
        items.append(_inet_item(f"ooInet{scheme}ProxyPort", _DEAD_PROXY_PORT))
    closing = "</oor:items>"
    head, found, tail = office_convert.PROFILE_CONFIG.rpartition(closing)
    if not found:
        raise RuntimeError("профиль конвертации платформы изменился: прокси не дописан")
    office_convert.PROFILE_CONFIG = "".join([head, *items, closing, tail])


install_offline_profile()

_TOLERANCE = 1e-9
_BOOK_STREAMS = ("Workbook", "Book")
_MACRO_STORAGE = "_VBA_PROJECT_CUR"
# Записи BIFF8.
_REC_BOF = 0x0809
_REC_EOF = 0x000A
_REC_CONTINUE = 0x003C
_REC_OBJ = 0x005D
_REC_DRAWING = 0x00EC
_REC_TXO = 0x01B6
_REC_FORMULA = (0x0006, 0x0406)
# Записи одной ячейки: пустая с оформлением, число, текст, ошибка, RK, строка, формула.
_REC_CELL = (0x0201, 0x0203, 0x0204, 0x0205, 0x027E, 0x00FD, 0x00D6, *_REC_FORMULA)
# Записи нескольких ячеек подряд: первый столбец в начале, последний в конце.
_REC_CELLS = (0x00BD, 0x00BE)
# Объединения и ссылки: openpyxl заводит объект на каждую ячейку их области.
_REC_MERGED = 0x00E5
_REC_LINK = 0x01B8
_AREA = struct.Struct("<4H")
# xlrd хранит строку до последнего занятого столбца; больше стольких мест не разворачиваем.
_MAX_ROW_SLOTS = 5_000_000
_OBJ_CHART = 5
_TXO_LENGTH_OFFSET = 10
# После TXO с текстом идут два продолжения: текст и его оформление.
_TXO_CONTINUES = 2
# Записи рисунка (Escher).
_ESCHER_CONTAINER = 0xF
_ESCHER_SHAPE = 0xF004
_ESCHER_OPTIONS = 0xF00B
_ESCHER_ANCHOR = 0xF010
_ESCHER_CHILD_ANCHOR = 0xF00F
_ESCHER_HEADER = 8
_PROP_PICTURE = 0x0104
_PROP_ID_MASK = 0x3FFF
_PROP_SIZE = 6
_CLIENT_ANCHOR = struct.Struct("<9H")
_XML_PICTURE_RE = re.compile(rb"<(?:\w+:)?pic[ >]")
_XML_FORMULA_RE = re.compile(rb"<f[ />]")
_XML_AREA_RE = re.compile(rb'<(?:mergeCell|hyperlink) [^>]*?ref="([A-Z]+\d+:[A-Z]+\d+)"')
_MAX_ESCHER_DEPTH = 16


@dataclass
class XlsFacts:
    """Что посчитано в исходном .xls: ячейки, формулы, видимые картинки, диаграммы, макросы."""

    formulas: int = 0
    pictures: int = 0
    charts: int = 0
    macros: bool = False
    cells: int = 0
    row_slots: int = 0


@dataclass
class XlsxResult:
    """Готовый xlsx и предупреждения для ответа."""

    content: bytes
    cells: int
    pictures: int
    formulas: int
    warnings: list[str] = field(default_factory=list)


class ConversionMismatch(Exception):
    """Результат перевода не совпал с исходным файлом; `codes` - что именно."""

    def __init__(self, codes: list[str]) -> None:
        super().__init__(", ".join(codes))
        self.codes = codes


def _records(stream: bytes) -> Iterator[tuple[int, bytes]]:
    """Записи BIFF: код и данные."""
    position = 0
    while position + 4 <= len(stream):
        code, length = struct.unpack_from("<HH", stream, position)
        yield code, stream[position + 4 : position + 4 + length]
        position += 4 + length


def _visible_pictures(drawing: bytes) -> int:
    """Картинки рисунка листа; нулевого размера (на листе их не видно) не считаются."""
    count = 0
    # Явный стек вместо рекурсии: вложенность задаёт присланный файл.
    stack = [(0, len(drawing), 0)]
    while stack:
        position, end, depth = stack.pop()
        while position + _ESCHER_HEADER <= end:
            head, kind, length = struct.unpack_from("<HHI", drawing, position)
            position += _ESCHER_HEADER
            stop = min(end, position + length)
            if kind == _ESCHER_SHAPE:
                count += _is_visible_picture(drawing, position, stop)
            elif head & 0xF == _ESCHER_CONTAINER and depth < _MAX_ESCHER_DEPTH:
                stack.append((position, stop, depth + 1))
            position += length
    return count


def _is_visible_picture(drawing: bytes, position: int, end: int) -> bool:
    picture = False
    visible = True
    while position + _ESCHER_HEADER <= end:
        head, kind, length = struct.unpack_from("<HHI", drawing, position)
        position += _ESCHER_HEADER
        if kind == _ESCHER_OPTIONS:
            for index in range(head >> 4):
                offset = position + index * _PROP_SIZE
                if offset + _PROP_SIZE > end:
                    break
                prop, value = struct.unpack_from("<HI", drawing, offset)
                if prop & _PROP_ID_MASK == _PROP_PICTURE and value > 0:
                    picture = True
        elif kind == _ESCHER_ANCHOR and length >= _CLIENT_ANCHOR.size and position + length <= end:
            _, left, dx1, top, dy1, right, dx2, bottom, dy2 = _CLIENT_ANCHOR.unpack_from(
                drawing, position
            )
            visible = (left, dx1) != (right, dx2) and (top, dy1) != (bottom, dy2)
        position += length
    return picture and visible


def _area_cells(body: bytes, offset: int) -> int:
    """Сколько ячеек в области записи: строки и столбцы с первого по последний."""
    top, bottom, left, right = _AREA.unpack_from(body, offset)
    return max(0, bottom - top + 1) * max(0, right - left + 1)


def xls_facts(data: bytes) -> XlsFacts:
    """Считает в .xls то, что xlrd не отдаёт: формулы, картинки, диаграммы, макросы."""
    facts = XlsFacts()
    with olefile.OleFileIO(io.BytesIO(data)) as ole:
        name = next((item for item in _BOOK_STREAMS if ole.exists(item)), None)
        if name is None:
            raise ConversionError(ERR_UNSUPPORTED)
        stream = ole.openstream(name).read()
        facts.macros = ole.exists(_MACRO_STORAGE)
    drawings: list[bytearray] = []
    # Диаграмма вложена в лист своими BOF/EOF: после неё рисунок листа продолжается.
    opened: list[bytearray] = []
    # Сколько ближайших CONTINUE относятся не к рисунку; None - продолжать нечего.
    skip: int | None = None
    widths: dict[int, int] = {}
    for code, body in _records(stream):
        if code in _REC_CELL or code in _REC_CELLS:
            row, first = struct.unpack_from("<HH", body)
            last = struct.unpack_from("<H", body, len(body) - 2)[0] if code in _REC_CELLS else first
            facts.cells += max(1, last - first + 1)
            widths[row] = max(widths.get(row, 0), last + 1)
        elif code == _REC_MERGED:
            total = struct.unpack_from("<H", body)[0]
            facts.cells += sum(_area_cells(body, 2 + i * _AREA.size) for i in range(total))
        elif code == _REC_LINK:
            facts.cells += _area_cells(body, 0)
        if code == _REC_BOF:
            facts.row_slots += sum(widths.values())
            widths = {}
            opened.append(bytearray())
            drawings.append(opened[-1])
            skip = None
        elif code == _REC_EOF and opened:
            opened.pop()
            skip = None
        elif code in _REC_FORMULA:
            facts.formulas += 1
            skip = None
        elif code == _REC_DRAWING and opened:
            opened[-1] += body
            skip = 0
        elif code == _REC_OBJ:
            if len(body) >= 6 and struct.unpack_from("<H", body, 4)[0] == _OBJ_CHART:
                facts.charts += 1
            # Excel продолжает рисунок записью CONTINUE после OBJ, если он длиннее одной записи.
            skip = 0
        elif code == _REC_TXO:
            length = 0
            if len(body) >= _TXO_LENGTH_OFFSET + 2:
                length = struct.unpack_from("<H", body, _TXO_LENGTH_OFFSET)[0]
            skip = _TXO_CONTINUES if length > 0 else 0
        elif code == _REC_CONTINUE and opened and skip is not None:
            if skip > 0:
                skip -= 1
            else:
                opened[-1] += body
        else:
            skip = None
    facts.row_slots += sum(widths.values())
    facts.pictures = sum(_visible_pictures(bytes(item)) for item in drawings)
    return facts


def _text(value: object) -> str:
    # Перевод строки в xls и xlsx пишется по-разному, на листе это одно и то же.
    return str(value).replace("\r\n", "\n").replace("\r", "\n").replace("_x000D_", "").strip()


def _same(kind: int, value: Any, other: Any, epoch: datetime.datetime) -> bool:
    if kind in (xlrd.XL_CELL_NUMBER, xlrd.XL_CELL_DATE):
        number = other
        if isinstance(other, datetime.datetime | datetime.date | datetime.time):
            number = to_excel(other, epoch)
        elif isinstance(other, datetime.timedelta):
            number = other.total_seconds() / 86400
        if isinstance(number, bool) or not isinstance(number, int | float):
            return False
        # Даты openpyxl округляет до миллисекунд.
        slack = 1e-6 if kind == xlrd.XL_CELL_DATE or number is not other else _TOLERANCE
        return abs(number - value) <= slack * max(1.0, abs(value))
    if kind == xlrd.XL_CELL_BOOLEAN:
        return bool(value) == other
    if kind == xlrd.XL_CELL_ERROR:
        return isinstance(other, str) and other.startswith("#")
    return _text(value) == _text("" if other is None else other)


def _compare_cells(old: xlrd.book.Book, new: openpyxl.Workbook) -> tuple[int, int]:
    """Сколько непустых ячеек сверено и сколько не совпало."""
    checked = different = 0
    for sheet in old.sheets():
        if sheet.name not in new.sheetnames:
            continue
        target = new[sheet.name]
        if not hasattr(target, "cell"):
            continue
        for row_index in range(sheet.nrows):
            for col_index in range(sheet.row_len(row_index)):
                cell = sheet.cell(row_index, col_index)
                if cell.ctype in (xlrd.XL_CELL_EMPTY, xlrd.XL_CELL_BLANK) or cell.value == "":
                    continue
                checked += 1
                # По одной занятой ячейке: iter_rows создал бы весь прямоугольник листа, и одно
                # значение в последней ячейке стоило бы гигабайты памяти сервиса
                other = target.cell(row_index + 1, col_index + 1).value
                if not _same(cell.ctype, cell.value, other, new.epoch):
                    different += 1
    return checked, different


def _package_counts(content: bytes) -> Counter[str]:
    counts: Counter[str] = Counter()
    with zipfile.ZipFile(io.BytesIO(content)) as package:
        for name in package.namelist():
            if name.startswith("xl/drawings/") and name.endswith(".xml"):
                counts["pictures"] += len(_XML_PICTURE_RE.findall(package.read(name)))
            elif re.fullmatch(r"xl/worksheets/sheet\d+\.xml", name):
                sheet = package.read(name)
                counts["formulas"] += len(_XML_FORMULA_RE.findall(sheet))
                counts["cells"] += sheet.count(b"<c ")
                for area in _XML_AREA_RE.findall(sheet):
                    left, top, right, bottom = range_boundaries(area.decode())
                    counts["cells"] += (right - left + 1) * (bottom - top + 1)
            elif re.fullmatch(r"xl/charts/chart\d+\.xml", name):
                counts["charts"] += 1
    return counts


def _check_size(facts: XlsFacts, limits: DocumentLimits) -> None:
    """Отказ до перевода: лист, который не поместится в память сервиса."""
    if facts.cells > limits.max_cells or facts.row_slots > _MAX_ROW_SLOTS:
        raise DocumentTooLargeError(REASON_CELLS)


def check_xlsx(
    data: bytes, content: bytes, limits: DocumentLimits
) -> tuple[int, Counter[str], XlsFacts]:
    """Сверяет xlsx с исходным .xls; расхождение - `ConversionMismatch` с кодами."""
    facts = xls_facts(data)
    counts = _package_counts(content)
    if counts["cells"] > limits.max_cells:
        raise DocumentTooLargeError(REASON_CELLS)
    codes: list[str] = []
    old = xlrd.open_workbook(
        file_contents=data, on_demand=False, logfile=io.StringIO(), ragged_rows=True
    )
    new = openpyxl.load_workbook(io.BytesIO(content), data_only=True)
    try:
        if old.sheet_names() != [name for name in new.sheetnames if name in old.sheet_names()]:
            codes.append("sheets")
        checked, different = _compare_cells(old, new)
    finally:
        new.close()
    if different:
        codes.append("cells")
    # Общая формула в xls занимает одну запись на ячейку, как и в xlsx: числа должны совпасть.
    if counts["formulas"] < facts.formulas:
        codes.append("formulas")
    if counts["pictures"] < facts.pictures:
        codes.append("pictures")
    if counts["charts"] < facts.charts:
        codes.append("charts")
    if codes:
        raise ConversionMismatch(codes)
    return checked, counts, facts


def _to_xlsx(data: bytes, extension: str, limits: DocumentLimits) -> bytes:
    return _convert(data, extension, limits, XLSX_TARGET)


def xls_to_xlsx(data: bytes, limits: DocumentLimits) -> XlsxResult:
    """Переводит .xls в .xlsx и убеждается, что ничего не потеряно.

    Args:
        data: Байты .xls.
        limits: Лимиты разбора и конвертации сервиса.

    Raises:
        ConversionError: Файл не .xls, зашифрован, LibreOffice недоступен или не справился.
        ConversionMismatch: Результат не совпал с исходным файлом.
        DocumentTooLargeError: Файл крупнее предела или перевод не уложился во время.
    """
    if sniff_kind(data) != KIND_OLE or actual_extension(data, ".bin", limits) != XLS_EXTENSION:
        raise ConversionError(ERR_UNSUPPORTED)
    _check_convert_input(data, limits)
    try:
        _check_size(xls_facts(data), limits)
    except (struct.error, IndexError, ValueError) as exc:
        raise ConversionError(ERR_CONVERSION_FAILED) from exc
    content = convert_cached(
        data, XLS_EXTENSION, limits, _to_xlsx, _cacheable_failure, _cached_failure,
        XLSX_TARGET.extension,
    )
    check_archive(io.BytesIO(content), limits)
    try:
        cells, counts, facts = check_xlsx(data, content, limits)
    except (xlrd.XLRDError, struct.error, KeyError, IndexError, ValueError, AssertionError) as exc:
        # Исходный файл не прочитан независимо: сверить нечем, значит и отдавать нельзя.
        raise ConversionError(ERR_CONVERSION_FAILED) from exc
    return XlsxResult(
        content=content,
        cells=cells,
        pictures=counts["pictures"],
        formulas=counts["formulas"],
        warnings=[WARNING_MACROS] if facts.macros else [],
    )
