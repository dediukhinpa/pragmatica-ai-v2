import { z } from 'zod';
import type { FileSource } from '@business-ai/core';
import { defineTool } from '@business-ai/core';
import { isSecretFilePath, normalizeFileText } from '../../secret-file-guard';
import type { OrderCalcDeps } from './deps';

/** Имя инструмента поиска файлов поставщика на диске. */
export const FIND_SUPPLIER_FILES_TOOL = 'findSupplierFiles';

/** Сколько файлов возвращается по умолчанию и не больше скольких. */
export const FIND_FILES_DEFAULT_LIMIT = 10;
export const FIND_FILES_MAX_LIMIT = 20;
/** Буква диска в ответе, если она не задана в зависимостях (диск К - прайсы и документы). */
export const DEFAULT_DISK_LABEL = 'K:';
/** Слова запроса короче этого не ищутся (предлоги, «и», «у»). */
const MIN_TOKEN_LENGTH = 3;
/** Сколько букв с конца отбрасывается у длинного слова: падежи («Адъютанта» ~ «Адъютант»). */
const STEM_CUT = 2;
const STEM_CUT_FROM_LENGTH = 6;
/** Слова вопроса, по которым файл не ищется. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  'где', 'нас', 'есть', 'лежит', 'находится', 'файл', 'файлы', 'папка', 'диск', 'диске',
  'для', 'как', 'что', 'или', 'найди', 'покажи', 'путь', 'поставщика', 'поставщик',
  // Служебные слова просьб (жалоба 14): «дай ссылку», «в нашей базе», «пришли».
  'дай', 'дайте', 'ссылку', 'ссылка', 'ссылки', 'нашей', 'нашем', 'нашу', 'базе', 'базу',
  'скинь', 'пришли', 'кинь', 'подскажи', 'можно', 'нужна', 'нужен', 'нужно',
]);

/** Слова запроса, у которых в имени файла бывает другая форма («презентация» ~ «презентации»). */
function stemOf(word: string): string {
  return word.length >= STEM_CUT_FROM_LENGTH ? word.slice(0, word.length - STEM_CUT) : word;
}

/** Нижний регистр, ё как е, ъ как ь («Адъютант» и «Адьютант» в названиях папок смешаны). */
function fold(text: string): string {
  return normalizeFileText(text).replaceAll('ъ', 'ь');
}

/** Значимые слова запроса (основы). */
export function queryStems(query: string): string[] {
  const words = fold(query).split(/[^а-яa-z0-9]+/u);
  const stems = words
    .filter((word) => word.length >= MIN_TOKEN_LENGTH && !STOP_WORDS.has(word))
    .map(stemOf);
  return [...new Set(stems)];
}

const inputSchema = z.object({
  query: z
    .string()
    .min(1)
    .max(200)
    .describe('Что ищем: название поставщика и вид файла («Адъютант презентация»).'),
  limit: z.number().int().min(1).max(FIND_FILES_MAX_LIMIT).optional(),
});
type Input = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  status: z.enum(['ok', 'not_found', 'unavailable', 'invalid_query']),
  files: z.array(z.object({ name: z.string(), folder: z.string(), path: z.string() })),
  /** Всего подходящих файлов (в ответе не больше limit). */
  total: z.number().int(),
});
type Output = z.infer<typeof outputSchema>;

/** Файл на диске, подходящий под все слова запроса (по имени и по пути папок). */
function matchingPaths(paths: readonly string[], stems: readonly string[]): string[] {
  return paths
    .filter((path) => !isSecretFilePath(path))
    .filter((path) => {
      const folded = fold(path);
      return stems.every((stem) => folded.includes(stem));
    })
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/** Путь для сотрудника: диск и путь от корня диска, слэши прямые. */
function displayPath(label: string, path: string): string {
  return `${label}/${path.replaceAll('\\', '/')}`;
}

/**
 * Поиск файлов поставщика на диске по имени и пути папок («где презентация Адъютанта»).
 * Только чтение списка: содержимое файлов не читается и в модель не идёт; файлы с секретами в
 * имени или пути не показываются. В ответе путь на диске, а не пересказ карточки.
 */
export async function findSupplierFilesOn(
  files: FileSource,
  input: Input,
  label: string = DEFAULT_DISK_LABEL,
): Promise<Output> {
  const stems = queryStems(input.query);
  if (stems.length === 0) return { status: 'invalid_query', files: [], total: 0 };
  const entries = await files.list();
  const found = matchingPaths(entries.map((entry) => entry.path), stems);
  const limit = input.limit ?? FIND_FILES_DEFAULT_LIMIT;
  return {
    status: found.length === 0 ? 'not_found' : 'ok',
    files: found.slice(0, limit).map((path) => {
      const parts = path.replaceAll('\\', '/').split('/');
      return {
        name: parts.at(-1) ?? path,
        folder: parts.slice(0, -1).join('/'),
        path: displayPath(label, path),
      };
    }),
    total: found.length,
  };
}

export const findSupplierFiles = defineTool<Input, Output, OrderCalcDeps>({
  name: FIND_SUPPLIER_FILES_TOOL,
  description:
    'Найти на диске файлы поставщика (презентация, каталог, портфолио, прайс) по названию ' +
    'файла и папок: «где у нас презентация Адъютанта». Возвращает ПУТЬ на диске (диск и папки), ' +
    'не содержимое; не больше limit файлов, total - сколько всего нашлось. Если нашёлся путь - ' +
    'назови его сотруднику; «в карточке нет» не отвечай, пока не искал здесь.',
  inputSchema,
  outputSchema,
  async execute(input, deps) {
    if (deps.diskFiles === undefined) return { status: 'unavailable', files: [], total: 0 };
    return findSupplierFilesOn(deps.diskFiles, input, deps.diskLabel);
  },
});

/** Абзац промпта: когда вызывать инструмент. */
export const FIND_SUPPLIER_FILES_PROMPT = `

Файлы поставщика на диске:
- Вопрос «где у нас презентация / каталог / портфолио / прайс поставщика X» - вызови
  ${FIND_SUPPLIER_FILES_TOOL} (query: название поставщика и вид файла) и назови найденный путь
  на диске. Файла нет в результате - скажи, что по этим словам на диске ничего не нашёл, и
  предложи другое написание. Содержимое файла ты не читаешь и не пересказываешь.`;
