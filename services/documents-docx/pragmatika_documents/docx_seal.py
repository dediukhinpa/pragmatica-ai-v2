"""Отметка «М.П.» стороны поставщика в шаблоне договора (POST /docx/remove-seal).

У части поставщиков (ИП) печати нет, и по просьбе сотрудника «М.П.» на их стороне убирается.
Правится ШАБЛОН перед заполнением (так же, как подписант нашей стороны в `docx_signatory`):
в нём сторона поставщика узнаётся по меткам шаблона (`{{seller_...}}`, `{seller_...}`), а наша
сторона напечатана текстом. Поэтому правило общее для всех шаблонов и вёрсток, без привязки к
конкретному файлу. Каждая отметка «М.П.» относится к стороне по своей строке подписи:

- строка подписи - текст абзаца перед отметкой (после предыдущей отметки в том же абзаце);
  если там только заполнители - текст после отметки до следующей; если и он пуст (отметка
  отдельной строкой) - хвост предыдущего непустого абзаца того же контейнера (ячейки, тела);
- поставщик: в строке подписи есть метка поставщика, или отметка лежит в блоке стороны
  «Поставщик/Исполнитель/Подрядчик/Продавец» (заголовок роли, как у дополнения договора), или
  в ячейке таблицы с меткой поставщика и единственной отметкой;
- заказчик (не трогается): блок стороны «Заказчик/Покупатель» или напечатанное в строке подписи
  ФИО («Зотов И.П.», «И.П. Зотов», «Зотов Иван Петрович»);
- признаки обеих сторон или ни одного - отметка не разобрана: отказ `seal_ambiguous`, файл не
  меняется. Лучше не собрать документ, чем убрать печать заказчика или оставить поставщику.

Распознаётся только «М.П.» заглавными (с точками, пробелом, в скобках): строчное «м.п.» в
договоре - это «метр погонный». Удаляется лишь сама отметка (со скобками), остальной текст и
форматирование run не меняются. Значения в журнал не попадают, только числа.
"""

from __future__ import annotations

import io
import logging
import re
from dataclasses import dataclass, field
from typing import Any

from pragmatika_documents.docx_amend import (
    CUSTOMER_ROLES,
    DOCX_MIME,
    EXECUTOR_ROLES,
    PLACEHOLDER_ONLY,
    W_P,
    W_TC,
    AmendError,
    _body_paragraphs,
    _candidate_blocks,
    _open,
    _paragraph_texts,
    _replace_span,
    _text,
    verify_numbers_preserved,
)
from documents.limits import Deadline, DocumentLimits

logger = logging.getLogger(__name__)

ERR_SEAL_AMBIGUOUS = "seal_ambiguous"
ERR_SEAL_LEFT = "seal_left"

#: «М.П.», «М. П.», «М.П» (кириллица или похожая латиница), не внутри слова; со скобками.
#: Точка перед отметкой допустима: табуляции в тексте абзаца нет, и «Зотов И.П.<tab>М.П.»
#: читается как «Зотов И.П.М.П.»
SEAL = re.compile(r"\(?(?<!\w)[МM]\.\s?[ПP]\.?(?!\w)\)?")
#: Метка поставщика в шаблоне: `{{seller}}`, `{{ seller_position }}`, `{seller_directorName}`
SELLER_LABEL = re.compile(r"\{\{?\s*seller\w*\s*\}\}?")
_CAP = r"[А-ЯЁ][а-яё]+(?:-[А-ЯЁ][а-яё]+)?"
_INIT = r"[А-ЯЁ]\.\s?[А-ЯЁ]\."
#: Напечатанное ФИО подписанта: так в шаблоне названа только наша сторона
PRINTED_NAME = re.compile(
    rf"{_CAP}\s+{_INIT}|{_INIT}\s*{_CAP}|{_CAP}\s+{_CAP}\s+[А-ЯЁ][а-яё]+(?:ич|вна|ична)\b"
)

SIDE_SUPPLIER = "supplier"
SIDE_CUSTOMER = "customer"
SIDE_UNKNOWN = "unknown"


@dataclass
class SealReport:
    """Что сделано: только числа."""

    supplier: int = 0
    customer: int = 0
    removed: int = 0
    unchanged: bool = False


@dataclass(frozen=True)
class SealResult:
    """Итог правки; при `report.unchanged` содержимое - исходные байты."""

    content: bytes
    mime_type: str
    report: SealReport


@dataclass
class _Seal:
    paragraph: Any
    start: int
    end: int
    side: str = SIDE_UNKNOWN
    signals: set[str] = field(default_factory=set)


def _blank(text: str) -> bool:
    """В строке нет ничего, кроме пробелов, табуляций и заполнителей («____», «/», «...»)."""
    return text.strip() == "" or PLACEHOLDER_ONLY.match(text) is not None


def _previous_text(paragraph: Any) -> str:
    """Хвост предыдущего непустого абзаца того же контейнера (после его последней отметки)."""
    sibling = paragraph.getprevious()
    # Только соседние абзацы: таблица или другой узел между ними - уже не та строка подписи.
    while sibling is not None and sibling.tag == W_P:
        text = _text(sibling)
        if not _blank(text):
            seals = list(SEAL.finditer(text))
            return text[seals[-1].end() :] if seals else text
        sibling = sibling.getprevious()
    return ""


