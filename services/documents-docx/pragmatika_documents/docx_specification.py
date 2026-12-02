"""Новая спецификация по форме из присланного договора: POST /docx/spec-refill.

Из договора вырезается только спецификация (`docx_appendix`), затем значения прежней сделки
заменяются новыми либо маркерами «[ЗАПОЛНИТЬ: ...]»:

- строки таблицы позиций удаляются целиком; новые строки строятся по образцу первой прежней;
- итог, НДС и ставка НДС берутся из расчёта ядра (тот же код, что в договорах);
- номера и даты спецификации и договора, прочие даты и денежные суммы в тексте и
  колонтитулах - новое значение либо маркер.

Чего код не понимает, он не угадывает. Нет таблицы позиций, их несколько или строки объединены
так, что столбец не определить, - отказ. Цена в договорах с НДС, поэтому в столбец «без НДС»
встаёт маркер. Прочий текст с цифрами (сроки, проценты, ссылки на ГОСТ) остаётся из формы и
возвращается в отчёте (`kept`): молча старое условие не переезжает. Стороны и реквизиты берутся
из присланного файла, отчёт говорит об этом. Что в файле не видно в тексте (свойства, скрытый
текст, привязки, коды полей), убирает `docx_clean`. Значения документа в лог не пишутся.
"""

from __future__ import annotations

import copy
import logging
import re
from collections.abc import Sequence
from dataclasses import asdict, dataclass, field
from typing import Any

from docx.oxml.ns import qn
from lxml import etree

from documents.limits import Deadline, DocumentLimits
from pragmatika_documents.docx_amend import (
    DOCX_MIME,
    ERR_BAD_REQUEST,
    LABEL_VALUE_NUMERIC,
    LABEL_VALUE_REST,
    EMAIL_LINE,
    NUMBER_SYMBOL,
    W_P,
    W_PPR,
    W_R,
    W_RPR,
    W_T,
    W_TC,
    W_TC_PR,
    W_TR,
    W_VAL,
    AmendError,
    _grid_span,
    _open,
    _replace_span,
    _set,
    _text,
)
from pragmatika_documents.docx_appendix import (
    W_TBL,
    keep_specification,
    linked_header_parts,
    linked_header_roots,
    prune_relations,
    save,
)
from pragmatika_documents.docx_clean import (
    CleanReport,
    drop_invisible_data,
    normalize_text,
    note_parts,
    watermark_texts,
)
from pragmatika_documents.package_safety import (
    assert_plain_markup,
    assert_safe_package,
    drop_attached_template,
)

logger = logging.getLogger(__name__)

ERR_ITEMS_NOT_FOUND = "items_table_not_found"
ERR_ITEMS_AMBIGUOUS = "items_table_ambiguous"
ERR_ITEMS_MERGED = "items_table_merged"

W_V_MERGE = qn("w:vMerge")
W_TR_PR = qn("w:trPr")
W_GRID_BEFORE = qn("w:gridBefore")
V_MERGE_RESTART = "restart"
W14_IDS = (
    "{http://schemas.microsoft.com/office/word/2010/wordml}paraId",
    "{http://schemas.microsoft.com/office/word/2010/wordml}textId",
)

MAX_LINES = 500
MAX_VALUE_CHARS = 2000
# Сколько первых строк таблицы просматривается в поисках шапки.
HEADER_SCAN_ROWS = 6
# Сколько столбцов позиции должно узнаться кроме наименования, чтобы таблица была таблицей товаров.
MIN_ITEM_COLUMNS = 2
# Сколько фрагментов «осталось из формы» отдаётся и какой длины; всего их число - отдельно.
MAX_KEPT = 30
KEPT_CHARS = 120
# Сколько знаков до значения просматривается, чтобы понять, к чему оно относится.
CONTEXT_CHARS = 90
# Самое короткое прежнее наименование, которое ищется в оставшемся тексте.
MIN_OLD_NAME_CHARS = 4

MARKER_OPEN = "[ЗАПОЛНИТЬ: "
MARKER = re.compile(r"\[ЗАПОЛНИТЬ: [^\]]*\]")

# Названия полей в отчёте и в маркерах.
TITLE_SPEC_NUMBER = "номер спецификации"
TITLE_SPEC_DATE = "дата спецификации"
TITLE_CONTRACT_NUMBER = "номер договора"
TITLE_CONTRACT_DATE = "дата договора"
TITLE_OTHER_NUMBER = "номер"
TITLE_OTHER_DATE = "дата"
TITLE_AMOUNT = "сумма"
TITLE_TOTAL = "общая сумма"
TITLE_VAT_SUM = "сумма НДС"
TITLE_VAT_RATE = "ставка НДС"
TITLE_TOTAL_WORDS = "общая сумма прописью"
TITLE_AMOUNT_WORDS = "сумма прописью"
TITLE_ITEMS = "позиции, количество, цены и суммы"

