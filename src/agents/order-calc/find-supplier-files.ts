import { z } from 'zod';
import type { FileSource } from '@business-ai/core';
import { defineTool } from '@business-ai/core';
import { withDiskFileIds } from '../../disk-file-tool';
import { isSecretFilePath, normalizeFileText } from '../../secret-file-guard';
import type { SupplierCard } from '../../kit/domain/supplier-card';
import type { SupplierRepository } from '../../kit/ports/repositories.owned';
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
/**
 * Сколько букв с конца отбрасывается у слова: падежи и число («Альфатеха» ~ «Альфатех»,
 * «ручки» ~ «ручка»). Слова из пяти букв теряют одну, от шести - две.
 */
const STEM_CUT = 2;
const STEM_CUT_FROM_LENGTH = 6;
const SHORT_STEM_CUT = 1;
const SHORT_STEM_CUT_FROM_LENGTH = 5;
/** Слова вопроса, по которым файл не ищется. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  'где', 'нас', 'есть', 'лежит', 'находится', 'файл', 'файлы', 'папка', 'диск', 'диске',
  'для', 'как', 'что', 'или', 'найди', 'покажи', 'путь', 'поставщика', 'поставщик',
  // Служебные слова просьб (жалоба 14): «дай ссылку», «в нашей базе», «пришли».
  'дай', 'дайте', 'ссылку', 'ссылка', 'ссылки', 'нашей', 'нашем', 'нашу', 'базе', 'базу',
  'скинь', 'пришли', 'кинь', 'подскажи', 'можно', 'нужна', 'нужен', 'нужно',
  // Жалоба 8 (18.12): другие формы просьбы не должны становиться словами поиска.
  'найдите', 'пришлите', 'скиньте', 'покажите', 'мне', 'нам', 'пожалуйста', 'хочу', 'нужны',
  'хотим', 'надо', 'ищу', 'ищем', 'какой', 'какие', 'каком', 'нашего', 'нашем', 'наших', 'наши',
]);

/**
 * Виды файла и их синонимы (жалобы 6 и 8, 18.12): слово «презентация» подходит и файлу
 * «Каталог», «Портфолио»; слово «прайс» - «Прайс-лист», «Price», «Расценки». Основа слова из
 * запроса -> основы, любая из которых годится. Товаров и поставщиков здесь нет.
 */
const KIND_GROUPS: ReadonlyArray<readonly string[]> = [
  ['презентаци', 'портфоли', 'каталог', 'катало', 'буклет', 'presentation', 'portfolio'],
  ['прайс', 'price', 'расценк', 'ценник', 'тариф'],
  ['коммерческ', 'предложен'],
];

/** Основа слова запроса: падежи и число отброшены. */
function stemOf(word: string): string {
  if (word.length >= STEM_CUT_FROM_LENGTH) return word.slice(0, word.length - STEM_CUT);
  if (word.length >= SHORT_STEM_CUT_FROM_LENGTH) {
    return word.slice(0, word.length - SHORT_STEM_CUT);
  }
  return word;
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

/** Основа короче этого не считается началом синонима. */
const MIN_PREFIX_STEM = 4;

/** Группа вида файла, к которой относится основа слова запроса (нет - слово про товар). */
function kindGroupOf(stem: string): readonly string[] | undefined {
  return KIND_GROUPS.find((group) =>
    group.some(
      (item) =>
        stem.startsWith(item) || (stem.length >= MIN_PREFIX_STEM && item.startsWith(stem)),
    ),
  );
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
  files: z.array(
    z.object({
      name: z.string(),
      folder: z.string(),
      path: z.string(),
      /** Идентификатор для отправки файла в чат (.79); нет - отправка не поддерживается. */
      fileId: z.string().optional(),
    }),
  ),
  /** Всего подходящих файлов (в ответе не больше limit). */
  total: z.number().int(),
  /**
   * `all_words` - в пути есть все слова запроса (вид файла - слово или синоним); `topic_only` -
   * файла нужного вида нет, показаны файлы по теме запроса (назови это сотруднику).
   */
  matchedBy: z.enum(['all_words', 'topic_only']).optional(),
  /** Портфолио поставщиков в карточках Битрикс24 по названию или категории из запроса. */
  portfolio: z.array(z.object({ supplier: z.string(), link: z.string() })).optional(),
});
type Output = z.infer<typeof outputSchema>;

/** Разбор запроса: слова про товар и группы вида файла (слово или любой синоним). */
interface Parsed {
  topic: string[];
  kinds: Array<readonly string[]>;
  exactKinds: string[];
}

function parseQuery(stems: readonly string[]): Parsed {
  const topic: string[] = [];
  const kinds: Array<readonly string[]> = [];
  const exactKinds: string[] = [];
  for (const stem of stems) {
    const group = kindGroupOf(stem);
    if (group === undefined) topic.push(stem);
    else {
      if (!kinds.includes(group)) kinds.push(group);
      exactKinds.push(stem);
    }
  }
  return { topic, kinds, exactKinds };
}

