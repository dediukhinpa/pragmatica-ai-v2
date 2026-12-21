import { z } from 'zod';
import { DomainError } from '@business-ai/core';
import type {
  AgentDeclaration,
  AnyToolDefinition,
  JsonObject,
  WorkflowStateStore,
} from '@business-ai/core';
import { cardRequestSchema, pendingSupplierRequest } from '../agents/suppliers/card-request';
import {
  SUPPLIER_CARD_REQUEST_NAMESPACE,
  SUPPLIER_CARD_REQUEST_TTL_MS,
} from '../agents/suppliers/deps';
import {
  DISCOVERY_INTENT_MAX_AGE_MS,
  normalizeIntentText,
  takeCardReply,
  takeEditChoice,
  type EditChoice,
} from '../supplier-discovery-intent';
import type { SupplierCardFields } from '../agents/suppliers/card-fields';
import type { SupplierCard } from '../kit/domain/supplier-card';
import { changesText, editChanges, sharedLabels, type EditChange } from '../card-edit-diff';
import { TO_MODEL, type DirectPlan } from './direct-tool-call';
import { bullets } from '../chat-layout';

/**
 * План прямого ответа на карточки базы (patch-157, .22; 1952). Ответ «да» / «нет» (с «все»)
 * записывает или отменяет кодом - `confirmSupplierRequest` с requestId каждой карточки, тем же
 * путём инструментов, что у модели: владелец, тред, агент показа и право записи проверяет
 * инструмент, идемпотентность - платформа. Модель только подтверждает намерение JSON-ответом.
 *
 * К каким карточкам относится ответ (1952, после независимого разбора 12925f8): только к
 * СВЕЖИМ - показанным после прошлой реплики сотрудника или заново перечисленным кодом прошлым
 * ходом. Давние карточки («да, все» через 20 часов - «всё, хорошо», а не ответ) ответ сам не
 * трогает: на «да, все» / «сохрани все» код ничего не пишет, а перечисляет ждущие карточки и
 * спрашивает; следующее сразу за этим «да, все» уже свежее. Сомнение - не писать и спросить.
 * Последним ждёт ответа не карточка (пачка из файла, заметка) - не перехватываем.
 */

export const DIRECT_CONFIRM_TOOL = 'confirmSupplierRequest';

export const DIRECT_CONFIRM_FAIL_TEXT =
  'Не получилось записать решение по карточкам: ничего не изменено. Повторите, пожалуйста, ' +
  'ответ.';

/** Пространство «карточки заново перечислены кодом» (ключ - тред). */
export const CARD_REASK_NAMESPACE = 'project:card-reask';

/** Ждущий ответа показ карточки: токен, название и время показа. */
export interface OpenCard {
  token: string;
  name: string;
  requestedAt: string;
  /** Правка существующей карточки: её id (у правки в показе нет названия). */
  targetId?: string;
  /** Что меняет правка и на какой версии карточки показана (только в памяти, не в журнал). */
  fields?: SupplierCardFields;
  baseUpdatedAt?: string;
}

/** Карточка базы по id для перечня правок (D28); null - не найдена или нет доступа. */
export type CardOf = (supplierId: string) => Promise<SupplierCard | null>;

/** Название карточки базы по id (для перечня правок); null - не найдена. */
export type CardNameOf = (supplierId: string) => Promise<string | null>;

/** Название правки без найденной карточки: id не показываем. */
const EDIT_FALLBACK_NAME = 'правка карточки из базы';

/** Записей пространства показов за одно чтение и предел чтений (живых показов немного). */
const OPEN_SCAN_PAGE = 200;
const OPEN_SCAN_PAGES_MAX = 25;

