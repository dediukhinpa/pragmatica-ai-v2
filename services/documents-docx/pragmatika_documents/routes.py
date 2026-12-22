"""Маршруты `/docx/*`: дополнение договора, блок стороны, подписант, вид договора.

Перенесены из прежнего сервиса документов Прагматики без изменения поведения: те же входы
(JSON с base64 и multipart `file` + `params`), те же ответы и коды отказов. Общий разбор тела,
очередь и выдача результата (в том числе на общий том) даёт платформенный `file_route`; здесь
только модели параметров, сами операции и отображение ошибок в HTTP.
"""

from __future__ import annotations

import base64
import logging
import tempfile
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, BinaryIO, Literal

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from openpyxl.utils.exceptions import InvalidFileException
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool
from zipfile import BadZipFile

from documents.api import (
    DETAIL_CORRUPT,
    DETAIL_TOO_LARGE,
    HEADER_REJECT_KIND,
    HTTP_TOO_LARGE,
    HTTP_UNAVAILABLE,
    HTTP_UNPROCESSABLE,
    REJECT_KIND_TRANSIENT,
    TRANSIENT_REASONS,
)
from documents.config import Settings
from documents.export import safe_file_name
from documents.file_routes import RESULT_CONTENT_KEY
from documents.models import CorruptDocumentError, DocumentTooLargeError
from documents.office_convert import ERR_SPOOL_UNAVAILABLE, ConversionError, prepare_docx
from documents.priority_gate import PriorityGate
from documents.source import Source, open_source, read_all
from pragmatika_documents.contract_kind import (
    MAX_OWN_VALUE_CHARS,
    MAX_OWN_VALUES,
    MAX_TEMPLATES,
    classify_contract,
)
from pragmatika_documents.docx_amend import (
    DEFAULT_NUMBER_SEPARATOR,
    DOCX_MIME,
    PARTY_CUSTOMER,
    AmendError,
    NumberEdit,
    OwnRequisites,
    amend_counterparty_contract,
    read_party_block,
    validate_number_edit,
)
from pragmatika_documents.docx_appendix import extract_appendix
from pragmatika_documents.docx_pages import document_pages
from pragmatika_documents.pdf_layout import (
    PdfLayoutError,
    Region,
    pdf_crop,
    pdf_layout,
)
from pragmatika_documents.docx_seal import remove_supplier_seal
from pragmatika_documents.docx_signature_block import SignatureParty, add_signature_block
from pragmatika_documents.docx_signatory import SignatoryForms, replace_signatory
from pragmatika_documents.docx_specification import (
    SpecificationDeal,
    SpecificationLine,
    refill_specification,
)
from pragmatika_documents.forms import FORM_MIME_TYPES, fill_form, open_form, scan_form
from pragmatika_documents.form_model import FieldValue
from pragmatika_documents.minpromtorg_index import (
    DEFAULT_REGISTRY_URL,
    DEFAULT_USER_AGENT,
    RegistryFetchError,
    RegistryFormatError,
    build_registry_index,
    fetch_registry_file,
)
from pragmatika_documents.xls_convert import ERR_MISMATCH, ConversionMismatch, xls_to_xlsx
from pragmatika_documents.xlsx_column import add_price_column

logger = logging.getLogger(__name__)

# Сигнатура платформенного `file_route` (см. `documents.api.FileTools`).
FileRoute = Callable[..., Awaitable[Response]]

