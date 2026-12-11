import type { HistoryMessage } from '@business-ai/core';
import {
  sealConfirmation,
  sealProposal,
  sealReplyKey,
  type SealRequestDecision,
} from './seal-request-intent';
import type { TurnCaptionSource } from './turn-captions';

/**
 * Ответы сотрудника на вопрос агента про «М.П.» поставщика. Агент при неясной просьбе
 * спрашивает «Убрать «М.П.» у поставщика?», сотрудник отвечает «да» / «убирай» - в его реплике
 * отметки нет, и без вопроса агента её не понять (раньше такой ответ отклонялся, агент
 * спрашивал снова - замкнутый круг). Реплики агента в текст сотрудника не пишутся, поэтому пара
 * «вопрос агента - следующая реплика сотрудника» берётся из истории треда: соседние реплики
 * хранит платформа, порядок - по построению, не по совпадению текста.
 */

/** Слова поиска: вопрос агента об отметке поставщика. */
export const SEAL_HISTORY_QUERY = 'М.П. печать поставщика';
/** Окно поиска, часов: ответ на вопрос агента - в пределах суток, как у подписей к файлам. */
const SEARCH_WINDOW_HOURS = 24;
const MS_PER_HOUR = 3_600_000;
/** Сколько реплик берём (предел порта поиска - 20). */
const SEARCH_LIMIT = 20;

interface Pair {
  question: HistoryMessage;
  reply: HistoryMessage;
}

/**
 * Ответы сотрудника на вопросы агента об М.П.: ключ - `sealReplyKey(ответ)`, значение -
 * решение по ответу. Нет истории или сбой поиска - пусто (засчитываются только прямые просьбы).
 * Одинаковый ответ на разные вопросы - решает более поздняя пара.
 */
export async function readSealConfirmations(
  source: TurnCaptionSource | undefined,
  threadId: string | undefined,
): Promise<Map<string, SealRequestDecision>> {
  const confirmations = new Map<string, SealRequestDecision>();
  if (source === undefined || threadId === undefined || threadId === '') return confirmations;
  const now = source.clock.now();
  let hits;
  try {
    hits = await source.history.search({
      threadId,
      query: SEAL_HISTORY_QUERY,
      since: new Date(now.getTime() - SEARCH_WINDOW_HOURS * MS_PER_HOUR),
      limit: SEARCH_LIMIT,
    });
  } catch {
    return confirmations;
  }
  const pairs: Pair[] = [];
  for (const hit of hits) {
    const next = hit.after[0];
    const previous = hit.before[hit.before.length - 1];
    if (hit.message.role === 'agent' && next?.role === 'user') {
      pairs.push({ question: hit.message, reply: next });
    }
    if (hit.message.role === 'user' && previous?.role === 'agent') {
      pairs.push({ question: previous, reply: hit.message });
    }
  }
  pairs.sort((a, b) => a.reply.at.getTime() - b.reply.at.getTime());
  for (const { question, reply } of pairs) {
    const decision = sealConfirmation(reply.text, sealProposal(question.text));
    const key = sealReplyKey(reply.text);
    if (decision === undefined) confirmations.delete(key);
    else confirmations.set(key, decision);
  }
  return confirmations;
}