/** Открытый показ карточки треда или null (закрыт, другой вид, чужой тред, не разобран). */
function openCardOf(value: unknown, threadId: string): OpenCard | null {
  const parsed = cardRequestSchema.safeParse(value);
  if (!parsed.success) return null;
  const request = parsed.data;
  if (request.closedAt !== undefined || request.kind !== 'card') return null;
  if (request.threadId !== threadId) return null;
  const targetId = request.mode === 'edit' ? request.targetId : undefined;
  return {
    token: request.token,
    name: request.fields?.name ?? (targetId === undefined ? 'без названия' : EDIT_FALLBACK_NAME),
    requestedAt: request.requestedAt,
    ...(targetId === undefined ? {} : { targetId }),
    ...(targetId === undefined || request.fields === undefined ? {} : { fields: request.fields }),
    ...(request.baseUpdatedAt === undefined ? {} : { baseUpdatedAt: request.baseUpdatedAt }),
  };
}

/**
 * Ключ «тот же поставщик»: название без кавычек и регистра. Форма собственности остаётся частью
 * названия: ООО «Текстиль» и ИП Текстиль - разные поставщики.
 */
export function sameSupplierKey(name: string): string {
  return normalizeIntentText(name);
}

/** Все открытые показы карточек треда (без срока), по времени показа. */
async function allOpenCards(store: WorkflowStateStore, threadId: string): Promise<OpenCard[]> {
  const found = new Map<string, OpenCard>();
  const pending = await pendingSupplierRequest(store, threadId);
  for (const token of pending === null ? [] : (pending.tokens ?? [pending.token])) {
    const card = openCardOf(await store.get(SUPPLIER_CARD_REQUEST_NAMESPACE, token), threadId);
    if (card !== null) found.set(card.token, card);
  }
  let after: string | null = null;
  for (let page = 0; page < OPEN_SCAN_PAGES_MAX; page += 1) {
    const entries = await store.list(SUPPLIER_CARD_REQUEST_NAMESPACE, after, OPEN_SCAN_PAGE, {
      openOnly: true,
    });
    for (const entry of entries) {
      const card = openCardOf(entry.value, threadId);
      if (card !== null) found.set(card.token, card);
    }
    if (entries.length < OPEN_SCAN_PAGE) break;
    after = entries.at(-1)?.key ?? null;
  }
  return [...found.values()].sort(
    (a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.token.localeCompare(b.token),
  );
}

/**
 * Ждущие ответа карточки треда (1952): и показанные прошлыми проходами (модель показывает по
 * одной), не просроченные (срок запроса карточки), по одной на поставщика - последняя: повторный
 * показ того же поставщика заменяет прежний, иначе «да, все» записало бы и ошибочную.
 */
export async function openCardTokens(
  store: WorkflowStateStore,
  threadId: string,
  now: Date = new Date(),
  nameOf?: CardNameOf,
): Promise<OpenCard[]> {
  const live = (await allOpenCards(store, threadId)).filter(
    (card) => now.getTime() - Date.parse(card.requestedAt) <= SUPPLIER_CARD_REQUEST_TTL_MS,
  );
  // Новые карточки - по одной на поставщика (последняя). Правки (1952) не схлопываются: у правки
  // нет названия, а разные правки одной карточки - разные изменения, терять их молча нельзя.
  const latest = new Map<string, OpenCard>();
  for (const card of live) {
    if (card.targetId === undefined) latest.set(sameSupplierKey(card.name), card);
  }
  const kept = live.filter(
    (card) => card.targetId !== undefined || latest.get(sameSupplierKey(card.name)) === card,
  );
  if (nameOf === undefined) return kept;
  const named: OpenCard[] = [];
  for (const card of kept) {
    if (card.targetId === undefined || card.name !== EDIT_FALLBACK_NAME) named.push(card);
    else {
      const name = await nameOf(card.targetId).catch(() => null);
      named.push(name === null ? card : { ...card, name: `правка «${name}»` });
    }
  }
  return named;
}

/**
 * Несколько ждущих правок одной карточки: записывать их разом нельзя (вторая упрётся в
 * изменённую первой карточку, а «последняя» молча выбросила бы прежние). Переспрос по каждой.
 */
export function sameTargetEdits(cards: readonly OpenCard[]): OpenCard[] {
  const count = new Map<string, number>();
  for (const card of cards) {
    if (card.targetId !== undefined) count.set(card.targetId, (count.get(card.targetId) ?? 0) + 1);
  }
  return cards.filter((card) => card.targetId !== undefined && (count.get(card.targetId) ?? 0) > 1);
}

/** Ждущий выбор среди правок одной карточки (ключ - тред): токены в порядке номеров в вопросе. */
export const EDIT_CHOICE_NAMESPACE = 'project:card-edit-choice';
const editChoiceSchema = z.object({ tokens: z.array(z.string()), at: z.string() });

/** Правка с её изменениями и карточкой базы. */
interface DescribedEdit {
  card: OpenCard;
  name: string;
  changes: EditChange[];
  existing: SupplierCard | null;
}

async function describeEdit(card: OpenCard, cardOf: CardOf): Promise<DescribedEdit> {
  const existing =
    card.targetId === undefined ? null : await cardOf(card.targetId).catch(() => null);
  const changes =
    existing === null || card.fields === undefined ? [] : editChanges(existing, card.fields);
  return { card, name: existing?.name ?? card.name, changes, existing };
}

/** Правки меняют одно и то же поле, а состав изменений неизвестен - тоже общее. */
function overlap(items: readonly DescribedEdit[]): string[] {
  if (items.some((item) => item.changes.length === 0)) return ['прочие поля'];
  const shared = new Set<string>();
  for (const [index, left] of items.entries()) {
    for (const right of items.slice(index + 1)) {
      for (const label of sharedLabels(left.changes, right.changes)) shared.add(label);
    }
  }
  return [...shared];
}

/**
 * Вопрос «какую правку записать» (D28): по каждой - имя карточки, поле, было -> стало. Ничего не
 * записано и не отменено; невыбранная ждёт, пока сотрудник не скажет «отмени ...».
 */
export function editChoiceText(
  items: ReadonlyArray<{ name: string; changes: readonly EditChange[] }>,
  both: boolean,
): string {
  const lines = items.map(
    (item, index) => `${index + 1}. «${item.name}»: ${changesText(item.changes)}`,
  );
  const answers = both ? '«1», «вторую» или «обе»' : '«1» или «вторую»';
  const tail = both
    ? ''
    : ' Обе записать нельзя: они меняют одно и то же поле.';
  return (
    `По одной карточке ждут ${items.length} разные правки:\n${lines.join('\n')}\n\n` +
    `Ничего не записано и не отменено. Какую записать? Ответьте ${answers}.${tail} ` +
    'Невыбранная правка останется ждать, пока вы не скажете «отмени вторую».'
  );
}

/** Версия карточки изменилась после показа правки: записывать поверх нельзя. */
function staleEdit(item: DescribedEdit): boolean {
  const base = item.card.baseUpdatedAt;
  const now = item.existing?.updatedAt;
  return base !== undefined && now !== undefined && Date.parse(base) !== Date.parse(now);
}

/** Обновить версию показа ждущей правки после записи другой правки той же карточки. */
async function restamp(
  store: WorkflowStateStore,
  token: string,
  updatedAt: string,
): Promise<void> {
  const parsed = cardRequestSchema.safeParse(
    await store.get(SUPPLIER_CARD_REQUEST_NAMESPACE, token),
  );
  if (!parsed.success || parsed.data.closedAt !== undefined) return;
  await store.put(
    SUPPLIER_CARD_REQUEST_NAMESPACE,
    token,
    { ...parsed.data, baseUpdatedAt: updatedAt } as JsonObject,
  );
}

const ordinalName = (number: number): string => `правка ${number}`;

/**
 * Ответ сотрудника на вопрос выбора (D28): «1», «вторую», «обе», «отмени вторую». Одно и то же
 * поле в «обе» - переспрос; карточка изменилась после показа - ничего не пишем и говорим.
 */
async function editChoicePlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  tokens: readonly string[],
  choice: EditChoice,
  open: readonly OpenCard[],
  cardOf: CardOf,
): Promise<DirectPlan | undefined> {
  const live = tokens.flatMap((token) => open.find((card) => card.token === token) ?? []);
  if (live.length < 2) {
    await store.delete(EDIT_CHOICE_NAMESPACE, threadId);
    return undefined;
  }
  const items = await Promise.all(live.map((card) => describeEdit(card, cardOf)));
  const failText = DIRECT_CONFIRM_FAIL_TEXT;
  const say = (reply: string): DirectPlan => ({
    tool: DIRECT_CONFIRM_TOOL,
    reply,
    answer: () => TO_MODEL,
    failText,
  });
  const bad = choice.numbers.find((n) => n > items.length);
  if (bad !== undefined) {
    return say(
      `Правки с номером ${bad} нет. Ничего не записано и не отменено: выберите из списка.`,
    );
  }
  const picked = choice.all
    ? items
    : choice.numbers.flatMap((n) => items[n - 1] ?? []);
  const rest = items.filter((item) => !picked.includes(item));
  const keepWaiting = async (): Promise<void> => {
    if (rest.length < 2) {
      await store.delete(EDIT_CHOICE_NAMESPACE, threadId);
      // Одна оставшаяся правка - обычная ждущая: следующее «да» записывает её, «отмени все» - нет.
      if (rest[0] !== undefined) {
        await store.put(CARD_REASK_NAMESPACE, threadId, {
          tokens: [rest[0].card.token],
          at: now.toISOString(),
        });
      }
    } else {
      await store.put(EDIT_CHOICE_NAMESPACE, threadId, {
        tokens: rest.map((item) => item.card.token),
        at: now.toISOString(),
      });
    }
  };
  const restText = (): string => {
    if (rest.length === 0) return '';
    const names = rest.map((item) => ordinalName(items.indexOf(item) + 1)).join(', ');
    const how =
      rest.length === 1
        ? 'ответьте «да», чтобы записать, или «отмени все»'
        : 'выберите или «отмени ...»';
    return `\nОстаётся ждать: ${names}; ${how}.`;
  };
  if (choice.cancel) {
    await keepWaiting();
    return {
      tool: DIRECT_CONFIRM_TOOL,
      calls: picked.map((item) => ({ requestId: item.card.token, decision: 'cancel' })),
      answer: (results) => {
        const text = confirmAnswer(results, picked.map((item) => item.name), 'cancel');
        return text === TO_MODEL ? text : `${text}${restText()}`;
      },
      failText,
    };
  }
  if (picked.some(staleEdit)) {
    return say(
      'Карточку изменили после показа этих правок, поэтому ничего не записано. Повторите правку ' +
        'на актуальной карточке.',
    );
  }
  if (picked.length > 1) {
    const shared = overlap(picked);
    if (shared.length > 0) {
      return say(
        `Обе правки меняют одно и то же (${shared.join(', ')}), записать обе нельзя. Ничего не ` +
          'записано и не отменено: выберите одну.',
      );
    }
  }
  await keepWaiting();
  const seen: unknown[] = [];
  const names = picked.map((item) => item.name);
  const [first, ...later] = picked;
  if (first === undefined) return undefined;
  const refreshRest = async (): Promise<void> => {
    const updatedAt = (await cardOf(first.card.targetId ?? '').catch(() => null))?.updatedAt;
    if (updatedAt === undefined) return;
    for (const item of [...later, ...rest]) await restamp(store, item.card.token, updatedAt);
  };
  return {
    tool: DIRECT_CONFIRM_TOOL,
    arguments: { requestId: first.card.token, decision: 'save' },
    next: async (results) => {
      seen.splice(0, seen.length, ...results);
      const status = z.object({ status: z.string() }).safeParse(results.at(-1));
      if (!status.success || !DONE_STATUSES.has(status.data.status)) return undefined;
      // Карточку изменила наша же запись: следующие правки показаны на старой версии.
      await refreshRest();
      const next = later[results.length - 1];
      return next === undefined
        ? undefined
        : {
            tool: DIRECT_CONFIRM_TOOL,
            arguments: { requestId: next.card.token, decision: 'save' },
          };
    },
    answer: (result) => {
      const all = seen.length > 0 ? [...seen] : [result];
      const text = confirmAnswer(all, names.slice(0, all.length), 'save');
      return text === TO_MODEL ? text : `${text}${restText()}`;
    },
    failText,
  };
}

