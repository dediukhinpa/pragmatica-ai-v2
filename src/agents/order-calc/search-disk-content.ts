import { z } from 'zod';
import { defineTool } from '@business-ai/core';
import { normalizeSupplierName } from '../../kit/domain/shortlist';
import { isSecretFilePath, normalizeFileText } from '../../secret-file-guard';
import type { OrderCalcDeps } from './deps';
import { DEFAULT_DISK_LABEL, queryStems } from './find-supplier-files';

/**
 * Поиск по СОДЕРЖИМОМУ диска вне заявки (жалоба 11, 18.12): «на диске К цены на календарь с
 * постером из объёмного пластика» - цены лежали в презентации, а `findSupplierFiles` ищет только
 * по имени файла и ничего не находил. Здесь гибридный поиск базы знаний (слова + смысл) без
 * привязки к заявке, плюс имя и путь файла. Документ привязывается к поставщику по папке пути
 * только при точном совпадении названия с карточкой; иначе он показывается как файл без
 * поставщика (карточек не создаём).
 */

/** Имя инструмента. */
export const SEARCH_DISK_CONTENT_TOOL = 'searchDiskContent';
/** Сколько файлов возвращается по умолчанию и не больше. */
export const DISK_CONTENT_DEFAULT_LIMIT = 8;
export const DISK_CONTENT_MAX_LIMIT = 15;
/** Длина отрывка в ответе, знаков. */
const SNIPPET_MAX_CHARS = 400;
/** Сколько файлов по имени и пути добавляется к содержимому. */
const NAME_MATCH_MAX = 5;
/** Расширение файла: отличает файл диска от заметки базы. */
const FILE_EXTENSION = /\.[A-Za-z0-9]{2,5}$/u;
/** Части названия папки: «2 Полиграфия_Болотин» - «Полиграфия», «Болотин». */
const FOLDER_SPLIT = /[_\-,;()[\]]+/u;
/** Самое короткое название папки для сопоставления с поставщиком. */
const FOLDER_NAME_MIN = 4;

const inputSchema = z.object({
  query: z
    .string()
    .min(1)
    .max(300)
    .describe('Что искать в содержимом файлов диска: товар, признаки, «цены на ...».'),
  limit: z.number().int().min(1).max(DISK_CONTENT_MAX_LIMIT).optional(),
});
type Input = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  status: z.enum(['ok', 'not_found', 'unavailable']),
  files: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      /** Поставщик из папки пути, если название папки точно совпало с карточкой. */
      supplier: z.string().optional(),
      /** Отрывок содержимого (цены, описание); у найденных по имени его нет. */
      snippet: z.string().optional(),
      found: z.enum(['content', 'name']),
    }),
  ),
});
type Output = z.infer<typeof outputSchema>;

/** Путь для сотрудника: диск и путь от корня диска, слэши прямые. */
function displayPath(label: string, path: string): string {
  return `${label}/${path.replaceAll('\\', '/')}`;
}

/** Поставщик по папкам пути: ровно одна карточка с точно совпавшим названием, иначе нет. */
async function supplierOfPath(deps: OrderCalcDeps, path: string): Promise<string | undefined> {
  const parts = path.replaceAll('\\', '/').split('/').slice(1, -1);
  const names = new Set<string>();
  for (const part of parts) {
    for (const piece of [part, ...part.split(FOLDER_SPLIT)]) {
      const cleaned = piece.replace(/^\d+\s*/u, '').trim();
      if (cleaned.length >= FOLDER_NAME_MIN) names.add(cleaned);
    }
  }
  const found = new Map<string, string>();
  for (const name of names) {
    const wanted = normalizeSupplierName(name);
    if (wanted === '') continue;
    const cards = await deps.suppliers.searchCards({ query: name, limit: 5 });
    for (const card of cards) {
      if (normalizeSupplierName(card.name) === wanted) found.set(card.id, card.name);
    }
  }
  return found.size === 1 ? [...found.values()][0] : undefined;
}

