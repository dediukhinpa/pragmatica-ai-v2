import { z } from 'zod';
import type { WorkflowStateStore } from '@business-ai/core';
import {
  declineShortlistBase,
  lastBaseSearch,
  pendingShortlistBase,
  sameProductWords,
} from '../shortlist-base';
import { TO_MODEL, type DirectCall, type DirectPlan } from './direct-tool-call';

/**
 * План «вышли шорт-лист» после списка карточек из базы (patch-171). Условия: строгое повеление
 * со словом «шорт-лист», свежий поиск карточек по базе ПОЗЖЕ последней смены активной заявки
 * треда и уверенное «да» модели. Тогда код:
 * 1. заводит новую заявку на товар поиска без тиража (`saveIntakeRequest`, source=text): она
 *    становится активной, прежняя заявка остаётся в базе;
 * 2. пишет сотруднику, что активная заявка сменилась (порт `notice`);
 * 3. по умолчанию - поиск по базе и шорт-лист только из базы (`buildShortlist` source=base)
 *    и показ (`askManagerToChoose`); если интернет просят явно («и из интернета») - дальше
 *    обычный ход модели по новой заявке.
 */

/** Инструменты цепочки (имена платформы агента заказов). */
export const SHORTLIST_BASE_INTAKE_TOOL = 'saveIntakeRequest';
export const SHORTLIST_BASE_SEARCH_TOOL = 'searchKnowledgeSuppliers';
export const SHORTLIST_BASE_BUILD_TOOL = 'buildShortlist';
export const SHORTLIST_BASE_SHOW_TOOL = 'askManagerToChoose';

/** Что плану нужно о треде (порты агента заказов). */
export interface ShortlistBaseSource {
  /** Когда в треде последний раз сменилась активная заявка; null - заявки нет. */
  activeRequestAt(threadId: string): Promise<Date | null>;
  /** Названия позиций активной заявки треда или null. */
  activeItemNames(threadId: string): Promise<readonly string[] | null>;
  /** Сообщение сотруднику в тред (ключ - от повтора). */
  notice(threadId: string, text: string, key: string): Promise<void>;
}

/** Правила подтверждения: товар поиска подставляет код. */
export function shortlistBaseConfirmText(words: string): string {
  return (
    `Сотрудник только что искал в базе поставщиков товара «${words}». Ответь только JSON ` +
    'без пояснений: {"yes":true}, если в реплике он просит собрать или прислать шорт-лист ' +
    'поставщиков по этому товару; {"yes":false} - если он просит шорт-лист по другой или ' +
    'старой заявке, называет другой товар, отказывается, спрашивает о чём-то или ты не уверен.'
  );
}

/** Сообщение о смене активной заявки (в). */
export function activeChangedText(title: string, duplicate: boolean): string {
  return duplicate
    ? `Активной снова стала заявка «${title}» (по товару из базы). Прежняя заявка сохранена.`
    : `Завела новую заявку «${title}» по товару из базы, без тиража - теперь она активная. ` +
        'Прежняя заявка сохранена.';
}

export const DIRECT_SHORTLIST_BASE_FAIL_TEXT =
  'Не получилось собрать шорт-лист по товару из базы. Повторите, пожалуйста, запрос.';

const intakeSchema = z.object({
  requestId: z.string().min(1),
  title: z.string().min(1),
  duplicate: z.boolean(),
});
const searchedSchema = z.object({ status: z.literal('ok') });
const builtSchema = z.object({ requestId: z.string().min(1), version: z.string().min(1) });

const updatedAtSchema = z.object({ updatedAt: z.string().min(1) });

/** Время записи активной заявки треда (`updatedAt` записи); не разобрать - null. */
export function updatedAtOf(record: unknown): Date | null {
  const parsed = updatedAtSchema.safeParse(record);
  if (!parsed.success) return null;
  const at = new Date(parsed.data.updatedAt);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * Тот же товар, что у активной заявки: новую не заводим (шорт-лист - по ней). Сравнение по
 * основам слов («пледы» и «Плед», «мёд» и «Мед»); сомнение в пользу «тот же» - тогда ход модели.
 */
function sameProduct(words: string, names: readonly string[] | null): boolean {
  return (names ?? []).some((name) => sameProductWords(words, name));
}

/** План хода или undefined: не та просьба, нет свежего поиска или он старше заявки. */
export async function directShortlistBasePlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  source: ShortlistBaseSource,
): Promise<DirectPlan | undefined> {
  const intent = await pendingShortlistBase(store, threadId, now);
  if (intent === null) return undefined;
  const search = await lastBaseSearch(store, threadId, now);
  // Список должен быть показан ДО реплики: поиск в этом же ходе к реплике не относится.
  if (search === null || search.at.getTime() >= intent.at.getTime()) return undefined;
  const activeAt = await source.activeRequestAt(threadId);
  if (activeAt !== null && activeAt.getTime() >= search.at.getTime()) return undefined;
  if (sameProduct(search.words, await source.activeItemNames(threadId))) return undefined;
  const intake = {
    source: 'text',
    items: [{ name: search.words, searchQueries: [search.words] }],
    title: search.words,
  };
  const next = async (results: readonly unknown[]): Promise<DirectCall | undefined> => {
    // Результат не тот (отказ инструмента, источник недоступен) - дальше объясняет модель.
    const parsed = intakeSchema.safeParse(results[0]);
    if (!parsed.success) return undefined;
    const saved = parsed.data;
    const { requestId } = saved;
    if (results.length === 1) {
      // Сбой отправки пометки не отменяет шорт-лист: заявка уже заведена.
      await source
        .notice(
          threadId,
          activeChangedText(saved.title, saved.duplicate),
          `shortlist-base:${requestId}:${now.toISOString()}`,
        )
        .catch(() => undefined);
      if (!intent.fromBase) return undefined;
      return { tool: SHORTLIST_BASE_SEARCH_TOOL, arguments: { requestId } };
    }
    if (results.length === 2) {
      if (!searchedSchema.safeParse(results[1]).success) return undefined;
      return { tool: SHORTLIST_BASE_BUILD_TOOL, arguments: { requestId, source: 'base' } };
    }
    if (results.length === 3) {
      const built = builtSchema.safeParse(results[2]);
      if (!built.success) return undefined;
      return {
        tool: SHORTLIST_BASE_SHOW_TOOL,
        arguments: { requestId, version: built.data.version },
      };
    }
    return undefined;
  };
  return {
    tool: SHORTLIST_BASE_INTAKE_TOOL,
    arguments: intake,
    confirm: shortlistBaseConfirmText(search.words),
    onDeclined: () => declineShortlistBase(store, threadId),
    next,
    // С интернетом дальше обычный ход модели по новой заявке; показ шорт-листа заканчивает
    // ход сам; отказ инструмента в цепочке объясняет модель.
    answer: () => TO_MODEL,
    failText: DIRECT_SHORTLIST_BASE_FAIL_TEXT,
  };
}
