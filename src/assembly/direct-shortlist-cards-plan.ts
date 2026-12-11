import { z } from 'zod';
import type { JsonObject, WorkflowStateStore } from '@business-ai/core';
import { ACTIVE_REQUEST_NAMESPACE } from '../agents/order-calc/active-request';
import { CHOICE_ASK_NAMESPACE, EXTERNAL_SUPPLIER_PREFIX } from '../agents/order-calc/deps';
import { SUPPLIER_CARD_REQUEST_TTL_MS } from '../agents/suppliers/deps';
import { loadProposal } from '../agents/order-calc/state';
import type { ShortlistEntry, ShortlistProposal } from '../kit/domain/shortlist';
import { TO_MODEL, type DirectPlan } from './direct-tool-call';

/**
 * «Заведи / добавь в базу N» по номерам показанного шорт-листа заявки (1952, бой .32).
 *
 * Бой 11.12 06:20: после шорт-листа на «добавь в базу компании с 1-7» план «заведи N» молчал
 * (живого списка кандидатов для базы в треде нет), модель решила, что это заявка, и пересобрала
 * шорт-лист. Номера по-прежнему разбирает код (`parseCardCommand`), намерение подтверждает модель
 * структурированным ответом (иначе ход у неё), а показ карточек идёт тем же инструментом, что у
 * модели (`prepareSupplierCard`): запись в базу - только ответом сотрудника на показ, права
 * проверяет `confirmSupplierRequest`, как раньше. Поставщики шорт-листа из базы уже в ней: их
 * код не показывает, а называет.
 */

export const SHORTLIST_CARDS_TOOL = 'prepareSupplierCard';

export const SHORTLIST_CARDS_FAIL_TEXT =
  'Не получилось подготовить карточки по шорт-листу: в базе ничего не изменено. Повторите, ' +
  'пожалуйста, номера.';

/** Переспрос, если не ясно, к какому из двух списков относятся номера. */
export const WHICH_LIST_TEXT =
  'В чате два нумерованных списка: кандидаты для базы и шорт-лист заявки. Уточните, из ' +
  'какого списка завести номера, - ничего не записано.';

/** Показанный нумерованный список треда для «заведи N». */
export type ShownList =
  | { kind: 'shortlist'; proposal: ShortlistProposal; at: number }
  | { kind: 'discovery'; at: number }
  | { kind: 'ambiguous' };

const activeSchema = z.object({ requestId: z.string().min(1) });
const askSchema = z.object({ requestId: z.string().min(1), askedAt: z.string() });
const askBookSchema = z.union([z.object({ asks: z.array(askSchema) }), askSchema]);

/** Заявки треда, по которым мог быть показан шорт-лист: активная и последний вопрос выбора. */
async function threadRequestIds(store: WorkflowStateStore, threadId: string): Promise<string[]> {
  const ids: string[] = [];
  const active = activeSchema.safeParse(await store.get(ACTIVE_REQUEST_NAMESPACE, threadId));
  if (active.success) ids.push(active.data.requestId);
  const book = askBookSchema.safeParse(await store.get(CHOICE_ASK_NAMESPACE, threadId));
  if (book.success) {
    const asks = 'asks' in book.data ? book.data.asks : [book.data];
    for (const ask of asks) if (!ids.includes(ask.requestId)) ids.push(ask.requestId);
  }
  return ids;
}

/** Последний собранный шорт-лист треда (по времени сборки) или null. */
export async function latestShortlist(
  store: WorkflowStateStore,
  threadId: string,
  now?: Date,
): Promise<{ proposal: ShortlistProposal; at: number } | null> {
  let best: { proposal: ShortlistProposal; at: number } | null = null;
  for (const requestId of await threadRequestIds(store, threadId)) {
    const proposal = await loadProposal({ state: store }, requestId);
    if (proposal === null || proposal.entries.length === 0) continue;
    const at = Date.parse(proposal.createdAt);
    if (Number.isNaN(at)) continue;
    // Давний шорт-лист - не «показанный список»: срок тот же, что у показа карточки.
    if (now !== undefined && now.getTime() - at > SUPPLIER_CARD_REQUEST_TTL_MS) continue;
    if (best === null || at > best.at) best = { proposal, at };
  }
  return best;
}

/**
 * Какой список показан последним: шорт-лист заявки или кандидаты для базы (`discoveryAt` -
 * время списка базы, null - его нет). Одинаковое время - не угадываем, переспрос.
 */
export async function lastShownList(
  store: WorkflowStateStore,
  threadId: string,
  discoveryAt: number | null,
  now?: Date,
): Promise<ShownList | null> {
  const shortlist = await latestShortlist(store, threadId, now);
  if (shortlist === null) {
    return discoveryAt === null ? null : { kind: 'discovery', at: discoveryAt };
  }
  if (discoveryAt === null || shortlist.at > discoveryAt) {
    return { kind: 'shortlist', ...shortlist };
  }
  if (discoveryAt > shortlist.at) return { kind: 'discovery', at: discoveryAt };
  return { kind: 'ambiguous' };
}

