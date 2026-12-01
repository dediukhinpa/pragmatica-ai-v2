"""Очистка копии docx от данных прежней сделки, которых не видно в тексте.

Новая спецификация собирается из присланного договора, и кроме видимого текста в нём есть:

- свойства файла (автор, название, свои поля) и миниатюра первой страницы;
- данные, к которым привязаны элементы управления: при открытии Word вернул бы прежнее значение;
- переменные документа, источник слияния и заготовки текста (glossary);
- коды полей: при обновлении поле показало бы прежний результат, поэтому остаётся только текст
  (номера страниц остаются полями);
- скрытый текст, адреса гиперссылок, описания картинок;
- картинки тела: печати, подписи и фото прежней сделки. Подпись на новом документе ставит
  человек, поэтому они удаляются. Картинки колонтитулов (логотип) остаются и считаются.

Очищается только копия. Значения документа в лог не пишутся.
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from typing import Any

from docx.oxml.ns import qn
from lxml import etree

from pragmatika_documents.docx_amend import (
    W_P,
    W_PPR,
    W_R,
    W_RPR,
    W_T,
    W_VAL,
)
from pragmatika_documents.docx_appendix import (
    MAX_STYLE_DEPTH,
    NOTE_PARTS,
    R_ID,
    W_BASED_ON,
    W_DRAWING,
    W_FLD_CHAR,
    W_FLD_CHAR_TYPE,
    W_OBJECT,
    W_P_STYLE,
    W_PICT,
    W_STYLE_ID,
    _enabled,
)
from pragmatika_documents.limits import OWN_DOCUMENT_MARKER

W_R_STYLE = qn("w:rStyle")
W_VANISH = qn("w:vanish")
W_SPEC_VANISH = qn("w:specVanish")
W_FLD_SIMPLE = qn("w:fldSimple")
W_INSTR = qn("w:instr")
W_INSTR_TEXT = qn("w:instrText")
W_HYPERLINK = qn("w:hyperlink")
W_TOOLTIP = qn("w:tooltip")
W_DATE = qn("w:date")
W_FULL_DATE = qn("w:fullDate")
W_SDT_PR = qn("w:sdtPr")
W_PLACEHOLDER = qn("w:placeholder")
W_TXBX_CONTENT = qn("w:txbxContent")
MC_ALTERNATE = "{http://schemas.openxmlformats.org/markup-compatibility/2006}AlternateContent"
V_TEXT_PATH = "{urn:schemas-microsoft-com:vml}textpath"
OFFICE_TITLE = "{urn:schemas-microsoft-com:office:office}title"

REL_SETTINGS = "/settings"
REL_CORE_PROPERTIES = "/core-properties"
REL_HYPERLINK = "/hyperlink"
# Части пакета, где лежат свойства и вид прежнего документа, и подпись, которая станет неверной.
PACKAGE_RELATIONS = (
    REL_CORE_PROPERTIES,
    "/extended-properties",
    "/custom-properties",
    "/metadata/thumbnail",
    "/digital-signature/origin",
)
# Части документа с данными прежней сделки: привязанные значения и заготовки текста.
DOCUMENT_RELATIONS = ("/customXml", "/glossaryDocument")
# Настройки документа: переменные и источник слияния.
SETTINGS_TAGS = (qn("w:docVars"), qn("w:mailMerge"))
# Поля, которые Word пересчитывает по самому файлу: в них нет данных сделки.
LIVE_FIELDS = frozenset({"PAGE", "NUMPAGES", "SECTION", "SECTIONPAGES"})
# Отметки и списки прежних форм Word: выбор хранится в самом поле, без поля он пропал бы.
CHOICE_FIELDS = frozenset({"FORMCHECKBOX", "FORMDROPDOWN"})
# Описания картинок (имя файла, подсказка) в разметке рисунков и VML.
DESCRIPTION_ATTRIBUTES = ("descr", "title", "alt", OFFICE_TITLE)
DRAWING_NAME_TAGS = frozenset({"docPr", "cNvPr"})
NEUTRAL_NAME = "Изображение"
# Что в скрытом run видно читателю после снятия признака; разметка полей не трогается.
HIDDEN_CONTENT = frozenset(
    {"t", "tab", "br", "cr", "sym", "drawing", "pict", "object", "noBreakHyphen", "softHyphen"}
)

FIELD_BEGIN = "begin"
FIELD_SEPARATE = "separate"
FIELD_END = "end"


@dataclass
class CleanReport:
    """Что снято и что осталось (только числа)."""

    images_removed: int = 0
    images_kept: int = 0
    hidden_removed: int = 0
    choices_kept: int = 0


@dataclass
class _Field:
    """Поле Word: код, узлы разметки и текст внутри кода (в документе не виден)."""

    code: str = ""
    nodes: list[Any] = field(default_factory=list)
    inner: list[Any] = field(default_factory=list)
    in_code: bool = True


@dataclass
class NotePart:
    """Часть со сносками: python-docx хранит её байтами, разметка разбирается отдельно."""

    part: Any
    root: Any

    def store(self) -> None:
        """Возвращает изменённую разметку в файл."""
        # Другого способа заменить байты такой части у python-docx нет.
        self.part._blob = etree.tostring(  # noqa: SLF001
            self.root, xml_declaration=True, encoding="UTF-8", standalone=True
        )


def note_parts(document: Any) -> list[NotePart]:
    """Части со сносками и концевыми сносками документа."""
    found: list[NotePart] = []
    parser = etree.XMLParser(resolve_entities=False, no_network=True)
    suffixes = tuple(suffix for suffix, _, _ in NOTE_PARTS)
    for relation in document.part.rels.values():
        if not relation.is_external and relation.reltype.endswith(suffixes):
            part = relation.target_part
            found.append(NotePart(part, etree.fromstring(part.blob, parser)))
    return found


# ---------------------------------------------------------------- поля Word


def field_name(code: str) -> str:
    """Имя поля: первое слово кода («PAGE», «DOCPROPERTY»)."""
    words = code.split()
    return words[0].upper() if words else ""


def _complex_fields(root: Any) -> Iterator[_Field]:
    """Закрытые составные поля, вложенные раньше внешних."""
    stack: list[_Field] = []
    for node in list(root.iter(W_FLD_CHAR, W_INSTR_TEXT, W_T)):
        if node.tag == W_FLD_CHAR:
            kind = node.get(W_FLD_CHAR_TYPE)
            if kind == FIELD_BEGIN:
                stack.append(_Field(nodes=[node]))
            elif stack and kind == FIELD_SEPARATE:
                stack[-1].in_code = False
                stack[-1].nodes.append(node)
            elif stack and kind == FIELD_END:
                closed = stack.pop()
                closed.nodes.append(node)
                yield closed
        elif node.tag == W_INSTR_TEXT:
            if stack:
                stack[-1].code += node.text or ""
                stack[-1].nodes.append(node)
        else:
            # Текст внутри кода (результат вложенного поля) Word не показывает.
            for outer in stack:
                if outer.in_code:
                    outer.inner.append(node)


def field_codes(root: Any) -> Iterator[str]:
    """Коды всех полей разметки, простых и составных."""
    for simple in root.iter(W_FLD_SIMPLE):
        yield simple.get(W_INSTR) or ""
    for found in _complex_fields(root):
        yield found.code


def _remove(node: Any) -> None:
    """Убирает узел, если он ещё в дереве."""
    parent = node.getparent()
    if parent is not None:
        parent.remove(node)


def _unwrap(node: Any) -> None:
    """Заменяет узел его содержимым."""
    for child in list(node):
        node.addprevious(child)
    _remove(node)


def flatten_fields(root: Any) -> int:
    """Превращает поля в обычный текст; возвращает число оставленных отметок и списков."""
    choices = 0
    for simple in list(root.iter(W_FLD_SIMPLE)):
        name = field_name(simple.get(W_INSTR) or "")
        choices += name in CHOICE_FIELDS
        if name not in LIVE_FIELDS | CHOICE_FIELDS:
            _unwrap(simple)
    for found in list(_complex_fields(root)):
        name = field_name(found.code)
        choices += name in CHOICE_FIELDS
        if name not in LIVE_FIELDS | CHOICE_FIELDS:
            for node in [*found.nodes, *found.inner]:
                _remove(node)
    return choices


# ---------------------------------------------------------------- скрытый текст


def _hidden_styles(document: Any) -> set[str]:
    """Стили абзаца и текста, в которых текст скрыт (с учётом наследования)."""
    styles = {
        style.get(W_STYLE_ID): style for style in document.styles.element.iter(qn("w:style"))
    }
    hidden: set[str] = set()
    for style_id, found in styles.items():
        style: Any | None = found
        for _ in range(MAX_STYLE_DEPTH):
            if style is None:
                break
            own = style.find(f"{W_RPR}/{W_VANISH}")
            if own is not None:
                if _enabled(own):
                    hidden.add(style_id)
                break
            base = style.find(W_BASED_ON)
            style = None if base is None else styles.get(base.get(W_VAL))
    return hidden


def _is_hidden(run: Any, styles: set[str]) -> bool:
    """Текст run скрыт: сам, через стиль текста или стиль абзаца."""
    properties = run.find(W_RPR)
    if properties is not None:
        own = properties.find(W_VANISH)
        special = properties.find(W_SPEC_VANISH)
        if own is not None or special is not None:
            return _enabled(own) or _enabled(special)
        reference = properties.find(W_R_STYLE)
        if reference is not None and reference.get(W_VAL) in styles:
            return True
    paragraph = run.getparent()
    while paragraph is not None and paragraph.tag != W_P:
        paragraph = paragraph.getparent()
    named = None if paragraph is None else paragraph.find(f"{W_PPR}/{W_P_STYLE}")
    return named is not None and named.get(W_VAL) in styles


def drop_hidden_text(roots: Iterable[Any], styles: set[str]) -> int:
    """Удаляет скрытый текст: в новом документе его никто не проверит глазами."""
    removed = 0
    for root in roots:
        for run in list(root.iter(W_R)):
            if not _is_hidden(run, styles):
                continue
            content = [
                child
                for child in run
                if isinstance(child.tag, str) and etree.QName(child).localname in HIDDEN_CONTENT
            ]
            removed += bool(content)
            for child in content:
                run.remove(child)
    return removed


# ---------------------------------------------------------------- привязки, ссылки, картинки


def _unbind(root: Any) -> None:
    """Снимает привязки элементов управления, прежние даты и ссылки на заготовки текста."""
    for properties in list(root.iter(W_SDT_PR)):
        for node in list(properties):
            if not isinstance(node.tag, str):
                continue
            if etree.QName(node).localname == "dataBinding" or node.tag == W_PLACEHOLDER:
                properties.remove(node)
        for date in properties.iter(W_DATE):
            date.attrib.pop(W_FULL_DATE, None)


def _drop_targets(part: Any, root: Any) -> None:
    """Убирает адреса гиперссылок: видимый текст остаётся, невидимый адрес - нет."""
    for link in root.iter(W_HYPERLINK):
        link.attrib.pop(R_ID, None)
        link.attrib.pop(W_TOOLTIP, None)
    used = {value for node in root.iter() for value in node.attrib.values()}
    for rel_id, relation in list(part.rels.items()):
        if relation.reltype.endswith(REL_HYPERLINK) and rel_id not in used:
            part.rels.pop(rel_id)


def _drop_descriptions(root: Any) -> None:
    """Убирает описания и имена картинок: в них бывают имена файлов прежней сделки."""
    for node in root.iter():
        if not isinstance(node.tag, str):
            continue
        name = etree.QName(node).localname
        if name in DRAWING_NAME_TAGS:
            node.set("name", NEUTRAL_NAME)
        if name in DRAWING_NAME_TAGS or name in ("shape", "imagedata", "rect", "line"):
            for attribute in DESCRIPTION_ATTRIBUTES:
                node.attrib.pop(attribute, None)


def _pictures(root: Any) -> list[Any]:
    """Картинки и вложенные объекты; вариант для старых версий Word считается той же картинкой."""
    found: dict[Any, None] = {}
    for node in root.iter(W_DRAWING, W_PICT, W_OBJECT):
        outer = next((item for item in node.iterancestors(MC_ALTERNATE)), None)
        found.setdefault(node if outer is None else outer)
    return list(found)


def _drop_pictures(body: Any) -> int:
    """Удаляет картинки тела; надписи с текстом остаются, их текст обработан отдельно."""
    removed = 0
    for node in _pictures(body):
        if next(node.iter(W_TXBX_CONTENT), None) is None:
            _remove(node)
            removed += 1
    return removed


def watermark_texts(root: Any) -> list[str]:
    """Текст подложек (водяных знаков): он хранится не в абзацах."""
    return [text for node in root.iter(V_TEXT_PATH) if (text := node.get("string") or "").strip()]


# ---------------------------------------------------------------- части файла


def _drop_package_data(document: Any) -> None:
    """Снимает свойства, миниатюру, привязанные данные, заготовки и настройки слияния.

    Метка нашего документа сохраняется: по ней сервис узнаёт собственные шаблоны, данных сделки
    в ней нет.
    """
    own = OWN_DOCUMENT_MARKER in (document.core_properties.category or "")
    package = document.part.package
    for rel_id, relation in list(package.rels.items()):
        if relation.reltype.endswith(PACKAGE_RELATIONS):
            package.rels.pop(rel_id)
    if own:
        # Свойства создаются заново: в них остаётся только метка.
        properties = document.core_properties
        properties.author = ""
        properties.title = ""
        properties.last_modified_by = ""
        properties.category = OWN_DOCUMENT_MARKER
    relations = document.part.rels
    for rel_id, relation in list(relations.items()):
        if relation.reltype.endswith(DOCUMENT_RELATIONS):
            relations.pop(rel_id)
        elif relation.reltype.endswith(REL_SETTINGS) and not relation.is_external:
            for node in list(relation.target_part.element.iter(*SETTINGS_TAGS)):
                _remove(node)


def normalize_text(document: Any, roots: Iterable[Any], report: CleanReport) -> None:
    """Оставляет в разметке ровно то, что видит читатель: до поиска спецификации.

    Args:
        document: Документ (копия).
        roots: Тело, колонтитулы и сноски.
        report: Отчёт, в который добавляются числа.
    """
    markup = list(roots)
    for root in markup:
        report.choices_kept += flatten_fields(root)
    report.hidden_removed += drop_hidden_text(markup, _hidden_styles(document))


def drop_invisible_data(
    document: Any, headers: Iterable[Any], notes: Iterable[NotePart], report: CleanReport
) -> None:
    """Убирает невидимые данные и картинки прежней сделки из готовой копии.

    Args:
        document: Вырезанная спецификация.
        headers: Части колонтитулов, на которые она ссылается.
        notes: Части сносок.
        report: Отчёт, в который добавляются числа.
    """
    body = document.element.body
    report.images_removed += _drop_pictures(body)
    owners = [(document.part, document.element)]
    owners.extend((part, part.element) for part in headers)
    owners.extend((note.part, note.root) for note in notes)
    for part, root in owners:
        _unbind(root)
        _drop_targets(part, root)
        _drop_descriptions(root)
        report.images_kept += len(_pictures(root))
    _drop_package_data(document)


__all__ = [
    "CleanReport",
    "NotePart",
    "drop_invisible_data",
    "field_codes",
    "field_name",
    "flatten_fields",
    "normalize_text",
    "note_parts",
    "watermark_texts",
]
