import { z } from 'zod';
import { defineTool, findExternalQueryRisks } from '@business-ai/core';
import { normalizeSupplierName } from '../../kit/domain/shortlist';
import { withDiskFileIds } from '../../disk-file-tool';
import { isSecretFilePath, isServiceFilePath, normalizeFileText } from '../../secret-file-guard';
import type { OrderCalcDeps } from './deps';
import { DEFAULT_DISK_LABEL, queryStems } from './find-supplier-files';
import { isCatalogGroupFolder } from '../prices/disk-sync-supplier';
import {
  asksAboutPrice,
  sectionExcerpt,
  maskPrices,
  type SectionAwareKnowledge,
} from '../../knowledge-section';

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
/** Отрывок раздела (слайд, лист) целиком, знаков: потолок на один файл. */
const SECTION_MAX_CHARS = 1400;
/**
 * Общий потолок добавки к отрывкам на один ответ, знаков: сверх прежних 400 на файл. Файлы
 * идут по порядку выдачи; когда бюджет выбран, остальные получают прежний короткий отрывок.
 */
const SECTION_EXTRA_TOTAL_CHARS = 2400;
/** Сколько файлов по имени и пути добавляется к содержимому. */
const NAME_MATCH_MAX = 12;
/**
 * Слово запроса, которое есть в стольких путях диска или меньше, называет конкретный товар:
 * файл с ним попадает в ответ и при одном совпавшем слове («Прайс на связки» в папке
 * «Паракорды обвесы»).
 */
const RARE_STEM_MAX_PATHS = 30;
/** Отрывок с ПДн или токенами в ответ не идёт (как запросы во внешние сервисы). */
const SNIPPET_HIDDEN = '[отрывок скрыт: в нём персональные данные или токены]';
/** Расширение файла: отличает файл диска от заметки базы. */
const FILE_EXTENSION = /\.[A-Za-z0-9]{2,5}$/u;
/** Части названия папки: «2 Полиграфия_Петров» - «Полиграфия», «Петров». */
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
      /** Идентификатор для отправки файла в чат (.79); нет - отправка не поддерживается. */
      fileId: z.string().optional(),
    }),
  ),
});
type Output = z.infer<typeof outputSchema>;

/** Путь для сотрудника: диск и путь от корня диска, слэши прямые. */
function displayPath(label: string, path: string): string {
  return `${label}/${path.replaceAll('\\', '/')}`;
}

/** Корневые папки диска К: по ним документ базы знаний отличается от вложения почты и заметки. */
const DISK_ROOTS: ReadonlySet<string> = new Set(['produkciya', 'reestr', 'sait', 'zakupki']);

/** Документ лежит на диске: корень пути - папка диска или файл есть в списке диска. */
function isDiskPath(path: string, listed: ReadonlySet<string>): boolean {
  const first = path.replaceAll('\\', '/').split('/')[0] ?? '';
  return listed.has(path) || DISK_ROOTS.has(first.toLowerCase());
}

/** Путь для показа: префикс диска только у файлов диска. */
function shownPath(label: string, path: string, listed: ReadonlySet<string>): string {
  return isDiskPath(path, listed) ? displayPath(label, path) : path;
}

