import { z } from 'zod';
import { DomainError } from '@business-ai/core';
import type {
  AgentDeclaration,
  AnyToolDefinition,
  JsonObject,
  WorkflowStateStore,
} from '@business-ai/core';
import { cardRequestSchema, pendingSupplierRequest } from '../agents/suppliers/card-request';
import { SUPPLIER_CARD_REQUEST_NAMESPACE } from '../agents/suppliers/deps';
import { takeCardReply } from '../supplier-discovery-intent';
import { TO_MODEL, type DirectPlan } from './direct-tool-call';

/**
 * План прямого ответа на карточки базы (patch-157, .22): после «заведи N», исполненного кодом,
 * сразу следующая реплика «да» / «нет» (с «все») записывает или отменяет показанные карточки
 * кодом - `confirmSupplierRequest` с requestId каждой ждущей карточки треда. Это тот же путь
 * инструментов, что у модели: владелец, тред, агент показа и право записи проверяет инструмент,
 * идемпотентность - платформа. Модель не участвует, поэтому выдуманного «завела» нет.
 * Ждут несколько карточек, а в ответе нет «все» - код переспрашивает, ничего не записывая.
 * Другие ответы («первую да», «сохрани, но телефон другой») - ход модели, как раньше.
 */

export const DIRECT_CONFIRM_TOOL = 'confirmSupplierRequest';

export const DIRECT_CONFIRM_FAIL_TEXT =
  'Не получилось записать решение по карточкам: ничего не изменено. Повторите, пожалуйста, ' +
  'ответ.';

/** Ждущий ответа показ карточки: токен, название и время показа. */
export interface OpenCard {
  token: string;
  name: string;
  requestedAt: string;
}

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
  return {
    token: request.token,
    name: request.fields?.name ?? 'без названия',
    requestedAt: request.requestedAt,
  };
}

/**
 * Все ждущие ответа показы карточек треда, по времени показа. 1952: модель показала 7 карточек
 * по одной (каждая - свой проход рантайма), а «ждущий показ» треда помнит только последний
 * проход: «да, все» не видело шесть из семи, и они остались висеть. Поэтому кроме ждущего показа
 * читаются все открытые запросы пространства (закрытые помечены `done` и не читаются).
 */
export async function openCardTokens(
  store: WorkflowStateStore,
  threadId: string,
): Promise<OpenCard[]> {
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

/** Переспрос: ждут несколько карточек, а в ответе не сказано, что про все. */
export function whichCardText(open: ReadonlyArray<{ name: string }>, yes: boolean): string {
  const names = open.map((item) => `«${item.name}»`).join(', ');
  const all = yes ? '«да, все»' : '«нет, все»';
  return (
    `Ждут ответа ${open.length} карточки: ${names}. Ничего не записано: ответьте ${all} или ` +
    'по каждой карточке отдельно.'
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
  if (done.length === parsed.length) return [...new Set(parsed.map((i) => i.message))].join('\n');
  const failed = parsed
    .map((item, index) => ({ ...item, name: names[index] ?? '' }))
    .filter((item) => !DONE_STATUSES.has(item.status));
  const reasons = [...new Set(failed.map((item) => item.message))];
  const head =
    done.length === 0
      ? `Ни одна из ${parsed.length} карточек не исполнена.`
      : `Исполнено ${done.length} из ${parsed.length}; не исполнены: ` +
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

/** План хода или undefined: это не короткий ответ на карточки, показанные кодом. */
export async function directConfirmPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<DirectPlan | undefined> {
  const reply = await takeCardReply(store, threadId, now);
  if (reply === undefined) return undefined;
  const open = await openCardTokens(store, threadId);
  if (open.length === 0) return undefined;
  const names = open.map((item) => item.name);
  const base = {
    tool: DIRECT_CONFIRM_TOOL,
    answer: (results: unknown) => confirmAnswer(results, names),
    failText: DIRECT_CONFIRM_FAIL_TEXT,
  };
  if (open.length > 1 && !reply.all) {
    return { ...base, reply: whichCardText(open, reply.decision === 'yes') };
  }
  const decision = reply.decision === 'yes' ? 'save' : 'cancel';
  const calls: JsonObject[] = open.map((item) => ({ requestId: item.token, decision }));
  return { ...base, calls, confirm: confirmReplyText(decision, open.length) };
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

/**
 * Путь через модель (1952): «да сохранять все» - модель звала `confirmSupplierRequest` без
 * requestId по разу на карточку, то есть с одними и теми же аргументами. Инструмент без id
 * видит только показы последнего прохода (здесь - одну карточку из семи), повтор с тем же ключом
 * возвращал сохранённый результат, а защита от повторов на третьем вызове останавливала ход
 * («действие уже выполнено»). Обёртка: без id при нескольких ждущих карточках всего треда -
 * ошибка (не результат, не кэшируется) с перечнем карточек, как у инструмента для одного
 * прохода. Остальные вызовы - без изменений.
 */
export function withThreadCardConfirm(
  declaration: AgentDeclaration,
  store: WorkflowStateStore,
): AgentDeclaration {
  const tools = declaration.tools.map((tool): AnyToolDefinition => {
    if (tool.name !== DIRECT_CONFIRM_TOOL) return tool;
    return {
      ...tool,
      execute: async (input, deps, context) => {
        const parsed = modelInputSchema.safeParse(input);
        if (parsed.success && parsed.data.requestId === undefined) {
          if (parsed.data.decision !== 'unclear') {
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