_MONTHS = (
    "января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря"
)
DATE = re.compile(
    r"(?<!\d)(?<!\d\.)\d{1,2}[./]\d{1,2}[./](?:\d{4}|\d{2})(?![\d/])(?!\.\d)(?:\s*г(?:ода|\.))?"
    r"|(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)"
    rf"|[«\"“]?\s?(?<!\d)\d{{1,2}}\s?[»\"”]?\s+(?:{_MONTHS})\s+\d{{4}}(?:\s*г(?:ода|\.))?",
    re.IGNORECASE,
)
_AMOUNT = r"(?:\d{1,3}(?:[   ]\d{3})+|\d+)(?:[.,]\d{1,2})?"
MONEY = re.compile(
    rf"(?<![\d.,]){_AMOUNT}\s*(?:\([^()]{{3,200}}\)\s*)?"
    r"(?:руб(?:л(?:ь|я|ей))?(?!\w)\.?|₽|RUB(?!\w))"
    r"(?:\s*,?\s*\d{1,2}\s*коп(?:ейк\w+|еек)?(?!\w)\.?)?(?:\s*\([^()]{3,200}\))?",
    re.IGNORECASE,
)
# Сумма словами без числа перед ней: «Пятнадцать тысяч рублей 00 копеек».
_NUMERAL = (
    r"(?:ноль|один|одна|одну|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|"
    r"\w{3,5}надцать|двадцать|тридцать|сорок|пятьдесят|шестьдесят|семьдесят|восемьдесят|"
    r"девяносто|сто|двести|триста|четыреста|\w{4,6}сот|тысяч\w{0,2}|миллион\w{0,2}|"
    r"миллиард\w{0,2})(?!\w)"
)
_WORDS = rf"(?:\(\s*)?{_NUMERAL}(?:\s+{_NUMERAL})*(?:\s*\))?"
_WORDS_MONEY = (
    rf"{_WORDS}\s*руб(?:л\w+)?(?!\w)\.?"
    rf"(?:\s*,?\s*(?:\d{{1,2}}|{_WORDS})\s*коп(?:ейк\w+|еек)?(?!\w)\.?)?"
)
WORDS_MONEY = re.compile(rf"(?<!\w){_WORDS_MONEY}", re.IGNORECASE)
# Та же сумма словами сразу после числа: «15 873,00 руб., пятнадцать тысяч ... рублей».
WORDS_TAIL = re.compile(rf"[\s,;:–—-]*{_WORDS_MONEY}", re.IGNORECASE)
WORDS_LABEL = re.compile(r"сумм\w*\s+прописью[^.;\d]{0,20}$", re.IGNORECASE)
# Другая валюта: новые цены в рублях, поэтому замены нет, только маркер.
FOREIGN_MONEY = re.compile(
    rf"[$€¥]\s?{_AMOUNT}(?![\d.,]*\d)"
    rf"|(?<![\d.,]){_AMOUNT}\s*(?:[$€¥]|(?:USD|EUR|CNY|доллар\w*|евро|юан\w*)(?!\w))",
    re.IGNORECASE,
)
VAT_RATE = re.compile(r"(?P<head>НДС\s*\(?\s*)(?P<rate>\d{1,2}(?:[.,]\d+)?)\s*%", re.IGNORECASE)
NUMBER = re.compile(
    rf"{NUMBER_SYMBOL}\s*(?P<num>[^\s,;«»\"()\[\]]*\d[^\s,;«»\"()\[\]]*)", re.IGNORECASE
)
PLAIN_AMOUNT = re.compile(rf"(?<![\w.,]){_AMOUNT}(?![\w%])(?!\s*%)")
DIGIT = re.compile(r"\d")

_TOKEN = r"[^\s,;«»\"()]+"
# К чему относится номер: последнее ключевое слово перед ним без конца предложения между ними.
NUMBER_OWNER = re.compile(
    r"(?P<word>спецификаци|договор|контракт|приложени|доверенност|счет|счёт|заказ|заявк|"
    r"предложени|накладн|акт|макет|письм)\w*[^.,;:№]{0,60}$",
    re.IGNORECASE,
)
# К чему относится дата: «Спецификация № 1 от <дата>», «договору поставки № 5 от <дата>».
DATE_OWNER = re.compile(
    rf"(?P<word>спецификаци|договор|контракт|доверенност|лицензи|свидетельств)\w*"
    rf"[^.,;:№]{{0,60}}(?:{NUMBER_SYMBOL}\s*{_TOKEN}(?:\s+/\s+{_TOKEN})*)?\s*,?\s*от\s*[«\"“]?\s*$",
    re.IGNORECASE,
)
# Перед датой или номером в строке только город, «от» и номер: смысл даёт предыдущая строка.
BARE_PREFIX = re.compile(
    rf"^\W*(?:(?:г\.|город)\s*[А-ЯЁ][\w-]*|{NUMBER_SYMBOL}\s*{_TOKEN}|от|\W)*$", re.IGNORECASE
)
TOTAL_OWNER = re.compile(
    r"(?:итого|всего|общ(?:ая|ую|ей)\s+(?:стоимост|сумм|цен)\w*)[^.;\d]{0,70}$", re.IGNORECASE
)
NOT_TOTAL = re.compile(
    r"аванс|предоплат|доплат|остат|штраф|неустой|достав|без\s+ндс|скидк|платеж|платёж",
    re.IGNORECASE,
)
VAT_OWNER = re.compile(
    r"(?<!без )(?<!с )ндс\s*\(?\s*(?:\d{1,2}(?:[.,]\d+)?\s*%)?\s*\)?\s*[-–—:]?\s*"
    r"(?:в\s+(?:сумме|размере)|составляет)?\s*[-–—:]?\s*$",
    re.IGNORECASE,
)
# Номера, которые сами по себе относятся к прежней сделке: без нового значения - маркер.
DEAL_NUMBER_WORDS = frozenset(
    {"счет", "счёт", "заказ", "заявк", "предложени", "накладн", "акт", "макет", "письм"}
)

