"""Проверки присланного файла OOXML до правки: макросы, внешние связи, чужие правки.

Общие пределы архива (zip-бомба, размер и число узлов) проверяет платформенный `check_archive`:
эти функции вызываются после него. Обычные гиперссылки разрешены. Внешний шаблон
(`attachedTemplate`) в Word есть у многих безобидных файлов, но через него подгружают чужой код,
поэтому в копии сотруднику эта связь удаляется (`drop_attached_template`). Остальные внешние
связи (картинки по ссылке, OLE, другие книги) и макросы - отказ.
"""

from __future__ import annotations

import io
import logging
import zipfile
import zlib
from typing import Any

from docx.oxml.ns import qn
from lxml import etree

from documents.models import CorruptDocumentError
from pragmatika_documents.docx_amend import AmendError

logger = logging.getLogger(__name__)

ERR_MACROS = "macros_not_allowed"
ERR_EXTERNAL_LINKS = "external_links_not_allowed"
ERR_TRACKED_CHANGES = "tracked_changes"

CONTENT_TYPES_PART = "[Content_Types].xml"
RELS_SUFFIX = ".rels"
MACRO_CONTENT_MARK = b"macroenabled"
# Части, которых в документе без активного содержимого не бывает.
ACTIVE_PART_MARKS = ("vbaproject", "vbadata", "activex/", "macrosheets/")
EXTERNAL_MODE = "external"
REL_ATTACHED_TEMPLATE = "/attachedTemplate"
REL_SETTINGS = "/settings"
# Внешние связи, с которыми файл допускается: ссылка открывается только по щелчку, а внешний
# шаблон убирает `drop_attached_template`.
ALLOWED_EXTERNAL_SUFFIXES = ("/hyperlink", REL_ATTACHED_TEMPLATE)

# Рецензирование: удалённый текст прежней сделки остался бы в файле и виден в режиме правок.
TRACKED_TAGS = (qn("w:ins"), qn("w:del"), qn("w:moveFrom"), qn("w:moveTo"))


def _parse(raw: bytes) -> Any:
    """Разбирает XML без внешних сущностей и обращений в сеть."""
    parser = etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=False)
    try:
        return etree.fromstring(raw, parser)
    except etree.XMLSyntaxError as exc:
        raise CorruptDocumentError("часть файла не читается") from exc


def assert_safe_package(data: bytes) -> None:
    """Отклоняет файл с макросами, активным содержимым или внешними связями.

    Args:
        data: Байты docx или xlsx, уже прошедшие `check_archive`.

    Raises:
        AmendError: `macros_not_allowed` или `external_links_not_allowed`.
        CorruptDocumentError: Архив или связи не читаются.
    """
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            names = archive.namelist()
            lowered = [name.lower() for name in names]
            if any(mark in name for name in lowered for mark in ACTIVE_PART_MARKS):
                raise AmendError(ERR_MACROS, "в файле есть макросы")
            if CONTENT_TYPES_PART in names:
                if MACRO_CONTENT_MARK in archive.read(CONTENT_TYPES_PART).lower():
                    raise AmendError(ERR_MACROS, "тип файла с макросами")
            for name in names:
                if name.lower().endswith(RELS_SUFFIX):
                    _check_relations(archive.read(name))
    except (zipfile.BadZipFile, EOFError, OSError, RuntimeError, zlib.error) as exc:
        raise CorruptDocumentError("архив не читается") from exc


def _check_relations(raw: bytes) -> None:
    """Внешняя связь, кроме разрешённых, - отказ."""
    for relation in _parse(raw):
        if not isinstance(relation.tag, str):
            continue
        if (relation.get("TargetMode") or "").lower() != EXTERNAL_MODE:
            continue
        if not (relation.get("Type") or "").endswith(ALLOWED_EXTERNAL_SUFFIXES):
            raise AmendError(ERR_EXTERNAL_LINKS, "в файле есть внешние связи")


def assert_no_tracked_changes(root: Any) -> None:
    """Отклоняет документ с непринятыми правками (режим рецензирования).

    Raises:
        AmendError: `tracked_changes`.
    """
    if next(root.iter(*TRACKED_TAGS), None) is not None:
        raise AmendError(ERR_TRACKED_CHANGES, "в документе есть непринятые правки")


def drop_attached_template(document: Any) -> None:
    """Убирает из копии документа ссылку на внешний шаблон Word."""
    for owner in list(document.part.rels.values()):
        if owner.is_external or not owner.reltype.endswith(REL_SETTINGS):
            continue
        part = owner.target_part
        for rel_id, relation in list(part.rels.items()):
            if not relation.reltype.endswith(REL_ATTACHED_TEMPLATE):
                continue
            for node in list(part.element.iter(qn("w:attachedTemplate"))):
                node.getparent().remove(node)
            part.rels.pop(rel_id)
            logger.info("из копии документа убрана ссылка на внешний шаблон")


__all__ = [
    "ERR_EXTERNAL_LINKS",
    "ERR_MACROS",
    "ERR_TRACKED_CHANGES",
    "assert_no_tracked_changes",
    "assert_safe_package",
    "drop_attached_template",
]
