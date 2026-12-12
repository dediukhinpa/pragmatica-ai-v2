import { z } from 'zod';
import { writeState } from '@business-ai/core';
import type {
  AgentDeclaration,
  AnyToolDefinition,
  Clock,
  WorkflowStateStore,
} from '@business-ai/core';
import { hasNegation } from './intent-strictness';
import { normalizeIntentText } from './supplier-discovery-intent';

/**
 * «Вышли шорт-лист» после списка карточек из базы (patch-171). Сотрудник искал в базе
 * поставщиков товара (`findSupplierCard` по category), а активной в треде оставалась старая
 * заявка: модель просила оформить заявку или строила шорт-лист по старой. Код помнит слова
 * последнего поиска по товару (только category, без значений карточек) и признак реплики (без
 * текста); прямой вызов (`direct-shortlist-base-plan.ts`) заводит по ним новую заявку.
 *
 * Реплика берётся кодом, только если она целиком сложена из закрытого набора: глагол просьбы
 * в повелительном наклонении («вышли», «собери»; «прошу выслать»), слово «шорт-лист» в
 * винительном падеже, вежливые слова и ссылки на показанный список («по ним», «из этих»,
 * «из нашей базы», «без интернета») либо слова товара самого поиска. Любое другое слово
 * («директору», «на почту», «старый», «по заявке», другой товар), отрицание или вопрос - ход
 * модели. Правило общее: ни товаров, ни поставщиков, ни фраз из жалоб здесь нет.
 */

/** Пространство состояния: слова последнего поиска карточек по базе; ключ - тред. */
export const BASE_SEARCH_NAMESPACE = 'order-calc:base-search';
/** Пространство состояния: признак реплики «шорт-лист»; ключ - тред. */
export const SHORTLIST_BASE_INTENT_NAMESPACE = 'order-calc:shortlist-base-intent';
/** Инструмент поиска карточек в базе, слова которого запоминаются. */
export const BASE_SEARCH_TOOL = 'findSupplierCard';

const MINUTE_MS = 60_000;
/** Сколько действует признак реплики: самый долгий ход с ожиданием очередей - до 45 мин. */
export const SHORTLIST_BASE_INTENT_MAX_AGE_MS = 45 * MINUTE_MS;
/** Сколько поиск по базе считается «только что показанным». */
export const BASE_SEARCH_MAX_AGE_MS = 60 * MINUTE_MS;
/** Предел длины слов поиска: это товар («пледы флисовые»), а не текст. */
export const BASE_SEARCH_WORDS_MAX = 60;
/** Короче основы слово не сравнивается: «мед» и «медаль» иначе совпали бы случайно. */
export const STEM_MIN_LENGTH = 3;

/** «Шорт-лист», «шорт лист», «шортлист», «short list» в любой форме. */
const SHORTLIST_MARKER = /(?<!\p{L})(?:шорт ?лист|short ?list)\p{L}*/u;
/** «Из базы», «по нашей базе», «только база»; «базовый» сюда не входит. */
const FROM_BASE_MARKER =
  /(?<!\p{L})(?:из|по|только|в) (?:(?:наш|общ)\p{L}* )?баз(?:а|ы|е|у|ой)?(?!\p{L})/u;
/** Поиск не по товару: ИНН, телефон, почта, сайт - такие слова товаром не считаются. */
const NOT_PRODUCT = /\d{5,}|@|\.\p{L}{2,}/u;

/**
 * Глаголы просьбы собрать или прислать (повелительное наклонение). «Перешли», «убери»,
 * «сохрани», «дополни» и прочие действия над готовым шорт-листом сюда не входят.
 */
