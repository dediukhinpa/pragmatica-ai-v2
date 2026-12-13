import { z } from 'zod';
import type { WorkflowStateStore } from '@business-ai/core';
import { productStems } from '../shortlist-reshow';
import { declineLookup, takeLookupRequest, type LookupRequest } from '../shortlist-lookup-intent';
import { SHORTLIST_LOOKUP_TOOL } from '../shortlist-supplier-lookup';
import type { ListFillField } from '../supplier-list-fill';
import { TO_MODEL, type DirectPlan } from './direct-tool-call';

/**
 * План сведений по строкам показанного шорт-листа: «проверь поставщика», «найди по нему
 * телефон» - `lookupShortlistSupplier` вызывает код после «да» модели. Неясно, о ком речь, -
 * переспрос (тоже после «да»), без поиска.
 */

/** Что сведения означают словами: для подтверждения и переспроса. */
const FIELD_ASKED: Readonly<Record<ListFillField, string>> = {
  site: 'сайт',
  phone: 'телефон',
  email: 'почту',
  leadTime: 'срок',
  description: 'описание',
};

/** Правила подтверждения: что код понял из реплики. */
export function lookupConfirmText(request: LookupRequest, names: readonly string[]): string {
  const list = names.map((name, index) => `${index + 1}. ${name}`).join('; ');
  const { target } = request;
  const who =
    target === 'all'
      ? 'по всем строкам'
      : target === 'ask'
        ? 'по кому-то из списка (по кому именно - ещё не ясно)'
        : `по строкам ${target.join(', ')}`;
  const what = request.fields.map((field) => FIELD_ASKED[field]).join(', ');
  return (
    `Сотруднику показан шорт-лист поставщиков: ${list}. Код понял реплику так: найти или ` +
    `проверить ${what} ${who}. Ответь только JSON без пояснений: {"yes":true}, если сотрудник ` +
    'просит именно это сейчас (или отвечает, по какому поставщику искать); {"yes":false} - ' +
    'если он ищет новых поставщиков или товар, говорит о письме, заявке, заказе или файле, ' +
    'называет поставщика не из списка, спрашивает, отказывается или ты не уверен.'
  );
}

/** Переспрос «по кому?» с номерами списка. */
export function lookupAskText(names: readonly string[]): string {
  const list = names.map((name, index) => `${index + 1}. ${name}`).join('\n');
  return `По какому поставщику из шорт-листа? Назовите номер, название или «по всем»:\n${list}`;
}

export const DIRECT_LOOKUP_FAIL_TEXT =
  'Не получилось проверить сайты поставщиков: в базе ничего не изменено. Повторите, ' +
  'пожалуйста, запрос.';

const shownSchema = z.object({ status: z.literal('shown') });

/**
 * «Телефоны», «сайты» - ещё и товары: если слово реплики совпадает с товаром заявки, это может
 * быть просьба найти сам товар - ход модели.
 */
function namesProduct(request: LookupRequest, items: readonly string[]): boolean {
  const products = new Set(items.flatMap(productStems));
  return request.fields.some((field) =>
    productStems(FIELD_ASKED[field]).some((stem) => products.has(stem)),
  );
}

/** План хода или undefined: в реплике нет такой просьбы. */
export async function directLookupPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  itemNames: (requestId: string) => Promise<readonly string[] | null>,
): Promise<DirectPlan | undefined> {
  const found = await takeLookupRequest(store, threadId, now);
  if (found === null) return undefined;
  const { requestId, request, names } = found;
  if (namesProduct(request, (await itemNames(requestId)) ?? [])) return undefined;
  const base = {
    tool: SHORTLIST_LOOKUP_TOOL,
    confirm: lookupConfirmText(request, names),
    onDeclined: () => declineLookup(store, threadId),
    failText: DIRECT_LOOKUP_FAIL_TEXT,
  };
  if (request.target === 'ask') {
    return { ...base, reply: lookupAskText(names), answer: () => TO_MODEL };
  }
  return {
    ...base,
    arguments: {
      requestId,
      fields: request.fields,
      ...(request.target === 'all' ? {} : { numbers: request.target }),
    },
    // Показ заканчивает ход сам; отказ инструмента объясняет модель.
    answer: (result) =>
      shownSchema.safeParse(result).success ? 'Сведения показала выше.' : TO_MODEL,
  };
}
