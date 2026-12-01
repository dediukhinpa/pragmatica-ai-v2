"""Приложение договора отдельным файлом: границы по структуре и вырезание без потери оформления.

Граница определяется по структуре, а не на глаз:

- начало - короткая строка «Приложение № N» (или «Спецификация № N» отдельным документом) в
  начале абзаца, таблицы или элемента управления; если такой заголовок стоит с новой страницы
  или раздела, он главнее упоминаний без разрыва;
- конец - заголовок следующего приложения либо конец документа;
- перечень приложений в договоре («Приложение № 1 - Спецификация», «Приложение № 2 - ...») и
  предложения со сказуемым («Приложение № 1 является неотъемлемой частью») заголовками не
  считаются.

Если кандидатов несколько, после начала с новой страницы идёт другой документ без слова
«Приложение» либо заголовок стоит посреди абзаца, файл не собирается: `appendix_ambiguous`.
Угадывать границу нельзя, лишний или потерянный раздел в документе на подпись не заметят.

Вырезание правит копию: из тела убираются чужие блоки, стили, нумерация, таблицы и параметры
страницы остаются. Колонтитулы в Word наследуются от прежних разделов, поэтому унаследованные
ссылки переносятся в первый оставшийся раздел. Картинки, вложения, примечания и сноски
вырезанной части в новый файл не попадают. Содержимое документов в лог не пишется.
"""

from __future__ import annotations

import copy
import io
import logging
import re
from dataclasses import dataclass
from typing import Any

from docx.oxml.ns import qn
from lxml import etree

from documents.limits import Deadline, DocumentLimits
from pragmatika_documents.docx_amend import (
    DOCX_MIME,
    NUMBER_SYMBOL,
    W_BR,
    W_P,
    W_PPR,
    W_SECT_PR,
    W_T,
    W_TYPE,
    W_VAL,
    AmendError,
    _open,
    _owner,
    _text,
)

logger = logging.getLogger(__name__)

ERR_APPENDIX_NOT_FOUND = "appendix_not_found"
ERR_APPENDIX_AMBIGUOUS = "appendix_ambiguous"
ERR_APPENDIX_UNBALANCED = "appendix_unbalanced"

W_TBL = qn("w:tbl")
W_SDT = qn("w:sdt")
W_NUM_PR = qn("w:numPr")
W_PAGE_BREAK_BEFORE = qn("w:pageBreakBefore")
W_P_STYLE = qn("w:pStyle")
W_BASED_ON = qn("w:basedOn")
W_STYLE_ID = qn("w:styleId")
W_ID = qn("w:id")
W_FLD_CHAR = qn("w:fldChar")
W_FLD_CHAR_TYPE = qn("w:fldCharType")
W_DRAWING = qn("w:drawing")
W_PICT = qn("w:pict")
W_OBJECT = qn("w:object")
W_HEADER_REF = qn("w:headerReference")
W_FOOTER_REF = qn("w:footerReference")
R_ID = qn("r:id")

PAGE_BREAK = "page"
# Виды раздела, которые не начинают новую страницу.
SAME_PAGE_SECTIONS = frozenset({"continuous", "nextColumn"})
# Значения логического атрибута Word «выключено».
OFF_VALUES = frozenset({"0", "false", "off"})

# Заголовок - короткая строка; длинная начинается с «Приложение № 1» только в предложении.
MAX_HEADING_CHARS = 160
# Сколько непустых блоков после заголовка приложения просматривается в поисках «Спецификации».
TITLE_ZONE_BLOCKS = 10
# Предел наследования стилей: защита от петли в повреждённом файле.
MAX_STYLE_DEPTH = 20
MAX_APPENDIX_NUMBER = 99

