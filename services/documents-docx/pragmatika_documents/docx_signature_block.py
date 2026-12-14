"""Блок подписей под заголовком «Подписи Сторон» (POST /docx/signature-block).

Часть шаблонов договоров и NDA кончается абзацем «Подписи Сторон:», под которым пусто. По
решению владельца блок добавляет бот: таблица из двух колонок (роль стороны, организация,
должность, строка «____ / И. О. Фамилия», «М.П.»). Правится уже заполненный документ, правило
общее, без привязки к файлам и шаблонам:

- заголовок - абзац целиком («Подписи Сторон», «12. Реквизиты и подписи сторон:»), а не фраза
  внутри текста; заголовков может быть несколько (договор и приложения), каждый проверяется сам;
- блок уже есть, если до следующего приложения или заголовка подписей встречается таблица,
  рисунок или надпись, черта для подписи, «М.П.», фамилия с инициалами, реквизиты, строка роли
  или маркер пропуска: тогда документ не меняется (лучше не добавить, чем задвоить);
- названия сторон берутся из самого документа («именуемое в дальнейшем «Поставщик»»); своя и
  чужая различаются по наименованию в преамбуле, затем по роли;
- шрифт - самый частый в тексте документа.

Значения (наименования, ФИО) в журнал не попадают, только числа.
"""

from __future__ import annotations

import copy
import io
import logging
import re
from collections import Counter
from dataclasses import dataclass
from typing import Any

from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Emu
from docx.text.paragraph import Paragraph

from pragmatika_documents.docx_amend import (
    CUSTOMER_ROLES,
    DOCX_MIME,
    W_P,
    W_TC,
    _open,
    _text,
)
from documents.limits import Deadline, DocumentLimits

logger = logging.getLogger(__name__)

W_TBL = qn("w:tbl")
W_BODY = qn("w:body")
W_SDT_CONTENT = qn("w:sdtContent")
W_SECT_PR = qn("w:sectPr")
W_R = qn("w:r")
W_T = qn("w:t")
#: Рисунки, объекты и надписи: в них может быть готовый блок или картинка подписи
GRAPHIC_TAGS = (qn("w:drawing"), qn("w:pict"), qn("w:object"))

_NUMBERING = r"(?:(?:\d+|[IVXХ]+)(?:\.\d+)*\s*[.)]?\s*)?"
_LEAD_WORD = (
    r"(?:юридические|адреса|адрес|реквизиты|банковские|платежные|платёжные|местонахождение|и)"
)
#: Заголовок блока подписей: весь абзац, а не упоминание внутри предложения
HEADING = re.compile(
    rf"^\s*{_NUMBERING}(?:{_LEAD_WORD}[\s,]+){{0,7}}подписи\s+(?:обеих\s+)?сторон\s*[:.]?\s*$",
    re.IGNORECASE,
)
#: Начало другого раздела: дальше чужой блок подписей и чужие таблицы
NEXT_SECTION = re.compile(
    r"^\s*(?:приложени[еяй]\b|(?:спецификация|техническое\s+задание)\s*(?:№[^а-яё]*)?$)",
    re.IGNORECASE,
)
_ROLE_NAMES = (
    "Заказчик|Исполнитель|Поставщик|Покупатель|Подрядчик|Продавец|Лицензиар|Лицензиат|Клиент|"
    "Производитель|Изготовитель"
)
#: Признаки уже имеющейся подписи или реквизитов сторон
SIGN = re.compile(
    r"_{3,}"
    r"|(?<!\w)[МM]\.\s?[ПP]\.?(?!\w)"
    r"|[А-ЯЁ][а-яё]+(?:-[А-ЯЁ][а-яё]+)?\s+[А-ЯЁ]\.\s?[А-ЯЁ]\."
    r"|[А-ЯЁ]\.\s?[А-ЯЁ]\.\s?[А-ЯЁ][а-яё]+"
    r"|\[ЗАПОЛНИТЬ"
    r"|(?<!\w)(?:ИНН|БИК|ОГРН)(?!\w)"
    r"|\((?:подпись|расшифровка)\)"
    rf"|^\s*(?:(?:От\s+)?(?:{_ROLE_NAMES})[а-я]?|Сторона\s*[12])\s*(?::|$)"
    r"|^\s*(?:[Гг]енеральный\s+)?[Дд]иректор\b",
    re.MULTILINE,
)
#: Определение стороны в преамбуле: «именуемое в дальнейшем «Поставщик»», «(далее - «Заказчик»)»
ROLE_DEFINITION = re.compile(
    r"(?P<anchor>[Ии]менуем(?:ый|ое|ая|ого|ой|ому)(?:\s+(?:в\s+дальнейшем|далее))?"
    r"(?:\s+по\s+тексту(?:\s+(?:договора|соглашения))?)?|[Дд]алее(?:\s+по\s+тексту)?)"
    r"\s*[-–—:,]?\s*[«\"“„]?\s*"
    r"(?P<role>Сторона\s*[12]|[А-ЯЁ][а-яё]+(?:щая|щий)\s+[Сс]торона|[А-ЯЁ][а-яё]+)"
)
#: Слова после «именуем…», которые стороной не являются
NOT_ROLES = frozenset(
    "сторона стороны стороне сторонами договор соглашение товар продукция информация изделия "
    "работы услуги".split()
)
#: После «далее» без «именуем» стороной считается только известная роль
KNOWN_ROLE = re.compile(
    rf"^(?:{_ROLE_NAMES}|Сторона\s*[12]|[А-ЯЁ][а-яё]+(?:щая|щий)\s+[Сс]торона)$"
)
COUNTER_ROLES = {
    "заказчик": "Исполнитель",
    "исполнитель": "Заказчик",
    "покупатель": "Поставщик",
    "поставщик": "Покупатель",
}
DEFAULT_ROLES = ("Сторона 1", "Сторона 2")
#: Окно перед определением роли, в котором ищется наименование стороны
SEGMENT_CHARS = 600
MIN_CORE_CHARS = 3
QUOTED = re.compile(r"[«\"“„]([^«»\"“”„]+)[»\"”“]")
LEGAL_FORMS = re.compile(
    r"общество\s+с\s+ограниченной\s+ответственностью|индивидуальный\s+предприниматель|"
    r"(?:публичное\s+|непубличное\s+)?акционерное\s+общество|(?<!\w)(?:ооо|оао|зао|пао|ао|ип)(?!\w)"
)
UNFILLED = "[заполнить"

