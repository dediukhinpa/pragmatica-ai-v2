import { z } from 'zod';
import {
  DomainError,
  assertEmployeeChatTurn,
  defineTool,
  joinKey,
  requirePort,
  turnPredecessor,
} from '@business-ai/core';
import type { AgentDeclaration, AnyToolDefinition, ToolContext } from '@business-ai/core';
import {
  CONTACT_ROLE_LABELS,
  primaryContact,
  type SupplierCard,
  type SupplierContact,
} from './kit/domain/supplier-card';
import {
  confirmCardUnavailableError,
  confirmCardVerdict,
} from './agents/suppliers/confirm-card-right';
import type { SupplierCardsDeps, SupplierCardsHost } from './agents/suppliers/deps';

/**
 * Контакты поставщика показывает КОД (patch-163, .27). Бой 05:22-05:24: руководитель закупок
 * спросил контакты поставщика, а модель пересказала маски из карточки для модели
 * (`cardViewForModel`: «z***@домен», «***2328») и выдумала «видны только в CRM». Модели
 * настоящие значения не передаются по-прежнему; инструмент сам проверяет право и отправляет
 * сотруднику сообщение с контактами из карточки, модели возвращается только число.
 *
 * Право - то же, что у записи карточек (`suppliers.confirm_card`: руководители отделов и
 * менеджеры закупок с доступом). Без права - отказ; контакты поставщиков своего шорт-листа такой
 * сотрудник получает файлом карточек (`sendShortlistCards`), как и раньше.
 */

export const SHOW_SUPPLIER_CONTACTS_TOOL = 'showSupplierContacts';
/** Действие в журнале аудита: id поставщика и число контактов, без значений. */
export const SHOW_SUPPLIER_CONTACTS_AUDIT_ACTION = 'suppliers.contacts_show';
const MODULE_NAME = 'карточки поставщиков';

export const CONTACTS_DENIED_TEXT =
  'Контакты поставщиков из базы показываются руководителям отделов и менеджерам закупок с ' +
  'доступом. По поставщикам своего шорт-листа контакты есть в файле карточек.';
const NOT_FOUND_TEXT = 'Карточки с таким id в базе нет: найдите её через findSupplierCard.';

/** Строка контакта для сотрудника: имя, должность, роли, телефон, почта, мессенджер. */
function contactLine(contact: SupplierContact): string {
  const roles = (contact.roles ?? []).map((role) => CONTACT_ROLE_LABELS[role]);
  const who = [contact.fullName, contact.position, ...roles].filter(
    (part): part is string => part !== undefined && part !== '',
  );
  const ways = [
    contact.phone === undefined ? undefined : `тел. ${contact.phone}`,
    contact.email,
    contact.messenger === undefined ? undefined : `мессенджер ${contact.messenger}`,
  ].filter((part): part is string => part !== undefined && part !== '');
  const head = who.length === 0 ? 'Контакт' : who.join(', ');
  return `• ${head}${contact.isPrimary ? ' (основной)' : ''}: ${ways.join('; ')}`;
}

/** Сообщение с контактами карточки: основной первым; контакты без способов связи не печатаются. */
export function contactsText(card: SupplierCard): string | null {
  const main = primaryContact(card.contacts);
  const others = card.contacts.filter((contact) => contact !== main);
  const ordered = main === undefined ? card.contacts : [main, ...others];
  const usable = ordered.filter(
    (contact) =>
      contact.phone !== undefined || contact.email !== undefined || contact.messenger !== undefined,
  );
  if (usable.length === 0) return null;
  return [`Контакты поставщика «${card.name}»:`, ...usable.map(contactLine)].join('\n');
}

/** Текст хода для истории: что показано, без самих контактов. */
export function shownNote(name: string, count: number): string {
  return `Показала контакты поставщика «${name}» (${count}) отдельным сообщением.`;
}

/** Запись аудита без значений; сбой журнала не отменяет показ. */
async function audit(
  deps: SupplierCardsDeps,
  context: ToolContext,
  supplierId: string,
  contacts: number,
): Promise<void> {
  const { initiator } = context;
  const actor =
    initiator.kind === 'user' ? `user:${initiator.userId}` : `system:${initiator.kind}`;
  try {
    await deps.audit.append(
      {
        at: deps.clock.now().toISOString(),
        actor,
        agent: context.agentId,
        action: SHOW_SUPPLIER_CONTACTS_AUDIT_ACTION,
        details: `supplier=${supplierId} contacts=${contacts}`,
        result: 'shown',
      },
      joinKey(
        SHOW_SUPPLIER_CONTACTS_AUDIT_ACTION,
        supplierId,
        context.threadId,
        context.turnNumber,
      ),
    );
  } catch {
    deps.log?.('supplier_contacts_audit_failed', {});
  }
}