APPENDIX_HEADING = re.compile(
    rf"^\W*приложение\s*(?:{NUMBER_SYMBOL}\s*)?(?P<num>\d{{1,2}})(?![\d.]\d|\d)", re.IGNORECASE
)
SPECIFICATION_TITLE = re.compile(r"^\W*спецификация(?!\w)", re.IGNORECASE)
SPECIFICATION_WORD = re.compile(r"спецификаци", re.IGNORECASE)
SPECIFICATION_NUMBER = re.compile(
    rf"^\W*спецификация\s*{NUMBER_SYMBOL}\s*(?P<num>\d{{1,2}})(?!\d)", re.IGNORECASE
)
# Самостоятельный документ без слова «Приложение»: с новой страницы он делает границу неясной.
OTHER_TITLE = re.compile(
    r"^\W*(?:дополнительное\s+соглашение|соглашение|техническое\s+задание|акт|договор|"
    r"контракт|протокол|доверенность|анкета|заявка)(?!\w)",
    re.IGNORECASE,
)
# Сказуемое: строка - упоминание приложения, а не его заголовок.
REFERENCE = re.compile(
    r"(?<!\w)(?:является|являются|прилага\w+|содержит|составляет|указан\w*|согласован\w*|"
    r"определяет|определены|подписыва\w+|действует|согласно)(?!\w)",
    re.IGNORECASE,
)

KIND_APPENDIX = "appendix"
KIND_SPECIFICATION = "specification"
KIND_OTHER = "other"

PLACEHOLDER = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")
BLOCK_OPEN = re.compile(r"^#(?:if|unless)\s+(?P<name>[^\s=]+)")
BLOCK_CLOSE = re.compile(r"^/(?:if|unless)$")

# Связи, которые снимаются, если разметка на них больше не ссылается: иначе картинки и вложения
# вырезанной части договора уехали бы в новый файл.
PRUNABLE_RELATIONS = (
    "/image",
    "/hyperlink",
    "/oleObject",
    "/package",
    "/chart",
    "/chartEx",
    "/diagramData",
    "/diagramLayout",
    "/diagramQuickStyle",
    "/diagramColors",
    "/diagramDrawing",
    "/header",
    "/footer",
    "/aFChunk",
    "/control",
    "/subDocument",
    "/video",
)
# Примечания рецензентов относятся ко всему договору и в отдельный документ не переносятся.
COMMENT_RELATIONS = (
    "/comments",
    "/commentsExtended",
    "/commentsIds",
    "/commentsExtensible",
    "/people",
)
COMMENT_TAGS = (
    qn("w:commentRangeStart"),
    qn("w:commentRangeEnd"),
    qn("w:commentReference"),
)
# Сноски: часть хранит тексты всего договора, ненужные удаляются.
NOTE_PARTS = (
    ("/footnotes", qn("w:footnote"), qn("w:footnoteReference")),
    ("/endnotes", qn("w:endnote"), qn("w:endnoteReference")),
)
# Парные метки: после вырезания половина пары могла остаться без второй.
RANGE_PAIRS = (
    (qn("w:bookmarkStart"), qn("w:bookmarkEnd")),
    (qn("w:permStart"), qn("w:permEnd")),
)


@dataclass(frozen=True)
class _Heading:
    """Кандидат в границы: место в теле, вид, номер и есть ли перед ним новая страница."""

    index: int
    kind: str
    number: int | None
    breaks: bool


@dataclass(frozen=True)
class Appendix:
    """Вырезанное приложение.

    Attributes:
        content: Новый docx.
        mime_type: Тип файла.
        number: Номер приложения или спецификации из заголовка; None - без номера.
        placeholders: Метки `{{...}}` оставшейся части без повторов, в порядке появления.
    """

    content: bytes
    mime_type: str
    number: int | None
    placeholders: tuple[str, ...]


# ---------------------------------------------------------------- строки и разрывы


def _paragraphs(child: Any) -> list[Any]:
    """Абзацы блока: сам абзац либо все абзацы таблицы или элемента управления."""
    return [child] if child.tag == W_P else list(child.iter(W_P))


def _first_line(child: Any) -> str:
    """Первая непустая строка блока."""
    for paragraph in _paragraphs(child):
        text = _text(paragraph).strip()
        if text:
            return text.split("\n")[0].strip()
    return ""