TOTAL_ROW = re.compile(
    r"^\W*(?:итог\w*|всего|общ(?:ая|ий)\s+(?:сумма|стоимость|итог)|в\s+том\s+числе|в\s*т\.?\s*ч|"
    r"(?:сумма\s+)?ндс)(?!\w)",
    re.IGNORECASE,
)
VAT_ROW = re.compile(
    r"^\W*(?:(?:в\s+том\s+числе|в\s*т\.?\s*ч\.?|итого|всего|сумма)\W*)*ндс(?!\w)", re.IGNORECASE
)
WITHOUT_VAT = re.compile(r"без\s+(?:уч[её]та\s+)?ндс", re.IGNORECASE)
REQUISITE_HINT = re.compile(
    r"(?<!\w)(?:инн|кпп|огрн(?:ип)?|бик|окпо|октмо|индекс|адрес|тел(?:ефон)?|р\s*/\s*с|к\s*/\s*с|"
    r"сч[её]т\s*№?\s*\d{9,})(?!\w)|(?<!\d)\d{6}\s*,",
    re.IGNORECASE,
)

# Ссылка в тексте: она может вести к макету или файлам прежней сделки.
URL = re.compile(r"https?://|(?<!\w)www\.", re.IGNORECASE)
# Место доставки - условие сделки, даже если в строке нет цифр.
DELIVERY_PLACE = re.compile(
    r"(?:адрес|место|пункт)\w*\s+(?:достав|отгруз|поставк|разгруз|самовывоз|назначен)",
    re.IGNORECASE,
)
# Место и способ доставки - условие прежней сделки, а не реквизит стороны.
DELIVERY_HINT = re.compile(
    r"достав|отгруз|самовывоз|грузополуч|грузоотправ|склад|разгруз|пункт\w*\s+назначен",
    re.IGNORECASE,
)

# Столбцы таблицы позиций. Порядок важен: «Стоимость за ед.» - цена, а не сумма.
COL_INDEX = "index"
COL_NAME = "name"
COL_CHARACTERISTICS = "characteristics"
COL_QUANTITY = "quantity"
COL_PRICE = "unit_price"
COL_SUM = "line_sum"
COL_TERM = "term"
COL_OTHER = "other"
COLUMN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (COL_INDEX, re.compile(r"^(?:№|n|no\.?)?\s*(?:п\s*/?\s*п\.?)?$", re.IGNORECASE)),
    (
        COL_OTHER,
        re.compile(r"достав|скидк|нанесени|артикул|фото|сумма\s+ндс|ставка", re.IGNORECASE),
    ),
    (COL_OTHER, re.compile(r"^\W*ед(?:\.|иниц)", re.IGNORECASE)),
    (
        COL_PRICE,
        re.compile(
            r"^\W*цена|(?:стоимость|сумма)\s+(?:за\s+)?(?:1\s*)?(?:ед|шт)", re.IGNORECASE
        ),
    ),
    (COL_QUANTITY, re.compile(r"кол\W{0,3}во|количеств|тираж", re.IGNORECASE)),
    (
        COL_SUM,
        re.compile(
            r"^\W*(?:общая\s+)?(?:сумма|стоимость)|^\W*(?:всего|итого)", re.IGNORECASE
        ),
    ),
    (COL_TERM, re.compile(r"срок", re.IGNORECASE)),
    (COL_CHARACTERISTICS, re.compile(r"характеристик|описани", re.IGNORECASE)),
    (COL_NAME, re.compile(r"наименован|товар|продукци|номенклатур", re.IGNORECASE)),
)
MONEY_COLUMNS = frozenset({COL_PRICE, COL_SUM})
SINGLE_COLUMNS = frozenset({COL_NAME, COL_QUANTITY, COL_PRICE, COL_SUM, COL_TERM})


@dataclass(frozen=True)
class SpecificationLine:
    """Позиция новой спецификации: значения уже посчитаны и отформатированы ядром."""

    name: str
    quantity: str
    unit_price: str
    line_sum: str
    characteristics: str | None = None
    term: str | None = None


@dataclass(frozen=True)
class SpecificationDeal:
    """Данные новой сделки; None - значения нет, в документ встаёт маркер.

    Attributes:
        lines: Позиции; цены и суммы с НДС.
        total: Итог числом для таблицы; `total_text` - итог для текста с валютой и прописью.
        total_words: Итог только словами с валютой; нет - на его месте встаёт маркер.
        vat_rate: Ставка НДС в процентах без знака «%».
        vat_sum: Сумма НДС в составе итога.
    """

    lines: tuple[SpecificationLine, ...]
    total: str
    total_text: str
    total_words: str | None = None
    vat_rate: str | None = None
    vat_sum: str | None = None
    spec_number: str | None = None
    spec_date: str | None = None
    contract_number: str | None = None
    contract_date: str | None = None


@dataclass
class RefillReport:
    """Что сделано: названия полей и фрагменты формы, которые нужно проверить человеку.

    `not_placed` - значение передано, но места для него в форме нет.
    """

    appendix_number: int | None = None
    filled: list[str] = field(default_factory=list)
    gaps: list[str] = field(default_factory=list)
    not_placed: list[str] = field(default_factory=list)
    kept: list[str] = field(default_factory=list)
    kept_total: int = 0
    old_items_removed: int = 0
    old_names_left: int = 0
    images_kept: int = 0
    images_removed: int = 0
    hidden_removed: int = 0
    choices_kept: int = 0

    def as_dict(self) -> dict[str, Any]:
        """Поля ответа."""
        return asdict(self)


