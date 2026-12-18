import { z } from 'zod';
import { readState, stableHash, writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import { wordFormStem } from './kit/domain/product-related';
import { sourceMentionIn, type SourceMention } from './shortlist-source-mode';

/**
 * Атрибуты заявки - только из слов реплик сотрудника (срочная 66: в заявку «вязаные изделия»
 * попали «с логотипом, под заказ», которых в реплике нет, и подбор ушёл в контрактную
 * продукцию). Хук входящих пишет хэши основ слов последних реплик (текст не хранится); приём
 * заявки убирает из требований, текста менеджера и названия позиции обороты, перенесённые из
 * прежних реплик, а не названные в последней.
 *
 * Фильтр консервативен: убирается только перенос из прежней реплики - оборот, ВСЕ значимые слова
 * которого звучали в прежних репликах треда и НИ ОДНО не звучало в последней. Слова, которых не
 * было нигде («ёмкость 300 мл», «баночки для приправ»), остаются: сомнение - оставить. Короткая
 * реплика (до трёх слов) - ответ на вопрос бота, она фильтр отключает.
 *
 * Ограничение: требование, сказанное в предыдущей реплике и не повторённое в последней,
 * считается относящимся к прежней заявке и в новую не переносится. Чтобы оно осталось,
 * сотрудник называет его в той же реплике, что и новый запрос.
 */

/** Пространство состояния: хэши основ слов последних реплик; ключ - тред чата. */
export const REPLY_WORDS_NAMESPACE = 'order-calc:reply-words';
/** Миллисекунд в минуте (общая константа для хуков входящих). */
export const MINUTE_MS = 60_000;
/** Сколько действует запись реплики: самый долгий ход с ожиданием очередей. */
export const REPLY_WORDS_MAX_AGE_MS = 45 * MINUTE_MS;
/** Сколько последних реплик учитывается (признак мог прозвучать в соседней реплике). */
const REPLIES_KEPT = 3;
/** Короче - служебное слово, значимым не считается. */
const MIN_WORD_LENGTH = 4;
/** Сравнение по началу основы: «логотип» и «логотипом» - одно слово. */
const PREFIX_LENGTH = 5;
/** Короткая реплика до этого числа слов может быть подтверждением. */
const CONFIRM_MAX_WORDS = 3;
/**
 * Подтверждение - только слова из явного списка («да», «ищи», «давай», «нет, не нужно»). Короткая
 * реплика с товарным словом («только стеклянные», «добавь кружки») - новый запрос (жалоба 10).
 */
const CONFIRM_WORDS: ReadonlySet<string> = new Set([
  'да', 'нет', 'ага', 'угу', 'ок', 'окей', 'ok', 'okay', 'давай', 'давайте', 'ищи', 'ищите',
  'конечно', 'хорошо', 'ладно', 'верно', 'точно', 'не', 'нужно', 'надо', 'спасибо',
  'пожалуйста', 'все', 'всё', 'продолжай', 'продолжи', 'понял', 'ясно', 'ну', 'так',
]);
/** Метка короткого уточнения с товарным словом: слова записаны, но фильтр оборотов не включают. */
const SHORT_MARK = '*short*';
/** Метка слова короче значимого или с цифрой (ПНД, LED, А4): такие слова не теряются. */
const SHORT_WORD_PREFIX = 's:';
/** Обороты названия: «с логотипом», «под заказ», «для детей» отделяются от товара. */
const NAME_TAIL = /\s(?:с|со|под|для|без)\s/u;

const recordSchema = z.object({
  replies: z.array(
    z.object({
      at: z.string().min(1),
      hashes: z.array(z.string()),
      // Источник, названный сотрудником в реплике, и мягко ли («из базы» без «только»).
      source: z.enum(['base', 'web', 'telegram']).optional(),
      soft: z.boolean().optional(),
    }),
  ),
});

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/** Хэши начал основ значимых слов (текст слов не хранится). */
function prefixHashes(text: string): string[] {
  const found = wordsOf(text)
    .filter((word) => word.length >= MIN_WORD_LENGTH && !/\d/u.test(word))
    .map((word) => stableHash(wordFormStem(word).slice(0, PREFIX_LENGTH)));
  return [...new Set(found)].sort();
}

/** Короткие слова и слова с цифрами, не попавшие в основы: по ним проверяется «сказал сам». */
function shortHashes(text: string): string[] {
  const found = wordsOf(text)
    .filter((word) => word.length >= 2 && (word.length < MIN_WORD_LENGTH || /\d/u.test(word)))
    .map((word) => `${SHORT_WORD_PREFIX}${stableHash(word)}`);
  return [...new Set(found)].sort();
}

/** Записать слова реплики (зовёт хук входящих); короткое подтверждение не записывается. */
export async function noteReplyWords(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
): Promise<void> {
  if (threadId === '' || text.trim() === '') return;
  const words = wordsOf(text);
  const short = words.length <= CONFIRM_MAX_WORDS;
  const confirm = short && words.every((word) => CONFIRM_WORDS.has(word));
  const known = await readState(store, REPLY_WORDS_NAMESPACE, threadId, recordSchema);
  const alive = (known?.replies ?? []).filter(
    (reply) => now.getTime() - Date.parse(reply.at) <= REPLY_WORDS_MAX_AGE_MS,
  );
  const hashes = confirm
    ? ['*confirm*']
    : [...(short ? [SHORT_MARK] : []), ...prefixHashes(text), ...shortHashes(text)];
  const mention = sourceMentionIn(text);
  const replies = [
    ...alive,
    {
      at: now.toISOString(),
      hashes,
      ...(mention === undefined ? {} : { source: mention.source, soft: mention.soft }),
    },
  ];
  await writeState(
    store,
    REPLY_WORDS_NAMESPACE,
    threadId,
    { replies: replies.slice(-REPLIES_KEPT) },
    { done: true },
  );
}

/** Фильтр слов реплик треда; null - реплик нет или последняя - подтверждение (не фильтровать). */
export interface ReplyGrounding {
  /** Звучало ли значимое слово оборота в репликах (или оборот без значимых слов). */
  grounded(fragment: string): boolean;
}

export async function replyGrounding(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<ReplyGrounding | null> {
  const record = await readState(store, REPLY_WORDS_NAMESPACE, threadId, recordSchema);
  const alive = (record?.replies ?? []).filter(
    (reply) => now.getTime() - Date.parse(reply.at) <= REPLY_WORDS_MAX_AGE_MS,
  );
  const last = alive.at(-1);
  // Подтверждение и короткое уточнение фильтр оборотов не включают (как и прежде).
  if (last === undefined || last.hashes.includes('*confirm*') || last.hashes.includes(SHORT_MARK)) {
    return null;
  }
  const latest = new Set(last.hashes);
  // Прежние реплики: подтверждения без слов в счёт не идут.
  const earlier = new Set(alive.slice(0, -1).flatMap((reply) => reply.hashes));
  return {
    grounded: (fragment) => {
      const own = prefixHashes(fragment);
      if (own.length === 0 || own.some((hash) => latest.has(hash))) return true;
      // Перенос из прежней реплики: все слова оборота уже звучали раньше, в последней - ни одного.
      return !own.every((hash) => earlier.has(hash));
    },
  };
}

/** Части текста по запятым и точкам с запятой, в которых есть значимые слова из реплик. */
export function groundedFragments(text: string, filter: ReplyGrounding | null): string {
  if (filter === null) return text;
  return text
    .split(/\s*[;,]\s*/u)
    .filter((part) => part.trim() !== '' && filter.grounded(part))
    .join(', ');
}

/** Название позиции без оборотов «с …», «под …», которых не было в репликах. */
export function groundedName(name: string, filter: ReplyGrounding | null): string {
  if (filter === null) return name;
  const match = NAME_TAIL.exec(name);
  if (match === null) return name;
  const head = name.slice(0, match.index).trim();
  const tail = name.slice(match.index).trim();
  return head === '' || filter.grounded(tail) ? name : head;
}

/**
 * Сказал ли сотрудник это слово в ПОСЛЕДНЕЙ реплике (по началу основы). Строже `grounded`:
 * нет реплики, подтверждение или иное слово - false (жалоба 10: чужие слова в поиск не берутся).
 */
export async function wordInLastReply(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  word: string,
): Promise<boolean> {
  const record = await readState(store, REPLY_WORDS_NAMESPACE, threadId, recordSchema);
  const alive = (record?.replies ?? []).filter(
    (reply) => now.getTime() - Date.parse(reply.at) <= REPLY_WORDS_MAX_AGE_MS,
  );
  const last = alive.at(-1);
  if (last === undefined || last.hashes.includes('*confirm*')) return false;
  const own = prefixHashes(word);
  if (own.length > 0) return own.every((hash) => last.hashes.includes(hash));
  const short = shortHashes(word);
  return short.length > 0 && short.every((hash) => last.hashes.includes(hash));
}

/**
 * Как сотрудник назвал источник в последней из реплик, где он назван; нет такой - undefined.
 * Короткое подтверждение («да», «ищи») названный ранее источник не отменяет.
 */
export async function sourceMentionInReplies(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<SourceMention | undefined> {
  const record = await readState(store, REPLY_WORDS_NAMESPACE, threadId, recordSchema);
  const alive = (record?.replies ?? []).filter(
    (reply) => now.getTime() - Date.parse(reply.at) <= REPLY_WORDS_MAX_AGE_MS,
  );
  const last = [...alive].reverse().find((reply) => reply.source !== undefined);
  if (last?.source === undefined) return undefined;
  return { source: last.source, soft: last.soft === true };
}