def _page_parts(paragraph: Any) -> list[str]:
    """Текст абзаца, разделённый разрывами страниц (они стоят внутри run)."""
    parts = [""]
    for node in paragraph.iter(W_T, W_BR):
        if _owner(node) is not paragraph:
            continue
        if node.tag == W_T:
            parts[-1] += node.text or ""
        elif node.get(W_TYPE) == PAGE_BREAK:
            parts.append("")
    return parts


def _enabled(node: Any | None) -> bool:
    """Логическое свойство Word включено (без значения - тоже включено)."""
    return node is not None and (node.get(W_VAL) or "").lower() not in OFF_VALUES


def _section_of(paragraph: Any) -> Any | None:
    """Параметры раздела, который заканчивается этим абзацем."""
    properties = paragraph.find(W_PPR)
    return None if properties is None else properties.find(W_SECT_PR)


def _has_object(child: Any) -> bool:
    """В блоке есть картинка или вложенный объект."""
    return next(child.iter(W_DRAWING, W_PICT, W_OBJECT), None) is not None


def _is_blank(child: Any) -> bool:
    """Пустой абзац или служебный узел (закладка); таблица пустой не считается."""
    if child.tag == W_P:
        return _text(child).strip() == "" and not _has_object(child)
    return child.tag not in (W_TBL, W_SDT)


class _Layout:
    """Блоки тела документа и ответы на вопросы о новых страницах и разделах."""

    def __init__(self, document: Any) -> None:
        self.document = document
        self.body = document.element.body
        self.final_section = self.body.find(W_SECT_PR)
        self.children: list[Any] = [
            child
            for child in self.body
            if isinstance(child.tag, str) and child is not self.final_section
        ]
        self._styles = {
            style.get(W_STYLE_ID): style for style in document.styles.element.iter(qn("w:style"))
        }

    def governing_section(self, index: int) -> Any | None:
        """Параметры раздела, в котором стоит блок: ближайшие после него."""
        for child in self.children[index:]:
            section = _section_of(child) if child.tag == W_P else None
            if section is not None:
                return section
        return self.final_section

    def _style_breaks(self, paragraph: Any) -> bool:
        """«С новой страницы» задано абзацу или его стилю (с учётом наследования)."""
        properties = paragraph.find(W_PPR)
        if properties is None:
            return False
        own = properties.find(W_PAGE_BREAK_BEFORE)
        if own is not None:
            return _enabled(own)
        reference = properties.find(W_P_STYLE)
        style = None if reference is None else self._styles.get(reference.get(W_VAL))
        for _ in range(MAX_STYLE_DEPTH):
            if style is None:
                return False
            found = style.find(f"{W_PPR}/{W_PAGE_BREAK_BEFORE}")
            if found is not None:
                return _enabled(found)
            base = style.find(W_BASED_ON)
            style = None if base is None else self._styles.get(base.get(W_VAL))
        return False

    def starts_page(self, index: int) -> bool:
        """Перед блоком новая страница: разрыв, раздел, свойство абзаца или начало файла."""
        paragraphs = _paragraphs(self.children[index])
        if paragraphs:
            parts = _page_parts(paragraphs[0])
            if len(parts) > 1 and parts[0].strip() == "":
                return True
            if self._style_breaks(paragraphs[0]):
                return True
        for position in range(index - 1, -1, -1):
            previous = self.children[position]
            if previous.tag == W_P:
                if _section_of(previous) is not None:
                    section = self.governing_section(position + 1)
                    kind = None if section is None else section.find(W_TYPE)
                    if kind is None or kind.get(W_VAL) not in SAME_PAGE_SECTIONS:
                        return True
                parts = _page_parts(previous)
                if len(parts) > 1 and parts[-1].strip() == "":
                    return True
            if not _is_blank(previous):
                return False
        return True


# ---------------------------------------------------------------- заголовки и границы