/** Имя файла (последняя часть пути). */
function baseName(path: string): string {
  return path.replaceAll('\\', '/').split('/').at(-1) ?? path;
}

/**
 * Файл на диске, подходящий под слова запроса: все слова про товар есть в имени или пути папок, а
 * вид файла - слово запроса или его синоним. Без `strict` вид файла не требуется (запасной
 * поиск по теме). Сначала файлы, где совпало слово запроса, затем имя файла со словами, затем
 * короткий путь.
 */
function matchingPaths(paths: readonly string[], parsed: Parsed, strict: boolean): string[] {
  const exact = parsed.exactKinds;
  const scored = paths
    .filter((path) => !isSecretFilePath(path))
    .map((path) => ({ path, folded: fold(path), name: fold(baseName(path)) }))
    .filter(({ folded }) => {
      if (!parsed.topic.every((stem) => folded.includes(stem))) return false;
      if (!strict) return true;
      return parsed.kinds.every((group) => group.some((item) => folded.includes(item)));
    })
    .map((item) => ({
      ...item,
      exact: exact.filter((stem) => item.folded.includes(stem)).length,
      nameHits: parsed.topic.filter((stem) => item.name.includes(stem)).length,
    }));
  return scored
    .sort(
      (a, b) =>
        b.exact - a.exact ||
        b.nameHits - a.nameHits ||
        a.path.length - b.path.length ||
        a.path.localeCompare(b.path),
    )
    .map((item) => item.path);
}

/** Путь для сотрудника: диск и путь от корня диска, слэши прямые. */
function displayPath(label: string, path: string): string {
  return `${label}/${path.replaceAll('\\', '/')}`;
}

/** Сколько поставщиков с портфолио показывается в ответе. */
const PORTFOLIO_LIMIT = 5;
/** Сколько карточек читается по одному слову запроса. */
const PORTFOLIO_LOOKUP_LIMIT = 8;
/** Портфолио в ответе длиннее обрезается (ссылка и пара слов). */
const PORTFOLIO_LINK_MAX_CHARS = 400;

/** Портфолио в карточке: текст-ссылка на диск Битрикс24 (`pragmatika_portfolio`). */
function portfolioOf(card: SupplierCard): { supplier: string; link: string } | undefined {
  const link = card.pragmatikaPortfolio?.trim() ?? '';
  return link === ''
    ? undefined
    : { supplier: card.name, link: link.slice(0, PORTFOLIO_LINK_MAX_CHARS) };
}

/** Слова названия поставщика: нижний регистр, ъ=ь, без формы собственности. */
function nameWords(name: string): string[] {
  return fold(name)
    .split(/[^а-яa-z0-9]+/u)
    .filter((word) => word.length >= MIN_TOKEN_LENGTH && !LEGAL_FORMS.has(word));
}

/** Форма собственности в названии: по ней поставщика не узнают. */
const LEGAL_FORMS: ReadonlySet<string> = new Set(['ооо', 'зао', 'оао', 'пао', 'ип', 'ао']);
/** Сколько первых букв основы слова запроса сверяется с началом слова названия. */
const NAME_PREFIX_CHARS = 5;

/** Название поставщика совпало со словом запроса (по началу слова, падежи не мешают). */
function nameMatches(name: string, topicWords: readonly string[]): boolean {
  const words = nameWords(name);
  return topicWords.some((topic) => {
    const prefix = fold(topic).slice(0, NAME_PREFIX_CHARS);
    return prefix.length >= NAME_PREFIX_CHARS && words.some((word) => word.startsWith(prefix));
  });
}

/**
 * Поставщики, у которых НАЗВАНИЕ совпало со словом запроса и в карточке есть портфолио на диске
 * Битрикс24: поиск по файлам диска его не видит (жалобы 6 и 8, 18.12). По категории не ищем:
 * это были бы случайные поставщики товара (ревью). Сбой базы ответ не ломает.
 */
async function portfolioFor(
  suppliers: SupplierRepository,
  topicWords: readonly string[],
): Promise<Array<{ supplier: string; link: string }>> {
  const found = new Map<string, { supplier: string; link: string }>();
  for (const word of topicWords) {
    const cards = await suppliers.searchCards({
      query: word,
      wordStart: true,
      limit: PORTFOLIO_LOOKUP_LIMIT,
    });
    for (const card of cards) {
      const item = portfolioOf(card);
      if (item !== undefined && nameMatches(card.name, topicWords) && !found.has(card.id)) {
        found.set(card.id, item);
      }
    }
  }
  return [...found.values()].slice(0, PORTFOLIO_LIMIT);
}

/** Слова про товар в исходном написании (для поиска карточек: основа, без ъ/ь-замены). */
function topicWordsOf(query: string): string[] {
  const words = normalizeFileText(query).split(/[^а-яa-z0-9]+/u);
  return [
    ...new Set(
      words
        .filter((word) => word.length >= MIN_TOKEN_LENGTH && !STOP_WORDS.has(word))
        .map(stemOf)
        .filter((stem) => kindGroupOf(stem) === undefined),
    ),
  ];
}