/** Файлы диска, в имени и пути которых названа хотя бы половина слов запроса. */
async function pathMatches(deps: OrderCalcDeps, query: string): Promise<string[]> {
  const stems = queryStems(query);
  if (deps.diskFiles === undefined || stems.length === 0) return [];
  const need = Math.max(1, Math.ceil(stems.length / 2));
  const entries = await deps.diskFiles.list();
  return entries
    .map((entry) => entry.path)
    .filter((path) => !isSecretFilePath(path))
    .map((path) => {
      const folded = normalizeFileText(path).replaceAll('ъ', 'ь');
      return { path, hits: stems.filter((stem) => folded.includes(stem)).length };
    })
    .filter((item) => item.hits >= need)
    .sort((a, b) => b.hits - a.hits || a.path.length - b.path.length)
    .slice(0, NAME_MATCH_MAX)
    .map((item) => item.path);
}

/** Поиск по содержимому и по имени файлов диска; чтение, ничего не пишет. */
export async function searchDiskContentOn(deps: OrderCalcDeps, input: Input): Promise<Output> {
  const label = deps.diskLabel ?? DEFAULT_DISK_LABEL;
  const limit = input.limit ?? DISK_CONTENT_DEFAULT_LIMIT;
  const hits = await deps.knowledge.search(input.query, limit * 2);
  const seen = new Set<string>();
  const files: Output['files'] = [];
  for (const hit of hits) {
    if (seen.has(hit.documentId) || isSecretFilePath(hit.documentId)) continue;
    if (!FILE_EXTENSION.test(hit.documentId)) continue;
    seen.add(hit.documentId);
    const supplier = await supplierOfPath(deps, hit.documentId);
    files.push({
      name: hit.documentId.replaceAll('\\', '/').split('/').at(-1) ?? hit.documentId,
      path: displayPath(label, hit.documentId),
      ...(supplier === undefined ? {} : { supplier }),
      snippet: hit.snippet.replace(/\s+/gu, ' ').trim().slice(0, SNIPPET_MAX_CHARS),
      found: 'content',
    });
    if (files.length >= limit) break;
  }
  for (const path of await pathMatches(deps, input.query)) {
    if (seen.has(path)) continue;
    seen.add(path);
    const supplier = await supplierOfPath(deps, path);
    files.push({
      name: path.replaceAll('\\', '/').split('/').at(-1) ?? path,
      path: displayPath(label, path),
      ...(supplier === undefined ? {} : { supplier }),
      found: 'name',
    });
  }
  return { status: files.length === 0 ? 'not_found' : 'ok', files };
}

export const searchDiskContent = defineTool<Input, Output, OrderCalcDeps>({
  name: SEARCH_DISK_CONTENT_TOOL,
  description:
    'Найти на диске К по СОДЕРЖИМОМУ файлов (цены, описания в прайсах, презентациях, ' +
    'каталогах), а также по имени и пути: свободный вопрос «найди на диске информацию с ценами ' +
    'на X». Возвращает путь, поставщика (если он однозначен по папке) и отрывок. Не требует ' +
    'заявки.',
  inputSchema,
  outputSchema,
  async execute(input, deps) {
    return searchDiskContentOn(deps, input);
  },
});

/** Абзац промпта: когда вызывать инструмент. */
export const SEARCH_DISK_CONTENT_PROMPT = `

Поиск по содержимому диска:
- Свободный вопрос о содержимом диска («найди на диске информацию с ценами на X», «есть ли у
  нас на диске К X», «какие цены на X в прайсах») - вызови ${SEARCH_DISK_CONTENT_TOOL}
  (query: товар и признаки как сказал сотрудник, без слов «прайс», «файл» от себя). Назови
  найденные файлы с путём и отрывком; цены и признаки пересказывай только из отрывка.
  Ничего не нашлось - скажи это и предложи другие слова.
- findSupplierFiles - только когда спрашивают файл конкретного поставщика по названию;
  шорт-лист (buildShortlist) - только когда просят подобрать поставщиков, а не найти данные.`;