ROUTE_AMEND = "/docx/amend"
ROUTE_PARTY_BLOCK = "/docx/party-block"
ROUTE_REPLACE_SIGNATORY = "/docx/replace-signatory"
# «М.П.» стороны поставщика в шаблоне - по просьбе сотрудника (у ИП печати может не быть).
ROUTE_REMOVE_SEAL = "/docx/remove-seal"
# Блок подписей под «Подписи Сторон», если в заполненном документе его нет.
ROUTE_SIGNATURE_BLOCK = "/docx/signature-block"
ROUTE_CLASSIFY = "/docx/classify"
ROUTE_PAGES = "/docx/pages"
# Раскладка страниц PDF-каталога и вырезка областей страницы под фото товаров (задача .63).
ROUTE_PDF_LAYOUT = "/docx/pdf-layout"
ROUTE_PDF_CROP = "/docx/pdf-crop"
# Префикс общий с остальными проектными ручками: по нему их отличают проверки выкатки.
ROUTE_PRICE_COLUMN = "/docx/xlsx-price-column"
# Старый .xls сотрудника в .xlsx с фото и оформлением; результат сверен с исходным файлом.
ROUTE_XLS_TO_XLSX = "/docx/xls-to-xlsx"
# Забор реестра Минпромторга с источника и разбор в индекс по ИНН (суточная задача).
ROUTE_MINPROMTORG_FETCH = "/docx/minpromtorg-fetch"
# Разбор присланного файла реестра в индекс по ИНН (запасной путь: сотрудник прислал XLSX).
ROUTE_MINPROMTORG_INDEX = "/docx/minpromtorg-index"
# Приложение № 1 нашего шаблона отдельным файлом и новая спецификация по присланной форме.
ROUTE_APPENDIX = "/docx/appendix-extract"
ROUTE_SPEC_REFILL = "/docx/spec-refill"
# Поля присланной формы (docx, doc, rtf, xlsx) и их заполнение.
ROUTE_FORM_FIELDS = "/docx/form-fields"
ROUTE_FORM_FILL = "/docx/form-fill"
# Все маршруты пакета: по ним проверка маршрутов и тесты отличают проектные ручки.
DOCX_ROUTES = (
    ROUTE_AMEND,
    ROUTE_PARTY_BLOCK,
    ROUTE_REPLACE_SIGNATORY,
    ROUTE_REMOVE_SEAL,
    ROUTE_SIGNATURE_BLOCK,
    ROUTE_CLASSIFY,
    ROUTE_PAGES,
    ROUTE_PDF_LAYOUT,
    ROUTE_PDF_CROP,
    ROUTE_PRICE_COLUMN,
    ROUTE_XLS_TO_XLSX,
    ROUTE_MINPROMTORG_FETCH,
    ROUTE_MINPROMTORG_INDEX,
    ROUTE_APPENDIX,
    ROUTE_SPEC_REFILL,
    ROUTE_FORM_FIELDS,
    ROUTE_FORM_FILL,
)
# Коды отказов ручек реестра (машинные, без значений наружу).
ERR_REGISTRY_FETCH = "registry_fetch_failed"
ERR_REGISTRY_FORMAT = "registry_format"
ERR_BAD_REQUEST = "bad_request"
MAX_SIGNATORY_FORM_CHARS = 200
# Строка блока подписей (наименование, должность, ФИО).
MAX_SIGNATURE_LINE_CHARS = 500
MAX_COLUMN_TITLE_CHARS = 100
MAX_PRICE_FACTOR = 100
# Пределы запроса новых ручек; смысл значений проверяют сами операции.
MAX_SPEC_LINES = 500
MAX_FORM_VALUES = 300
MAX_CROP_REGIONS = 400
MAX_PARAM_CHARS = 4000
# Параметры /docx/spec-refill, которые без изменений переходят в данные новой сделки.
DEAL_PARAMS = {
    "total",
    "total_text",
    "total_words",
    "vat_rate",
    "vat_sum",
    "spec_number",
    "spec_date",
    "contract_number",
    "contract_date",
}


class OwnRequisitesModel(BaseModel):
    """Наши данные для стороны заказчика: наименование и строки реквизитов."""

    name: str = Field(min_length=1)
    lines: list[str] = Field(default_factory=list)


class NumberEditModel(BaseModel):
    """Просьба поправить номер договора (`number_edit`): допись или замена.

    Режим и текст проверяет код (`validate_number_edit`), а не схема: отказ приходит в виде
    `422 {"detail": {"error": "bad_request"}}`, как и остальные отказы /docx/amend.
    """

    mode: str
    text: str
    separator: str = DEFAULT_NUMBER_SEPARATOR


class AmendContractParams(BaseModel):
    """Параметры /docx/amend без файла: поле `params` multipart-входа и часть JSON-тела.

    Номер договора по умолчанию не меняется: он правится только при `number_edit` (решение
    владельца 19.11.2026). Поля «наш номер» нет; старый вызов с `our_number` не падает: лишние
    поля принимаются и игнорируются, а обработчик пишет в журнал только их имена
    (`extra="allow"`, значения в журнал не попадают). `party` - в чей блок вписываются
    реквизиты (`customer` по умолчанию | `executor`); значение проверяет код.
    """

    model_config = ConfigDict(extra="allow")

    file_name: str = Field(min_length=1)
    own_requisites: OwnRequisitesModel | None = None
    party: str = PARTY_CUSTOMER
    number_edit: NumberEditModel | None = None


class AmendContractRequest(AmendContractParams):
    """Тело /docx/amend: договор исполнителя и наши реквизиты."""

    content_base64: str


class PartyBlockParams(BaseModel):
    """Параметры /docx/party-block без файла: роль стороны («Заказчик»)."""

    role: str = Field(min_length=1)


class PartyBlockRequest(PartyBlockParams):
    """Тело /docx/party-block: документ и роль стороны («Заказчик»)."""

    content_base64: str


class ReplaceSignatoryParams(BaseModel):
    """Параметры /docx/replace-signatory без файла: новый подписант нашей стороны в формах."""

    nominative_short: str = Field(min_length=1, max_length=MAX_SIGNATORY_FORM_CHARS)
    nominative_reversed: str = Field(min_length=1, max_length=MAX_SIGNATORY_FORM_CHARS)
    genitive_full: str = Field(min_length=1, max_length=MAX_SIGNATORY_FORM_CHARS)
    genitive_short: str = Field(min_length=1, max_length=MAX_SIGNATORY_FORM_CHARS)


class ReplaceSignatoryRequest(ReplaceSignatoryParams):
    """Тело /docx/replace-signatory: шаблон договора и формы подписанта."""

    content_base64: str


class RemoveSealParams(BaseModel):
    """Параметры /docx/remove-seal без файла: параметров нет, сторона поставщика по шаблону."""


