"""Общее для заполнения присланных файлов: поля формы, запрос, отчёт и проверка значений.

Поля находит код по структуре файла, модель лишь сопоставляет номер найденного поля со
значением. Номера полей зависят только от содержимого файла, поэтому при заполнении код ищет
поля заново и сверяет номер вместе с подписью: номер из другого файла не подойдёт.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable
from dataclasses import asdict, dataclass, field
from typing import Any

KIND_PLACEHOLDER = "placeholder"
KIND_BLANK = "blank"
KIND_DATE = "date"
KIND_CELL = "cell"
KIND_CONTROL = "control"

FORMAT_DOCX = "docx"
FORMAT_XLSX = "xlsx"

# Сколько полей отдаётся и заполняется: больше - это уже не форма, а таблица данных.
MAX_FIELDS = 300
MAX_OCCUPIED = 200
MAX_VALUE_CHARS = 1000
MAX_LABEL_CHARS = 120
MAX_CURRENT_CHARS = 300

# Причины, по которым значение не записано (машинные, без значений).
REASON_UNKNOWN_FIELD = "unknown_field"
REASON_LABEL_MISMATCH = "label_mismatch"
REASON_NOT_EMPTY = "not_empty"
REASON_DUPLICATE = "duplicate"
REASON_EMPTY_VALUE = "empty_value"
REASON_TOO_LONG = "too_long"
REASON_BAD_VALUE = "bad_value"
REASON_FORMULA_LIKE = "formula_like"
REASON_NOT_IN_LIST = "not_in_list"
REASON_NOT_WRITTEN = "not_written"

# Что в форме есть, но кодом не заполняется (ключи счётчиков отчёта).
SKIP_SIGNATURE = "signature"
SKIP_UNLABELLED = "unlabelled"
SKIP_CONTROL = "control"
SKIP_RICH_TEXT = "rich_text"
SKIP_PROTECTED = "protected"

# Управляющие, форматирующие и прочие невидимые знаки в значении не допускаются: ими подменяют
# видимый текст. Обычные переводы строк и табуляция заменяются пробелом.
FORBIDDEN_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Co", "Zl", "Zp"})

PLACEHOLDER_TOKEN = re.compile(
    r"\{\{\s*(?P<double>[^{}#/][^{}]{0,79}?)\s*\}\}"
    r"|\[ЗАПОЛНИТЬ:\s*(?P<marker>[^\]]{1,150}?)\s*\]"
    r"|(?<!\{)\{\s*(?P<single>[^\W\d][^{}]{0,59}?)\s*\}(?!\})"
)
LETTER = re.compile(r"[^\W\d_]")


@dataclass(frozen=True)
class FormField:
    """Поле формы.

    Attributes:
        id: Номер поля в этом файле (`f1`, `f2`...).
        label: Подпись поля.
        kind: Вид места (`KIND_*`).
        current: Нынешнее значение; пусто - поле свободно.
        options: Допустимые значения списка; пусто - любые.
    """

    id: str
    label: str
    kind: str
    current: str = ""
    options: tuple[str, ...] = ()


@dataclass(frozen=True)
class FieldValue:
    """Просьба записать значение в поле.

    Attributes:
        id: Номер поля.
        label: Подпись, которую код показал при поиске полей.
        value: Значение.
        replace_current: Прежнее значение, которое просили заменить; None - только пустое поле.
    """

    id: str
    label: str
    value: str
    replace_current: str | None = None


@dataclass
class FormScan:
    """Найденные поля: свободные, занятые и то, что код заполнять не умеет."""

    format: str
    fields: list[FormField] = field(default_factory=list)
    occupied: list[FormField] = field(default_factory=list)
    unsupported: dict[str, int] = field(default_factory=dict)
    truncated: bool = False

    def skip(self, reason: str) -> None:
        """Считает место, которое код не заполняет."""
        self.unsupported[reason] = self.unsupported.get(reason, 0) + 1

    def as_dict(self) -> dict[str, Any]:
        """Поля ответа."""
        return asdict(self)


@dataclass
class FillReport:
    """Итог заполнения: номера и подписи полей без значений."""

    filled: list[dict[str, str]] = field(default_factory=list)
    skipped: list[dict[str, str]] = field(default_factory=list)
    remaining: list[dict[str, str]] = field(default_factory=list)
    unsupported: dict[str, int] = field(default_factory=dict)
    truncated: bool = False

    def as_dict(self) -> dict[str, Any]:
        """Поля ответа."""
        return asdict(self)


@dataclass(frozen=True)
class FillResult:
    """Копия файла (None - ничего не записано) и отчёт."""

    content: bytes | None
    report: FillReport


def squeeze(text: str) -> str:
    """Текст с одиночными пробелами."""
    return " ".join(text.split())


def clean_label(text: str) -> str:
    """Подпись поля: без лишних пробелов и знаков по краям, с конца не длиннее предела."""
    return squeeze(text).strip(" :;,.–—-_()«»\"№")[-MAX_LABEL_CHARS:].strip()


def has_letters(text: str) -> bool:
    """В тексте есть буквы: число подписью поля не бывает."""
    return LETTER.search(text) is not None


def clean_value(value: str) -> tuple[str, str | None]:
    """Значение одной строкой и причина отказа (None - значение подходит)."""
    text = squeeze(value)
    if text == "":
        return text, REASON_EMPTY_VALUE
    if len(text) > MAX_VALUE_CHARS:
        return text, REASON_TOO_LONG
    if any(unicodedata.category(char) in FORBIDDEN_CATEGORIES for char in text):
        return text, REASON_BAD_VALUE
    return text, None


@dataclass(frozen=True)
class Accepted:
    """Проверенная запись: поле и значение."""

    field: FormField
    value: str


def accept(scan: FormScan, values: Iterable[FieldValue], report: FillReport) -> list[Accepted]:
    """Отбирает допустимые записи; остальные попадают в отчёт с причиной.

    Занятое поле принимается, только если просят заменить ровно то значение, которое в нём
    стоит. Решает это код по файлу, а не тот, кто прислал запрос.
    """
    known = {item.id: item for item in [*scan.fields, *scan.occupied]}
    taken: set[str] = set()
    result: list[Accepted] = []
    for wanted in values:
        target = known.get(wanted.id)
        text, reason = clean_value(wanted.value)
        if target is None:
            reason = REASON_UNKNOWN_FIELD
        elif target.label != wanted.label:
            reason = REASON_LABEL_MISMATCH
        elif target.id in taken:
            reason = REASON_DUPLICATE
        elif target.current and (
            wanted.replace_current is None
            or squeeze(wanted.replace_current) != target.current
        ):
            reason = REASON_NOT_EMPTY
        elif reason is None and target.options:
            match = next((o for o in target.options if o.lower() == text.lower()), None)
            text, reason = (text, REASON_NOT_IN_LIST) if match is None else (match, None)
        if target is None or reason is not None:
            label = "" if target is None else target.label
            report.skipped.append({"id": wanted.id, "label": label, "reason": reason or ""})
            continue
        taken.add(target.id)
        result.append(Accepted(target, text))
    return result


def finish(scan: FormScan, report: FillReport) -> None:
    """Дополняет отчёт свободными полями, которые остались пустыми."""
    done = {item["id"] for item in report.filled}
    report.remaining = [
        {"id": item.id, "label": item.label} for item in scan.fields if item.id not in done
    ]
    report.unsupported = dict(scan.unsupported)
    report.truncated = scan.truncated