const REQUEST_VERBS = new Set([
  'пришли', 'пришлите', 'вышли', 'вышлите', 'отправь', 'отправьте', 'скинь', 'скиньте',
  'кинь', 'киньте', 'покажи', 'покажите', 'составь', 'составьте', 'собери', 'соберите',
  'сделай', 'сделайте', 'сформируй', 'сформируйте', 'подготовь', 'подготовьте', 'дай',
  'дайте', 'направь', 'направьте', 'выведи', 'выведите', 'подбери', 'подберите', 'оформи',
  'оформите', 'выдай', 'выдайте', 'отбери', 'отберите',
  // Несовершенный вид тех же глаголов: «собирай», «делай», «присылай».
  'присылай', 'присылайте', 'высылай', 'высылайте', 'отправляй', 'отправляйте', 'скидывай',
  'скидывайте', 'показывай', 'показывайте', 'составляй', 'составляйте', 'собирай', 'собирайте',
  'делай', 'делайте', 'формируй', 'формируйте', 'готовь', 'готовьте', 'подбирай',
  'подбирайте', 'оформляй', 'оформляйте', 'выдавай', 'выдавайте', 'отбирай', 'отбирайте',
]);
/** «Прошу выслать»: просьба через «прошу» и инфинитив тех же глаголов. */
const ASK_WORDS = new Set(['прошу', 'просим']);
const REQUEST_INFINITIVES = new Set([
  'прислать', 'выслать', 'отправить', 'скинуть', 'показать', 'составить', 'собрать',
  'сделать', 'сформировать', 'подготовить', 'направить', 'подобрать', 'оформить',
]);
/** «Давай шорт-лист»: глагол, только если другого глагола просьбы нет. */
const GIVE_WORDS = new Set(['давай', 'давайте']);
/** Вежливые и связочные слова: «отлично, вышли», «будь добр», «ну вышли уже», «сделай-ка». */
const COURTESY_WORDS = new Set([
  'пожалуйста', 'плиз', 'а', 'и', 'теперь', 'тогда', 'ну', 'уже', 'мне', 'нам', 'ка', 'ок',
  'окей', 'хорошо', 'отлично', 'супер', 'спасибо', 'да', 'ага', 'так', 'ладно', 'добрый',
  'доброе', 'день', 'утро', 'вечер', 'здравствуйте', 'привет', 'будь', 'будьте', 'добр',
  'добра', 'добры', 'срочно', 'коллега', 'коллеги', 'слушай', 'слушайте', 'короче', 'понял',
  'поняла', 'принято', 'спс', 'плз', 'заранее', 'здравствуй', 'дальше',
]);
/**
 * Ссылки на весь показанный список и на базу: «по ним», «из этих», «тех, кто в базе». Числа
 * («из этих двух») и исключения («без них», «кроме первого») сюда не входят: какие позиции
 * имеются в виду, код не разбирает - ход модели.
 */
const LIST_WORDS = new Set([
  'по', 'из', 'с', 'среди', 'в', 'ним', 'них', 'им', 'этим', 'этих', 'эти', 'этому', 'этого',
  'тем', 'тех', 'те', 'всем', 'всех', 'все', 'найденным', 'найденных', 'найденные',
  'показанным', 'показанных', 'поставщикам', 'поставщиков', 'поставщики', 'компаниям',
  'компаний', 'карточкам', 'карточек', 'списку', 'списка', 'выше', 'только',
  'есть', 'нашла', 'нашел', 'нашли', 'наша', 'нашей', 'нашим', 'наших', 'база', 'базы',
  'базе', 'базу', 'базой', 'товару', 'товара', 'нему',
]);
/**
 * Дательный падеж ссылок на список: «по ним», «по этим поставщикам». Без «по» перед ними это
 * адресат («отправь шорт-лист поставщикам», «перешли им») - пересылка, а не сборка.
 */
const DATIVE_WORDS = new Set([
  'ним', 'им', 'этим', 'этому', 'тем', 'всем', 'найденным', 'показанным', 'поставщикам',
  'компаниям', 'карточкам', 'списку', 'товару', 'нему',
]);
/** Предлог, с которым дательный - «по чему», а не «кому». */
const DATIVE_PREPOSITION = 'по';
/** «Без» допустим только перед интернетом («без интернета»), не перед позициями списка. */
const WITHOUT_WORD = 'без';
/** «Что», «кто» - не вопрос только после «тех», «те», «всех»: «тех, кто в базе». */
const RELATIVE_WORDS = new Set(['что', 'кто']);
const RELATIVE_HEADS = new Set(['тех', 'те', 'тем', 'всех', 'все', 'всем', 'того']);
/** Явная просьба об интернете: без неё шорт-лист только из базы. */
const WEB_WORDS = /^(?:интернет\p{L}*|сет[иь]|онлайн|веб|web|яндекс\p{L}*|гугл\p{L}*)$/u;
/** Связки при интернете: «из базы и из интернета тоже», «плюс интернет». */
const WEB_LINK_WORDS = new Set(['тоже', 'также', 'плюс']);
/** «Шорт-лист» в винительном падеже: «лист», «листы» (не «листа», «листе», «листом»). */
const SHORTLIST_OBJECT = /^(?:лист|листы)$/u;
const SHORTLIST_JOINED = /^(?:шортлист|шортлисты|shortlist|shortlists)$/u;
/** Окончания русских слов для грубой основы: «пледы» - «плед», «флешки» - «флешк». */
const WORD_ENDING = new RegExp(
  '(?:ами|ями|ого|его|ому|ему|ой|ей|ий|ый|ая|яя|ое|ее|ые|ие|ых|их|ов|ев|ом|ем|ам|ям|ах|ях|' +
    '[аяыиоеуюьй])$',
  'u',
);
/** Служебные слова, которые не входят в основы товара. */
const STOP_WORDS = new Set(['для', 'под', 'без', 'над', 'при', 'про', 'или', 'как']);