class RemoveSealRequest(RemoveSealParams):
    """Тело /docx/remove-seal: шаблон договора, спецификации или NDA."""

    content_base64: str


class SignaturePartyModel(BaseModel):
    """Сторона в блоке подписей: готовые строки (значение или маркер пропуска)."""

    name: str = Field(min_length=1, max_length=MAX_SIGNATURE_LINE_CHARS)
    position: str = Field(min_length=1, max_length=MAX_SIGNATURE_LINE_CHARS)
    signatory: str = Field(min_length=1, max_length=MAX_SIGNATURE_LINE_CHARS)


class SignatureBlockParams(BaseModel):
    """Параметры /docx/signature-block без файла: стороны и нужна ли «М.П.» контрагента."""

    own: SignaturePartyModel
    counterparty: SignaturePartyModel
    counterparty_seal: bool = True


class SignatureBlockRequest(SignatureBlockParams):
    """Тело /docx/signature-block: заполненный договор или NDA и стороны."""

    content_base64: str


class ClassifyContractParams(BaseModel):
    """Параметры /docx/classify без файла: наши шаблоны и наши юрлица (ИНН, наименования).

    Шаблоны сервис не монтирует: их читает ядро и присылает байтами (не больше MAX_TEMPLATES).
    """

    file_name: str = Field(min_length=1)
    templates_base64: list[str] = Field(default_factory=list, max_length=MAX_TEMPLATES)
    own_inns: list[str] = Field(default_factory=list, max_length=MAX_OWN_VALUES)
    own_names: list[str] = Field(default_factory=list, max_length=MAX_OWN_VALUES)


class ClassifyContractRequest(ClassifyContractParams):
    """Тело /docx/classify: присланный договор и параметры."""

    content_base64: str


class PagesParams(BaseModel):
    """Параметры /docx/pages без файла: имя файла нужно лишь для журнала, поэтому необязательно."""

    file_name: str = ""


class PagesRequest(PagesParams):
    """Тело /docx/pages: документ (docx, .doc или RTF) в base64."""

    content_base64: str


class PdfLayoutParams(BaseModel):
    """Параметры /docx/pdf-layout без файла: имя нужно лишь для журнала."""

    file_name: str = ""


class PdfLayoutRequest(PdfLayoutParams):
    """Тело /docx/pdf-layout: PDF в base64."""

    content_base64: str


class CropRegionModel(BaseModel):
    """Область страницы: пункты PDF, начало слева сверху."""

    id: str = Field(min_length=1, max_length=80)
    page: int = Field(ge=1)
    x0: float
    top: float
    x1: float
    bottom: float


class PdfCropParams(BaseModel):
    """Параметры /docx/pdf-crop: области и обрезка светлой подложки."""

    file_name: str = ""
    regions: list[CropRegionModel] = Field(max_length=MAX_CROP_REGIONS)
    trim: bool = True
    format: Literal["png", "jpeg"] = "png"


class PdfCropRequest(PdfCropParams):
    """Тело /docx/pdf-crop: PDF в base64 и области."""

    content_base64: str


class PriceColumnParams(BaseModel):
    """Параметры колонки «цена × коэффициент»: имя файла, заголовок и коэффициент."""

    file_name: str = Field(min_length=1)
    title: str = Field(min_length=1, max_length=MAX_COLUMN_TITLE_CHARS)
    factor: float = Field(gt=0, le=MAX_PRICE_FACTOR)


class PriceColumnRequest(PriceColumnParams):
    """Тело запроса новой колонки цены: xlsx в base64."""

    content_base64: str


class XlsToXlsxParams(BaseModel):
    """Параметры /docx/xls-to-xlsx: имя файла нужно лишь для журнала."""

    file_name: str = ""


class XlsToXlsxRequest(XlsToXlsxParams):
    """Тело /docx/xls-to-xlsx: .xls в base64."""

    content_base64: str


class AppendixParams(BaseModel):
    """Параметры /docx/appendix-extract: имя файла и номер приложения."""

    file_name: str = Field(min_length=1)
    number: int


class AppendixRequest(AppendixParams):
    """Тело /docx/appendix-extract: наш шаблон договора в base64."""

    content_base64: str


class SpecificationLineModel(BaseModel):
    """Позиция новой спецификации: значения посчитаны ядром."""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(max_length=MAX_PARAM_CHARS)
    quantity: str = Field(max_length=MAX_PARAM_CHARS)
    unit_price: str = Field(max_length=MAX_PARAM_CHARS)
    line_sum: str = Field(max_length=MAX_PARAM_CHARS)
    characteristics: str | None = Field(default=None, max_length=MAX_PARAM_CHARS)
    term: str | None = Field(default=None, max_length=MAX_PARAM_CHARS)


