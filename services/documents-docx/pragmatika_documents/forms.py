"""Присланная форма любого поддержанного формата: выбор способа по содержимому файла.

Формат определяется по содержимому, а не по имени: docx и xlsx правятся как есть, .doc и RTF
приводятся к docx существующей конвертацией. PDF, в том числе скан, заполнить нельзя: у него
отдельный код отказа, чтобы агент попросил Word или Excel. Прочее - `unsupported_format`.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass

from documents.format_sniff import KIND_PDF, KIND_ZIP, actual_extension, sniff_kind
from documents.limits import DocumentLimits
from documents.office_convert import prepare_docx
from pragmatika_documents.docx_amend import DOCX_MIME, ERR_UNSUPPORTED, AmendError
from pragmatika_documents.form_docx import fill_docx, scan_docx
from pragmatika_documents.form_model import (
    FORMAT_DOCX,
    FORMAT_XLSX,
    FieldValue,
    FillResult,
    FormScan,
)
from pragmatika_documents.form_xlsx import fill_xlsx, scan_xlsx

ERR_PDF = "pdf_not_fillable"
XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
FORM_MIME_TYPES = {FORMAT_DOCX: DOCX_MIME, FORMAT_XLSX: XLSX_MIME}
# Расширение по умолчанию для неопознанного архива: ни Word, ни Excel.
UNKNOWN_EXTENSION = ".zip"
FORMAT_BY_EXTENSION = {".docx": FORMAT_DOCX, ".xlsx": FORMAT_XLSX}


@dataclass(frozen=True)
class Form:
    """Форма, готовая к разбору.

    Attributes:
        content: Байты docx или xlsx.
        format: `docx` или `xlsx`.
        converted_from: `doc` или `rtf`, если файл приведён к docx.
    """

    content: bytes
    format: str
    converted_from: str | None


def open_form(data: bytes, limits: DocumentLimits) -> Form:
    """Определяет формат формы по содержимому и при необходимости приводит её к docx.

    Raises:
        AmendError: `pdf_not_fillable` или `unsupported_format`.
        ConversionError: .doc или RTF не удалось привести к docx.
        DocumentTooLargeError: Файл крупнее предела или не уложился во время.
    """
    kind = sniff_kind(data)
    if kind == KIND_PDF:
        raise AmendError(ERR_PDF, "PDF не заполняется")
    if kind == KIND_ZIP:
        found = FORMAT_BY_EXTENSION.get(actual_extension(data, UNKNOWN_EXTENSION, limits))
        if found is None:
            raise AmendError(ERR_UNSUPPORTED, "формат не заполняется")
        return Form(data, found, None)
    prepared = prepare_docx(data, limits)
    return Form(prepared.content, FORMAT_DOCX, prepared.converted_from)


def scan_form(form: Form, limits: DocumentLimits) -> FormScan:
    """Находит поля формы."""
    scan = scan_docx if form.format == FORMAT_DOCX else scan_xlsx
    return scan(form.content, limits)


def fill_form(form: Form, values: Iterable[FieldValue], limits: DocumentLimits) -> FillResult:
    """Записывает значения в копию формы."""
    fill = fill_docx if form.format == FORMAT_DOCX else fill_xlsx
    return fill(form.content, values, limits)


__all__ = ["ERR_PDF", "FORM_MIME_TYPES", "Form", "fill_form", "open_form", "scan_form"]