/** Переспрос: несколько правок одной карточки, ничего не записано и не отменено. */
export function sameTargetText(edits: ReadonlyArray<{ name: string }>): string {
  const names = edits.map((item, index) => `${index + 1}. ${item.name}`).join('\n');
  return (
    `По одной карточке ждут ${edits.length} разные правки:\n${names}\n\nНичего не записано и ` +
    'не отменено: ответьте по каждой правке отдельно.'
  );
}

/**
 * Повторный показ того же поставщика закрывает прежние открытые показы треда (1952): ответ по
 * ним больше ничего не запишет. Данные закрытого запроса стираются, как в терминальном статусе.
 */
export async function closeSupersededCards(
  store: WorkflowStateStore,
  threadId: string,
  freshTokens: readonly string[],
  now: Date,
): Promise<number> {
  const open = await allOpenCards(store, threadId);
  const fresh = open.filter((card) => freshTokens.includes(card.token));
  let closed = 0;
  for (const card of open) {
    // Правки не закрываются: другая правка той же карточки - другое изменение (1952).
    if (freshTokens.includes(card.token) || card.targetId !== undefined) continue;
    const key = sameSupplierKey(card.name);
    const newer = fresh.some(
      (item) =>
        item.targetId === undefined &&
        sameSupplierKey(item.name) === key &&
        item.requestedAt >= card.requestedAt,
    );
    if (!newer) continue;
    const raw = await store.get(SUPPLIER_CARD_REQUEST_NAMESPACE, card.token);
    const parsed = cardRequestSchema.safeParse(raw);
    if (!parsed.success) continue;
    const { fields: _fields, noteText: _note, ...rest } = parsed.data;
    const value = { ...rest, status: 'cancelled' as const, closedAt: now.toISOString() };
    await store.put(SUPPLIER_CARD_REQUEST_NAMESPACE, card.token, value as JsonObject, {
      done: true,
    });
    closed += 1;
  }
  return closed;
}