class SpecRefillParams(BaseModel):
    """Параметры /docx/spec-refill: данные новой сделки; нет значения - встанет маркер."""

    model_config = ConfigDict(extra="forbid")

    file_name: str = Field(min_length=1)
    appendix_number: int | None = None
    lines: list[SpecificationLineModel] = Field(min_length=1, max_length=MAX_SPEC_LINES)
    total: str = Field(min_length=1, max_length=MAX_PARAM_CHARS)
    total_text: str = Field(min_length=1, max_length=MAX_PARAM_CHARS)
    total_words: str | None = Field(default=None, max_length=MAX_PARAM_CHARS)
    vat_rate: str | None = Field(default=None, max_length=MAX_PARAM_CHARS)
    vat_sum: str | None = Field(default=None, max_length=MAX_PARAM_CHARS)
    spec_number: str | None = Field(default=None, max_length=MAX_PARAM_CHARS)
    spec_date: str | None = Field(default=None, max_length=MAX_PARAM_CHARS)
    contract_number: str | None = Field(default=None, max_length=MAX_PARAM_CHARS)
    contract_date: str | None = Field(default=None, max_length=MAX_PARAM_CHARS)


class SpecRefillRequest(SpecRefillParams):
    """Тело /docx/spec-refill: присланный договор и данные новой сделки."""

    content_base64: str


class FormFieldsParams(BaseModel):
    """Параметры /docx/form-fields: имя файла (формат определяется по содержимому)."""

    file_name: str = Field(min_length=1)


class FormFieldsRequest(FormFieldsParams):
    """Тело /docx/form-fields: присланная форма в base64."""

    content_base64: str


class FormValueModel(BaseModel):
    """Значение поля формы; `replace_current` - только для замены именно этого значения."""

    model_config = ConfigDict(extra="forbid")

    id: str = Field(max_length=MAX_PARAM_CHARS)
    label: str = Field(max_length=MAX_PARAM_CHARS)
    value: str = Field(max_length=MAX_PARAM_CHARS)
    replace_current: str | None = Field(default=None, max_length=MAX_PARAM_CHARS)


class FormFillParams(BaseModel):
    """Параметры /docx/form-fill: имя файла и значения по номерам найденных полей."""

    file_name: str = Field(min_length=1)
    values: list[FormValueModel] = Field(min_length=1, max_length=MAX_FORM_VALUES)


class FormFillRequest(FormFillParams):
    """Тело /docx/form-fill: присланная форма и значения."""

    content_base64: str


# Ошибки битого/нечитаемого xlsx при разборе реестра: наружу уходят как 422 registry_format.
_REGISTRY_CORRUPT_ERRORS = (RegistryFormatError, BadZipFile, InvalidFileException)


class RegistryIndexParams(BaseModel):
    """Параметры разбора присланного файла реестра: имя файла."""

    file_name: str = Field(min_length=1)


class RegistryIndexRequest(RegistryIndexParams):
    """Тело запроса разбора реестра: xlsx в base64."""

    content_base64: str


async def _read_json_object(request: Request) -> dict[str, Any]:
    """Тело запроса как объект; пустое или не объект — пустой словарь (все поля опциональны)."""
    try:
        payload = await request.json()
    except (ValueError, TypeError):
        return {}
    return payload if isinstance(payload, dict) else {}


def _fetch_and_index(url: str, user_agent: str) -> dict[str, Any]:
    """Забирает файл реестра во временную папку и строит индекс по ИНН (блокирующе)."""
    with tempfile.TemporaryDirectory(prefix="minpromtorg-") as tmp_dir:
        destination = Path(tmp_dir) / "registry.xlsx"
        fetch_registry_file(destination, url=url, user_agent=user_agent)
        return build_registry_index(destination).as_dict()


def decode_docx(content_base64: str) -> bytes:
    """Байты документа из base64; не base64 - `AmendError` с кодом `bad_request`."""
    try:
        return base64.b64decode(content_base64, validate=True)
    except ValueError as exc:
        raise AmendError(ERR_BAD_REQUEST, "content_base64 не является base64") from exc


PDF_MAGIC = b"%PDF-"
ERR_NOT_PDF = "unsupported_format"
ERR_PDF_UNREADABLE = "conversion_failed"
ERR_CROPS_TOO_LARGE = "crops_too_large"
# Коды отказов вырезки из контракта: остальные причины PdfLayoutError - `bad_request`.
CROP_REFUSAL_CODES = (ERR_PDF_UNREADABLE, ERR_CROPS_TOO_LARGE)


def _require_pdf(data: bytes) -> None:
    """Принимается только PDF: по сигнатуре в начале файла (допускается мусор до 1024 байт)."""
    if PDF_MAGIC not in data[:1024]:
        raise AmendError(ERR_NOT_PDF, "ожидается PDF")


def layout_response(data: bytes) -> dict[str, Any]:
    """Раскладка страниц PDF; отказы разбора - коды `AmendError` (422)."""
    _require_pdf(data)
    try:
        return pdf_layout(data)
    except PdfLayoutError as exc:
        raise AmendError(ERR_PDF_UNREADABLE, str(exc)) from exc


