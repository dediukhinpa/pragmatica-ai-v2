"""Поля формы Word: поиск по структуре и заполнение копии без потери оформления.

Что считается полем: метки `{{...}}`, `{...}` и «[ЗАПОЛНИТЬ: ...]»; ряды подчёркиваний и точек;
пустая дата «___» ______ 20__ г.; пустая ячейка рядом с подписью или под шапкой таблицы;
элементы управления содержимым. Метка может быть разбита на несколько run. Строки подписей не
трогаются: их заполняет человек. Поле без подписи не заполняется: что в него писать, неясно.

После записи код сверяет текст всех абзацев: отличаться могут только заполненные места и ровно
на записанные значения, иначе `verification_failed` и файл не выдаётся.
"""

from __future__ import annotations

import copy
import logging
import re
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from docx.oxml.ns import qn
from lxml import etree

from documents.limits import Deadline, DocumentLimits
from pragmatika_documents.docx_amend import (
    ERR_VERIFICATION,
    PLACEHOLDER_RUN,
    SIGNATURE_LINE,
    W_P,
    W_PPR,
    W_R,
    W_RPR,
    W_T,
    W_TC,
    W_TR,
    W_VAL,
    AmendError,
    _items,
    _open,
    _replace_span,
    _set,
    _text,
)
from pragmatika_documents.docx_appendix import (
    W_SDT,
    W_TBL,
    _has_object,
    linked_header_roots,
    save,
)
from pragmatika_documents.docx_clean import note_parts
from pragmatika_documents.docx_specification import _cells
from pragmatika_documents.form_model import (
    FORMAT_DOCX,
    KIND_BLANK,
    KIND_CELL,
    KIND_CONTROL,
    KIND_DATE,
    KIND_PLACEHOLDER,
    MAX_CURRENT_CHARS,
    MAX_FIELDS,
    MAX_LABEL_CHARS,
    MAX_OCCUPIED,
    PLACEHOLDER_TOKEN,
    SKIP_CONTROL,
    SKIP_SIGNATURE,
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
from pragmatika_documents.package_safety import (
    assert_plain_markup,
    assert_safe_package,
    drop_attached_template,
)

logger = logging.getLogger(__name__)

W_SDT_PR = qn("w:sdtPr")
W_SDT_CONTENT = qn("w:sdtContent")
W_PLACEHOLDER_SHOWN = qn("w:showingPlcHdr")
W_LOCK = qn("w:lock")
W_R_STYLE = qn("w:rStyle")
W_DATE = qn("w:date")
W_FULL_DATE = qn("w:fullDate")
W_DISPLAY_TEXT = qn("w:displayText")
W_VALUE = qn("w:value")
W_FF_DATA = qn("w:ffData")
CONTENT_LOCKS = frozenset({"contentLocked", "sdtContentLocked"})
# Элементы управления, в которых нет простого текста: картинка, оглавление, флажок, повтор.
UNSUPPORTED_CONTROLS = frozenset(
    {"picture", "docPartObj", "docPartList", "checkbox", "group", "repeatingSection", "equation"}
)
LIST_CONTROLS = (qn("w:dropDownList"), qn("w:comboBox"))

# Шапка таблицы данных: столько столбцов и больше; в двух столбцах - подпись и значение.
GRID_MIN_COLUMNS = 3

BLANK_DATE = re.compile(
    r"[«\"“]\s*_+\s*[»\"”]\s*_{2,}\s*(?:20\s*_*|_{2,4})?\s*(?:г(?:ода|\.)?(?!\w))?"
)
HINT_LINE = re.compile(r"^\s*\((?P<hint>[^()]{3,100})\)")
# Слова, с которыми место рядом со словом «директор» - значение, а не подпись.
PERSON_FIELD = re.compile(r"ф\.?\s?и\.?\s?о|фамили|должност|в\s+лице", re.IGNORECASE)


@dataclass(frozen=True)
class _Span:
    """Место внутри абзаца."""

    paragraph: Any
    start: int
    end: int


@dataclass(frozen=True)
class _CellTarget:
    """Ячейка таблицы."""

    node: Any


@dataclass(frozen=True)
class _ControlTarget:
    """Элемент управления содержимым."""

    node: Any


_Target = _Span | _CellTarget | _ControlTarget


class _Scanner:
    """Обходит документ по порядку и нумерует поля."""

    def __init__(self, document: Any, deadline: Deadline) -> None:
        self.scan = FormScan(FORMAT_DOCX)
        self.targets: dict[str, _Target] = {}
        self._deadline = deadline
        self._count = 0
        self.roots = [document.element.body, *linked_header_roots(document)]
        for root in self.roots:
            self._walk(root)

    def _add(
        self,
        target: _Target,
        label: str,
        kind: str,
        current: str = "",
        options: tuple[str, ...] = (),
    ) -> None:
        name = clean_label(label)
        if not has_letters(name):
            if not current:
                self.scan.skip(SKIP_UNLABELLED)
            return
        store, limit = (
            (self.scan.occupied, MAX_OCCUPIED) if current else (self.scan.fields, MAX_FIELDS)
        )
        if len(store) >= limit:
            self.scan.truncated = True
            return
        self._count += 1
        field_id = f"f{self._count}"
        store.append(FormField(field_id, name, kind, current, options))
        self.targets[field_id] = target

    def _walk(self, root: Any) -> None:
        previous = ""
        paragraphs = list(root.iter(W_P))
        for index, paragraph in enumerate(paragraphs):
            self._deadline.tick()
            following = _text(paragraphs[index + 1]) if index + 1 < len(paragraphs) else ""
            self._paragraph(paragraph, previous, following)
            previous = _text(paragraph).strip() or previous
        for table in root.iter(W_TBL):
            self._deadline.check()
            self._table(table)
        for control in root.iter(W_SDT):
            self._control(control)
        for _ in root.iter(W_FF_DATA):
            # Поля формы Word 97-2003: значение хранится отдельно от текста, код их не меняет.
            self.scan.skip(SKIP_CONTROL)

    # ------------------------------------------------------------ абзацы

    def _paragraph(self, paragraph: Any, previous: str, following: str) -> None:
        text = _text(paragraph)
        closed = _control_ranges(paragraph)
        found: list[tuple[int, int, str, str]] = []

        def free(start: int, end: int) -> bool:
            busy = [*closed, *((low, high) for low, high, _, _ in found)]
            return all(end <= low or start >= high for low, high in busy)

        for match in PLACEHOLDER_TOKEN.finditer(text):
            name = next(value for value in match.groups() if value is not None)
            if free(*match.span()):
                found.append((*match.span(), KIND_PLACEHOLDER, name.replace("_", " ")))
        for pattern, kind in ((BLANK_DATE, KIND_DATE), (PLACEHOLDER_RUN, KIND_BLANK)):
            for match in pattern.finditer(text):
                start, end = match.start(), match.start() + len(match.group(0).rstrip())
                if free(start, end):
                    found.append((start, end, kind, ""))
        position = 0
        for start, end, kind, name in sorted(found):
            line_start = text.rfind("\n", 0, start) + 1
            line_end = text.find("\n", start)
            line = text[line_start : line_end if line_end >= 0 else len(text)]
            before = text[max(position, line_start) : start]
            position = end
            if kind == KIND_BLANK and _is_signature(line):
                self.scan.skip(SKIP_SIGNATURE)
                continue
            if not name:
                name = (
                    _near_label(before, text[end:], following)
                    or _own_cell_label(paragraph)
                    or _line_above(previous)
                    # Дата без подписи остаётся просто датой: к чему она относится, решает человек.
                    or ("дата" if kind == KIND_DATE else "")
                )
            self._add(_Span(paragraph, start, end), name, kind)

    # ------------------------------------------------------------ таблицы

    def _table(self, table: Any) -> None:
        rows = [row for row in table if row.tag == W_TR]
        titles = _grid_titles(rows)
        for number, row in enumerate(rows):
            cells = _cells(row)
            texts = [squeeze(_direct_text(cell.node)) for cell in cells]
            row_name = next((text for text in texts if has_letters(text)), "")
            for index, cell in enumerate(cells):
                if cell.continued or not _is_plain(cell.node):
                    continue
                title = titles.get(cell.column) if titles and cell.span == 1 else None
                left = texts[index - 1] if index > 0 else ""
                if title is not None:
                    if number == 0:
                        continue
                    own = row_name if row_name and row_name != texts[index] else ""
                    label = f"{title}: {own}" if own else f"{title}, строка {number}"
                elif index > 0 and has_letters(left) and len(left) <= MAX_LABEL_CHARS:
                    label = left
                else:
                    continue
                if _has_blank(texts[index]) or _has_blank(label):
                    continue  # место внутри ячейки уже найдено как часть абзаца
                # Соседняя ячейка с текстом - значение, только если слева явная подпись.
                explicit = title is not None or left.endswith(":") or len(cells) == 2
                if texts[index] and (not explicit or len(texts[index]) > MAX_CURRENT_CHARS):
                    continue
                self._add(_CellTarget(cell.node), label, KIND_CELL, texts[index])

    # ------------------------------------------------------------ элементы управления

    def _control(self, control: Any) -> None:
        properties = control.find(W_SDT_PR)
        content = control.find(W_SDT_CONTENT)
        if properties is None or content is None:
            return
        kinds = {etree.QName(child).localname for child in properties if _is_element(child)}
        lock = properties.find(W_LOCK)
        nested = next(content.iter(W_SDT, W_TBL, W_TC, W_TR), None) is not None
        paragraphs = [node for node in content.iter(W_P)]
        if nested or kinds & UNSUPPORTED_CONTROLS or len(paragraphs) > 1:
            if "docPartObj" not in kinds and not nested:
                self.scan.skip(SKIP_CONTROL)
            return
        if lock is not None and lock.get(W_VAL) in CONTENT_LOCKS:
            self.scan.skip(SKIP_CONTROL)
            return
        names = [properties.find(qn("w:alias")), properties.find(qn("w:tag"))]
        label = next((n.get(W_VAL) for n in names if n is not None and n.get(W_VAL)), "")
        text = squeeze("".join(node.text or "" for node in content.iter(W_T)))
        shown = properties.find(W_PLACEHOLDER_SHOWN) is not None
        options = tuple(
            entry.get(W_DISPLAY_TEXT) or entry.get(W_VALUE) or ""
            for kind in LIST_CONTROLS[:1]
            for listing in properties.iter(kind)
            for entry in listing
            if entry.get(W_VALUE)
        )
        current = "" if shown else text
        if len(current) <= MAX_CURRENT_CHARS:
            self._add(
                _ControlTarget(control), label or (text if shown else ""), KIND_CONTROL, current,
                options,
            )


def _is_element(node: Any) -> bool:
    return isinstance(node.tag, str)


def _has_blank(text: str) -> bool:
    return bool(PLACEHOLDER_RUN.search(text) or PLACEHOLDER_TOKEN.search(text))


def _is_signature(line: str) -> bool:
    """Строка подписи: место для руки человека, а не для значения."""
    return SIGNATURE_LINE.search(line) is not None and PERSON_FIELD.search(line) is None


def _near_label(before: str, after: str, following: str) -> str:
    """Подпись пустого места: текст слева либо подсказка в скобках справа или строкой ниже."""
    if has_letters(clean_label(before)):
        return before
    hint = HINT_LINE.match(after) or (HINT_LINE.match(following) if not after.strip() else None)
    return "" if hint is None else hint.group("hint")


def _line_above(previous: str) -> str:
    """Строка выше, если она явно ждёт значения («Адрес доставки:»)."""
    return previous if previous.endswith(":") and len(previous) <= MAX_LABEL_CHARS else ""


def _control_ranges(paragraph: Any) -> list[tuple[int, int]]:
    """Места абзаца внутри элементов управления: их заполняет сам элемент."""
    ranges: list[tuple[int, int]] = []
    position = 0
    for node in _items(paragraph):
        length = len(node.text or "") if node.tag == W_T else 1
        parent = node.getparent()
        while parent is not None and parent.tag != W_SDT:
            parent = parent.getparent()
        if parent is not None:
            ranges.append((position, position + length))
        position += length
    return ranges


def _direct_text(cell: Any) -> str:
    """Текст ячейки без вложенных таблиц."""
    return " ".join(_text(child) for child in cell if child.tag == W_P)


def _is_plain(cell: Any) -> bool:
    """В ячейке только обычные абзацы: без таблиц, картинок и элементов управления."""
    return not _has_object(cell) and next(cell.iter(W_TBL, W_SDT), None) is None


def _own_cell_label(paragraph: Any) -> str:
    """Подпись из соседней слева ячейки для места, которое занимает всю свою ячейку."""
    cell = paragraph.getparent()
    row = None if cell is None or cell.tag != W_TC else cell.getparent()
    if row is None or row.tag != W_TR:
        return ""
    nodes = [item.node for item in _cells(row)]
    if cell not in nodes or nodes.index(cell) == 0:
        return ""
    return squeeze(_direct_text(nodes[nodes.index(cell) - 1]))


def _grid_titles(rows: list[Any]) -> dict[int, str]:
    """Названия столбцов таблицы данных; пусто - таблица «подпись и значение»."""
    if len(rows) < 2:
        return {}
    cells = _cells(rows[0])
    texts = [squeeze(_direct_text(cell.node)) for cell in cells]
    if len(cells) < GRID_MIN_COLUMNS or any(cell.span > 1 for cell in cells):
        return {}
    # Первая ячейка шапки бывает «№»; остальные - слова без пустых мест.
    if any(not has_letters(text) or _has_blank(text) for text in texts[1:]) or not texts[0]:
        return {}
    if any(text.endswith(":") for text in texts):
        return {}
    return {cell.column: text for cell, text in zip(cells, texts, strict=True)}


# ---------------------------------------------------------------- запись


def _write_into(container: Any, text: str, fallback: Any | None) -> None:
    """Пишет текст в первый run; остальные текстовые узлы очищаются, оформление остаётся."""
    nodes = list(container.iter(W_T))
    if nodes:
        _set(nodes[0], text)
        for node in nodes[1:]:
            _set(node, "")
        return
    run = etree.SubElement(container, W_R)
    if fallback is not None:
        run.append(copy.deepcopy(fallback))
    _set(etree.SubElement(run, W_T), text)


def _fill_cell(cell: Any, text: str) -> None:
    paragraphs = [child for child in cell if child.tag == W_P]
    for extra in paragraphs[1:]:
        for node in extra.iter(W_T):
            _set(node, "")
    paragraph = paragraphs[0] if paragraphs else etree.SubElement(cell, W_P)
    # У пустой ячейки оформление будущего текста Word хранит в свойствах знака абзаца.
    mark = paragraph.find(f"{W_PPR}/{W_RPR}")
    _write_into(paragraph, text, mark)


def _fill_control(control: Any, text: str) -> None:
    properties = control.find(W_SDT_PR)
    content = control.find(W_SDT_CONTENT)
    shown = properties.find(W_PLACEHOLDER_SHOWN)
    if shown is not None:
        properties.remove(shown)
        for style in list(content.iter(W_R_STYLE)):
            style.getparent().remove(style)  # серый стиль подсказки
    # Привязка к данным вернула бы прежнее значение при открытии файла.
    for binding in [
        node for node in properties if etree.QName(node).localname == "dataBinding"
    ]:
        properties.remove(binding)
    for date in properties.iter(W_DATE):
        date.attrib.pop(W_FULL_DATE, None)
    _write_into(next(content.iter(W_P), content), text, None)


def _apply(targets: dict[str, _Target], accepted: Iterable[Accepted]) -> dict[Any, str]:
    """Записывает значения; возвращает ожидаемый текст изменённых абзацев."""
    expected: dict[Any, str] = {}
    spans: dict[Any, list[tuple[_Span, str]]] = {}
    others: list[tuple[_CellTarget | _ControlTarget, str]] = []
    for item in accepted:
        target = targets[item.field.id]
        if isinstance(target, _Span):
            spans.setdefault(target.paragraph, []).append((target, item.value))
        else:
            others.append((target, item.value))
    # Элементы управления меняют длину текста, поэтому места внутри абзацев пишутся раньше.
    for paragraph, edits in spans.items():
        text = _text(paragraph)
        for span, value in sorted(edits, key=lambda pair: pair[0].start, reverse=True):
            text = text[: span.start] + value + text[span.end :]
            _replace_span(paragraph, span.start, span.end, value)
        expected[paragraph] = text
    for target, value in others:
        if isinstance(target, _CellTarget):
            paragraphs = [child for child in target.node if child.tag == W_P]
            for index, paragraph in enumerate(paragraphs):
                breaks = "\n" * _text(paragraph).count("\n")
                expected[paragraph] = (value if index == 0 else "") + breaks
            _fill_cell(target.node, value)
            continue
        owner = _paragraph_of(target.node)
        if owner is not None:
            before = expected.get(owner, _text(owner))
            old = "".join(node.text or "" for node in target.node.iter(W_T))
            start = _offset_in(owner, target.node)
            expected[owner] = before[:start] + value + before[start + len(old) :]
        _fill_control(target.node, value)
    return expected


def _paragraph_of(control: Any) -> Any | None:
    """Абзац, в котором стоит элемент управления, либо его единственный абзац внутри."""
    parent = control.getparent()
    while parent is not None and parent.tag != W_P:
        parent = parent.getparent()
    return parent if parent is not None else next(control.iter(W_P), None)


def _offset_in(paragraph: Any, control: Any) -> int:
    """С какого знака абзаца начинается текст элемента управления."""
    position = 0
    for node in _items(paragraph):
        if control in node.iterancestors():
            return position
        position += len(node.text or "") if node.tag == W_T else 1
    return position


def _verify(before: list[tuple[Any, str]], expected: dict[Any, str]) -> None:
    """Каждый абзац равен исходному либо ровно ожидаемому после записи.

    Raises:
        AmendError: `verification_failed`.
    """
    for paragraph, text in before:
        # Переносы строк остаются узлами разметки: в сверке сравнивается текст без них.
        wanted = expected.get(paragraph, text)
        if _text(paragraph).replace("\n", "") != wanted.replace("\n", ""):
            raise AmendError(ERR_VERIFICATION, "изменился текст вне заполненных полей")


def _load(data: bytes, limits: DocumentLimits) -> tuple[Any, _Scanner]:
    deadline = Deadline(limits.max_ooxml_seconds)
    document = _open(data, limits, deadline)
    assert_safe_package(data)
    notes = [note.root for note in note_parts(document)]
    assert_plain_markup([document.element.body, *linked_header_roots(document), *notes])
    return document, _Scanner(document, deadline)


def scan_docx(data: bytes, limits: DocumentLimits) -> FormScan:
    """Находит поля формы в docx.

    Raises:
        AmendError: Макросы, внешние связи, непринятые правки, не docx.
        CorruptDocumentError / DocumentTooLargeError: Файл не читается / слишком большой.
    """
    return _load(data, limits)[1].scan


def fill_docx(data: bytes, values: Iterable[FieldValue], limits: DocumentLimits) -> FillResult:
    """Записывает значения в поля копии docx.

    Args:
        data: Исходный файл (не изменяется).
        values: Значения по номерам найденных полей.
        limits: Лимиты разбора.

    Raises:
        AmendError: Как у `scan_docx`, а также `verification_failed`.
        CorruptDocumentError / DocumentTooLargeError: Файл не читается / слишком большой.
    """
    document, scanner = _load(data, limits)
    report = FillReport()
    accepted = accept(scanner.scan, values, report)
    if not accepted:
        finish(scanner.scan, report)
        return FillResult(None, report)
    before = [(node, _text(node)) for root in scanner.roots for node in root.iter(W_P)]
    expected = _apply(scanner.targets, accepted)
    _verify(before, expected)
    drop_attached_template(document)
    report.filled = [{"id": item.field.id, "label": item.field.label} for item in accepted]
    finish(scanner.scan, report)
    logger.info(
        "форма docx: заполнено %d, пропущено %d, осталось %d",
        len(report.filled),
        len(report.skipped),
        len(report.remaining),
    )
    return FillResult(save(document), report)


__all__ = ["fill_docx", "scan_docx"]