def _is_listed(child: Any) -> bool:
    """Абзац - пункт нумерованного или маркированного списка."""
    properties = child.find(W_PPR) if child.tag == W_P else None
    return properties is not None and properties.find(W_NUM_PR) is not None


def _heading_at(layout: _Layout, index: int) -> _Heading | None:
    """Заголовок приложения, спецификации или другого документа в этом блоке."""
    child = layout.children[index]
    line = _first_line(child)
    if not line or len(line) > MAX_HEADING_CHARS or REFERENCE.search(line):
        return None
    appendix = APPENDIX_HEADING.match(line)
    if appendix is not None:
        kind, number = KIND_APPENDIX, int(appendix.group("num"))
    elif SPECIFICATION_TITLE.match(line):
        found = SPECIFICATION_NUMBER.match(line)
        kind, number = KIND_SPECIFICATION, None if found is None else int(found.group("num"))
    elif OTHER_TITLE.match(line):
        kind, number = KIND_OTHER, None
    else:
        return None
    breaks = layout.starts_page(index)
    # Пункт списка без новой страницы - строка перечня, а не заголовок.
    return None if _is_listed(child) and not breaks else _Heading(index, kind, number, breaks)


def _adjacent(layout: _Layout, left: _Heading, right: _Heading) -> bool:
    """Между двумя строками нет содержимого."""
    return all(_is_blank(child) for child in layout.children[left.index + 1 : right.index])


def _headings(layout: _Layout, deadline: Deadline) -> list[_Heading]:
    """Заголовки документа без строк перечня приложений.

    Raises:
        AmendError: `appendix_ambiguous`, если заголовок стоит после разрыва посреди абзаца:
            такой абзац нельзя поделить между двумя файлами.
    """
    found: list[_Heading] = []
    for index, child in enumerate(layout.children):
        deadline.check()
        if child.tag == W_P:
            parts = _page_parts(child)
            for position, part in enumerate(parts[1:], start=1):
                title = part.strip()
                before = "".join(parts[:position]).strip()
                if before and (
                    APPENDIX_HEADING.match(title) or SPECIFICATION_TITLE.match(title)
                ):
                    raise AmendError(ERR_APPENDIX_AMBIGUOUS, "заголовок посреди абзаца")
        heading = _heading_at(layout, index)
        if heading is not None:
            found.append(heading)
    listed: set[int] = set()
    appendices = [heading for heading in found if heading.kind == KIND_APPENDIX]
    for left, right in zip(appendices, appendices[1:], strict=False):
        # Две строки подряд без содержимого между ними - перечень, даже если он начал страницу.
        if not right.breaks and _adjacent(layout, left, right):
            listed.update((left.index, right.index))
    return [heading for heading in found if heading.index not in listed]


def _preferred(pool: list[_Heading]) -> list[_Heading]:
    """Заголовки с новой страницы главнее упоминаний без разрыва."""
    return [heading for heading in pool if heading.breaks] or pool


def _single(pool: list[_Heading]) -> _Heading:
    """Единственный кандидат; ни одного или несколько - понятный отказ."""
    if not pool:
        raise AmendError(ERR_APPENDIX_NOT_FOUND, "приложение не найдено")
    if len(pool) > 1:
        raise AmendError(ERR_APPENDIX_AMBIGUOUS, "подходящих приложений несколько")
    return pool[0]


def _mentions_specification(
    layout: _Layout, heading: _Heading, headings: list[_Heading]
) -> bool:
    """В заголовке приложения или сразу под ним (до таблицы) есть слово «Спецификация»."""
    stop = min(
        (
            item.index
            for item in headings
            if item.index > heading.index and item.kind == KIND_APPENDIX
        ),
        default=len(layout.children),
    )
    seen = 0
    for child in layout.children[heading.index : stop]:
        if _is_blank(child):
            continue
        if any(SPECIFICATION_WORD.search(_text(item)) for item in _paragraphs(child)):
            return True
        seen += 1
        if child.tag == W_TBL or seen >= TITLE_ZONE_BLOCKS:
            return False
    return False