def crop_response(
    data: bytes, regions: list[Any], trim: bool, image_format: str = "png"
) -> dict[str, Any]:
    """Вырезка областей: `{crops: [{id, status, mime_type, content_base64, ...}]}`."""
    _require_pdf(data)
    try:
        crops = pdf_crop(
            data,
            [Region(r.id, r.page, r.x0, r.top, r.x1, r.bottom) for r in regions],
            trim=trim,
            image_format=image_format,
        )
    except PdfLayoutError as exc:
        # Код отказа модуля уходит как есть, если он из контракта; остальное - плохой запрос.
        code = str(exc.args[0]) if exc.args else ERR_BAD_REQUEST
        if code not in CROP_REFUSAL_CODES:
            code = ERR_BAD_REQUEST
        raise AmendError(code, str(exc)) from exc
    return {
        "crops": [
            {
                "id": crop.region_id,
                "status": crop.status,
                **(
                    {
                        "mime_type": crop.mime_type,
                        "content_base64": base64.b64encode(crop.content).decode("ascii"),
                        "width": crop.width,
                        "height": crop.height,
                        "dpi": crop.dpi,
                    }
                    if crop.status == "ok"
                    else {"reason": crop.reason}
                ),
            }
            for crop in crops
        ]
    }


def _stem(file_name: str) -> str:
    """Имя файла без расширения."""
    return file_name.rsplit(".", 1)[0] if "." in file_name else file_name


def amend_refusal(exc: AmendError | ConversionError) -> HTTPException:
    """422 с машинным кодом отказа; текст ошибки со значениями наружу не уходит.

    Нехватка места на томе спула - 503: сбой временный и от файла не зависит.
    """
    if exc.code == ERR_SPOOL_UNAVAILABLE:
        return HTTPException(HTTP_UNAVAILABLE, {"error": exc.code})
    return HTTPException(HTTP_UNPROCESSABLE, {"error": exc.code})


def too_large(exc: DocumentTooLargeError) -> HTTPException:
    """413 с фиксированным текстом; для причин, зависящих от нагрузки, добавляет заголовок."""
    logger.info("разбор отклонён по лимиту: %s", exc.reason)
    headers = (
        {HEADER_REJECT_KIND: REJECT_KIND_TRANSIENT} if exc.reason in TRANSIENT_REASONS else None
    )
    return HTTPException(HTTP_TOO_LARGE, DETAIL_TOO_LARGE, headers=headers)


async def _guarded(call: Awaitable[Response]) -> Response:
    """Ждёт ответ ручки и переводит ошибки документа в HTTP-отказы."""
    try:
        return await call
    except (AmendError, ConversionError) as exc:
        raise amend_refusal(exc) from exc
    except DocumentTooLargeError as exc:
        raise too_large(exc) from exc
    except CorruptDocumentError as exc:
        raise HTTPException(HTTP_UNPROCESSABLE, DETAIL_CORRUPT) from exc