const baseSearchSchema = z.object({ words: z.string().nullable(), at: z.string().min(1) });
const intentSchema = z.object({
  pending: z.boolean(),
  strict: z.boolean(),
  fromBase: z.boolean(),
  at: z.string().min(1),
});

/** Последний поиск по базе в треде. */
export interface BaseSearch {
  /** Слова поиска (category), как их передала модель. */
  words: string;
  at: Date;
}

/** Признак реплики, по которому код заводит заявку. */
export interface ShortlistBaseIntent {
  /** Только из базы (интернет явно не просили). */
  fromBase: boolean;
  /** Когда пришла реплика: поиск должен быть раньше неё. */
  at: Date;
}

/** Разбор реплики-просьбы. */
export interface ShortlistBaseRequest {
  /** Только из базы: интернет явно не просили. */
  fromBase: boolean;
}

/** Грубые основы слов товара (без служебных и коротких слов). */
export function productStems(text: string): string[] {
  return normalizeIntentText(text)
    .split(' ')
    .filter((word) => word.length >= STEM_MIN_LENGTH && !STOP_WORDS.has(word))
    .map((word) => {
      const stem = word.replace(WORD_ENDING, '');
      return stem.length >= STEM_MIN_LENGTH ? stem : word;
    });
}

/** Совпадают ли основы: одна - начало другой («флеш» и «флешк»). */
export function stemsMatch(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * Близкие основы для сравнения товаров: расходятся не больше чем последней буквой основы
 * (беглая гласная: «значк» и «значок», «брелк» и «брелок»). Ошибка здесь в сторону «тот же
 * товар» безопасна: новую заявку код не заводит, ход идёт модели.
 */
function stemsNear(a: string, b: string): boolean {
  if (stemsMatch(a, b)) return true;
  let common = 0;
  while (common < a.length && a[common] === b[common]) common += 1;
  return common >= Math.max(STEM_MIN_LENGTH, Math.min(a.length, b.length) - 1);
}

/** Все основы `part` есть среди основ `whole`. */
function stemsCovered(part: readonly string[], whole: readonly string[]): boolean {
  return part.length > 0 && part.every((stem) => whole.some((other) => stemsNear(stem, other)));
}

/**
 * Тот же товар по основам: слова одного полностью входят в слова другого («мармелад» и
 * «Мармелад жевательный», «пледы флисовые» и «Флисовые пледы», «флешки» и «Флеш-карта»).
 */
export function sameProductWords(a: string, b: string): boolean {
  const left = productStems(a);
  const right = productStems(b);
  return stemsCovered(left, right) || stemsCovered(right, left);
}

/**
 * Слова товара из ввода поиска. Товар - только category без других условий: query - это
 * название поставщика, а id, ИНН, почта и бренд ищут конкретного поставщика.
 */
export function productWordsOf(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  const fields = input as Record<string, unknown>;
  for (const key of ['id', 'inn', 'email', 'query', 'brand']) {
    if (fields[key] !== undefined) return undefined;
  }
  const raw = fields.category;
  if (typeof raw !== 'string') return undefined;
  const words = raw.trim().replace(/\s+/gu, ' ');
  if (words === '' || words.length > BASE_SEARCH_WORDS_MAX || NOT_PRODUCT.test(words)) {
    return undefined;
  }
  return words;
}

/** Нашёл ли поиск хоть одну карточку (иначе показывать было нечего). */
function foundAny(output: unknown): boolean {
  if (typeof output !== 'object' || output === null) return false;
  const count = (output as Record<string, unknown>).count;
  return typeof count === 'number' && count > 0;
}

/** Запомнить слова поиска по базе (обёртка инструмента); null - сбросить прежние. */
export async function saveBaseSearch(
  store: WorkflowStateStore,
  threadId: string,
  words: string | null,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  await writeState(
    store,
    BASE_SEARCH_NAMESPACE,
    threadId,
    { words, at: now.toISOString() },
    { done: true },
  );
}

/** Свежий поиск по базе в треде или null (нет, сброшен, устарел). */
export async function lastBaseSearch(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<BaseSearch | null> {
  const parsed = baseSearchSchema.safeParse(await store.get(BASE_SEARCH_NAMESPACE, threadId));
  if (!parsed.success || parsed.data.words === null || parsed.data.words === '') return null;
  const at = new Date(parsed.data.at);
  if (Number.isNaN(at.getTime()) || now.getTime() - at.getTime() > BASE_SEARCH_MAX_AGE_MS) {
    return null;
  }
  return { words: parsed.data.words, at };
}

/** Событие журнала: слова поиска не записались (поиск при этом не ломается). */
export const BASE_SEARCH_SAVE_FAILED_EVENT = 'base_search_save_failed';

/**
 * Обернуть поиск карточек: удачный поиск по товару запоминается по треду. Любой другой поиск
 * (по названию, ИНН, бренду, пустой, с ошибкой) сбрасывает прежние слова: показан уже не тот
 * список, и шорт-лист по старому товару заводить нельзя.
 */
export function withBaseSearchMemory(
  declaration: AgentDeclaration,
  store: WorkflowStateStore,
  clock: Clock,
  log?: (event: string, fields?: Record<string, string | number>) => void,
): AgentDeclaration {
  const remember = async (threadId: string, words: string | null): Promise<void> => {
    try {
      // Сбрасывать нечего - не пишем: лишняя запись состояния меняла ход других агентов.
      if (words === null && (await lastBaseSearch(store, threadId, clock.now())) === null) return;
      await saveBaseSearch(store, threadId, words, clock.now());
    } catch {
      log?.(BASE_SEARCH_SAVE_FAILED_EVENT, {});
    }
  };
  return {
    ...declaration,
    tools: declaration.tools.map((tool): AnyToolDefinition => {
      if (tool.name !== BASE_SEARCH_TOOL) return tool;
      return {
        ...tool,
        execute: async (input, deps, context) => {
          let output: unknown;
          try {
            output = await tool.execute(input, deps, context);
          } catch (error) {
            await remember(context.threadId, null);
            throw error;
          }
          const words = productWordsOf(input);
          await remember(context.threadId, words !== undefined && foundAny(output) ? words : null);
          return output;
        },
      };
    }),
  };
}

/** Есть ли в реплике слово «шорт-лист» (любая форма). */
export function hasShortlistMarker(text: string): boolean {
  return SHORTLIST_MARKER.test(normalizeIntentText(text));
}

/** Названа ли база явно («из базы», «по нашей базе»); «базовый» - нет. */
export function hasFromBaseMarker(text: string): boolean {
  return FROM_BASE_MARKER.test(normalizeIntentText(text));
}

/** Просят ли интернет явно («и из интернета»); «без интернета» - не просят. */
export function asksForWeb(text: string): boolean {
  const words = normalizeIntentText(text).split(' ');
  return words.some((word, index) => WEB_WORDS.test(word) && words[index - 1] !== 'без');
}

/** Только из базы: по умолчанию да, пока интернет не просят явно. */
export function baseOnlyOf(text: string): boolean {
  return !asksForWeb(text);
}

/** Убрать из слов «шорт-лист» в винительном падеже; число найденных. */
function withoutShortlist(words: readonly string[]): { rest: string[]; found: number } {
  const rest: string[] = [];
  let found = 0;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? '';
    const next = words[index + 1] ?? '';
    if (SHORTLIST_JOINED.test(word)) {
      found += 1;
    } else if ((word === 'шорт' || word === 'short') && SHORTLIST_OBJECT.test(next)) {
      found += 1;
      index += 1;
    } else if (word === 'short' && next === 'list') {
      found += 1;
      index += 1;
    } else {
      rest.push(word);
    }
  }
  return { rest, found };
}

/**
 * Строгая просьба собрать или прислать шорт-лист по показанному списку или null. Каждое
 * слово реплики должно быть из закрытого набора (см. описание модуля); `searchWords` - слова
 * последнего поиска: «вышли шорт-лист по пледам» после поиска пледов тоже просьба.
 */
export function shortlistBaseRequestOf(
  text: string,
  searchWords?: string,
): ShortlistBaseRequest | null {
  // Вопросительные слова, кроме «что»/«кто» после «тех», в закрытый набор не входят.
  if (text.includes('?') || hasNegation(text)) return null;
  const { rest, found } = withoutShortlist(normalizeIntentText(text).split(' '));
  if (found === 0) return null;
  const searchStems = searchWords === undefined ? [] : productStems(searchWords);
  const isSearchWord = (word: string): boolean => {
    const [stem] = productStems(word);
    return stem !== undefined && searchStems.some((other) => stemsMatch(stem, other));
  };
  let verbs = 0;
  let give = 0;
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index] ?? '';
    if (RELATIVE_WORDS.has(word)) {
      if (!RELATIVE_HEADS.has(rest[index - 1] ?? '')) return null;
    } else if (word === WITHOUT_WORD) {
      if (!WEB_WORDS.test(rest[index + 1] ?? '')) return null;
    } else if (DATIVE_WORDS.has(word)) {
      // Начало цепочки дательных («по всем этим поставщикам») - только после «по».
      let start = index;
      while (start > 0 && DATIVE_WORDS.has(rest[start - 1] ?? '')) start -= 1;
      if (rest[start - 1] !== DATIVE_PREPOSITION) return null;
    } else if (REQUEST_VERBS.has(word)) {
      verbs += 1;
    } else if (ASK_WORDS.has(word) && REQUEST_INFINITIVES.has(rest[index + 1] ?? '')) {
      verbs += 1;
      index += 1;
    } else if (GIVE_WORDS.has(word)) {
      give += 1;
    } else if (
      !COURTESY_WORDS.has(word) &&
      !LIST_WORDS.has(word) &&
      !WEB_WORDS.test(word) &&
      !WEB_LINK_WORDS.has(word) &&
      !isSearchWord(word)
    ) {
      return null;
    }
  }
  if (verbs === 0 && give === 0) return null;
  return { fromBase: baseOnlyOf(text) };
}