def _specification_start(
    layout: _Layout, headings: list[_Heading], number: int | None
) -> _Heading:
    """Начало спецификации присланного договора: приложение или отдельный документ."""
    appendices = [heading for heading in headings if heading.kind == KIND_APPENDIX]
    pool: list[_Heading] = []
    for value in sorted({heading.number or 0 for heading in appendices}):
        same = _preferred([heading for heading in appendices if heading.number == value])
        pool.extend(same)
    pool = [heading for heading in pool if _mentions_specification(layout, heading, headings)]
    if not pool:
        pool = _preferred([item for item in headings if item.kind == KIND_SPECIFICATION])
    if number is not None:
        pool = [heading for heading in pool if heading.number == number]
    return _single(pool)


def _end_of(layout: _Layout, headings: list[_Heading], start: _Heading) -> int:
    """Первый блок после приложения: следующее приложение либо конец документа.

    Raises:
        AmendError: `appendix_ambiguous`, если граница не определяется однозначно.
    """
    later = [heading for heading in headings if heading.index > start.index]
    for position, heading in enumerate(later):
        if heading.kind == KIND_APPENDIX:
            if heading.breaks:
                return heading.index
            if heading.number == start.number:
                continue  # упоминание самого себя
            if any(
                item.kind == KIND_APPENDIX and item.breaks and item.number == heading.number
                for item in later[position + 1 :]
            ):
                continue  # упоминание приложения, которое начинается дальше с новой страницы
            if start.breaks:
                raise AmendError(ERR_APPENDIX_AMBIGUOUS, "конец приложения неясен")
            return heading.index
        if heading.breaks:
            raise AmendError(ERR_APPENDIX_AMBIGUOUS, "за приложением другой документ")
        if (
            heading.kind == KIND_SPECIFICATION
            and start.kind == KIND_SPECIFICATION
            and heading.number != start.number
        ):
            raise AmendError(ERR_APPENDIX_AMBIGUOUS, "спецификаций несколько")
    return len(layout.children)


# ---------------------------------------------------------------- вырезание


def _strip_leading_break(child: Any) -> None:
    """Убирает разрыв страницы перед первым текстом: иначе файл начнётся с пустой страницы."""
    paragraphs = _paragraphs(child)
    if not paragraphs:
        return
    for node in list(paragraphs[0].iter(W_T, W_BR)):
        if node.tag == W_T:
            if (node.text or "").strip():
                return
        elif node.get(W_TYPE) == PAGE_BREAK:
            node.getparent().remove(node)


def _strip_trailing_breaks(children: list[Any]) -> None:
    """Убирает разрывы страницы после последнего текста: за приложением больше ничего нет."""
    for child in reversed(children):
        if child.tag != W_P:
            return
        for node in reversed(list(child.iter(W_T, W_BR))):
            if node.tag == W_T:
                if (node.text or "").strip():
                    return
            elif node.get(W_TYPE) == PAGE_BREAK:
                node.getparent().remove(node)
        if _has_object(child):
            return


def _effective_references(layout: _Layout, index: int) -> list[Any]:
    """Колонтитулы раздела с учётом унаследованных от предыдущих разделов."""
    sections = [
        section
        for child in layout.children[:index]
        if child.tag == W_P and (section := _section_of(child)) is not None
    ]
    current = layout.governing_section(index)
    chain = ([] if current is None else [current]) + list(reversed(sections))
    found: dict[tuple[str, str | None], Any] = {}
    for section in chain:
        for reference in section:
            if reference.tag in (W_HEADER_REF, W_FOOTER_REF):
                found.setdefault((reference.tag, reference.get(W_TYPE)), reference)
    return [copy.deepcopy(reference) for reference in found.values()]


def _replace_references(section: Any, references: list[Any]) -> None:
    """Ставит колонтитулы первыми в параметрах раздела: такой порядок требует схема."""
    for reference in [
        node for node in section if node.tag in (W_HEADER_REF, W_FOOTER_REF)
    ]:
        section.remove(reference)
    for position, reference in enumerate(references):
        section.insert(position, reference)