SIGNATURE_RULE = "____________________"
SEAL_TEXT = "М.П."
#: Свойства run, которые в блоке подписей не нужны (выделения и пометки образца)
DROPPED_RUN_PROPERTIES = tuple(
    qn(f"w:{name}")
    for name in (
        "rStyle b bCs i iCs u caps smallCaps strike highlight shd color vertAlign vanish"
    ).split()
)
TABLE_BORDERS = ("top", "left", "bottom", "right", "insideH", "insideV")


@dataclass(frozen=True)
class SignatureParty:
    """Сторона в блоке: готовые строки (значение или маркер пропуска)."""

    name: str
    position: str
    signatory: str


@dataclass
class SignatureBlockReport:
    """Что сделано: только числа."""

    headings: int = 0
    added: int = 0


@dataclass(frozen=True)
class SignatureBlockResult:
    """Итог; при `report.added == 0` содержимое - исходные байты."""

    content: bytes
    mime_type: str
    report: SignatureBlockReport


def _normal(text: str) -> str:
    return " ".join(text.split()).casefold().replace("ё", "е")


def _core(name: str) -> str:
    """Отличительная часть наименования: то, что в кавычках, иначе без формы собственности."""
    if _normal(name).find(UNFILLED) >= 0:
        return UNFILLED
    quoted = QUOTED.findall(name)
    core = quoted[-1] if quoted else LEGAL_FORMS.sub(" ", _normal(name))
    core = _normal(core).strip(" ,.«»\"")
    return core if len(core) >= MIN_CORE_CHARS else ""


def _definitions(texts: list[str]) -> list[tuple[str, str]]:
    """Первые две разные роли документа и текст перед каждой (там названа сторона)."""
    joined = "\n".join(texts)
    found: list[tuple[str, str]] = []
    previous = 0
    for match in ROLE_DEFINITION.finditer(joined):
        role = " ".join(match.group("role").split())
        if role.casefold() in NOT_ROLES:
            continue
        if "менуем" not in match.group("anchor") and not KNOWN_ROLE.match(role):
            continue
        if any(role.casefold() == other.casefold() for other, _ in found):
            continue
        segment = joined[max(previous, match.start() - SEGMENT_CHARS) : match.start()]
        found.append((role, _normal(segment)))
        previous = match.end()
        if len(found) == 2:
            break
    return found


