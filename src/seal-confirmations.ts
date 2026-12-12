import type { HistoryMessage } from '@business-ai/core';
import {
  sealConfirmation,
  sealProposal,
  sealReplyKey,
  type SealConfirmation,
} from './seal-request-intent';
import { employeeLineOf, type TurnCaptionSource } from './turn-captions';

/**
 * Ответы сотрудника на вопрос агента про «М.П.» поставщика. Агент при неясной просьбе
 * спрашивает «Убрать «М.П.» у поставщика?», сотрудник отвечает «да» / «убирай» - в его реплике
 * отметки нет, и без вопроса агента её не понять (раньше такой ответ отклонялся, агент
 * спрашивал снова - замкнутый круг). Реплики агента в текст сотрудника не пишутся, поэтому пара
 * «вопрос агента - следующая реплика сотрудника» берётся из истории треда: соседние реплики
 * хранит платформа, порядок - по построению, не по совпадению текста. Ответ привязан к реплике
 * сотрудника перед вопросом: «да» на другой вопрос с тем же текстом ответом об М.П. не станет.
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
  /** Реплика сотрудника перед вопросом (соседняя в истории), если поиск её отдал. */
  previous: HistoryMessage | undefined;
}

/** Одна пара на ответ: у находки вопроса есть реплика перед ним, у находки ответа - нет. */
function addPair(pairs: Map<number, Pair>, pair: Pair): void {
  const known = pairs.get(pair.reply.at.getTime());
  if (known === undefined || (known.previous === undefined && pair.previous !== undefined)) {
    pairs.set(pair.reply.at.getTime(), pair);
  }
}

/**
 * Ответы сотрудника на вопросы агента об М.П., от старых к новым, с привязкой к реплике
 * сотрудника перед вопросом. Нет истории или сбой поиска - пусто (засчитываются только прямые
 * просьбы). Ответ без такой реплики засчитывается, только если он последняя реплика
 * сотрудника из найденных: иначе его место среди реплик не установить.
 */
export async function readSealConfirmations(
  source: TurnCaptionSource | undefined,
  threadId: string | undefined,
): Promise<SealConfirmation[]> {
  const confirmations: SealConfirmation[] = [];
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
  const pairs = new Map<number, Pair>();
  let latestUser = Number.NEGATIVE_INFINITY;
  for (const hit of hits) {
    const next = hit.after[0];
    const previous = hit.before[hit.before.length - 1];
    for (const message of [...hit.before, hit.message, ...hit.after]) {
      if (message.role === 'user') latestUser = Math.max(latestUser, message.at.getTime());
    }
    if (hit.message.role === 'agent' && next?.role === 'user') {
      const before = previous?.role === 'user' ? previous : undefined;
      addPair(pairs, { question: hit.message, reply: next, previous: before });
    }
    if (hit.message.role === 'user' && previous?.role === 'agent') {
      addPair(pairs, { question: previous, reply: hit.message, previous: undefined });
    }
  }
  const ordered = [...pairs.values()].sort((a, b) => a.reply.at.getTime() - b.reply.at.getTime());
  for (const { question, reply, previous } of ordered) {
    // Реплики сравниваются со строками текста сотрудника: у хода с файлом это подпись, а не
    // запрос хода со служебными строками; файл без подписи строки не даёт.
    const replyLine = employeeLineOf(reply.text);
    if (replyLine === undefined) continue;
    const replyKey = sealReplyKey(replyLine);
    // Повтор того же текста подряд хранится одной строкой (appendEmployeeText): «да» после
    // «да» к соседней реплике не привязать - как и ответ без реплики перед вопросом (или
    // когда перед вопросом был файл без подписи).
    const previousLine = previous === undefined ? undefined : employeeLineOf(previous.text);
    const previousKey = previousLine === undefined ? undefined : sealReplyKey(previousLine);
    const anchor = previousKey === replyKey ? undefined : previousKey;
    // Без привязки место ответа - только «последняя реплика сотрудника»: если после него
    // сотрудник ещё писал, такой ответ не засчитывается.
    if (anchor === undefined && reply.at.getTime() < latestUser) continue;
    // Ответ, который ничего не решает («да, но сначала цену»), решает сам своим текстом.
    const decision = sealConfirmation(replyLine, sealProposal(question.text));
    if (decision === 'remove' || decision === 'keep') {
      confirmations.push({ reply: replyKey, previous: anchor, decision });
    }
  }
  return confirmations;
}
