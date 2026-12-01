/**
 * Постраничное и пакетное чтение классических методов Bitrix24. У платформы такие помощники
 * есть, но наружу она их не отдаёт, поэтому здесь только нужное чтению CRM-поставщиков.
 */

import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { DomainError } from '@business-ai/core';
import { z } from 'zod';

/** Размер страницы списков Bitrix24 фиксирован документацией. */
export const PORTAL_PAGE_SIZE = 50;
/** Предел команд в одном `batch` по документации Bitrix24. */
const BATCH_MAX_COMMANDS = 50;
/** Фоновый приоритет: чтение не должно задерживать ответы сотрудникам в чате. */
export const BACKGROUND_PRIORITY = 'poll' as const;

type PortalClient = Bitrix24PortalClient['client'];

const pageSchema = z.array(z.unknown());

/** Параметры чтения. */
export interface PortalReadOptions {
  /** Что читаем (для текста ошибки). */
  what: string;
  signal?: AbortSignal | undefined;
}

/**
 * Прочитать все страницы списка. Зацикливание смещения и превышение предела страниц - ошибка,
 * а не молчаливо неполный список.
 */
export async function listAllPages(
  client: PortalClient,
  method: string,
  params: Record<string, unknown>,
  options: PortalReadOptions & { maxPages: number },
): Promise<unknown[]> {
  const { what, signal, maxPages } = options;
  const items: unknown[] = [];
  let start = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const reply = await client.callPage(
      method,
      start === 0 ? params : { ...params, start },
      pageSchema,
      { priority: BACKGROUND_PRIORITY, signal, retryUnknown: true },
    );
    const count = reply.result.length;
    items.push(...reply.result);
    if (count === 0) return items;
    const following = reply.next ?? start + count;
    const isLast =
      reply.next === null &&
      (reply.total === null ? count < PORTAL_PAGE_SIZE : following >= reply.total);
    if (isLast) return items;
    if (following <= start) {
      throw new DomainError('external_failure', `${what}: портал вернул неверную страницу.`);
    }
    start = following;
  }
  throw new DomainError('external_failure', `${what}: список длиннее предела страниц.`);
}

/** Команда пакета: метод и плоские параметры. */
export interface BatchCommand {
  method: string;
  params: Readonly<Record<string, string | number>>;
}

/** PHP отдаёт пустую карту как `[]`, поэтому допускаем и массив. */
const batchMapSchema = z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]);
const batchResultSchema = z.object({
  result: batchMapSchema,
  result_error: batchMapSchema.optional(),
});

function mapOf(value: Record<string, unknown> | unknown[] | undefined): Record<string, unknown> {
  return value === undefined || Array.isArray(value) ? {} : value;
}

function encodeCommand({ method, params }: BatchCommand): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) query.set(name, String(value));
  return `${method}?${query.toString()}`;
}

/**
 * Выполнить команды чтения пакетами. Ответы идут в порядке команд; отклонённая команда (например,
 * нет прав на одну запись) даёт `null` и не губит остальные: вызывающий помечает данные
 * непрочитанными, а не пустыми.
 */
export async function callBatch(
  client: PortalClient,
  commands: readonly BatchCommand[],
  options: Pick<PortalReadOptions, 'signal'>,
): Promise<Array<unknown[] | null>> {
  const replies: Array<unknown[] | null> = [];
  for (let from = 0; from < commands.length; from += BATCH_MAX_COMMANDS) {
    const chunk = commands.slice(from, from + BATCH_MAX_COMMANDS);
    const cmd = Object.fromEntries(
      chunk.map((command, index) => [`c${index}`, encodeCommand(command)]),
    );
    const outcome = await client.callMethod('batch', { halt: 0, cmd }, batchResultSchema, {
      priority: BACKGROUND_PRIORITY,
      signal: options.signal,
      retryUnknown: true,
    });
    const results = mapOf(outcome.result);
    const errors = mapOf(outcome.result_error);
    chunk.forEach((_, index) => {
      const key = `c${index}`;
      const rows = results[key];
      replies.push(key in errors || !Array.isArray(rows) ? null : rows);
    });
  }
  return replies;
}