@dataclass(frozen=True)
class RefillResult:
    """Новая спецификация и отчёт."""

    content: bytes
    mime_type: str
    report: RefillReport


@dataclass(frozen=True)
class _Edit:
    """Замена фрагмента текста абзаца."""

    start: int
    end: int
    text: str


class _Values:
    """Новые значения: отдаёт значение или маркер и запоминает, что из этого вышло."""

    def __init__(self, deal: SpecificationDeal, report: RefillReport) -> None:
        self.deal = deal
        self.report = report
        self.written: set[str] = set()
        self._by_title: dict[str, str | None] = {
            TITLE_SPEC_NUMBER: deal.spec_number,
            TITLE_SPEC_DATE: deal.spec_date,
            TITLE_CONTRACT_NUMBER: deal.contract_number,
            TITLE_CONTRACT_DATE: deal.contract_date,
            TITLE_VAT_RATE: deal.vat_rate,
            TITLE_VAT_SUM: deal.vat_sum,
            TITLE_TOTAL: deal.total,
        }

    def take(self, title: str, override: str | None = None) -> str:
        """Значение поля или маркер с его названием."""
        value = override if override is not None else self._by_title.get(title)
        return self.put(title, value)

    def put(self, title: str, value: str | None) -> str:
        """Записывает значение в отчёт как заполненное либо как пропуск."""
        if value is None or value.strip() == "":
            _remember(self.report.gaps, title)
            return f"{MARKER_OPEN}{title}]"
        _remember(self.report.filled, title)
        self.written.add(value)
        return value


def _remember(names: list[str], name: str) -> None:
    if name not in names:
        names.append(name)


# ---------------------------------------------------------------- таблица позиций


@dataclass(frozen=True)
class _Cell:
    """Ячейка строки: её столбцы сетки и вертикальное объединение."""

    node: Any
    column: int
    span: int
    continued: bool


def _rows(table: Any) -> list[Any]:
    return [row for row in table if row.tag == W_TR]


def _cells(row: Any) -> list[_Cell]:
    """Ячейки строки с номерами столбцов сетки (с учётом объединения по горизонтали)."""
    properties = row.find(W_TR_PR)
    skipped = None if properties is None else properties.find(W_GRID_BEFORE)
    value = None if skipped is None else skipped.get(W_VAL)
    column = int(value) if value is not None and value.isdigit() else 0
    result: list[_Cell] = []
    for node in row:
        if node.tag != W_TC:
            continue
        span = _grid_span(node)
        cell_properties = node.find(W_TC_PR)
        merge = None if cell_properties is None else cell_properties.find(W_V_MERGE)
        continued = merge is not None and merge.get(W_VAL) != V_MERGE_RESTART
        result.append(_Cell(node, column, span, continued))
        column += span
    return result


def _cell_text(node: Any) -> str:
    return " ".join(
        part for part in (_text(p).replace("\n", " ").strip() for p in node.iter(W_P)) if part
    )


def _row_label(row: Any) -> str:
    """Текст первой непустой ячейки строки."""
    return next((text for cell in _cells(row) if (text := _cell_text(cell.node))), "")


def _column_kind(title: str) -> str:
    text = " ".join(title.split())
    if text == "":
        return COL_OTHER
    return next((kind for kind, pattern in COLUMN_PATTERNS if pattern.search(text)), COL_OTHER)


def _is_column_numbers(row: Any) -> bool:
    """Строка с номерами столбцов под шапкой: 1, 2, 3..."""
    texts = [_cell_text(cell.node) for cell in _cells(row)]
    return len(texts) > 1 and texts == [str(number) for number in range(1, len(texts) + 1)]


@dataclass
class _Header:
    """Шапка таблицы позиций: где кончается и что означает каждый столбец сетки."""

    first_data_row: int
    titles: dict[int, str]
    kinds: dict[int, str]


def _read_header(table: Any) -> _Header | None:
    """Шапка таблицы позиций либо None, если это другая таблица."""
    rows = _rows(table)
    for index, row in enumerate(rows[:HEADER_SCAN_ROWS]):
        # У шапки каждая ячейка - свой столбец: строка «Итого» или название группы не подходит.
        titles = {
            column: _cell_text(cell.node)
            for cell in _cells(row)
            for column in range(cell.column, cell.column + cell.span)
        }
        last = index + 1
        while last < len(rows) and any(cell.continued for cell in _cells(rows[last])):
            below = _cells(rows[last])
            if not any(cell.continued and titles.get(cell.column) for cell in below):
                break
            for cell in below:
                if cell.continued:
                    continue
                text = _cell_text(cell.node)
                for column in range(cell.column, cell.column + cell.span):
                    titles[column] = f"{titles.get(column, '')} {text}".strip()
            last += 1
        kinds = {column: _column_kind(title) for column, title in titles.items()}
        found = set(kinds.values())
        money = found & {COL_QUANTITY, COL_PRICE, COL_SUM}
        if COL_NAME in found and len(money) >= MIN_ITEM_COLUMNS:
            if last < len(rows) and _is_column_numbers(rows[last]):
                last += 1
            return _Header(last, titles, kinds)
    return None