def _check_balance(children: list[Any]) -> None:
    """Поля Word и условные блоки шаблона целиком лежат внутри приложения.

    Raises:
        AmendError: `appendix_unbalanced`.
    """
    fields = 0
    blocks = 0
    for child in children:
        for node in child.iter(W_FLD_CHAR):
            kind = node.get(W_FLD_CHAR_TYPE)
            fields += 1 if kind == "begin" else -1 if kind == "end" else 0
            if fields < 0:
                raise AmendError(ERR_APPENDIX_UNBALANCED, "поле начато вне приложения")
        for paragraph in _paragraphs(child):
            for token in PLACEHOLDER.findall(_text(paragraph)):
                blocks += 1 if BLOCK_OPEN.match(token) else -1 if BLOCK_CLOSE.match(token) else 0
                if blocks < 0:
                    raise AmendError(ERR_APPENDIX_UNBALANCED, "условный блок начат вне приложения")
    if fields or blocks:
        raise AmendError(ERR_APPENDIX_UNBALANCED, "блок не закрыт в приложении")


def _drop_orphan_ranges(body: Any) -> None:
    """Убирает примечания и половины парных меток, вторая половина которых вырезана."""
    for node in list(body.iter(*COMMENT_TAGS)):
        node.getparent().remove(node)
    for opening, closing in RANGE_PAIRS:
        opened = {node.get(W_ID) for node in body.iter(opening)}
        closed = {node.get(W_ID) for node in body.iter(closing)}
        for node in list(body.iter(opening, closing)):
            if node.get(W_ID) not in opened & closed:
                node.getparent().remove(node)


def _prune_notes(document: Any) -> None:
    """Удаляет тексты сносок, на которые оставшаяся часть не ссылается."""
    body = document.element.body
    for relation in list(document.part.rels.values()):
        for suffix, note_tag, reference_tag in NOTE_PARTS:
            if relation.is_external or not relation.reltype.endswith(suffix):
                continue
            part = relation.target_part
            parser = etree.XMLParser(resolve_entities=False, no_network=True)
            root = etree.fromstring(part.blob, parser)
            used = {node.get(W_ID) for node in body.iter(reference_tag)}
            for note in list(root.iter(note_tag)):
                # У служебных сносок (разделители) задан вид: без них Word чинит файл.
                if note.get(W_TYPE) is None and note.get(W_ID) not in used:
                    note.getparent().remove(note)
            # Часть сносок python-docx хранит байтами, другого способа заменить их у неё нет.
            part._blob = etree.tostring(  # noqa: SLF001
                root, xml_declaration=True, encoding="UTF-8", standalone=True
            )


def prune_relations(document: Any) -> None:
    """Снимает связи вырезанной части: сохраняются только части, на которые есть ссылки."""
    used = {
        value for node in document.element.iter() for value in node.attrib.values()
    }
    relations = document.part.rels
    for rel_id, relation in list(relations.items()):
        kind = relation.reltype
        unused = kind.endswith(PRUNABLE_RELATIONS) and rel_id not in used
        if unused or kind.endswith(COMMENT_RELATIONS):
            relations.pop(rel_id)


def cut_range(layout: _Layout, start: int, end: int) -> None:
    """Оставляет в документе только блоки [start, end) со своими параметрами страницы.

    Raises:
        AmendError: `appendix_not_found` (пусто) или `appendix_unbalanced`.
    """
    kept = layout.children[start:end]
    # Кроме самого заголовка в приложении должно что-то быть.
    if sum(1 for child in kept if not _is_blank(child)) <= 1:
        raise AmendError(ERR_APPENDIX_NOT_FOUND, "приложение пустое")
    _check_balance(kept)
    references = _effective_references(layout, start)
    first_section = layout.governing_section(start)
    last_section = layout.governing_section(end - 1)
    final = None if last_section is None else copy.deepcopy(last_section)
    if first_section is last_section:
        if final is not None:
            _replace_references(final, references)
    elif first_section is not None:
        _replace_references(first_section, references)
    if last_section is not None and kept[-1].tag == W_P:
        # Раздел заканчивался последним абзацем: теперь это раздел всего документа.
        if _section_of(kept[-1]) is last_section:
            last_section.getparent().remove(last_section)
    for child in [*layout.children[:start], *layout.children[end:]]:
        layout.body.remove(child)
    if layout.final_section is not None:
        layout.body.remove(layout.final_section)
    if final is not None:
        layout.body.append(final)
    _strip_leading_break(kept[0])
    _strip_trailing_breaks(kept)
    _drop_orphan_ranges(layout.body)
    _prune_notes(layout.document)
    prune_relations(layout.document)