/** Последним ждёт ответа показ карточки (или ничего); пачка, заметка, «Запомнить?» - нет. */
export async function lastShowIsCard(
  store: WorkflowStateStore,
  threadId: string,
): Promise<boolean> {
  const pending = await pendingSupplierRequest(store, threadId);
  if (pending === null) return true;
  const parsed = cardRequestSchema.safeParse(
    await store.get(SUPPLIER_CARD_REQUEST_NAMESPACE, pending.token),
  );
  return parsed.success && parsed.data.kind === 'card';
}

const reaskSchema = z.object({ tokens: z.array(z.string()), at: z.string() });

/**
 * Свежие карточки: показаны не раньше прошлой реплики сотрудника или перечислены кодом прошлым
 * ходом, и не давнее срока реплики (`DISCOVERY_INTENT_MAX_AGE_MS`, тот же, что у признаков
 * реплики): вчерашний показ и ответ «ок» сегодня - не пара «вопрос - ответ».
 */
async function freshCards(
  store: WorkflowStateStore,
  threadId: string,
  open: readonly OpenCard[],
  prevAt: string | undefined,
  now: Date,
): Promise<{ cards: OpenCard[]; listed: boolean }> {
  if (prevAt === undefined) return { cards: [], listed: false };
  const recent = (at: string): boolean =>
    at >= prevAt && now.getTime() - Date.parse(at) <= DISCOVERY_INTENT_MAX_AGE_MS;
  const reask = reaskSchema.safeParse(await store.get(CARD_REASK_NAMESPACE, threadId));
  const listed = reask.success && recent(reask.data.at) ? reask.data.tokens : [];
  const cards = open.filter((card) => recent(card.requestedAt) || listed.includes(card.token));
  // Прошлым ходом код перечислил ждущие и спросил «записать их?»: короткий ответ - про все.
  return { cards, listed: listed.length > 0 && cards.every((c) => listed.includes(c.token)) };
}