/**
 * Реплика только из слов согласия и вежливости («спасибо», «ок, понял», «да, хорошо») - без
 * вопроса и отрицания. Пустая реплика (вложение, стикер) согласием не считается.
 */
export function isAcknowledgement(text: string): boolean {
  if (text.includes('?') || hasNegation(text)) return false;
  const words = normalizeIntentText(text).split(' ').filter((word) => word !== '');
  return words.length > 0 && words.every((word) => COURTESY_WORDS.has(word));
}

/**
 * Записать признак реплики (хук входящих). Каждая реплика перезаписывает прежнюю. Слова
 * последнего поиска читаются тут же: реплика сверяется с товаром, а не хранится.
 */
export async function noteShortlistBaseIntent(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  const search = await lastBaseSearch(store, threadId, now);
  const request = shortlistBaseRequestOf(text, search?.words);
  // Любая другая реплика после показа (другая тема, вопрос, отказ) закрывает показанный
  // список: следующая просьба шорт-листа не должна молча взять старый поиск. Короткое
  // согласие или благодарность («спасибо», «ок», «да») темы не меняет - список остаётся.
  if (request === null && search !== null && !isAcknowledgement(text)) {
    await saveBaseSearch(store, threadId, null, now);
  }
  const record = {
    pending: hasShortlistMarker(text),
    strict: request !== null,
    fromBase: request?.fromBase ?? false,
    at: now.toISOString(),
  };
  await writeState(store, SHORTLIST_BASE_INTENT_NAMESPACE, threadId, record, { done: true });
}

/** Признак текущей реплики: свежая строгая просьба о шорт-листе; иначе null. */
export async function pendingShortlistBase(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<ShortlistBaseIntent | null> {
  const parsed = intentSchema.safeParse(
    await store.get(SHORTLIST_BASE_INTENT_NAMESPACE, threadId),
  );
  if (!parsed.success || !parsed.data.pending || !parsed.data.strict) return null;
  const at = new Date(parsed.data.at);
  if (Number.isNaN(at.getTime())) return null;
  if (now.getTime() - at.getTime() > SHORTLIST_BASE_INTENT_MAX_AGE_MS) return null;
  return { fromBase: parsed.data.fromBase, at };
}

/** Снять признак и закрыть показанный список (модель не подтвердила): ход идёт модели. */
export async function declineShortlistBase(
  store: WorkflowStateStore,
  threadId: string,
): Promise<void> {
  if (threadId === '') return;
  const record = { pending: false, strict: false, fromBase: false, at: new Date(0).toISOString() };
  await writeState(store, SHORTLIST_BASE_INTENT_NAMESPACE, threadId, record, { done: true });
  // Модель не подтвердила просьбу по показанному списку - список закрыт и для следующих реплик.
  await saveBaseSearch(store, threadId, null, new Date(0));
}
