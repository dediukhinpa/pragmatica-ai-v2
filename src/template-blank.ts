import { DomainError, extensionOf, isUnfilledPlaceholdersError } from '@business-ai/core';
import type { ChatFile, DocumentRenderer, FileSource, RenderRequest } from '@business-ai/core';
import { looksLikeZip } from './outgoing-guard-common';
import { blankPackage, countTemplateBraces, type PackageKind } from './template-blank-tags';
import { UNFILLED_FIELD_MARKER } from './unfilled-field-marker';

/**
 * Пустой шаблон для сотрудника (patch-147, живой баг: «пустой шаблон NDA» ушёл с сырыми
 * `{{contract_number}}`). Документ Word прогоняется ТЕМ ЖЕ рендером, что сборка документов
 * (`DocumentRenderer`, `/render` сервиса документов): каждое поле - ровно «[ЗАПОЛНИТЬ]», строка
 * таблицы с `{{items.*}}` остаётся одна с маркером в каждой ячейке. Чего рендер не умеет, код
 * делает до и после него:
 * - до: директивы и секции (`{{#if}}`, `{{#unless}}`, `{{/if}}`, `{{#items}}`, `{{^x}}`...)
 *   убираются, текст блоков остаётся (у рендера ветки варианта взаимоисключающие, а в пустом
 *   шаблоне сотрудник выбирает сам); метки, которых рендер не узнаёт (`{{a b}}`, `{{{x}}}`),
 *   сразу становятся маркером;
 * - после: поля там, куда рендер не заходит (сноски, надписи, примечания), - тоже маркер.
 * Книга xlsx у рендера сборки не собирается (он только docx): те же правила применяет код.
 * Последний рубеж - `assertNoTemplateBraces`: в тексте файла не должно остаться `{{` и `}}`.
 */

/** Сколько раз повторяем рендер с дописанными полями: одной достаточно, вторая - страховка. */
const MAX_RENDER_RETRIES = 2;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX_EXTENSION = '.docx';
const DOTX_EXTENSION = '.dotx';
const XLSX_EXTENSION = '.xlsx';

/** Шаблон, из которого собирается пустой файл. */
export interface BlankSource {
  /** Путь шаблона из разрешённого перечня: его же проверяет рендер сборки. */
  path: string;
  content: Uint8Array;
  /** Имя файла для сотрудника; по умолчанию имя шаблона (у .dotx - с расширением .docx). */
  fileName?: string | undefined;
}

/** Журнал событий (`deps.log` агента). */
export type BlankLog = (event: string, fields: Record<string, string | number>) => void;

/** Откуда пустой файл: для события журнала. */
export type BlankOrigin = 'template' | 'specification' | 'supplier_template';

/** Последнее имя пути. */
function baseName(path: string): string {
  return path.split('/').pop() ?? path;
}

/** Имя файла пустого шаблона: .dotx становится документом .docx. */
function blankFileName(source: BlankSource): string {
  const name = source.fileName ?? baseName(source.path);
  return extensionOf(name) === DOTX_EXTENSION
    ? `${name.slice(0, -DOTX_EXTENSION.length)}${DOCX_EXTENSION}`
    : name;
}

/** Вид пакета по расширению шаблона; не Word и не Excel - пустой шаблон не собирается. */
function packageKind(path: string): PackageKind {
  const extension = extensionOf(path);
  if (extension === XLSX_EXTENSION) return 'xlsx';
  if (extension === DOCX_EXTENSION || extension === DOTX_EXTENSION) return 'docx';
  throw new DomainError('invalid_input', 'Пустой шаблон собирается только из docx, dotx и xlsx.');
}

/**
 * Рендер сборки со всеми полями шаблона «[ЗАПОЛНИТЬ]» и без списков: строка с `{{items.*}}`
 * не размножается, а заполняется как обычные поля - одна строка с маркером в каждой ячейке.
 * Поле, о котором код не знал, рендер называет в 422 `unfilled_placeholders`: оно дописывается,
 * сборка повторяется. Рендер повторно назвал уже заполненное поле (оно там, куда рендер не
 * заходит) - `undefined`: собирает код.
 */