def _find_items_table(body: Any) -> tuple[Any, _Header]:
    """Единственная таблица позиций спецификации.

    Raises:
        AmendError: Таблицы нет или их несколько.
    """
    found = [
        (table, header)
        for table in body.iter(W_TBL)
        if (header := _read_header(table)) is not None
    ]
    if not found:
        raise AmendError(ERR_ITEMS_NOT_FOUND, "таблица позиций не найдена")
    if len(found) > 1:
        raise AmendError(ERR_ITEMS_AMBIGUOUS, "таблиц позиций несколько")
    return found[0]


def _set_cell(node: Any, text: str) -> None:
    """Пишет в ячейку одно значение: оформление первого абзаца и run остаётся, прочее уходит.

    Картинки, закладки и вложенные таблицы прежней позиции удаляются вместе с её текстом.
    """
    paragraph = next((child for child in node if child.tag == W_P), None)
    run_properties = next(
        (run.find(W_RPR) for run in node.iter(W_R) if run.find(W_RPR) is not None), None
    )
    for child in list(node):
        if child.tag != W_TC_PR and child is not paragraph:
            node.remove(child)
    if paragraph is None:
        paragraph = etree.SubElement(node, W_P)
    for child in list(paragraph):
        if child.tag != W_PPR:
            paragraph.remove(child)
    run = etree.SubElement(paragraph, W_R)
    if run_properties is not None:
        run.append(copy.deepcopy(run_properties))
    _set(etree.SubElement(run, W_T), " ".join(text.split()))


def _strip_row_ids(row: Any) -> None:
    """У копии строки не должно быть чужих идентификаторов и вертикальных объединений."""
    for node in row.iter():
        for name in W14_IDS:
            node.attrib.pop(name, None)
    for merge in list(row.iter(W_V_MERGE)):
        merge.getparent().remove(merge)


def _check_single_columns(header: _Header) -> None:
    """Два столбца одного смысла без уточнения НДС: какой заполнять, решает человек."""
    for kind in SINGLE_COLUMNS:
        titles = {
            " ".join(header.titles[column].lower().split())
            for column, value in header.kinds.items()
            if value == kind and not (kind in MONEY_COLUMNS and _without_vat(header, column))
        }
        if len(titles) > 1:
            raise AmendError(ERR_ITEMS_AMBIGUOUS, "столбцы таблицы позиций повторяются")


def _without_vat(header: _Header, column: int) -> bool:
    return WITHOUT_VAT.search(header.titles.get(column, "")) is not None


def _line_value(
    values: _Values, header: _Header, column: int, line: SpecificationLine, position: int
) -> str:
    """Значение ячейки новой строки; столбец без данных получает маркер с названием столбца."""
    kind = header.kinds.get(column, COL_OTHER)
    title = " ".join(header.titles.get(column, "").split()) or "значение столбца"
    if kind == COL_INDEX:
        return str(position)
    if kind in MONEY_COLUMNS and _without_vat(header, column):
        # Цены ядра с НДС: в столбец «без НДС» их ставить нельзя.
        return values.put(title, None)
    found = {
        COL_NAME: line.name,
        COL_CHARACTERISTICS: line.characteristics,
        COL_QUANTITY: line.quantity,
        COL_PRICE: line.unit_price,
        COL_SUM: line.line_sum,
        COL_TERM: line.term,
    }.get(kind)
    if kind == COL_NAME and COL_CHARACTERISTICS not in header.kinds.values():
        # Отдельного столбца нет: характеристики не теряются, а идут после наименования.
        found = ", ".join(part for part in (line.name, line.characteristics) if part)
    if found is None or found.strip() == "":
        return values.put(title, None)
    values.written.add(" ".join(found.split()))
    return found


def _split_rows(rows: list[Any], header: _Header) -> tuple[list[Any], list[Any]]:
    """Делит строки под шапкой на позиции и итоги.

    Raises:
        AmendError: Позиций нет или они продолжаются после итога.
    """
    below = rows[header.first_data_row :]
    border = next(
        (index for index, row in enumerate(below) if TOTAL_ROW.match(_row_label(row))), len(below)
    )
    items, tail = below[:border], below[border:]
    if not items:
        raise AmendError(ERR_ITEMS_NOT_FOUND, "в таблице нет строк позиций")
    amounts = {
        column
        for column, kind in header.kinds.items()
        if kind in (COL_QUANTITY, COL_PRICE, COL_SUM)
    }
    for row in tail:
        if TOTAL_ROW.match(_row_label(row)):
            continue
        filled = [
            cell for cell in _cells(row) if cell.column in amounts and _cell_text(cell.node)
        ]
        if len(filled) >= MIN_ITEM_COLUMNS:
            raise AmendError(ERR_ITEMS_AMBIGUOUS, "позиции продолжаются после итога")
    return items, tail


def _model_row(items: list[Any], header: _Header) -> Any:
    """Образец строки позиции: каждая ячейка занимает один столбец шапки.

    Raises:
        AmendError: `items_table_merged`, если такой строки нет.
    """
    for row in items:
        cells = _cells(row)
        if all(cell.span == 1 for cell in cells) and {cell.column for cell in cells} == set(
            header.kinds
        ):
            return row
    raise AmendError(ERR_ITEMS_MERGED, "ячейки позиций объединены")