const inputSchema = z.object({ id: z.string().trim().min(1).max(100) });
const outputSchema = z.object({
  status: z.enum(['shown', 'no_contacts']),
  /** Сколько контактов показано; значений здесь нет. */
  contacts: z.number().int(),
  message: z.string(),
});

const SHOWN_TEXT =
  'Контакты показаны сотруднику сообщением системы: не пересказывайте их и не пишите, что они ' +
  'скрыты.';
const NO_CONTACTS_TEXT =
  'В карточке нет ни телефона, ни почты, ни мессенджера: так и скажите сотруднику, ничего не ' +
  'выдумывайте.';

export const showSupplierContacts = defineTool<
  z.infer<typeof inputSchema>,
  z.infer<typeof outputSchema>,
  SupplierCardsHost
>({
  name: SHOW_SUPPLIER_CONTACTS_TOOL,
  description:
    'Показать сотруднику контакты поставщика из карточки общей базы (id из findSupplierCard), ' +
    'когда он просит телефон, почту или контакты. Контакты отправляет сотруднику сама ' +
    'система с проверкой права; вам возвращается только число. Маски из findSupplierCard ' +
    '(«***», «z***@…») сотруднику не пересказывайте и не пишите, что контакты скрыты или ' +
    'видны только в CRM.',
  sideEffect: true,
  // Сообщение с контактами отправляет код: после показа модели сказать нечего.
  endsTurn: true,
  endsTurnWhen: (output) => output.status === 'shown',
  inputSchema,
  outputSchema,
  // Повтор в другом ходе показывает снова (свежие значения), в том же ходе - нет.
  idempotencyPredecessor: async (_input, _host, threadId, turn) => turnPredecessor(threadId, turn),
  async execute(input, host, context) {
    const userId = assertEmployeeChatTurn(context);
    const deps = requirePort(host.supplierCards, MODULE_NAME);
    const verdict = await confirmCardVerdict(deps.access, { userId, botId: context.agentId });
    if (verdict === 'unavailable') throw confirmCardUnavailableError();
    if (verdict === 'denied') throw new DomainError('access_denied', CONTACTS_DENIED_TEXT);
    const card = await deps.suppliers.getCard(input.id);
    if (card === null) throw new DomainError('not_found', NOT_FOUND_TEXT);
    const text = contactsText(card);
    if (text === null) return { status: 'no_contacts', contacts: 0, message: NO_CONTACTS_TEXT };
    const count = text.split('\n').length - 1;
    const key = joinKey('supplier-contacts', card.id, context.threadId, context.turnNumber);
    await deps.chat.reply(context.threadId, { text }, key);
    // В историю треда (и в модель следующих ходов) - запись о показе без значений контактов.
    context.noteShown?.(shownNote(card.name, count));
    await audit(deps, context, card.id, count);
    return { status: 'shown', contacts: count, message: SHOWN_TEXT };
  },
});

/** Правило промпта: контакты - только инструментом. */
export const SUPPLIER_CONTACTS_PROMPT =
  '\n\nКонтакты поставщика из базы (телефон, почта, «дай контакты»): вызови ' +
  'showSupplierContacts с id карточки - контакты покажет система. В findSupplierCard они ' +
  'замаскированы для тебя, а не для сотрудника: маски («***», «z***@…», «(скрыт)») не ' +
  'пересказывай и не пиши, что контакты скрыты или видны только в CRM.';

/** Добавить инструмент агентам с поиском карточек (`findSupplierCard`). */
export function withSupplierContactsTool(declaration: AgentDeclaration): AgentDeclaration {
  const has = (name: string): boolean => declaration.tools.some((tool) => tool.name === name);
  if (!has('findSupplierCard') || has(SHOW_SUPPLIER_CONTACTS_TOOL)) return declaration;
  return {
    ...declaration,
    tools: [...declaration.tools, showSupplierContacts as unknown as AnyToolDefinition],
    prompt: `${declaration.prompt}${SUPPLIER_CONTACTS_PROMPT}`,
  };
}