def linked_header_parts(document: Any) -> list[Any]:
    """Части колонтитулов, на которые ссылается документ."""
    parts: list[Any] = []
    for reference in document.element.body.iter(W_HEADER_REF, W_FOOTER_REF):
        part = document.part.related_parts.get(reference.get(R_ID))
        if getattr(part, "element", None) is not None and part not in parts:
            parts.append(part)
    return parts


def linked_header_roots(document: Any) -> list[Any]:
    """Разметка колонтитулов, на которые ссылается документ."""
    return [part.element for part in linked_header_parts(document)]


def _placeholders(document: Any) -> tuple[str, ...]:
    """Имена меток `{{...}}` (у условных блоков - имя условия) без повторов."""
    names: dict[str, None] = {}
    for root in [document.element.body, *linked_header_roots(document)]:
        for paragraph in root.iter(W_P):
            for token in PLACEHOLDER.findall(_text(paragraph)):
                opened = BLOCK_OPEN.match(token)
                if opened is not None:
                    names.setdefault(opened.group("name"))
                elif not BLOCK_CLOSE.match(token):
                    names.setdefault(token)
    return tuple(names)


def save(document: Any) -> bytes:
    """Байты документа."""
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def extract_appendix(data: bytes, number: int, limits: DocumentLimits) -> Appendix:
    """Вырезает приложение с номером `number` из шаблона договора.

    Args:
        data: Шаблон договора (не изменяется).
        number: Номер приложения.
        limits: Лимиты разбора.

    Raises:
        AmendError: `appendix_not_found`, `appendix_ambiguous`, `appendix_unbalanced`,
            `unsupported_format` или `bad_request`.
        CorruptDocumentError / DocumentTooLargeError: Файл не читается / слишком большой.
    """
    if not 1 <= number <= MAX_APPENDIX_NUMBER:
        raise AmendError("bad_request", "номер приложения вне пределов")
    deadline = Deadline(limits.max_ooxml_seconds)
    document = _open(data, limits, deadline)
    layout = _Layout(document)
    headings = _headings(layout, deadline)
    start = _single(
        _preferred(
            [item for item in headings if item.kind == KIND_APPENDIX and item.number == number]
        )
    )
    cut_range(layout, start.index, _end_of(layout, headings, start))
    placeholders = _placeholders(document)
    content = save(document)
    logger.info("приложение вырезано: меток %d, блоков %d", len(placeholders), len(layout.body))
    return Appendix(content, DOCX_MIME, start.number, placeholders)


def keep_specification(document: Any, number: int | None, deadline: Deadline) -> int | None:
    """Оставляет в присланном документе только спецификацию; возвращает её номер.

    Raises:
        AmendError: Спецификация не найдена, их несколько или граница неясна.
    """
    layout = _Layout(document)
    headings = _headings(layout, deadline)
    start = _specification_start(layout, headings, number)
    cut_range(layout, start.index, _end_of(layout, headings, start))
    return start.number


__all__ = [
    "Appendix",
    "ERR_APPENDIX_AMBIGUOUS",
    "ERR_APPENDIX_NOT_FOUND",
    "ERR_APPENDIX_UNBALANCED",
    "extract_appendix",
    "keep_specification",
    "linked_header_parts",
    "linked_header_roots",
    "prune_relations",
    "save",
]
