import type { TemplateStructure } from '@business-ai/core';
import { z } from 'zod';
import type { SiteExportDeps } from './deps';
import { normalizeText } from './template-columns';
import { readSiteTemplate } from './template-source';

/**
 * Решение «шаблон или источник» для присланного xlsx (этап 196, жалоба site/1952 от 16.12):
 * прайс, открытый как шаблон, приводил к ответу «это не шаблон, пришлите шаблон», хотя чистый
 * шаблон лежит на диске. Решает код по структуре файла, а не модель по догадке.
 */

/** Сколько жёлтых колонок в шапке минимум, чтобы файл считался шаблоном сайта. */
export const MIN_YELLOW_COLUMNS = 1;
/** Сколько заголовков должно совпасть с шаблоном на диске (если его удалось прочитать). */
export const MIN_SHARED_HEADERS = 2;

export const chatFileKindSchema = z.enum(['template', 'source']);
export type ChatFileKind = z.infer<typeof chatFileKindSchema>;

/** Итог классификации: вид файла и причина (для подсказки модели и для разбора жалоб). */
export interface ChatFileClassification {
  kind: ChatFileKind;
  reason: string;
}

/** Подсказка модели для источника: шаблон берётся с диска, присланный файл читается как прайс. */
export const SOURCE_HINT =
  'Присланный xlsx - НЕ шаблон сайта, а источник данных (прайс или список позиций): в нём нет ' +
  'шапки шаблона и жёлтых колонок. Шаблон не спрашивай и «это не шаблон» не говори: сразу ' +
  'вызови prepareCleanTemplate (чистый шаблон с диска), а присланный файл прочитай через ' +
  'readChatAttachments как прайс и возьми из него позиции. Просить шаблон в чат можно только ' +
  'при template_not_found.';

function headerNames(structure: TemplateStructure): Set<string> {
  return new Set(structure.headers.map((header) => normalizeText(header.text)));
}

/**
 * Определить вид присланного файла. Шаблон - это шапка с жёлтыми колонками, а при доступном
 * шаблоне на диске еще и общие с ним заголовки (так прайс с одной жёлтой ячейкой не пройдёт).
 * Без шаблона на диске остаётся только проверка структуры: версию файла код не оценивает.
 */
export function classifyChatWorkbook(
  structure: TemplateStructure,
  disk: TemplateStructure | undefined,
): ChatFileClassification {
  if (structure.headers.length === 0) {
    return { kind: 'source', reason: 'в строке шапки нет заголовков' };
  }
  const yellow = structure.headers.filter((header) => header.yellow).length;
  if (yellow < MIN_YELLOW_COLUMNS) {
    return { kind: 'source', reason: 'нет жёлтых колонок шаблона' };
  }
  if (disk !== undefined && disk.headers.length > 0) {
    const names = headerNames(disk);
    const shared = [...headerNames(structure)].filter((name) => names.has(name)).length;
    if (shared < Math.min(MIN_SHARED_HEADERS, names.size)) {
      return { kind: 'source', reason: 'заголовки не совпадают с шаблоном на диске' };
    }
  }
  return { kind: 'template', reason: 'есть шапка и жёлтые колонки шаблона' };
}

/** Структура шаблона на диске; любой сбой - undefined: сверка справочная, открытие не роняет. */
export async function readDiskStructure(
  deps: Pick<SiteExportDeps, 'templateFiles' | 'siteTemplatePath' | 'workbook'>,
  headerRow: number,
  signal?: AbortSignal,
): Promise<TemplateStructure | undefined> {
  try {
    const disk = await readSiteTemplate(deps);
    if (disk.status !== 'ok' || deps.workbook === undefined) return undefined;
    return await deps.workbook.inspect({ bytes: disk.bytes, headerRow, signal });
  } catch {
    return undefined;
  }
}