def _signature_text(text: str, matches: list[re.Match[str]], index: int, paragraph: Any) -> str:
    """Строка подписи, к которой относится отметка с номером `index` в абзаце."""
    begin = matches[index - 1].end() if index > 0 else 0
    before = text[begin : matches[index].start()]
    if not _blank(before):
        return before
    finish = matches[index + 1].start() if index + 1 < len(matches) else len(text)
    after = text[matches[index].end() : finish]
    if not _blank(after):
        return after
    return _previous_text(paragraph)


def _cell_of(paragraph: Any) -> Any | None:
    current = paragraph.getparent()
    while current is not None and current.tag != W_TC:
        current = current.getparent()
    return current


def _block_paragraphs(body: Any, roles: tuple[str, ...]) -> set[Any]:
    """Абзацы блоков стороны с ролью из `roles` (заголовок и содержимое)."""
    found: set[Any] = set()
    for block in _candidate_blocks(body, roles):
        found.add(block.heading)
        found.update(block.content)
    return found


def _classify(body: Any, seals: list[_Seal]) -> None:
    """Сторона каждой отметки по строке подписи, блоку стороны и ячейке таблицы."""
    executor = _block_paragraphs(body, EXECUTOR_ROLES)
    customer = _block_paragraphs(body, CUSTOMER_ROLES)
    per_cell: dict[Any, int] = {}
    for seal in seals:
        cell = _cell_of(seal.paragraph)
        if cell is not None:
            per_cell[cell] = per_cell.get(cell, 0) + 1
    by_paragraph: dict[Any, list[_Seal]] = {}
    for seal in seals:
        by_paragraph.setdefault(seal.paragraph, []).append(seal)
    for paragraph, own in by_paragraph.items():
        text = _text(paragraph)
        matches = list(SEAL.finditer(text))
        for seal in own:
            index = next(i for i, m in enumerate(matches) if m.start() == seal.start)
            line = _signature_text(text, matches, index, paragraph)
            if SELLER_LABEL.search(line):
                seal.signals.add(SIDE_SUPPLIER)
            if PRINTED_NAME.search(line):
                seal.signals.add(SIDE_CUSTOMER)
            if paragraph in executor:
                seal.signals.add(SIDE_SUPPLIER)
            if paragraph in customer:
                seal.signals.add(SIDE_CUSTOMER)
            cell = _cell_of(paragraph)
            if cell is not None and per_cell.get(cell) == 1:
                cell_text = "\n".join(_text(p) for p in cell.iter(W_P))
                if SELLER_LABEL.search(cell_text):
                    seal.signals.add(SIDE_SUPPLIER)
            if len(seal.signals) == 1:
                seal.side = next(iter(seal.signals))


def _find_seals(paragraphs: list[Any]) -> list[_Seal]:
    seals: list[_Seal] = []
    for paragraph in paragraphs:
        for match in SEAL.finditer(_text(paragraph)):
            seals.append(_Seal(paragraph, match.start(), match.end()))
    return seals


def remove_supplier_seal(data: bytes, limits: DocumentLimits) -> SealResult:
    """Убирает «М.П.» стороны поставщика из шаблона договора, спецификации или NDA.

    У поставщика отметки нет (все отметки - заказчика или их нет) - файл не меняется.

    Raises:
        AmendError: `seal_ambiguous` (отметку не отнести к стороне), `seal_left` (после правки
            отметка поставщика осталась) или `verification_failed` (изменились номера).
    """
    deadline = Deadline(limits.max_ooxml_seconds)
    document = _open(data, limits, deadline)
    body = document.element.body
    paragraphs = _body_paragraphs(body)
    seals = _find_seals(paragraphs)
    _classify(body, seals)
    report = SealReport(
        supplier=sum(seal.side == SIDE_SUPPLIER for seal in seals),
        customer=sum(seal.side == SIDE_CUSTOMER for seal in seals),
    )
    unknown = sum(seal.side == SIDE_UNKNOWN for seal in seals)
    if unknown:
        logger.info("М.П.: не разобрано %d из %d", unknown, len(seals))
        raise AmendError(ERR_SEAL_AMBIGUOUS, "отметку М.П. не отнести к стороне")
    targets = [seal for seal in seals if seal.side == SIDE_SUPPLIER]
    if not targets:
        report.unchanged = True
        return SealResult(data, DOCX_MIME, report)
    before = _paragraph_texts(body)
    # Справа налево внутри абзаца: смещения левых отметок не сдвигаются от удаления правых.
    for seal in sorted(targets, key=lambda item: (id(item.paragraph), -item.start)):
        _replace_span(seal.paragraph, seal.start, seal.end, "")
        report.removed += 1
    left = _find_seals(_body_paragraphs(body))
    if len(left) != report.customer:
        raise AmendError(ERR_SEAL_LEFT, "отметка поставщика осталась")
    verify_numbers_preserved(before, _paragraph_texts(body))
    buffer = io.BytesIO()
    document.save(buffer)
    logger.info(
        "М.П. поставщика: убрано %d, у заказчика оставлено %d", report.removed, report.customer
    )
    return SealResult(buffer.getvalue(), DOCX_MIME, report)


__all__ = [
    "ERR_SEAL_AMBIGUOUS",
    "ERR_SEAL_LEFT",
    "SealReport",
    "SealResult",
    "remove_supplier_seal",
]