/** Перечень давних ждущих карточек и вопрос (вместо записи по «да, все» без свежего показа). */
export function reaskText(open: ReadonlyArray<{ name: string }>): string {
  const names = open.map((item, index) => `${index + 1}. «${item.name}»`).join('\n');
  return (
    `Ждут ответа ${open.length} карточк${open.length === 1 ? 'а' : 'и'}, показанные раньше:\n` +
    `${names}\n\nПока ничего не записано и не отменено. Записать их в базу? Ответьте «да, все», ` +
    '«отмени все» или по каждой карточке.'
  );
}

/** Переспрос: ждут несколько карточек, а в ответе не сказано, что про все. */
export function whichCardText(open: ReadonlyArray<{ name: string }>, yes: boolean): string {
  const names = bullets(open.map((item) => `«${item.name}»`)).join('\n');
  const all = yes ? '«да, все»' : '«отмени все»';
  return (
    `Ждут ответа ${open.length} карточки:\n${names}\n\nНичего не записано: ответьте ${all} ` +
    'или по каждой карточке отдельно.'
  );
}

const resultSchema = z.object({ status: z.string().optional(), message: z.string() });

/** Статусы инструмента, при которых решение по карточке исполнено (записана или отменена). */
const DONE_STATUSES = new Set(['saved', 'cancelled', 'already_done']);