def register_docx_routes(
    app: FastAPI, cfg: Settings, file_route: FileRoute, gate: PriorityGate
) -> None:
    """Регистрирует маршруты `/docx/*` на приложении платформы.

    Args:
        app: Приложение, которое вернул платформенный `create_app`.
        cfg: Настройки сервиса (лимиты разбора).
        file_route: Платформенная ручка с двумя входами (multipart и JSON).
        gate: Очередь договорных заданий (своё место сверх слотов разбора).
    """

    @app.post(ROUTE_AMEND)
    async def amend_contract(request: Request) -> Response:
        """Дополняет договор реквизитами (`party`: заказчик или исполнитель), правит номер.

        Номер договора не меняется, пока не передан `number_edit`. Текст исполнителя не
        удаляется и не заменяется (проверяется после правки). Принимает docx, а также .doc и RTF
        (конвертируются), ответ всегда docx. В ответе `not_found` и `notes` - что найти не
        удалось. Отказ: 422 `{"detail": {"error": "<код>"}}`; время или размер - 413; спул не
        принял файлы - 503 `spool_unavailable`. Схема: `CONTRACT-8y.md`.
        """

        def run(data: Source, body: AmendContractParams, _sink: BinaryIO | None) -> dict[str, Any]:
            if body.model_extra:
                # Старый вызов с «нашим номером» (параметр удалён): игнорируем, значений нет.
                logger.warning(
                    "дополнение договора: лишние поля запроса игнорируются: %s",
                    ",".join(sorted(body.model_extra)),
                )
            # Просьба о номере проверяется до конвертации: плохой текст отклоняется сразу.
            wanted = body.number_edit
            edit = (
                None if wanted is None else NumberEdit(wanted.mode, wanted.text, wanted.separator)
            )
            if edit is not None:
                validate_number_edit(edit)
            # docx правится python-docx целиком в памяти: файл читается разом (договор, не прайс)
            prepared = prepare_docx(read_all(data), cfg.limits)
            own = (
                None
                if body.own_requisites is None
                else OwnRequisites(body.own_requisites.name, tuple(body.own_requisites.lines))
            )
            result = amend_counterparty_contract(
                prepared.content, own, cfg.limits, party=body.party, number_edit=edit
            )
            return {
                "file_name": safe_file_name(_stem(body.file_name), "docx"),
                "mime_type": DOCX_MIME,
                "converted_from": prepared.converted_from,
                **result.report.as_dict(),
                RESULT_CONTENT_KEY: result.content,
            }

        return await _guarded(
            file_route(request, AmendContractRequest, AmendContractParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_PARTY_BLOCK)
    async def party_block(request: Request) -> Response:
        """Читает блок стороны («Заказчик») документа: наименование и строки реквизитов.

        Входы те же, что у `/docx/amend`: JSON (`content_base64`, `role`) и multipart
        `file` + `params` (`{"role": ...}`). Принимает .doc и RTF (конвертируются в docx).
        """

        def run(data: Source, body: PartyBlockParams, _sink: BinaryIO | None) -> dict[str, Any]:
            prepared = prepare_docx(read_all(data), cfg.limits)
            block = read_party_block(prepared.content, body.role, cfg.limits)
            return {"name": block.name, "lines": list(block.lines)}

        return await _guarded(
            file_route(request, PartyBlockRequest, PartyBlockParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_REPLACE_SIGNATORY)
    async def replace_signatory_route(request: Request) -> Response:
        """Подставляет подписанта нашей стороны в шаблон договора вместо напечатанного.

        Прежний подписант определяется по самому шаблону (якоря «в лице ... действующего» и
        строка подписи). Ответ `{file_name, mime_type, content_base64, found, replaced,
        unchanged}`; значений нет. Отказ 422: `signatory_not_found`, `signatory_inconsistent`,
        `signatory_left`, `verification_failed`, `bad_request`.
        """

        def run(
            data: Source, body: ReplaceSignatoryParams, _sink: BinaryIO | None
        ) -> dict[str, Any]:
            prepared = prepare_docx(read_all(data), cfg.limits)
            result = replace_signatory(
                prepared.content,
                SignatoryForms(
                    body.nominative_short,
                    body.nominative_reversed,
                    body.genitive_full,
                    body.genitive_short,
                ),
                cfg.limits,
            )
            return {
                "file_name": "contract.docx",
                "mime_type": DOCX_MIME,
                "found": result.report.found,
                "replaced": result.report.replaced,
                "unchanged": result.report.unchanged,
                RESULT_CONTENT_KEY: result.content,
            }

        return await _guarded(
            file_route(
                request, ReplaceSignatoryRequest, ReplaceSignatoryParams, decode_docx, run, gate
            )
        )

    @app.post(ROUTE_REMOVE_SEAL)
    async def remove_seal_route(request: Request) -> Response:
        """Убирает «М.П.» стороны поставщика из шаблона; сторона заказчика не меняется.

        Сторона отметки определяется по меткам шаблона, блоку стороны и напечатанному ФИО (см.
        `docx_seal`). Ответ `{file_name, mime_type, content_base64, supplier, customer, removed,
        unchanged}`; значений нет. Отказ 422: `seal_ambiguous`, `seal_left`,
        `verification_failed`.
        """

        def run(data: Source, _body: RemoveSealParams, _sink: BinaryIO | None) -> dict[str, Any]:
            prepared = prepare_docx(read_all(data), cfg.limits)
            result = remove_supplier_seal(prepared.content, cfg.limits)
            return {
                "file_name": "template.docx",
                "mime_type": DOCX_MIME,
                "supplier": result.report.supplier,
                "customer": result.report.customer,
                "removed": result.report.removed,
                "unchanged": result.report.unchanged,
                RESULT_CONTENT_KEY: result.content,
            }

        return await _guarded(
            file_route(request, RemoveSealRequest, RemoveSealParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_SIGNATURE_BLOCK)
    async def signature_block_route(request: Request) -> Response:
        """Добавляет блок подписей под «Подписи Сторон», где его нет (`docx_signature_block`).

        Ответ `{file_name, mime_type, content_base64, headings, added}`; значений нет.
        """

        def run(
            data: Source, body: SignatureBlockParams, _sink: BinaryIO | None
        ) -> dict[str, Any]:
            prepared = prepare_docx(read_all(data), cfg.limits)
            result = add_signature_block(
                prepared.content,
                SignatureParty(**body.own.model_dump()),
                SignatureParty(**body.counterparty.model_dump()),
                cfg.limits,
                body.counterparty_seal,
            )
            return {
                "file_name": "document.docx",
                "mime_type": DOCX_MIME,
                "headings": result.report.headings,
                "added": result.report.added,
                RESULT_CONTENT_KEY: result.content,
            }

        return await _guarded(
            file_route(
                request, SignatureBlockRequest, SignatureBlockParams, decode_docx, run, gate
            )
        )

    @app.post(ROUTE_CLASSIFY)
    async def classify_contract_route(request: Request) -> Response:
        """Признак «договор поставщика» кодом: не наш шаблон и сторона исполнителя заполнена.

        Ответ `{verdict, reasons, converted_from}`: `supplier` / `own_template` /
        `our_side_executor` / `unclear`; значений документа в нём нет.
        """

        def run(
            data: Source, body: ClassifyContractParams, _sink: BinaryIO | None
        ) -> dict[str, Any]:
            if any(len(item) > MAX_OWN_VALUE_CHARS for item in [*body.own_inns, *body.own_names]):
                raise AmendError(ERR_BAD_REQUEST, "слишком длинные наши данные")
            prepared = prepare_docx(read_all(data), cfg.limits)
            templates = [decode_docx(item) for item in body.templates_base64]
            kind = classify_contract(
                prepared.content, templates, body.own_inns, body.own_names, cfg.limits
            )
            return {
                "verdict": kind.verdict,
                "reasons": list(kind.reasons),
                "converted_from": prepared.converted_from,
            }

        return await _guarded(
            file_route(
                request, ClassifyContractRequest, ClassifyContractParams, decode_docx, run, gate
            )
        )


    @app.post(ROUTE_PAGES)
    async def pages_route(request: Request) -> Response:
        """Тексты страниц документа по фактической раскладке (рендер LibreOffice в PDF).

        Принимает docx, .doc и RTF. Ответ `{page_count, pages: [{number, text}], truncated}`:
        номера с 1, пустая страница - пустой `text`; страниц не больше 500, текста на страницу
        не больше 20000 знаков, сверх - `truncated: true` (`page_count` остаётся настоящим).
        Отказ: 422 `{"detail": {"error": "<код>"}}`; размер или время - 413; спул не принял
        файлы - 503 `spool_unavailable`. Схема: `CONTRACT-9p.md`.
        """

        def run(data: Source, _body: PagesParams, _sink: BinaryIO | None) -> dict[str, Any]:
            # PDF строится из файла целиком: читаем его разом, как и у остальных договорных ручек
            return document_pages(read_all(data), cfg.limits).as_dict()

        return await _guarded(
            file_route(request, PagesRequest, PagesParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_PDF_LAYOUT)
    async def pdf_layout_route(request: Request) -> Response:
        """Раскладка страниц PDF: строки текста и рамки картинок с координатами.

        Ответ `{page_count, pages: [{number, width, height, lines, images}], truncated}`.
        Отказ: 422 `{"detail": {"error": "<код>"}}`. Схема: `CONTRACT-63.md`.
        """

        def run(data: Source, _body: PdfLayoutParams, _sink: BinaryIO | None) -> dict[str, Any]:
            return layout_response(read_all(data))

        return await _guarded(
            file_route(request, PdfLayoutRequest, PdfLayoutParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_PDF_CROP)
    async def pdf_crop_route(request: Request) -> Response:
        """Вырезает заданные области страниц PDF в PNG (разрешение не выше родного).

        Ответ `{crops: [{id, status, ...}]}`. Схема: `CONTRACT-63.md`.
        """

        def run(data: Source, body: PdfCropParams, _sink: BinaryIO | None) -> dict[str, Any]:
            return crop_response(read_all(data), body.regions, body.trim, body.format)

        return await _guarded(
            file_route(request, PdfCropRequest, PdfCropParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_APPENDIX)
    async def appendix_route(request: Request) -> Response:
        """Вырезает приложение с заданным номером из нашего шаблона договора.

        Ответ `{file_name, mime_type, appendix_number, placeholders}` и файл. Отказ 422:
        `appendix_not_found`, `appendix_ambiguous`, `appendix_unbalanced`. Схема всех ручек
        спецификаций и форм: `CONTRACT-SPEC.md`.
        """

        def run(data: Source, body: AppendixParams, _sink: BinaryIO | None) -> dict[str, Any]:
            result = extract_appendix(read_all(data), body.number, cfg.limits)
            return {
                "file_name": safe_file_name(_stem(body.file_name), "docx"),
                "mime_type": result.mime_type,
                "appendix_number": result.number,
                "placeholders": list(result.placeholders),
                RESULT_CONTENT_KEY: result.content,
            }

        return await _guarded(
            file_route(request, AppendixRequest, AppendixParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_SPEC_REFILL)
    async def spec_refill_route(request: Request) -> Response:
        """Собирает новую спецификацию по форме из присланного договора (docx, .doc, RTF).

        В отчёте названия заполненных полей, пропусков и фрагменты формы, которые нужно
        проверить. Исходный файл не меняется.
        """

        def run(data: Source, body: SpecRefillParams, _sink: BinaryIO | None) -> dict[str, Any]:
            deal = SpecificationDeal(
                lines=tuple(SpecificationLine(**line.model_dump()) for line in body.lines),
                **body.model_dump(include=DEAL_PARAMS),
            )
            prepared = prepare_docx(read_all(data), cfg.limits)
            result = refill_specification(
                prepared.content, deal, cfg.limits, number=body.appendix_number
            )
            return {
                "file_name": safe_file_name(_stem(body.file_name), "docx"),
                "mime_type": result.mime_type,
                "converted_from": prepared.converted_from,
                **result.report.as_dict(),
                RESULT_CONTENT_KEY: result.content,
            }

        return await _guarded(
            file_route(request, SpecRefillRequest, SpecRefillParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_FORM_FIELDS)
    async def form_fields_route(request: Request) -> Response:
        """Находит поля присланной формы (docx, .doc, RTF, xlsx); файл не меняется.

        PDF и скан - 422 `pdf_not_fillable`, прочие форматы - `unsupported_format`.
        """

        def run(data: Source, _body: FormFieldsParams, _sink: BinaryIO | None) -> dict[str, Any]:
            form = open_form(read_all(data), cfg.limits)
            scan = scan_form(form, cfg.limits)
            return {"converted_from": form.converted_from, **scan.as_dict()}

        return await _guarded(
            file_route(request, FormFieldsRequest, FormFieldsParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_FORM_FILL)
    async def form_fill_route(request: Request) -> Response:
        """Записывает значения в поля копии формы; если писать нечего, файла в ответе нет."""

        def run(data: Source, body: FormFillParams, _sink: BinaryIO | None) -> dict[str, Any]:
            form = open_form(read_all(data), cfg.limits)
            values = [FieldValue(**item.model_dump()) for item in body.values]
            result = fill_form(form, values, cfg.limits)
            answer: dict[str, Any] = {
                "file_name": safe_file_name(_stem(body.file_name), form.format),
                "mime_type": FORM_MIME_TYPES[form.format],
                "format": form.format,
                "converted_from": form.converted_from,
                **result.report.as_dict(),
            }
            if result.content is not None:
                answer[RESULT_CONTENT_KEY] = result.content
            return answer

        return await _guarded(
            file_route(request, FormFillRequest, FormFillParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_PRICE_COLUMN)
    async def price_column_route(request: Request) -> Response:
        """Добавляет на листы xlsx колонку «цена × коэффициент», исходные ячейки не меняет.

        Ответ `{sheets: [...], content_base64}`; если цен не нашлось, файла в ответе нет.
        """

        def run(
            data: Source, body: PriceColumnParams, _sink: BinaryIO | None
        ) -> dict[str, Any]:
            result = add_price_column(read_all(data), body.title, body.factor, cfg.limits)
            answer: dict[str, Any] = {"sheets": result.sheets_as_dicts()}
            if any(item.written > 0 for item in result.sheets):
                answer[RESULT_CONTENT_KEY] = result.content
            return answer

        return await _guarded(
            file_route(request, PriceColumnRequest, PriceColumnParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_XLS_TO_XLSX)
    async def xls_to_xlsx_route(request: Request) -> Response:
        """Переводит .xls в .xlsx: фото, формулы и оформление остаются.

        Ответ `{cells, pictures, formulas, warnings, content_base64}`. Результат не совпал с
        исходным файлом - 422 `{"error": "conversion_mismatch", "codes": [...]}`.
        """

        def run(data: Source, _body: XlsToXlsxParams, _sink: BinaryIO | None) -> dict[str, Any]:
            try:
                result = xls_to_xlsx(read_all(data), cfg.limits)
            except ConversionMismatch as exc:
                logger.warning("перевод xls: не совпало: %s", ",".join(exc.codes))
                raise HTTPException(
                    HTTP_UNPROCESSABLE, {"error": ERR_MISMATCH, "codes": exc.codes}
                ) from exc
            return {
                "cells": result.cells,
                "pictures": result.pictures,
                "formulas": result.formulas,
                "warnings": result.warnings,
                RESULT_CONTENT_KEY: result.content,
            }

        return await _guarded(
            file_route(request, XlsToXlsxRequest, XlsToXlsxParams, decode_docx, run, gate)
        )

    @app.post(ROUTE_MINPROMTORG_FETCH)
    async def minpromtorg_fetch_route(request: Request) -> Response:
        """Забирает реестр Минпромторга с источника и отдаёт индекс по ИНН.

        Основной путь обновления (суточная задача). Тело JSON необязательно: `url` и
        `user_agent` переопределяют умолчания. Ответ — `{sheet, row_count, inn_count, by_inn}`.
        Источник не отдал книгу - 503 `registry_fetch_failed`; книга не распознана - 422
        `registry_format`. Разбор блокирующий (~мин), поэтому идёт в пуле потоков.
        """
        payload = await _read_json_object(request)
        url = str(payload.get("url") or DEFAULT_REGISTRY_URL)
        user_agent = str(payload.get("user_agent") or DEFAULT_USER_AGENT)
        try:
            answer = await run_in_threadpool(_fetch_and_index, url, user_agent)
        except RegistryFetchError as exc:
            logger.warning("забор реестра не удался: %s", exc)
            raise HTTPException(HTTP_UNAVAILABLE, {"error": ERR_REGISTRY_FETCH}) from exc
        except _REGISTRY_CORRUPT_ERRORS as exc:
            raise HTTPException(HTTP_UNPROCESSABLE, {"error": ERR_REGISTRY_FORMAT}) from exc
        return JSONResponse(answer)

    @app.post(ROUTE_MINPROMTORG_INDEX)
    async def minpromtorg_index_route(request: Request) -> Response:
        """Разбирает присланный файл реестра (xlsx) в индекс по ИНН (запасной путь).

        Книга не распознана - 422 `registry_format`; размер сверх предела - 413. Ответ тот же,
        что у `minpromtorg-fetch`.
        """

        def run(data: Source, _body: RegistryIndexParams, _sink: BinaryIO | None) -> dict[str, Any]:
            with open_source(data) as handle:
                return build_registry_index(handle).as_dict()

        try:
            return await _guarded(
                file_route(
                    request, RegistryIndexRequest, RegistryIndexParams, decode_docx, run, gate
                )
            )
        except _REGISTRY_CORRUPT_ERRORS as exc:
            raise HTTPException(HTTP_UNPROCESSABLE, {"error": ERR_REGISTRY_FORMAT}) from exc