def _replace_items(table: Any, header: _Header, values: _Values) -> set[str]:
    """Заменяет строки позиций новыми; возвращает прежние наименования."""
    _check_single_columns(header)
    items, tail = _split_rows(_rows(table), header)
    model = copy.deepcopy(_model_row(items, header))
    _strip_row_ids(model)
    name_columns = {column for column, kind in header.kinds.items() if kind == COL_NAME}
    old_names = {
        text
        for row in items
        for cell in _cells(row)
        if cell.column in name_columns
        and len(text := " ".join(_cell_text(cell.node).split())) >= MIN_OLD_NAME_CHARS
    }
    for position, line in enumerate(values.deal.lines, start=1):
        row = copy.deepcopy(model)
        for cell in _cells(row):
            _set_cell(cell.node, _line_value(values, header, cell.column, line, position))
        items[0].addprevious(row)
    for row in items:
        table.remove(row)
    values.report.old_items_removed = len(items)
    _remember(values.report.filled, TITLE_ITEMS)
    for row in tail:
        if TOTAL_ROW.match(_row_label(row)):
            _fill_total_row(row, values)
    return old_names


def _fill_total_row(row: Any, values: _Values) -> None:
    """Итог или НДС: новое значение в последней ячейке, прочие числа строки - маркеры."""
    label = _row_label(row)
    cells = [cell for cell in _cells(row) if not cell.continued]
    if WITHOUT_VAT.search(label):
        title, value = "итог без НДС", None
    elif VAT_ROW.match(label):
        title, value = TITLE_VAT_SUM, values.deal.vat_sum
    else:
        title, value = TITLE_TOTAL, values.deal.total
    labelled = next((cell for cell in cells if _cell_text(cell.node)), None)
    if labelled is None:
        return
    numeric = [
        cell for cell in cells if cell is not labelled and DIGIT.search(_cell_text(cell.node))
    ]
    inline = False
    for paragraph in labelled.node.iter(W_P):
        inline = _scrub_total_label(paragraph, title, value, values) or inline
    if numeric:
        *others, target = numeric
        for cell in others:
            _set_cell(cell.node, values.put("итог по столбцу", None))
        _set_cell(target.node, values.put(title, value))
    elif not inline and cells[-1] is not labelled:
        _set_cell(cells[-1].node, values.put(title, value))


def _scrub_total_label(
    paragraph: Any, title: str, value: str | None, values: _Values
) -> bool:
    """Число прямо в подписи («Итого: 1 000,00 руб.») и ставка НДС; True, если число было."""
    text = _text(paragraph)
    edits = [
        _Edit(match.start("rate"), match.end(), _rate_text(values))
        for match in VAT_RATE.finditer(text)
    ]

    def is_free(start: int, end: int) -> bool:
        return all(end <= edit.start or start >= edit.end for edit in edits)

    # Число копеек и пропись рядом с суммой заменяются вместе с ней.
    money = [span for span in _money_spans(text) if is_free(*span)]
    whole = values.deal.total_text if title == TITLE_TOTAL else value
    edits.extend(_Edit(start, end, values.put(title, whole)) for start, end in money)
    # Сумма словами без числа: «00» в «рублей 00 копеек» - её часть, а не отдельная сумма.
    words = [match for match in WORDS_MONEY.finditer(text) if is_free(*match.span())]
    for match in words:
        new = _words_value(title, values)
        edits.append(_Edit(match.start(), match.end(), new))
    amounts = [
        match
        for match in PLAIN_AMOUNT.finditer(text)
        if not (money or words) and is_free(*match.span())
    ]
    edits.extend(_Edit(m.start(), m.end(), values.put(title, value)) for m in amounts)
    _apply(paragraph, edits)
    return bool(money or words or amounts)


# ---------------------------------------------------------------- текст вне таблицы


def _money_spans(text: str) -> list[tuple[int, int]]:
    """Суммы в рублях вместе с той же суммой словами сразу после числа."""
    spans: list[tuple[int, int]] = []
    for match in MONEY.finditer(text):
        tail = WORDS_TAIL.match(text, match.end())
        spans.append((match.start(), match.end() if tail is None else tail.end()))
    return spans


def _words_value(title: str, values: _Values) -> str:
    """Итог словами; для остальных сумм ядро слов не передаёт, поэтому маркер."""
    if title == TITLE_TOTAL:
        return values.put(TITLE_TOTAL_WORDS, values.deal.total_words)
    return values.put(TITLE_AMOUNT_WORDS, None)


def _rate_text(values: _Values) -> str:
    rate = values.deal.vat_rate
    if rate is None:
        return values.put(TITLE_VAT_RATE, None)
    return values.put(TITLE_VAT_RATE, f"{rate}%")


def _apply(paragraph: Any, edits: Sequence[_Edit]) -> None:
    """Применяет замены справа налево: смещения левых фрагментов не сдвигаются."""
    for edit in sorted(edits, key=lambda item: item.start, reverse=True):
        _replace_span(paragraph, edit.start, edit.end, edit.text)


def _number_title(before: str) -> str | None:
    """Название поля для номера; None - номер остаётся из формы (номер приложения, ГОСТ)."""
    owner = NUMBER_OWNER.search(before)
    if owner is None:
        return None
    word = owner.group("word").lower()
    if word == "спецификаци":
        return TITLE_SPEC_NUMBER
    if word in ("договор", "контракт"):
        return TITLE_CONTRACT_NUMBER
    return TITLE_OTHER_NUMBER if word in DEAL_NUMBER_WORDS else None