/**
 * Итог по каждой карточке (1952): при одной карточке - сообщение инструмента как было; при
 * нескольких - сколько исполнено и честный перечень неисполненных с причиной. Причины без
 * повторов: семь одинаковых отказов в праве - одна строка. Неразобранный результат - модель.
 */
export function confirmAnswer(
  results: unknown,
  names: readonly string[] = [],
  decision: 'save' | 'cancel' = 'save',
): string | typeof TO_MODEL {
  if (!Array.isArray(results)) return TO_MODEL;
  const parsed: Array<{ status: string; message: string }> = [];
  for (const item of results) {
    const one = resultSchema.safeParse(item);
    if (!one.success) return TO_MODEL;
    parsed.push({ status: one.data.status ?? '', message: one.data.message });
  }
  if (parsed.length <= 1 || names.length !== parsed.length) {
    return parsed.map((item) => item.message).join('\n');
  }
  const done = parsed.filter((item) => DONE_STATUSES.has(item.status));
  const verb = decision === 'save' ? 'Записано в базу' : 'Отменено';
  if (done.length === parsed.length) {
    const messages = new Set(parsed.map((item) => item.message));
    return [`${verb}: ${done.length} из ${parsed.length}.`, ...messages].join('\n');
  }
  const failed = parsed
    .map((item, index) => ({ ...item, name: names[index] ?? '' }))
    .filter((item) => !DONE_STATUSES.has(item.status));
  const reasons = [...new Set(failed.map((item) => item.message))];
  const head =
    done.length === 0
      ? `Ни одна из ${parsed.length} карточек не исполнена.`
      : `${verb}: ${done.length} из ${parsed.length}; не исполнены: ` +
        `${failed.map((item) => `«${item.name}»`).join(', ')}.`;
  return [head, ...reasons].join('\n');
}

/**
 * Подтверждение ответа (patch-170): решение разобрал код, модель отвечает, однозначно ли
 * реплика означает его для всех ждущих карточек. «Не все», «да, кроме второй» - нет.
 */
