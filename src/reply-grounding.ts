import { z } from 'zod';
import { readState, stableHash, writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import { wordFormStem } from './kit/domain/product-related';

/**
 * Атрибуты заявки - только из слов реплик сотрудника (срочная 66: в заявку «вязаные изделия»
 * попали «с логотипом, под заказ», которых в реплике нет, и подбор ушёл в контрактную
 * продукцию). Хук входящих пишет хэши основ слов последних реплик (текст не хранится); приём
 * заявки убирает из требований, текста менеджера и названия позиции обороты, ни одно
 * значимое слово которых не звучало в этих репликах. Подтверждение («да», «ок») не фильтруется:
 * признак назвал вопрос бота, а не реплика.
 */

/** Пространство состояния: хэши основ слов последних реплик; ключ - тред чата. */
export const REPLY_WORDS_NAMESPACE = 'order-calc:reply-words';
const MINUTE_MS = 60_000;
/** Сколько действует запись реплики: самый долгий ход с ожиданием очередей. */
export const REPLY_WORDS_MAX_AGE_MS = 45 * MINUTE_MS;
/** Сколько последних реплик учитывается (признак мог прозвучать в соседней реплике). */
const REPLIES_KEPT = 3;
/** Короче - служебное слово, значимым не считается. */
const MIN_WORD_LENGTH = 4;
/** Сравнение по началу основы: «логотип» и «логотипом» - одно слово. */
const PREFIX_LENGTH = 5;
/** Реплика-подтверждение: не больше стольких слов, начинается с согласия. */
const CONFIRM_MAX_WORDS = 3;
const CONFIRM_START = /^(?:да|ок|окей|хорошо|верно|подтверждаю|согласен|согласна|давай)/u;
/** Обороты названия: «с логотипом», «под заказ», «для детей» отделяются от товара. */
const NAME_TAIL = /\s(?:с|со|под|для|без)\s/u;

const recordSchema = z.object({
  replies: z.array(z.object({ at: z.string().min(1), hashes: z.array(z.string()) })),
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

/** Записать слова реплики (зовёт хук входящих); короткое подтверждение не записывается. */
export async function noteReplyWords(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
): Promise<void> {
  if (threadId === '' || text.trim() === '') return;
  const words = wordsOf(text);
  const confirm = words.length <= CONFIRM_MAX_WORDS && CONFIRM_START.test(words[0] ?? '');
  const known = await readState(store, REPLY_WORDS_NAMESPACE, threadId, recordSchema);
  const alive = (known?.replies ?? []).filter(
    (reply) => now.getTime() - Date.parse(reply.at) <= REPLY_WORDS_MAX_AGE_MS,
  );
  const replies = confirm ? [...alive, { at: now.toISOString(), hashes: ['*confirm*'] }] : [
    ...alive,
    { at: now.toISOString(), hashes: prefixHashes(text) },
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
  if (last === undefined || last.hashes.includes('*confirm*')) return null;
  const heard = new Set(alive.flatMap((reply) => reply.hashes));
  return {
    grounded: (fragment) => {
      const own = prefixHashes(fragment);
      return own.length === 0 || own.some((hash) => heard.has(hash));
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