def _date_title(before: str) -> str | None:
    """Название поля для даты; None - дата документа стороны (доверенность), она остаётся."""
    owner = DATE_OWNER.search(before)
    if owner is None:
        return TITLE_OTHER_DATE
    word = owner.group("word").lower()
    if word == "спецификаци":
        return TITLE_SPEC_DATE
    return TITLE_CONTRACT_DATE if word in ("договор", "контракт") else None


def _scrub(paragraph: Any, previous: str, title_zone: bool, values: _Values) -> None:
    """Заменяет номера, даты, суммы и ставку НДС прежней сделки в одном абзаце.

    `previous` - текст предыдущего непустого абзаца. Он нужен, когда в шапке строка состоит из
    одного номера или даты («№ 5 от 05.11.2026» под строкой «к договору поставки»).
    """
    text = _text(paragraph)
    if not DIGIT.search(text) and not WORDS_MONEY.search(text):
        return
    edits: list[_Edit] = []
    taken: list[tuple[int, int]] = [match.span() for match in MARKER.finditer(text)]

    def free(start: int, end: int) -> bool:
        return all(end <= low or start >= high for low, high in taken)

    def add(start: int, end: int, new: str) -> None:
        edits.append(_Edit(start, end, new))
        taken.append((start, end))

    def context(start: int) -> str:
        before = text[:start]
        if title_zone and previous and BARE_PREFIX.match(before):
            # «№ 5 от » под строкой «к договору»: предыдущая строка договаривает смысл.
            before = f"{previous} {before}"
        return before.replace("\n", " ")[-CONTEXT_CHARS - KEPT_CHARS :]

    for span in _money_spans(text):
        if not free(*span):
            continue
        before = context(span[0])
        if VAT_OWNER.search(before):
            add(*span, values.put(TITLE_VAT_SUM, _with_currency(values.deal.vat_sum)))
        elif (owner := TOTAL_OWNER.search(before)) and not NOT_TOTAL.search(owner.group(0)):
            add(*span, values.put(TITLE_TOTAL, values.deal.total_text))
        else:
            add(*span, values.put(TITLE_AMOUNT, None))
    for match in WORDS_MONEY.finditer(text):
        if not free(*match.span()):
            continue
        before = context(match.start())
        owner = TOTAL_OWNER.search(before) or WORDS_LABEL.search(before)
        is_total = (
            owner is not None
            and not VAT_OWNER.search(before)
            and not NOT_TOTAL.search(owner.group(0))
        )
        add(*match.span(), _words_value(TITLE_TOTAL if is_total else TITLE_AMOUNT, values))
    for match in FOREIGN_MONEY.finditer(text):
        if free(*match.span()):
            add(*match.span(), values.put(TITLE_AMOUNT, None))
    for match in VAT_RATE.finditer(text):
        if free(match.start("rate"), match.end()):
            add(match.start("rate"), match.end(), _rate_text(values))
    for match in DATE.finditer(text):
        if not free(*match.span()):
            continue
        before = context(match.start())
        title = _date_title(before)
        if title == TITLE_OTHER_DATE and title_zone and _is_place_and_date(text, match):
            title = TITLE_SPEC_DATE
        if title is None:
            taken.append(match.span())
            continue
        add(*match.span(), values.take(title))
    for match in NUMBER.finditer(text):
        if not free(*match.span("num")):
            continue
        title = _number_title(context(match.start()))
        if title is not None:
            token = match.group("num").rstrip(".:-–—")
            start = match.start("num")
            add(start, start + len(token), values.take(title))
    _apply(paragraph, edits)


def _with_currency(value: str | None) -> str | None:
    return None if value is None else f"{value} руб."


def _is_place_and_date(text: str, match: re.Match[str]) -> bool:
    """Строка шапки «г. Город <дата>»: кроме города и даты в ней ничего нет."""
    rest = text[: match.start()] + text[match.end() :]
    return re.fullmatch(r"\W*(?:(?:г\.|город)\s*[А-ЯЁ][\w-]*)?\W*(?:г\.?)?\W*", rest) is not None


def _scrub_roots(document: Any, table: Any, notes: list[Any], values: _Values) -> None:
    """Проходит текст, колонтитулы и сноски, кроме новых строк позиций и итогов."""
    header = _read_header(table)
    done: set[Any] = set()
    if header is not None:
        # Шапка и новые позиции уже заполнены: «Кружка 330 мл 05.2026» - это новое название.
        rows = _rows(table)
        border = next(
            (
                index
                for index, row in enumerate(rows)
                if index >= header.first_data_row and TOTAL_ROW.match(_row_label(row))
            ),
            len(rows),
        )
        for index, row in enumerate(rows):
            if index < border or TOTAL_ROW.match(_row_label(row)):
                done.update(row.iter(W_P))
    for root in linked_header_roots(document):
        previous = ""
        for paragraph in root.iter(W_P):
            _scrub(paragraph, previous, True, values)
            previous = _text(paragraph).strip() or previous
    for root in notes:
        for paragraph in root.iter(W_P):
            _scrub(paragraph, "", False, values)
    previous = ""
    title_zone = True
    for node in document.element.body.iter(W_P, W_TBL):
        if node.tag == W_TBL:
            title_zone = title_zone and node is not table
            continue
        if node in done:
            continue
        before = _text(node).strip()
        _scrub(node, previous, title_zone, values)
        previous = before or previous