export function confirmReplyText(decision: 'save' | 'cancel', count: number): string {
  const meaning =
    decision === 'save' ? 'записать в базу все показанные карточки' : 'не записывать ни одной';
  return (
    `Сотруднику показали ${count} карточк${count === 1 ? 'у' : 'и'} поставщиков и спросили, ` +
    'записать ли их в базу. Ответь только JSON без пояснений: {"yes":true}, если его реплика ' +
    `однозначно означает «${meaning}»; {"yes":false} - если ответ про часть карточек, с ` +
    'условием или оговоркой, вопрос или ты не уверен.'
  );
}

/** План хода или undefined: это не ответ на ждущие карточки. */
export async function directConfirmPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  nameOf?: CardNameOf,
  cardOf?: CardOf,
): Promise<DirectPlan | undefined> {
  // D28: ответ на вопрос «какую из правок одной карточки записать» разбирается первым.
  const waiting = editChoiceSchema.safeParse(await store.get(EDIT_CHOICE_NAMESPACE, threadId));
  if (waiting.success && cardOf !== undefined) {
    const choice = await takeEditChoice(store, threadId, now);
    if (choice !== undefined) {
      const open = await openCardTokens(store, threadId, now, nameOf);
      const plan = await editChoicePlan(
        store, threadId, now, waiting.data.tokens, choice, open, cardOf,
      );
      if (plan !== undefined) return plan;
    }
  }
  const reply = await takeCardReply(store, threadId, now);
  if (reply === undefined) return undefined;
  if (!(await lastShowIsCard(store, threadId))) return undefined;
  const open = await openCardTokens(store, threadId, now, nameOf);
  if (open.length === 0) return undefined;
  const found = await freshCards(store, threadId, open, reply.prevAt, now);
  const fresh = found.cards;
  // После перечня короткое «да» - про все перечисленные; короткое «нет» - нет: отмена только по
  // явному «отмени все» (сомнение - не отменять).
  const all = reply.all || (found.listed && reply.decision === 'yes');
  const decision = reply.decision === 'yes' ? 'save' : 'cancel';
  // D28: несколько правок одной карточки (в том числе из разных ходов): молча писать последнюю
  // нельзя. По каждой - карточка, поле, было -> стало; ответ «1» / «вторую» / «обе».
  const siblings = cardOf === undefined ? [] : sameTargetEdits(open);
  const asked = all || siblings.some((card) => fresh.includes(card));
  if (cardOf !== undefined && siblings.length > 0 && asked) {
    const described = await Promise.all(siblings.map((card) => describeEdit(card, cardOf)));
    await store.put(EDIT_CHOICE_NAMESPACE, threadId, {
      tokens: siblings.map((card) => card.token),
      at: now.toISOString(),
    });
    return {
      tool: DIRECT_CONFIRM_TOOL,
      failText: DIRECT_CONFIRM_FAIL_TEXT,
      reply: editChoiceText(described, overlap(described).length === 0),
      answer: () => TO_MODEL,
    };
  }
  // «По всем», а кроме свежих ждут и другие (давние, переделанные): часть молча не пишем -
  // перечисляем все ждущие и спрашиваем. Нет свежих - то же, только по ответу «по всем».
  const others = open.some((card) => !fresh.includes(card));
  if (fresh.length === 0 || (all && others)) {
    if (!all) return undefined;
    await store.put(CARD_REASK_NAMESPACE, threadId, {
      tokens: open.map((item) => item.token),
      at: now.toISOString(),
    });
    return {
      tool: DIRECT_CONFIRM_TOOL,
      failText: DIRECT_CONFIRM_FAIL_TEXT,
      confirm: confirmReplyText(decision, open.length),
      onDeclined: () => store.delete(CARD_REASK_NAMESPACE, threadId),
      reply: reaskText(open),
      answer: () => TO_MODEL,
    };
  }
  const names = fresh.map((item) => item.name);
  const base = {
    tool: DIRECT_CONFIRM_TOOL,
    answer: (results: unknown) => confirmAnswer(results, names, decision),
    failText: DIRECT_CONFIRM_FAIL_TEXT,
  };
  if (fresh.length > 1 && !all) {
    return { ...base, reply: whichCardText(fresh, reply.decision === 'yes') };
  }
  const doubled = sameTargetEdits(fresh);
  if (doubled.length > 0) return { ...base, reply: sameTargetText(doubled) };
  const calls: JsonObject[] = fresh.map((item) => ({ requestId: item.token, decision }));
  return { ...base, calls, confirm: confirmReplyText(decision, fresh.length) };
}

