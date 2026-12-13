import { z } from 'zod';
import { readState, writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import { lastShownList } from './assembly/direct-shortlist-cards-plan';
import { hasNegation, isQuestion } from './intent-strictness';
import type { ShortlistEntry } from './kit/domain/shortlist';
import { ORDINAL_STEMS, normalizeIntentText } from './supplier-discovery-intent';
import { loadDiscoveryState } from './supplier-discovery-state';
import { LIST_FILL_FIELDS, nameWords, type ListFillField } from './supplier-list-fill';

/**
 * Просьбы о сведениях по поставщику показанного шорт-листа: «проверь поставщика X», «найди по
 * нему телефон», «найди ещё сроки». Раньше все они шли модели: инструмента для этого не было,
 * «ещё» уводило в следующую страницу списка, а кто такой «он», код не помнил.
 *
 * Реплика берётся кодом, только если она целиком сложена из закрытых наборов: повелительный
 * глагол поиска или проверки, названия сведений, ссылки на строки списка (номер, «по нему»,
 * «по всем», слова названия поставщика) и служебные слова. Любое другое слово, отрицание или
 * вопрос - ход модели. Это только отбор кандидата: намерение подтверждает модель
 * (`direct-lookup-plan.ts`). Текст реплики не хранится, названий в записи тоже нет.
 */

/** Пространство состояния: разобранная просьба и «о ком говорили»; ключ - тред. */
export const SHORTLIST_LOOKUP_NAMESPACE = 'order-calc:shortlist-lookup';

const MINUTE_MS = 60_000;
/** Сколько действует запись: самый долгий ход с ожиданием очередей - до 45 мин. */
export const SHORTLIST_LOOKUP_MAX_AGE_MS = 45 * MINUTE_MS;

const FIND_VERBS = new Set(
  (
    'найди найдите поищи поищите разыщи разыщите отыщи отыщите узнай узнайте уточни ' +
    'уточните добудь добудьте посмотри посмотрите глянь гляньте выясни выясните'
  ).split(' '),
);
const CHECK_VERBS = new Set(
  'проверь проверьте перепроверь перепроверьте пробей пробейте'.split(' '),
);

/** Названия сведений; `plural` - форма говорит о нескольких поставщиках. */
const FIELD_WORDS: ReadonlyArray<{
  word: RegExp;
  plural: RegExp;
  fields: readonly ListFillField[];
}> = [
  { word: /^телефон(?:ы|а|ов|чик|чики)?$/u, plural: /(?:ы|ов|ики)$/u, fields: ['phone'] },
  {
    word: /^(?:почт(?:а|у|ы)|e?mail|мыло|[еи]?м[еэ]йл(?:ы|ов)?)$/u,
    plural: /(?:ылы|йлы|йлов)$/u,
    fields: ['email'],
  },
  { word: /^сайт(?:ы|а|ов)?$/u, plural: /(?:ы|ов)$/u, fields: ['site'] },
  { word: /^срок(?:и|а|ов)?$/u, plural: /(?:и|ов)$/u, fields: ['leadTime'] },
  { word: /^описани(?:е|я|й)$/u, plural: /й$/u, fields: ['description'] },
  { word: /^контакт(?:ы|ов|а)?$/u, plural: /(?:ы|ов)$/u, fields: ['phone', 'email'] },
];

/** Ссылка на одного, о ком шла речь: «по нему», «у него», «его», «у них на фирме» - нет. */
const ONE_WORDS = new Set('нему него его ней нее ему этому этого этой'.split(' '));
/** Ссылка на весь список: «по ним», «у всех», «по каждому». */
const ALL_WORDS = new Set(
  'ним них их ними всем всех все каждому каждого каждой каждый эти этих этим'.split(' '),
);
/** «Поставщик», «компания», «фирма»: по форме видно, один или все. */
const NOUN = /^(?:поставщик|компани|фирм)\p{L}*$/u;
const NOUN_PLURAL = /^(?:поставщик(?:и|ов|ам|ами|ах)|компани(?:и|й|ям|ями|ях)|фирм(?:ам)?)$/u;
/** Связки, вежливость, уточнения сведений и отсылка к списку: смысла не меняют. */
const FILLER = new Set(
  (
    'еще тоже также и а ну теперь тогда пожалуйста плиз давай давайте мне нам ка по у на с со ' +
    'в из для номер раз поставки изготовления производства отгрузки доставки товара артикула ' +
    'артикулов электронную электронный электронные адрес эл интернете интернет сети списке ' +
    'списка списку шорт лист листа листе да ок окей хорошо отлично спасибо супер ладно ага ' +
    'слушай слушайте коллега коллеги срочно будь будьте добр добра добры плз здравствуйте привет ' +
    'инфу информацию данные инете включительно ооо оао зао пао ао ип нко'
  ).split(' '),
);
const FILLER_STEMS =
  /^(?:дополнительн|друг(?:ой|ие|ую|их)|актуальн|рабоч|официальн|контактн)\p{L}*$/u;
/** «Адрес» и «электронный» - только вместе: почтовый или юридический адрес код не ищет. */
const ADDRESS = 'адрес';
/** «Адрес сайта» - это сайт. */
const SITE_GENITIVE = 'сайта';
const ELECTRONIC = /^(?:электронн\p{L}*|эл)$/u;
/** Перед «сайт» - это источник («на сайте», «с сайта»), а не искомое. */
const SITE_SOURCE_PREPOSITIONS = new Set(['на', 'с', 'со']);
const SITE_WORD = /^сайт(?:е|а|ах|ов)?$/u;
/** Окончание, которое срезается у слова названия перед сравнением («альфа» - «альфу»). */
const NAME_ENDING = /(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|[аеиоуыэюяьй])$/u;
const NAME_STEM_MIN = 3;
const NAME_TAIL_MAX = 3;

/** Кого имели в виду: строки списка, все строки или неясно (переспрос). */
export type LookupTarget = number[] | 'all' | 'ask';

export interface LookupRequest {
  action: 'find' | 'check';
  fields: ListFillField[];
  target: LookupTarget;
}

/** Разбор реплики по строкам списка. */
interface Parsed {
  action: 'find' | 'check' | undefined;
  fields: Set<ListFillField>;
  pluralField: boolean;
  numbers: number[];
  one: boolean;
  all: boolean;
  /** Названы слова, общие для нескольких строк. */
  ambiguousName: boolean;
  noun: 'one' | 'many' | undefined;
  /** Есть слово не из наборов: код такую реплику не берёт. */
  unknown: boolean;
}

/** Строки списка, в названии которых есть это слово (номера с 1). */
function namedBy(word: string, names: ReadonlyArray<readonly string[]>): number[] {
  return names.flatMap((words, index) => {
    const hit = words.some((name) => {
      const stem = name.replace(NAME_ENDING, '');
      return (
        stem.length >= NAME_STEM_MIN &&
        word.startsWith(stem) &&
        word.length - stem.length <= NAME_TAIL_MAX
      );
    });
    return hit ? [index + 1] : [];
  });
}

/** Знак диапазона между номерами: дефис, тире, многоточие. */
const RANGE_MARK = /(-|–|—|\.{2,}|…)/u;
/** Слова диапазона между номерами: «с 1 по 3», «от 1 до 3». */
const RANGE_WORDS = new Set(['по', 'до']);

/** Слова реплики и номера слов, после которых стоит знак диапазона. */
function wordsOf(text: string): { words: string[]; dashed: ReadonlySet<number> } {
  const words: string[] = [];
  const dashed = new Set<number>();
  for (const part of text.replace(/e-mail/giu, 'email').split(RANGE_MARK)) {
    if (RANGE_MARK.test(part)) dashed.add(words.length - 1);
    else words.push(...normalizeIntentText(part).split(' ').filter((word) => word !== ''));
  }
  return { words, dashed };
}

/** Номер строки словом или цифрами; не номер - undefined. */
function lineNumberOf(word: string): number | undefined {
  const ordinal = ORDINAL_STEMS.find(([stem]) => stem.test(word))?.[1];
  return ordinal ?? (/^\d{1,3}$/u.test(word) ? Number(word) : undefined);
}

/**
 * Диапазоны номеров целиком: «1-3», «с первого по третий». Возвращает номера строк и номера
 * слов, уже разобранных диапазоном; диапазон за пределами списка или задом наперёд - «не наше».
 */
function rangesOf(
  words: readonly string[],
  dashed: ReadonlySet<number>,
  size: number,
): { numbers: number[]; used: ReadonlySet<number>; broken: boolean } {
  const numbers: number[] = [];
  const used = new Set<number>();
  let broken = false;
  words.forEach((word, index) => {
    const from = lineNumberOf(word);
    const byWord = RANGE_WORDS.has(words[index + 1] ?? '');
    const end = index + (byWord ? 2 : 1);
    const to = lineNumberOf(words[end] ?? '');
    if (from === undefined || to === undefined || (!byWord && !dashed.has(index))) return;
    // «2-3 телефона» - количество, а не номера строк.
    const before = words[index - 1] ?? '';
    const counted =
      !['номер', 'у', 'с', 'со', 'от'].includes(before) &&
      !NOUN.test(before) &&
      FIELD_WORDS.some((item) => item.word.test(words[end + 1] ?? ''));
    if (counted || from < 1 || to < from || to > size) {
      broken = true;
      return;
    }
    for (let line = from; line <= to; line += 1) numbers.push(line);
    for (let at = index; at <= end; at += 1) used.add(at);
    // «От» - часть диапазона («от 2 до 3»), само по себе служебным словом не считается.
    if (before === 'от') used.add(index - 1);
  });
  return { numbers, used, broken };
}

function parse(text: string, entries: ReadonlyArray<Pick<ShortlistEntry, 'name'>>): Parsed {
  const { words, dashed } = wordsOf(text);
  const ranges = rangesOf(words, dashed, entries.length);
  const names = entries.map((entry) => nameWords(entry.name));
  const parsed: Parsed = {
    action: undefined,
    fields: new Set(),
    pluralField: false,
    numbers: [...ranges.numbers],
    one: false,
    all: false,
    ambiguousName: false,
    noun: undefined,
    unknown: ranges.broken,
  };
  const hits = new Map<number, number>();
  words.forEach((word, index) => {
    const before = words[index - 1] ?? '';
    const next = words[index + 1] ?? '';
    if (ranges.used.has(index)) return;
    if (CHECK_VERBS.has(word)) parsed.action = 'check';
    else if (FIND_VERBS.has(word)) parsed.action ??= 'find';
    else if (SITE_WORD.test(word) && SITE_SOURCE_PREPOSITIONS.has(before)) return;
    else if (word === ADDRESS) {
      if (ELECTRONIC.test(before)) parsed.fields.add('email');
      else if (next !== SITE_GENITIVE) parsed.unknown = true;
    } else if (FIELD_WORDS.some((item) => item.word.test(word))) {
      const item = FIELD_WORDS.find((entry) => entry.word.test(word));
      for (const field of item?.fields ?? []) parsed.fields.add(field);
      if (item?.plural.test(word) === true) parsed.pluralField = true;
    } else if (ONE_WORDS.has(word)) parsed.one = true;
    else if (ALL_WORDS.has(word)) parsed.all = true;
    else if (NOUN.test(word)) {
      // «Поставщиков телефонов» - это товар, а не сведения о строках списка.
      const fieldNext = FIELD_WORDS.some((item) => item.word.test(next));
      if (fieldNext && before !== 'по' && before !== 'у') parsed.unknown = true;
      parsed.noun = NOUN_PLURAL.test(word) ? 'many' : (parsed.noun ?? 'one');
    } else if (FILLER.has(word) || FILLER_STEMS.test(word)) return;
    else {
      const named = namedBy(word, names);
      const ordinal = ORDINAL_STEMS.find(([stem]) => stem.test(word))?.[1];
      // «2 телефона» - количество, а не номер строки.
      const counted =
        before !== 'номер' && before !== 'у' && !NOUN.test(before) &&
        FIELD_WORDS.some((item) => item.word.test(next));
      const digit = /^\d{1,3}$/u.test(word) && !counted ? Number(word) : undefined;
      const number = named.length > 0 ? undefined : (ordinal ?? digit);
      if (named.length > 0) {
        for (const line of named) hits.set(line, (hits.get(line) ?? 0) + 1);
      } else if (number !== undefined && number >= 1 && number <= entries.length) {
        parsed.numbers.push(number);
      } else parsed.unknown = true;
    }
  });
  const best = Math.max(0, ...hits.values());
  const top = [...hits].filter(([, count]) => count === best).map(([line]) => line);
  if (top.length === 1) parsed.numbers.push(...top);
  else if (top.length > 1) parsed.ambiguousName = true;
  parsed.numbers = [...new Set(parsed.numbers)].sort((a, b) => a - b);
  return parsed;
}

/** Кого имели в виду; `referent` - о ком говорили репликой раньше. */
function targetOf(parsed: Parsed, size: number, referent: number | undefined): LookupTarget {
  if (parsed.numbers.length > 0) return parsed.numbers;
  if (parsed.ambiguousName) return 'ask';
  if (parsed.all || parsed.noun === 'many') return 'all';
  const single = referent !== undefined ? [referent] : size === 1 ? [1] : 'ask';
  if (parsed.one || parsed.noun === 'one') return single;
  return parsed.pluralField ? 'all' : single;
}

/** Просьба о сведениях по строкам списка или null (ход модели). */
export function parseLookup(
  text: string,
  entries: ReadonlyArray<Pick<ShortlistEntry, 'name'>>,
  referent?: number | undefined,
): LookupRequest | null {
  if (entries.length === 0 || hasNegation(text) || isQuestion(text)) return null;
  const parsed = parse(text, entries);
  if (parsed.unknown || parsed.action === undefined) return null;
  const aimed =
    parsed.numbers.length > 0 ||
    parsed.ambiguousName ||
    parsed.one ||
    parsed.all ||
    parsed.noun !== undefined;
  // «Найди» без названия сведений - поиск чего-то другого; «проверь» без «кого» и «что» - тоже.
  if (parsed.fields.size === 0 && (parsed.action === 'find' || !aimed)) return null;
  const fields = LIST_FILL_FIELDS.filter(
    (field) => parsed.fields.size === 0 || parsed.fields.has(field),
  );
  return { action: parsed.action, fields, target: targetOf(parsed, entries.length, referent) };
}

/** Ответ на переспрос «по какому?»: только ссылка на строки и служебные слова. */
export function parseLookupAnswer(
  text: string,
  entries: ReadonlyArray<Pick<ShortlistEntry, 'name'>>,
): number[] | 'all' | null {
  if (hasNegation(text) || isQuestion(text)) return null;
  const parsed = parse(text, entries);
  if (parsed.unknown || parsed.action !== undefined || parsed.fields.size > 0) return null;
  if (parsed.numbers.length > 0) return parsed.numbers;
  return parsed.all && !parsed.ambiguousName ? 'all' : null;
}

const requestSchema = z.object({
  action: z.enum(['find', 'check']),
  fields: z.array(z.enum(LIST_FILL_FIELDS)).min(1),
  target: z.union([z.array(z.number().int().positive()), z.enum(['all', 'ask'])]),
});

const recordSchema = z.object({
  /** Заявка и версия списка, к которым относятся номера. */
  requestId: z.string().min(1),
  version: z.string().min(1),
  /** Просьба этой реплики; план забирает её один раз. */
  request: requestSchema.optional(),
  /** Строка, о которой шла речь («по нему»). */
  referent: z.number().int().positive().optional(),
  at: z.string().min(1),
});
type LookupRecord = z.infer<typeof recordSchema>;

/** Шорт-лист треда, показанный последним (позже списка кандидатов для базы), или null. */
async function shownShortlist(store: WorkflowStateStore, threadId: string, now: Date) {
  const discovery = await loadDiscoveryState(store, threadId, now);
  const at = discovery === null ? Number.NaN : Date.parse(discovery.createdAt);
  const list = await lastShownList(store, threadId, Number.isNaN(at) ? null : at, now);
  return list?.kind === 'shortlist' ? list.proposal : null;
}

async function loadRecord(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<LookupRecord | null> {
  const record = await readState(store, SHORTLIST_LOOKUP_NAMESPACE, threadId, recordSchema);
  if (record === null) return null;
  return now.getTime() - Date.parse(record.at) > SHORTLIST_LOOKUP_MAX_AGE_MS ? null : record;
}

/** Записать разбор реплики (зовёт хук входящих). Каждая реплика перезаписывает прежнюю. */
export async function noteShortlistLookup(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  const proposal = await shownShortlist(store, threadId, now);
  const previous = await loadRecord(store, threadId, now);
  if (proposal === null) {
    // Списка нет: прежняя просьба не должна пережить новую реплику.
    if (previous !== null) await store.delete(SHORTLIST_LOOKUP_NAMESPACE, threadId);
    return;
  }
  const { requestId, version, entries } = proposal;
  const same = previous?.requestId === requestId && previous.version === version;
  const referent = same ? previous.referent : undefined;
  let request = parseLookup(text, entries, referent) ?? undefined;
  // Ответ на переспрос прошлой реплики: сведения берутся из неё.
  if (request === undefined && same && previous.request?.target === 'ask') {
    const target = parseLookupAnswer(text, entries);
    if (target !== null) request = { ...previous.request, target };
  }
  // «О ком речь»: строка этой просьбы или единственная названная в реплике. Иначе забываем:
  // между «проверь X» и «по нему» могли заговорить о другом - тогда переспрос.
  const parsed = parse(text, entries);
  const target = request?.target;
  const next =
    Array.isArray(target) && target.length === 1
      ? target[0]
      : target === undefined && parsed.numbers.length === 1
        ? parsed.numbers[0]
        : undefined;
  const record: LookupRecord = {
    requestId,
    version,
    ...(request === undefined ? {} : { request }),
    ...(next === undefined ? {} : { referent: next }),
    at: now.toISOString(),
  };
  await writeState(store, SHORTLIST_LOOKUP_NAMESPACE, threadId, record, { done: true });
}

/**
 * Просьба реплики этого хода и строки списка. `ask` остаётся в записи до следующей реплики
 * (по ней разбирается ответ), остальное забирается один раз: ход без новой реплики не повторит.
 */
export async function takeLookupRequest(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<{ requestId: string; request: LookupRequest; names: string[] } | null> {
  const record = await loadRecord(store, threadId, now);
  if (record?.request === undefined) return null;
  const proposal = await shownShortlist(store, threadId, now);
  if (proposal === null || proposal.version !== record.version) return null;
  const { request, ...rest } = record;
  if (request.target !== 'ask') {
    await writeState(store, SHORTLIST_LOOKUP_NAMESPACE, threadId, rest, { done: true });
  }
  return {
    requestId: record.requestId,
    request,
    names: proposal.entries.map((entry) => entry.name),
  };
}

/** Модель не подтвердила просьбу: ни переспроса, ни «о ком речь» от неё не остаётся. */
export async function declineLookup(store: WorkflowStateStore, threadId: string): Promise<void> {
  await store.delete(SHORTLIST_LOOKUP_NAMESPACE, threadId);
}