def _collect_kept(
    document: Any, notes: list[Any], old_names: set[str], values: _Values
) -> None:
    """Собирает текст формы с цифрами, который не заменён, и упоминания прежних позиций."""
    report = values.report
    new_names = {" ".join(line.name.lower().split()) for line in values.deal.lines}
    stale = {
        name.lower() for name in old_names if name.lower() not in new_names
    }
    left: set[str] = set()
    for root in [document.element.body, *linked_header_roots(document), *notes]:
        texts = [*map(_text, root.iter(W_P)), *watermark_texts(root)]
        for text in (" ".join(raw.split()) for raw in texts):
            lowered = text.lower()
            if text in values.written:
                continue
            mentioned = {
                name
                for name in stale
                if name in lowered and not any(name in fresh for fresh in new_names)
            }
            left |= mentioned
            rest = MARKER.sub("", text)
            for value in sorted(values.written, key=len, reverse=True):
                rest = rest.replace(value, "")
            condition = DIGIT.search(rest) or DELIVERY_PLACE.search(text) or URL.search(text)
            if not mentioned and (not condition or _is_requisite(text)):
                continue
            if re.fullmatch(r"\W*\d{1,3}\W*", text):
                continue  # номер строки или столбца
            report.kept_total += 1
            if len(report.kept) < MAX_KEPT:
                report.kept.append(text[:KEPT_CHARS])
    report.old_names_left = len(left)


def _is_requisite(text: str) -> bool:
    """Строка реквизитов стороны: она остаётся из формы и называется в отчёте одной фразой."""
    if DELIVERY_HINT.search(text):
        return False
    return bool(
        LABEL_VALUE_NUMERIC.search(text)
        or LABEL_VALUE_REST.match(text)
        or EMAIL_LINE.match(text)
        or REQUISITE_HINT.search(text)
    )


def _validate(deal: SpecificationDeal) -> None:
    """Пределы запроса: число позиций и длина значений.

    Raises:
        AmendError: `bad_request`.
    """
    if not 1 <= len(deal.lines) <= MAX_LINES:
        raise AmendError(ERR_BAD_REQUEST, "число позиций вне пределов")
    values = [value for value in asdict(deal).values() if isinstance(value, str)]
    for line in deal.lines:
        values.extend(value for value in asdict(line).values() if isinstance(value, str))
        if not line.name.strip():
            raise AmendError(ERR_BAD_REQUEST, "позиция без наименования")
    if any(len(value) > MAX_VALUE_CHARS for value in values):
        raise AmendError(ERR_BAD_REQUEST, "слишком длинное значение")


def refill_specification(
    data: bytes, deal: SpecificationDeal, limits: DocumentLimits, number: int | None = None
) -> RefillResult:
    """Собирает новую спецификацию по форме из присланного договора.

    Args:
        data: Байты docx (не изменяются); .doc и RTF уже сконвертированы.
        deal: Данные новой сделки.
        limits: Лимиты разбора.
        number: Номер приложения или спецификации, если в договоре их несколько.

    Raises:
        AmendError: Спецификация или таблица позиций не определяются однозначно, в файле есть
            макросы, внешние связи или непринятые правки, неверные параметры.
        CorruptDocumentError / DocumentTooLargeError: Файл не читается / слишком большой.
    """
    _validate(deal)
    deadline = Deadline(limits.max_ooxml_seconds)
    document = _open(data, limits, deadline)
    assert_safe_package(data)
    notes = note_parts(document)
    markup = [
        document.element.body, *linked_header_roots(document), *(note.root for note in notes)
    ]
    assert_plain_markup(markup)
    report = RefillReport()
    cleaned = CleanReport()
    # Границы спецификации ищутся по тому тексту, который видит человек.
    normalize_text(document, markup, cleaned)
    for note in notes:
        note.store()
    deadline.check()
    report.appendix_number = keep_specification(document, number, deadline)
    drop_attached_template(document)
    deadline.check()
    table, header = _find_items_table(document.element.body)
    values = _Values(deal, report)
    old_names = _replace_items(table, header, values)
    # После вырезания сносок меньше: остались те, на которые ссылается спецификация.
    notes = note_parts(document)
    drop_invisible_data(document, linked_header_parts(document), notes, cleaned)
    # Фото прежних товаров удалены вместе со строками: их файлы тоже не должны остаться.
    prune_relations(document)
    deadline.check()
    note_roots = [note.root for note in notes]
    _scrub_roots(document, table, note_roots, values)
    deadline.check()
    _collect_kept(document, note_roots, old_names, values)
    for note in notes:
        note.store()
    report.images_kept = cleaned.images_kept
    report.images_removed = cleaned.images_removed
    report.hidden_removed = cleaned.hidden_removed
    report.choices_kept = cleaned.choices_kept
    for title, value in (
        (TITLE_SPEC_NUMBER, deal.spec_number),
        (TITLE_SPEC_DATE, deal.spec_date),
        (TITLE_CONTRACT_NUMBER, deal.contract_number),
        (TITLE_CONTRACT_DATE, deal.contract_date),
    ):
        # Места под значение в форме нет: сотрудник узнает, что вписать его нужно самому.
        if value is not None and title not in report.filled:
            report.not_placed.append(title)
    logger.info(
        "спецификация по форме: позиций было %d, стало %d, пропусков %d, оставлено строк %d",
        report.old_items_removed,
        len(deal.lines),
        len(report.gaps),
        report.kept_total,
    )
    return RefillResult(save(document), DOCX_MIME, report)


__all__ = [
    "RefillReport",
    "RefillResult",
    "SpecificationDeal",
    "SpecificationLine",
    "refill_specification",
]