/**
 * Поиск файлов поставщика на диске по имени и пути папок («где презентация Адъютанта»).
 * Только чтение списка: содержимое файлов не читается и в модель не идёт; файлы с секретами в
 * имени или пути не показываются. В ответе путь на диске, а не пересказ карточки. Вид файла -
 * слово или синоним («презентация» ~ «каталог», «прайс» ~ «price»); если файла нужного вида нет,
 * показаны файлы по теме (`topic_only`). С репозиторием поставщиков в ответ добавляется
 * портфолио из карточек Битрикс24.
 */
export async function findSupplierFilesOn(
  files: FileSource,
  input: Input,
  label: string = DEFAULT_DISK_LABEL,
  suppliers?: SupplierRepository,
): Promise<Output> {
  const stems = queryStems(input.query);
  if (stems.length === 0) return { status: 'invalid_query', files: [], total: 0 };
  const parsed = parseQuery(stems);
  const entries = await files.list();
  const paths = entries.map((entry) => entry.path);
  let found = matchingPaths(paths, parsed, true);
  let matchedBy: Output['matchedBy'] = 'all_words';
  if (found.length === 0 && parsed.topic.length > 0 && parsed.kinds.length > 0) {
    found = matchingPaths(paths, parsed, false);
    matchedBy = 'topic_only';
  }
  const limit = input.limit ?? FIND_FILES_DEFAULT_LIMIT;
  const result: Output = {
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
  if (found.length > 0) result.matchedBy = matchedBy;
  const portfolio = await portfolioSafely(suppliers, input.query);
  if (portfolio.length > 0) result.portfolio = portfolio;
  return result;
}

/** Запрос про презентацию, каталог или портфолио (про прайс портфолио не показываем). */
function asksForPresentation(query: string): boolean {
  const presentation = KIND_GROUPS[0] ?? [];
  return queryStems(query).some((stem) => kindGroupOf(stem) === presentation);
}

/** Портфолио без исключений: нет репозитория или сбой - пусто. */
async function portfolioSafely(
  suppliers: SupplierRepository | undefined,
  query: string,
): Promise<Array<{ supplier: string; link: string }>> {
  if (suppliers === undefined || typeof suppliers.searchCards !== 'function') return [];
  if (!asksForPresentation(query)) return [];
  const words = topicWordsOf(query);
  if (words.length === 0) return [];
  try {
    return await portfolioFor(suppliers, words);
  } catch {
    return [];
  }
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
  async execute(input, deps, context) {
    if (deps.diskFiles === undefined) return { status: 'unavailable', files: [], total: 0 };
    const found = await findSupplierFilesOn(deps.diskFiles, input, deps.diskLabel, deps.suppliers);
    return withDiskFileIds(found, deps, context);
  },
});

/** Абзац промпта: когда вызывать инструмент. */
export const FIND_SUPPLIER_FILES_PROMPT = `

Файлы поставщика на диске:
- Вопрос «где у нас презентация / каталог / портфолио / прайс поставщика X» - вызови
  ${FIND_SUPPLIER_FILES_TOOL} (query: название поставщика или товара и вид файла) и назови
  найденный путь на диске. Файла нет в результате - скажи, что по этим словам на диске ничего
  не нашёл, и предложи другое написание.
- Просьбы «найди / пришли / скинь / где прайс (презентацию, каталог, файл) на <товар или
  поставщик>» - это ПОИСК ФАЙЛА: ПЕРВЫМ делом вызови ${FIND_SUPPLIER_FILES_TOOL} с теми словами,
  что написал сотрудник, шорт-лист (buildShortlist) НЕ строй. Не переспрашивай, что он имел в
  виду, и не придумывай смысл слова: уточняющий вопрос - только если файл не нашёлся. Шорт-лист -
  только когда просят подобрать поставщиков.
- matchedBy=topic_only: файла нужного вида нет, показаны файлы по теме: так и скажи.
- В результате есть portfolio - дай ссылку на портфолио поставщика из Битрикс24 рядом с путём.
- Файл найден - так и ответь (у файла может быть fileId: просьба «пришли файл» - sendDiskFile). Не пиши, что «файлы на диске не читаются» и не проси прислать
  файл: прайсы диска уже разобраны в базу, цены из них ищет searchKnowledgeSuppliers; ссылку или
  путь сотрудник получает от тебя. Содержимое найденного файла сам не пересказывай.
- Наша база - карточки поставщиков в Битрикс24, диск К и почта. Другой базы (в том числе «1С»)
  у нас нет: не называй её и не предлагай выбирать источник из списка, которого нет.
- Вопрос «как скопировать ответ таблицей»: шорт-лист приходит и во вложенном файле Excel
  «Шорт-лист_<заявка>.xlsx», таблицу бери оттуда (из текста чата таблицей не копируется). Файл
  не пришёл - скажи это прямо и предложи повторить подбор.`;