/** Строка шорт-листа - поставщик из интернета, а не карточка базы. */
export function isExternal(entry: Pick<ShortlistEntry, 'supplierId'>): boolean {
  return entry.supplierId.startsWith(EXTERNAL_SUPPLIER_PREFIX);
}

/** Вход `prepareSupplierCard` по строке шорт-листа: только то, что в строке есть. */
export function shortlistCardInput(entry: ShortlistEntry, proposal: ShortlistProposal): JsonObject {
  const contacts = entry.email === undefined ? [] : [{ email: entry.email, isPrimary: true }];
  const date = proposal.createdAt.slice(0, 'YYYY-MM-DD'.length);
  const details = [
    entry.website === undefined ? '' : `сайт ${entry.website}`,
    entry.contacts === undefined ? '' : `контакты: ${entry.contacts}`,
  ].filter((part) => part !== '');
  return {
    name: entry.name,
    ...(entry.website === undefined ? {} : { website: entry.website }),
    ...(contacts.length === 0 ? {} : { contacts }),
    ...(entry.city === undefined ? {} : { productionCity: entry.city }),
    note:
      `Найден при подборе поставщиков по заявке (${date})` +
      `${details.length === 0 ? '' : `: ${details.join('; ')}`}. Проверьте перед работой.`,
    source: 'chat',
  };
}

/** Подтверждение команды моделью: номера разобрал код, список - шорт-лист заявки. */
export function shortlistConfirmText(numbers: readonly number[]): string {
  return (
    'Сотруднику показан нумерованный шорт-лист поставщиков по заявке. Ответь только JSON без ' +
    'пояснений: {"yes":true}, если реплика - просьба сейчас завести (добавить, внести) в базу ' +
    `поставщиков компании из этого списка с номерами ${numbers.join(', ')}; {"yes":false} - ` +
    'если числа означают другое (количество, тираж, цену, выбор поставщиков для запроса ' +
    'цены), если это вопрос, отказ или ты не уверен.'
  );
}

const shownSchema = z.object({ status: z.string() });

/** Названия списком: «А», «Б». */
const namesOf = (entries: ReadonlyArray<{ name: string }>): string =>
  entries.map((entry) => `«${entry.name}»`).join(', ');

/** Итог показа: что показано, что уже в базе, что не показано - без внутренних id. */
export function shortlistCardsAnswer(
  results: unknown,
  shown: readonly ShortlistEntry[],
  inBase: readonly ShortlistEntry[],
): string | typeof TO_MODEL {
  if (!Array.isArray(results) || results.length !== shown.length) return TO_MODEL;
  const ok: ShortlistEntry[] = [];
  const failed: ShortlistEntry[] = [];
  results.forEach((result, index) => {
    const entry = shown[index];
    if (entry === undefined) return;
    const parsed = shownSchema.safeParse(result);
    (parsed.success && parsed.data.status === 'shown' ? ok : failed).push(entry);
  });
  const lines: string[] = [];
  if (ok.length > 0) {
    lines.push(
      `Карточки ${namesOf(ok)} показаны выше, в базе пока ничего не записано: ответьте ` +
        '«да, все» или по каждой карточке.',
    );
  }
  if (failed.length > 0) lines.push(`Не получилось подготовить карточки: ${namesOf(failed)}.`);
  if (inBase.length > 0) lines.push(`Уже в базе поставщиков: ${namesOf(inBase)}.`);
  return lines.join('\n');
}

/** Номера, которых нет в шорт-листе: переспрос без действия. */
export function missingNumbersText(missing: readonly number[], size: number): string {
  return (
    `Номеров ${missing.join(', ')} нет в шорт-листе: в нём ${size} строк. Назовите номера ` +
    'из списка - ничего не записано.'
  );
}

/** План «заведи N» по шорт-листу; `wanted` - номера команды или все строки. */
export function shortlistCardsPlan(
  proposal: ShortlistProposal,
  command: readonly number[] | 'all',
): DirectPlan {
  const size = proposal.entries.length;
  const wanted =
    command === 'all' ? proposal.entries.map((_, index) => index + 1) : [...new Set(command)];
  const base = { tool: SHORTLIST_CARDS_TOOL, failText: SHORTLIST_CARDS_FAIL_TEXT };
  const confirm = shortlistConfirmText(wanted);
  const missing = wanted.filter((number) => number < 1 || number > size);
  if (missing.length > 0) {
    return { ...base, confirm, reply: missingNumbersText(missing, size), answer: () => TO_MODEL };
  }
  const entries = wanted
    .map((number) => proposal.entries[number - 1])
    .filter((entry): entry is ShortlistEntry => entry !== undefined);
  const shown = entries.filter(isExternal);
  const inBase = entries.filter((entry) => !isExternal(entry));
  if (shown.length === 0) {
    const reply = `Уже в базе поставщиков: ${namesOf(inBase)}. Заводить их заново не нужно.`;
    return { ...base, confirm, reply, answer: () => TO_MODEL };
  }
  return {
    ...base,
    calls: shown.map((entry) => shortlistCardInput(entry, proposal)),
    confirm,
    answer: (results) => shortlistCardsAnswer(results, shown, inBase),
  };
}