/** Поставщик по папкам пути: ровно одна карточка с точно совпавшим названием, иначе нет. */
async function supplierOfFolders(
  deps: OrderCalcDeps,
  path: string,
): Promise<string | undefined> {
  const parts = path.replaceAll('\\', '/').split('/').slice(1, -1);
  const names = new Set<string>();
  for (const part of parts) {
    // Нумерованная папка-группа («2_Контрактная продукция») - раздел каталога, не поставщик:
    // то же правило, что у проверки диска (`supplierFolderName`). Карточка с таким названием -
    // папка раздела, а не поставщик.
    if (isCatalogGroupFolder(part)) continue;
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

/** Поставщик по папке пути с памятью: файлы одной папки не ищут карточку заново. */
function supplierResolver(
  deps: OrderCalcDeps,
): (path: string) => Promise<string | undefined> {
  const known = new Map<string, Promise<string | undefined>>();
  return (path) => {
    const folder = path.replaceAll('\\', '/').split('/').slice(0, -1).join('/');
    const cached = known.get(folder);
    if (cached !== undefined) return cached;
    const found = supplierOfFolders(deps, path).catch(() => undefined);
    known.set(folder, found);
    return found;
  };
}

/** Файлы диска, в имени и пути которых названа хотя бы половина слов запроса. */
async function pathMatches(
  query: string,
  entries: ReadonlyArray<{ path: string }>,
): Promise<string[]> {
  const stems = queryStems(query);
  if (entries.length === 0 || stems.length === 0) return [];
  const need = Math.max(1, Math.ceil(stems.length / 2));
  const folded = entries
    .map((entry) => entry.path)
    .filter((path) => !isSecretFilePath(path) && !isServiceFilePath(path))
    .map((path) => ({ path, text: normalizeFileText(path).replaceAll('ъ', 'ь') }));
  // D35: слово, которое есть в малой доле путей («обвесы»), весомее общего («изготовление»):
  // иначе общие слова вытесняют файлы по самому товару из пяти мест.
  const counts = new Map(
    stems.map((stem) => [stem, folded.filter((item) => item.text.includes(stem)).length] as const),
  );
  const weight = new Map(
    stems.map(
      (stem) => [stem, Math.log((folded.length + 1) / ((counts.get(stem) ?? 0) + 1))] as const,
    ),
  );
  return folded
    .map(({ path, text }) => {
      const matched = stems.filter((stem) => text.includes(stem));
      const rare = matched.some((stem) => (counts.get(stem) ?? 0) <= RARE_STEM_MAX_PATHS);
      const score = matched.reduce((sum, stem) => sum + (weight.get(stem) ?? 0), 0);
      return { path, hits: matched.length, score, rare };
    })
    .filter((item) => item.hits >= need || item.rare)
    .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
    .slice(0, NAME_MATCH_MAX)
    .map((item) => item.path);
}

/** Отрывок в ответ: пробелы схлопнуты, длина ограничена; с ПДн или токенами - скрыт. */
function snippetOf(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim().slice(0, SNIPPET_MAX_CHARS);
  return hasRisks(flat) ? SNIPPET_HIDDEN : flat;
}

/** Есть ли в отрывке ПДн или токены; ряд цен с копейками за телефон не считается. */
function hasRisks(text: string): boolean {
  const masked = maskPrices(text);
  return masked.doubtful || findExternalQueryRisks(masked.text).length > 0;
}

/**
 * Отрывки найденных файлов: раздел (слайд, лист) целиком из соседних фрагментов с тем же
 * заголовком, а не один лучший фрагмент: цена может лежать в соседнем. Спрашивают о цене -
 * строка цены не отрезается. Добавка к прежним 400 знакам на файл ограничена общим потолком
 * `SECTION_EXTRA_TOTAL_CHARS`. Порт без раздела или ошибка чтения - прежний короткий отрывок.
 * Проверка на ПДн и токены идёт по готовому отрывку.
 */
async function snippetsOf(
  knowledge: SectionAwareKnowledge,
  query: string,
  picked: ReadonlyArray<{ path: string; snippet: string }>,
): Promise<string[]> {
  const wantsPrice = asksAboutPrice(query);
  let extra = SECTION_EXTRA_TOTAL_CHARS;
  const result: string[] = [];
  for (const { path, snippet } of picked) {
    const section =
      knowledge.sectionOf === undefined || extra <= 0
        ? undefined
        : await knowledge.sectionOf(path, snippet).catch(() => undefined);
    if (section === undefined) {
      result.push(snippetOf(snippet));
      continue;
    }
    const room = Math.min(SECTION_MAX_CHARS, SNIPPET_MAX_CHARS + extra);
    const text = sectionExcerpt(section, room, wantsPrice);
    // Раздел рискован (даты, длинные числа, ссылки таблицы) - показываем прежний одиночный
    // отрывок и проверяем его как раньше; скрыт он только если рискован и сам отрывок.
    if (hasRisks(text)) {
      result.push(snippetOf(snippet));
      continue;
    }
    extra -= Math.max(0, text.length - SNIPPET_MAX_CHARS);
    result.push(text);
  }
  return result;
}

/** Поиск по содержимому и по имени файлов диска; чтение, ничего не пишет. */
export async function searchDiskContentOn(deps: OrderCalcDeps, input: Input): Promise<Output> {
  const label = deps.diskLabel ?? DEFAULT_DISK_LABEL;
  const limit = input.limit ?? DISK_CONTENT_DEFAULT_LIMIT;
  const listing = deps.diskFiles === undefined ? [] : await deps.diskFiles.list();
  const listed: ReadonlySet<string> = new Set(listing.map((entry) => entry.path));
  const supplierOf = supplierResolver(deps);
  const hits = await deps.knowledge.search(input.query, limit * 2);
  const seen = new Set<string>();
  const picked: Array<{ path: string; snippet: string }> = [];
  for (const hit of hits) {
    if (seen.has(hit.documentId) || isSecretFilePath(hit.documentId)) continue;
    if (isServiceFilePath(hit.documentId)) continue;
    if (!FILE_EXTENSION.test(hit.documentId)) continue;
    seen.add(hit.documentId);
    picked.push({ path: hit.documentId, snippet: hit.snippet });
    if (picked.length >= limit) break;
  }
  const byName = (await pathMatches(input.query, listing)).filter((path) => !seen.has(path));
  const snippets = await snippetsOf(deps.knowledge, input.query, picked);
  const content = await Promise.all(
    picked.map(async ({ path }, at): Promise<Output['files'][number]> => {
      const supplier = await supplierOf(path);
      return {
        name: path.replaceAll('\\', '/').split('/').at(-1) ?? path,
        path: shownPath(label, path, listed),
        ...(supplier === undefined ? {} : { supplier }),
        snippet: snippets[at] ?? '',
        found: 'content',
      };
    }),
  );
  const named = await Promise.all(
    byName.map(async (path): Promise<Output['files'][number]> => {
      const supplier = await supplierOf(path);
      return {
        name: path.replaceAll('\\', '/').split('/').at(-1) ?? path,
        path: shownPath(label, path, listed),
        ...(supplier === undefined ? {} : { supplier }),
        found: 'name',
      };
    }),
  );
  const files = [...content, ...named];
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
  async execute(input, deps, context) {
    return withDiskFileIds(await searchDiskContentOn(deps, input), deps, context);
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