const modelInputSchema = z.object({ requestId: z.string().optional(), decision: z.string() });

/** Ошибка для модели: ответ без id при нескольких ждущих карточках треда. */
export function severalOpenText(open: readonly OpenCard[]): string {
  const list = open.map((item) => `${item.token} - ${item.name}`).join('; ');
  return (
    `Ждут ответа ${open.length} карточек, ничего не записано. Вызови инструмент отдельно для ` +
    `каждой, о которой ответил сотрудник, с её requestId: ${list}. Внутренние id сотруднику ` +
    'не показывай.'
  );
}

/** Инструменты показа карточек: после показа прежние показы того же поставщика закрываются. */
const SHOW_TOOLS = new Set(['prepareSupplierCard', 'prepareDiscoveredSupplierCards']);
const shownOutputSchema = z.object({
  requestId: z.string().optional(),
  results: z.array(z.object({ requestId: z.string().optional() })).optional(),
});

/** Токены показов из результата инструмента показа. */
function shownTokens(output: unknown): string[] {
  const parsed = shownOutputSchema.safeParse(output);
  if (!parsed.success) return [];
  const one = parsed.data.requestId === undefined ? [] : [parsed.data.requestId];
  const many = (parsed.data.results ?? []).flatMap((item) =>
    item.requestId === undefined ? [] : [item.requestId],
  );
  return [...one, ...many];
}

/**
 * Путь через модель (1952): «да сохранять все» - модель звала `confirmSupplierRequest` без
 * requestId по разу на карточку, то есть с одними и теми же аргументами. Инструмент без id
 * видит только показы последнего прохода (здесь - одну карточку из семи), повтор с тем же ключом
 * возвращал сохранённый результат, а защита от повторов на третьем вызове останавливала ход
 * («действие уже выполнено»). Обёртка: без id при нескольких ждущих карточках треда - ошибка
 * (не результат, не кэшируется) с перечнем карточек. Последним ждёт пачка или заметка - вызов
 * идёт в инструмент как был. Показ карточки закрывает прежние показы того же поставщика.
 */
export function withThreadCardConfirm(
  declaration: AgentDeclaration,
  store: WorkflowStateStore,
): AgentDeclaration {
  const tools = declaration.tools.map((tool): AnyToolDefinition => {
    if (SHOW_TOOLS.has(tool.name)) {
      return {
        ...tool,
        execute: async (input, deps, context) => {
          const output = await tool.execute(input, deps, context);
          const tokens = shownTokens(output);
          if (tokens.length > 0) {
            // Закрытие прежних вторично: сбой не отменяет показ.
            await closeSupersededCards(store, context.threadId, tokens, new Date()).catch(
              () => 0,
            );
          }
          return output;
        },
      };
    }
    if (tool.name !== DIRECT_CONFIRM_TOOL) return tool;
    return {
      ...tool,
      execute: async (input, deps, context) => {
        const parsed = modelInputSchema.safeParse(input);
        const noId = parsed.success && parsed.data.requestId === undefined;
        if (noId && parsed.data.decision !== 'unclear') {
          if (await lastShowIsCard(store, context.threadId)) {
            const open = await openCardTokens(store, context.threadId);
            if (open.length > 1) throw new DomainError('invalid_input', severalOpenText(open));
          }
        }
        return tool.execute(input, deps, context);
      },
    };
  });
  return { ...declaration, tools };
}