def _index_of(definitions: list[tuple[str, str]], core: str) -> int | None:
    """Номер единственного определения, в тексте которого названа сторона."""
    hits = [i for i, (_, segment) in enumerate(definitions) if core and core in segment]
    return hits[0] if len(hits) == 1 else None


def _sides(
    definitions: list[tuple[str, str]], own: SignatureParty, other: SignatureParty
) -> list[tuple[str, SignatureParty]]:
    """Две колонки (роль, сторона) в порядке определения сторон в документе."""
    if not definitions:
        return [(DEFAULT_ROLES[0], own), (DEFAULT_ROLES[1], other)]
    own_index = _index_of(definitions, _core(own.name))
    other_index = _index_of(definitions, _core(other.name))
    if own_index is None and other_index is not None:
        own_index = 1 - other_index
    if own_index is None:
        customers = [
            i for i, (role, _) in enumerate(definitions) if role.casefold() in CUSTOMER_ROLES
        ]
        own_index = customers[0] if customers else 0
    roles = [role for role, _ in definitions]
    if len(roles) == 1:
        # Вторая роль в документе не названа: пара к первой, в порядке «первая - вторая».
        roles.append(COUNTER_ROLES.get(roles[0].casefold(), DEFAULT_ROLES[1]))
    own_column = own_index if own_index in (0, 1) else 0
    parties = [other, other]
    parties[own_column] = own
    return list(zip(roles, parties, strict=True))


def _own_text(element: Any) -> str:
    return "\n".join(_text(p) for p in element.iter(W_P))


def _has_graphics(element: Any) -> bool:
    return next(element.iter(*GRAPHIC_TAGS), None) is not None


def _enclosing_table(paragraph: Any) -> Any | None:
    """Внешняя таблица, в которой лежит абзац."""
    found = None
    current = paragraph.getparent()
    while current is not None:
        if current.tag == W_TBL:
            found = current
        current = current.getparent()
    return found


def _insertion_anchor(heading: Any) -> Any | None:
    """Элемент, после которого пойдёт блок; `None` - блок уже есть в таблице заголовка.

    Заголовок в таблице, где кроме него ничего нет, - это оформление заголовка: смотрим, что
    идёт после таблицы. Любое другое содержимое той же таблицы считается блоком.
    """
    table = _enclosing_table(heading)
    if table is None:
        return heading
    others = [p for p in table.iter(W_P) if p is not heading and _text(p).strip()]
    return None if others or _has_graphics(table) else table


def _block_exists(anchor: Any) -> bool:
    """Есть ли после заголовка таблица, подпись или реквизиты до следующего раздела."""
    if anchor.tag == W_P and _has_graphics(anchor):
        return True
    sibling = anchor.getnext()
    while sibling is not None and sibling.tag != W_SECT_PR:
        if sibling.tag == W_P:
            text = _text(sibling)
            if HEADING.match(text) or NEXT_SECTION.match(text):
                return False
            if _has_graphics(sibling) or SIGN.search(text):
                return True
        elif sibling.tag == W_TBL:
            return True
        elif _own_text(sibling).strip() or _has_graphics(sibling):
            # Элемент управления и прочие контейнеры с содержимым.
            return True
        sibling = sibling.getnext()
    return False


def _body_font(document: Any) -> tuple[Any | None, str | None]:
    """Самые частые по числу символов свойства run и стиль абзаца обычного текста."""
    runs: Counter[bytes] = Counter()
    styles: Counter[str] = Counter()
    samples: dict[bytes, Any] = {}
    for paragraph in document.element.body.iterchildren(W_P):
        length = len(_text(paragraph))
        if not length:
            continue
        properties = paragraph.pPr
        style = properties.style if properties is not None else None
        styles[style or ""] += length
        for run in paragraph.iter(W_R):
            size = sum(len(node.text or "") for node in run.iter(W_T))
            run_properties = run.find(qn("w:rPr"))
            if not size:
                continue
            cleaned = OxmlElement("w:rPr")
            if run_properties is not None:
                for child in run_properties:
                    if child.tag not in DROPPED_RUN_PROPERTIES:
                        cleaned.append(copy.deepcopy(child))
            key = "|".join(
                f"{child.tag}:{sorted(child.attrib.items())}" for child in cleaned
            ).encode()
            runs[key] += size
            samples[key] = cleaned
    font = samples[runs.most_common(1)[0][0]] if runs else None
    style = styles.most_common(1)[0][0] if styles else ""
    return font, style or None


