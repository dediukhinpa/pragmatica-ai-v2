import { stateEntries, resolveRecipientThread } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import { workSubject } from './agents/shared/work-owner.owned';
import { readDigestSwitch } from './agents/order-calc/digest-switch';
import { SENT_NAMESPACE, STATE_SCAN_MAX_PAGES, STATE_SCAN_PAGE } from './agents/order-calc/deps';
import { sentSchema } from './agents/order-calc/state';

/**
 * Операторская команда «кому уйдёт утренняя сводка» БЕЗ отправки и без записи:
 * `background-cli orders-digest-recipients`. Читает только `workflow_state`: записи «запрос
 * подготовлен/отправлен», владельца каждой заявки (тот же адресат, что выбирает сводка) и признак
 * «сводка выключена» (`orders-digest-switch`). Почту не читает, в чат не пишет, ничего не
 * меняет. Показывает по каждому треду число заявок и «уйдёт/пропущен (выключена)»; заявки без
 * записанного владельца идут к менеджеру по умолчанию (его тред команда не знает - пометка).
 * Это ПРИБЛИЖЕНИЕ списка адресатов: открытость заявки (нет КП, не закрыта, не отложена) здесь не
 * вычисляется, поэтому тред может оказаться в списке без строк в самой сводке.
 */

/** Имя команды. */
export const DIGEST_RECIPIENTS_COMMAND = 'orders-digest-recipients';
export const DIGEST_RECIPIENTS_EXIT_OK = 0;
/** Пометка адресата без записанного владельца заявки. */
const DEFAULT_MANAGER_LABEL = '(менеджер по умолчанию)';

/** Строка итога по одному треду. */
export interface DigestRecipient {
  threadId: string;
  orders: number;
  off: boolean;
}

/** Собрать адресатов: тред -> число заявок и признак «выключена». */
export async function collectDigestRecipients(
  state: WorkflowStateStore,
): Promise<DigestRecipient[]> {
  const counts = new Map<string, number>();
  const entries = stateEntries(state, SENT_NAMESPACE, {
    pageSize: STATE_SCAN_PAGE,
    maxPages: STATE_SCAN_MAX_PAGES,
  });
  for await (const entry of entries) {
    const parsed = sentSchema.safeParse(entry.value);
    if (!parsed.success) continue;
    const thread = await resolveRecipientThread(
      state,
      workSubject.order(parsed.data.requestId),
      DEFAULT_MANAGER_LABEL,
    );
    counts.set(thread, (counts.get(thread) ?? 0) + 1);
  }
  const result: DigestRecipient[] = [];
  for (const [threadId, orders] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
    const off = (await readDigestSwitch(state, threadId))?.off === true;
    result.push({ threadId, orders, off });
  }
  return result;
}

/** Выполнить команду: печатает таблицу, код 0. */
export async function runDigestRecipients(
  state: WorkflowStateStore,
  print: (line: string) => void,
): Promise<number> {
  const recipients = await collectDigestRecipients(state);
  print('тред\tзаявок\tсводка');
  for (const item of recipients) {
    print(`${item.threadId}\t${item.orders}\t${item.off ? 'пропущен (выключена)' : 'уйдёт'}`);
  }
  const skipped = recipients.filter((item) => item.off).length;
  print(
    `всего тредов: ${recipients.length}, выключено: ${skipped} ` +
      '(ничего не отправлено и не записано)',
  );
  return DIGEST_RECIPIENTS_EXIT_OK;
}