async function renderFields(
  renderer: DocumentRenderer,
  request: Omit<RenderRequest, 'data'>,
  labels: readonly string[],
): Promise<Uint8Array | undefined> {
  const fields: Record<string, string> = {};
  for (const label of labels) fields[label] = UNFILLED_FIELD_MARKER;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const file = await renderer.render({ ...request, data: { fields, lists: {} } });
      return file.content;
    } catch (error) {
      if (!isUnfilledPlaceholdersError(error) || attempt >= MAX_RENDER_RETRIES) throw error;
      const fresh = error.missing.filter((label) => fields[label] === undefined);
      if (fresh.length === 0) return undefined;
      for (const label of fresh) fields[label] = UNFILLED_FIELD_MARKER;
    }
  }
}

/**
 * Собрать пустой файл из шаблона: метки - «[ЗАПОЛНИТЬ]», синтаксис убран, затем последний
 * рубеж. Шаблон Word идёт через рендер сборки; если рендер не дотянулся до поля (повторный
 * 422 по уже заполненной метке), файл собирает код по тем же правилам - событие
 * `template_blank_render_fallback`.
 *
 * @throws DomainError `validation_failed` - в файле остались `{{` или `}}` (файл не отправлять).
 */
export async function buildBlankFile(
  renderer: DocumentRenderer,
  source: BlankSource,
  origin: BlankOrigin,
  log?: BlankLog,
): Promise<ChatFile> {
  const kind = packageKind(source.path);
  const name = blankFileName(source);
  if (kind === 'xlsx') {
    const content = blankPackage(source.content, 'xlsx', 'all').bytes;
    return assertNoTemplateBraces({ name, mimeType: XLSX_MIME, content }, origin, log);
  }
  const asDocument = extensionOf(source.path) === DOTX_EXTENSION;
  const prepared = blankPackage(source.content, 'docx', 'render', asDocument);
  const request = {
    template: { kind: 'bytes' as const, content: prepared.bytes },
    templatePath: source.path,
    outputName: name,
  };
  const rendered = await renderFields(renderer, request, prepared.labels);
  if (rendered === undefined) {
    log?.('template_blank_render_fallback', { origin });
  }
  const content = blankPackage(rendered ?? prepared.bytes, 'docx', 'all').bytes;
  return assertNoTemplateBraces({ name, mimeType: DOCX_MIME, content }, origin, log);
}

/**
 * Последний рубеж перед отправкой пустого шаблона: в тексте файла есть `{{` или `}}` - отказ и
 * событие журнала, файл не уходит. Значений и текста файла в событии нет: только откуда файл
 * и сколько пар скобок.
 */
export function assertNoTemplateBraces(
  file: ChatFile,
  origin: BlankOrigin,
  log?: BlankLog,
): ChatFile {
  const count = countTemplateBraces(file.content);
  if (count === 0) return file;
  log?.('template_blank_tags_left', { origin, count });
  throw new DomainError(
    'validation_failed',
    'В пустом шаблоне остались служебные метки {{...}}: файл не отправлен. Скажи сотруднику, ' +
      'что шаблон нужно поправить (метка без пары скобок), и передай это ответственному.',
  );
}

/**
 * Книга xlsx с диска, которая уходит сотруднику бланком (шаблон поставщиков, шаблон сайта до
 * заполнения): метки `{{...}}` - «[ЗАПОЛНИТЬ]», синтаксис убран; без меток - те же байты. Не
 * zip, битый или слишком большой файл - байты как есть: эти пути шаблон не собирают, а только
 * чистят, и сбой чистки не должен остановить выдачу (остаток ловит проверка вызывающего).
 */
export function blankWorkbookBytes(bytes: Uint8Array): Uint8Array {
  if (!looksLikeZip(bytes)) return bytes;
  try {
    return blankPackage(bytes, 'xlsx', 'all').bytes;
  } catch (error) {
    if (error instanceof DomainError) return bytes;
    throw error;
  }
}

/**
 * Источник шаблонов, чьи книги xlsx читаются уже бланком (`blankWorkbookBytes`). Нужен выгрузке
 * сайта: её рабочая копия делается из шаблона на диске и уходит сотруднику целиком.
 */
export function blankWorkbookReads(
  files: Pick<FileSource, 'read' | 'stat'>,
): Pick<FileSource, 'read' | 'stat'> {
  return {
    read: async (path) => {
      const bytes = await files.read(path);
      return extensionOf(path) === XLSX_EXTENSION ? blankWorkbookBytes(bytes) : bytes;
    },
    stat: (path) => files.stat(path),
  };
}