def _fill_cell(
    cell: Any, lines: list[tuple[str, bool]], font: Any | None, style: str | None
) -> None:
    """Строки колонки абзацами: (текст, жирный). Все абзацы держатся вместе."""
    paragraph = cell.paragraphs[0]
    for index, (text, bold) in enumerate(lines):
        if index:
            paragraph = cell.add_paragraph()
        if style is not None:
            paragraph._p.get_or_add_pPr().style = style
        layout = paragraph.paragraph_format
        layout.space_before = layout.space_after = Emu(0)
        layout.first_line_indent = layout.left_indent = layout.right_indent = Emu(0)
        layout.alignment = 0
        layout.keep_with_next = index < len(lines) - 1
        run = paragraph.add_run(text)
        if font is not None:
            run._r.insert(0, copy.deepcopy(font))
        if bold:
            run.bold = True


def _column(role: str, party: SignatureParty, seal: bool) -> list[tuple[str, bool]]:
    lines = [
        (f"{role}:", True),
        (party.name, False),
        (party.position, False),
        ("", False),
        (f"{SIGNATURE_RULE} / {party.signatory}", False),
    ]
    return [*lines, (SEAL_TEXT, False)] if seal else lines


def _hide_borders(table: Any) -> None:
    properties = table._tbl.tblPr
    borders = OxmlElement("w:tblBorders")
    for side in TABLE_BORDERS:
        border = OxmlElement(f"w:{side}")
        border.set(qn("w:val"), "nil")
        borders.append(border)
    layout = OxmlElement("w:tblLayout")
    layout.set(qn("w:type"), "fixed")
    look = properties.find(qn("w:tblLook"))
    for element in (borders, layout):
        if look is None:
            properties.append(element)
        else:
            look.addprevious(element)


def _build_table(
    document: Any,
    columns: list[tuple[str, SignatureParty, bool]],
) -> Any:
    font, style = _body_font(document)
    table = document.add_table(rows=1, cols=len(columns))
    _hide_borders(table)
    row = table.rows[0]
    row._tr.get_or_add_trPr().append(OxmlElement("w:cantSplit"))
    for cell, (role, party, seal) in zip(row.cells, columns, strict=True):
        _fill_cell(cell, _column(role, party, seal), font, style)
    return table._tbl


def add_signature_block(
    data: bytes,
    own: SignatureParty,
    counterparty: SignatureParty,
    limits: DocumentLimits,
    counterparty_seal: bool = True,
) -> SignatureBlockResult:
    """Добавляет блок подписей под каждым заголовком «Подписи Сторон», где его нет.

    Заголовка нет или все блоки на месте - документ не меняется.

    Raises:
        AmendError: формат не правится на месте.
    """
    deadline = Deadline(limits.max_ooxml_seconds)
    document = _open(data, limits, deadline)
    body = document.element.body
    paragraphs = list(body.iter(W_P))
    headings = [
        p
        for p in paragraphs
        if p.getparent().tag in (W_BODY, W_TC, W_SDT_CONTENT) and HEADING.match(_text(p))
    ]
    report = SignatureBlockReport(headings=len(headings))
    targets = []
    for heading in headings:
        anchor = _insertion_anchor(heading)
        if anchor is not None and not _block_exists(anchor):
            targets.append((heading, anchor))
    if not targets:
        return SignatureBlockResult(data, DOCX_MIME, report)
    # Роли берутся из текста до первого заголовка: это преамбула и тело договора.
    head = [_text(p) for p in paragraphs[: paragraphs.index(headings[0])]]
    sides = _sides(_definitions(head), own, counterparty)
    columns = [(role, party, party is own or counterparty_seal) for role, party in sides]
    for heading, anchor in targets:
        deadline.check()
        table = _build_table(document, columns)
        anchor.addnext(table)
        following = table.getnext()
        # Ячейка обязана кончаться абзацем, а соседние таблицы Word склеил бы в одну.
        if following is None or following.tag != W_P:
            table.addnext(OxmlElement("w:p"))
        Paragraph(heading, document).paragraph_format.keep_with_next = True
        report.added += 1
    buffer = io.BytesIO()
    document.save(buffer)
    logger.info("Блок подписей: заголовков %d, добавлено %d", report.headings, report.added)
    return SignatureBlockResult(buffer.getvalue(), DOCX_MIME, report)


__all__ = [
    "SignatureBlockReport",
    "SignatureBlockResult",
    "SignatureParty",
    "add_signature_block",
]
