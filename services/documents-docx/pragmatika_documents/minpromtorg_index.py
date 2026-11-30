"""Индекс реестра российской промышленной продукции (ГИСП, Минпромторг) по ИНН.

Файл реестра — большой xlsx (≈500 тыс. строк, ≈60 МБ): штатный разбор книги его не берёт
(лимиты ячеек и разметки, рассчитанные на вложения из чата — у реестра ~14 млн ячеек). Здесь
книга читается потоково (`openpyxl` read_only), строка за строкой, со своими потолками: это
доверенный серверный заход на ингест, а не вход из чата. Результат — компактная сводка
«ИНН → производитель, продукция, число записей» для сверки ИНН поставщиков с реестром.

Тонкость с ИНН. Регионы 01–09 (например Башкортостан — 02) дают ИНН с ведущим нулём; когда
ячейка хранит ИНН числом, ноль теряется (10 цифр → 9, 12 → 11). Числовые значения такой длины
дополняются ведущим нулём (`_inn_of`), иначе сверка с текстовыми ИНН нашей базы промахнётся.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import IO, Any, Union

import httpx
import openpyxl

logger = logging.getLogger(__name__)

# Источник файла реестра (действующие записи). С хостинг-IP страница реестра отдаёт 403
# StormWall, а прямой download-URL — куковую проверку (307 с cookie spid/spsc, повтор с кукой
# даёт 200 и книгу). `httpx.Client` держит куки по цепочке редиректов, поэтому проверка
# проходится follow_redirects; при осечке — повтор той же сессией. Это обход бот-защиты
# госсайта: путь хрупкий, поэтому забор идёт не чаще раза в сутки и за флагом.
DEFAULT_REGISTRY_URL = (
    "https://gisp.gov.ru/pp719v2/mptapp/view/dl/production_res_valid_only/"
)
# Браузерный User-Agent: со стандартным клиентским заголовком проверка не отдаёт книгу.
DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
# Потолок времени одной попытки забора, секунды (книга ~60 МБ по медленному каналу).
FETCH_TIMEOUT_S = 240.0
# Сколько раз пробовать забор одной сессией (первый ответ — куковая проверка).
MAX_FETCH_ATTEMPTS = 3
# Сигнатура zip/xlsx: ответ без неё — это челлендж или страница ошибки, а не книга.
_XLSX_MAGIC = b"PK\x03\x04"
# Меньше этого — точно не книга реестра (челлендж/ошибка): не сохраняем.
MIN_REGISTRY_BYTES = 100_000
# Абсолютный потолок размера ответа (защита от аномалии): 300 МБ.
MAX_REGISTRY_BYTES = 300 * 1024 * 1024


class RegistryFetchError(RuntimeError):
    """Не удалось забрать файл реестра с источника."""


def fetch_registry_file(
    dest: Path,
    url: str = DEFAULT_REGISTRY_URL,
    user_agent: str = DEFAULT_USER_AGENT,
    timeout_s: float = FETCH_TIMEOUT_S,
) -> int:
    """Забирает xlsx реестра в файл `dest`, проходя куковую проверку источника.

    Args:
        dest: Куда записать книгу реестра.
        url: Прямой download-URL реестра.
        user_agent: Браузерный User-Agent (со стандартным книга не отдаётся).
        timeout_s: Потолок времени одной попытки, секунды.

    Returns:
        Размер записанного файла в байтах.

    Raises:
        RegistryFetchError: Источник не отдал книгу за отведённые попытки.
    """
    headers = {
        "User-Agent": user_agent,
        "Accept": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,"
        "application/octet-stream,*/*",
        "Accept-Language": "ru-RU,ru;q=0.9",
    }
    last_status = 0
    with httpx.Client(follow_redirects=True, timeout=timeout_s, headers=headers) as client:
        for attempt in range(1, MAX_FETCH_ATTEMPTS + 1):
            response = client.get(url)
            last_status = response.status_code
            content_length = int(response.headers.get("content-length") or 0)
            if content_length > MAX_REGISTRY_BYTES:
                raise RegistryFetchError(
                    f"ответ источника слишком велик: {content_length} байт"
                )
            body = response.content
            if (
                response.status_code == 200
                and body[:4] == _XLSX_MAGIC
                and MIN_REGISTRY_BYTES <= len(body) <= MAX_REGISTRY_BYTES
            ):
                dest.write_bytes(body)
                logger.info("реестр забран: %d байт, попытка %d", len(body), attempt)
                return len(body)
            logger.warning(
                "забор реестра: попытка %d, статус %d, тело %d байт — повтор",
                attempt,
                response.status_code,
                len(body),
            )
    raise RegistryFetchError(
        f"источник не отдал книгу за {MAX_FETCH_ATTEMPTS} попыток (последний статус {last_status})"
    )

# Заголовок колонки ИНН в шапке (сравнивается в нижнем регистре, без пробелов по краям).
INN_HEADER = "инн"
# Подстрока заголовка колонки с названием производителя (запасной вариант — первая колонка).
NAME_HEADER = "предприятие"
# Подстрока заголовка колонки с названием продукции.
PRODUCT_HEADER = "наименование продукции"

_DIGITS_RE = re.compile(r"\D")

# Потолки разбора: защита от аномального файла, штатный реестр в них укладывается.
MAX_ROWS = 2_000_000
MAX_HEADER_SCAN_ROWS = 20
MAX_COMPANIES = 400_000
MAX_PRODUCTS_PER_INN = 10
MAX_PRODUCT_CHARS = 120
MAX_NAME_CHARS = 200
# Длины ИНН с потерянным ведущим нулём (юрлицо 10 → 9, ИП 12 → 11): дополняются нулём.
_SHORT_INN_LENGTHS = (9, 11)
_FULL_INN_LENGTHS = (10, 12)


class RegistryFormatError(ValueError):
    """Файл реестра не распознан: в шапке не нашлась колонка ИНН."""


@dataclass
class CompanyEntry:
    """Сводка по одному ИНН: производитель, число записей и примеры продукции."""

    inn: str
    name: str
    product_count: int = 0
    products: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        """Представление для JSON-ответа."""
        return {
            "inn": self.inn,
            "name": self.name,
            "product_count": self.product_count,
            "products": self.products,
        }


@dataclass
class RegistryIndex:
    """Индекс реестра: по ИНН — производитель и его продукция, плюс метаданные разбора."""

    sheet: str
    row_count: int
    inn_column: int
    by_inn: dict[str, CompanyEntry]

    def as_dict(self) -> dict[str, Any]:
        """Представление для JSON-ответа (поле `inn_count` — число производителей)."""
        return {
            "sheet": self.sheet,
            "row_count": self.row_count,
            "inn_count": len(self.by_inn),
            "by_inn": {inn: entry.as_dict() for inn, entry in self.by_inn.items()},
        }


def normalize_inn(value: Any) -> str | None:
    """Приводит значение ячейки к каноничному ИНН или `None`, если это не ИНН.

    Текстовый ИНН берётся как есть (ведущий ноль уже на месте). Числовой ИНН длиной 9 или 11
    цифр дополняется ведущим нулём до 10/12 — так в реестре выглядят ИНН регионов 01–09.

    Args:
        value: Значение ячейки (строка, int, float или None).

    Returns:
        Каноничный ИНН (10 или 12 цифр) либо `None`, если значение не похоже на ИНН.
    """
    digits = _DIGITS_RE.sub("", "" if value is None else str(value))
    if len(digits) in _FULL_INN_LENGTHS:
        return digits
    if len(digits) in _SHORT_INN_LENGTHS and isinstance(value, (int, float)):
        return "0" + digits
    return None


def _norm_header(value: Any) -> str:
    """Заголовок ячейки в нижнем регистре без пробелов по краям."""
    return "" if value is None else str(value).strip().lower()


@dataclass(frozen=True)
class _Columns:
    """Найденные в шапке колонки (индексы с нуля)."""

    inn: int
    name: int
    product: int | None


def _find_columns(row: Iterable[Any]) -> _Columns | None:
    """Ищет в строке колонки ИНН, производителя и продукции; `None` — ИНН не найден."""
    inn_col: int | None = None
    name_col: int | None = None
    product_col: int | None = None
    for index, cell in enumerate(row):
        header = _norm_header(cell)
        if not header:
            continue
        if inn_col is None and header == INN_HEADER:
            inn_col = index
        elif name_col is None and NAME_HEADER in header:
            name_col = index
        elif product_col is None and PRODUCT_HEADER in header:
            product_col = index
    if inn_col is None:
        return None
    return _Columns(inn=inn_col, name=name_col if name_col is not None else 0, product=product_col)


def _cell(row: tuple[Any, ...], index: int | None) -> str:
    """Строковое значение ячейки по индексу; пусто, если индекса нет или строка короче."""
    if index is None or index >= len(row):
        return ""
    value = row[index]
    return "" if value is None else str(value).strip()


def _add_product(entry: CompanyEntry, product: str) -> None:
    """Добавляет пример продукции к ИНН: не дублирует, держит потолок и длину названия."""
    if not product or len(entry.products) >= MAX_PRODUCTS_PER_INN:
        return
    trimmed = product[:MAX_PRODUCT_CHARS]
    if trimmed not in entry.products:
        entry.products.append(trimmed)


# Источник книги для разбора: путь на диске (забор) или открытый файл (присланное вложение).
RegistrySource = Union[str, Path, IO[bytes]]


def build_registry_index(source: RegistrySource, sheet_name: str | None = None) -> RegistryIndex:
    """Строит индекс реестра из xlsx (потоковое чтение, минимум памяти).

    Args:
        source: Путь к файлу реестра или открытый двоичный файл (xlsx).
        sheet_name: Имя листа; `None` — первый лист книги.

    Returns:
        Индекс `RegistryIndex` с агрегатом по ИНН.

    Raises:
        RegistryFormatError: В первых строках не нашлась колонка ИНН.
    """
    workbook = openpyxl.load_workbook(source, read_only=True, data_only=True)
    try:
        worksheet = workbook[sheet_name] if sheet_name else workbook[workbook.sheetnames[0]]
        rows: Iterator[tuple[Any, ...]] = worksheet.iter_rows(values_only=True)
        columns = _consume_header(rows)
        by_inn: dict[str, CompanyEntry] = {}
        data_rows = _aggregate_rows(rows, columns, by_inn)
        return RegistryIndex(
            sheet=worksheet.title,
            row_count=data_rows,
            inn_column=columns.inn,
            by_inn=by_inn,
        )
    finally:
        workbook.close()


def _consume_header(rows: Iterator[tuple[Any, ...]]) -> _Columns:
    """Читает строки до шапки с колонкой ИНН и возвращает найденные колонки."""
    for scanned, row in enumerate(rows):
        if scanned >= MAX_HEADER_SCAN_ROWS:
            break
        columns = _find_columns(row)
        if columns is not None:
            return columns
    raise RegistryFormatError("колонка ИНН не найдена в первых строках файла")


def _aggregate_rows(
    rows: Iterator[tuple[Any, ...]],
    columns: _Columns,
    by_inn: dict[str, CompanyEntry],
) -> int:
    """Агрегирует строки данных по ИНН; возвращает число просмотренных строк данных."""
    data_rows = 0
    for row in rows:
        data_rows += 1
        if data_rows > MAX_ROWS:
            logger.warning("разбор реестра: достигнут потолок строк %d", MAX_ROWS)
            break
        inn = normalize_inn(row[columns.inn] if columns.inn < len(row) else None)
        if inn is None:
            continue
        entry = by_inn.get(inn)
        if entry is None:
            if len(by_inn) >= MAX_COMPANIES:
                continue
            entry = CompanyEntry(inn=inn, name=_cell(row, columns.name)[:MAX_NAME_CHARS])
            by_inn[inn] = entry
        entry.product_count += 1
        _add_product(entry, _cell(row, columns.product))
    return data_rows
