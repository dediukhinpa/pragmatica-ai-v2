import { z } from 'zod';
import {
  DomainError,
  assertEmployeeChatTurn,
  defineTool,
  isDomainError,
  joinKey,
  requirePort,
  stableHash,
} from '@business-ai/core';
import { SUPPLIER_KINDS } from '../../kit/domain/supplier-card-full';
import { SUPPLIER_STATUSES, type SupplierCard } from '../../kit/domain/supplier-card';
import { applyFieldsToCard, type SupplierCardFields } from './card-fields';
import { cardFollowUps } from './card-follow-ups';
import { sanitizeSupplierCard } from './card-sanitize';
import { confirmCardUnavailableError, confirmCardVerdict } from './confirm-card-right';
import { SUPPLIER_AUDIT_CLASSIFY, type SupplierCardsDeps, type SupplierCardsHost } from './deps';

/**
 * Записать тип и вид поставщика сразу, без показа карточки (доработки 01.12.2026, п.7 и 8).
 * Отдельный инструмент нужен, чтобы короткий ответ сотрудника («действующий») не превращался во
 * второй вопрос «сохранить изменения?». Пишутся только эти два поля, право то же, что у правки
 * карточки. Вид, который агент определил сам, записывается только в пустое поле: решение
 * сотрудника он не меняет.
 */

const MODULE_NAME = 'карточки поставщиков';
export const CLASSIFY_SUPPLIER_TOOL = 'classifySupplier';

const inputSchema = z.object({
  supplierId: z.string().min(1).describe('Id карточки из findSupplierCard или из ответа записи'),
  types: z
    .array(z.enum(SUPPLIER_STATUSES))
    .optional()
    .describe(
      'Все типы целиком, только со слов сотрудника: active - действующий, new - потенциальный, ' +
        'other - прочий, inactive - не действующий',
    ),
  kinds: z
    .array(z.enum(SUPPLIER_KINDS))
    .optional()
    .describe(
      'Все виды целиком: stock - готовая складская продукция, contract - контрактная ' +
        'продукция, branding - услуги по нанесению',
    ),
  kindsBy: z
    .enum(['employee', 'agent'])
    .default('agent')
    .describe('Кто определил вид: employee - назвал сотрудник, agent - вы сами'),
});
type Input = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  status: z.enum(['saved', 'unchanged', 'kept', 'not_found', 'access_denied']),
  message: z.string(),
  /** Что ещё не заполнено: об этом спрашивают сотрудника одним сообщением. */
  followUps: z.array(z.string()),
});
type Output = z.infer<typeof outputSchema>;

const ACCESS_DENIED_TEXT =
  'Менять тип и вид поставщика могут только руководители отделов и менеджеры закупок с доступом.';
const KEPT_TEXT =
  'Вид в карточке уже указан, ваш вариант не записан. Если сотрудник хочет его сменить, ' +
  'передайте kindsBy=employee.';

/** Поля к записи: вид, определённый агентом, не заменяет уже указанный. */
function fieldsToWrite(card: SupplierCard, input: Input): SupplierCardFields {
  const types = input.types ?? [];
  const kinds = input.kinds ?? [];
  const kindsAllowed = input.kindsBy === 'employee' || card.supplierKinds === undefined;
  return {
    ...(types.length === 0 ? {} : { statuses: types }),
    ...(kinds.length === 0 || !kindsAllowed ? {} : { supplierKinds: kinds }),
  };
}

/** Изменились ли тип или вид (порядок в наборах единый после очистки карточки). */
function sameClassification(a: SupplierCard, b: SupplierCard): boolean {
  return (
    stableHash([a.statuses ?? [], a.supplierKinds ?? []]) ===
    stableHash([b.statuses ?? [], b.supplierKinds ?? []])
  );
}

async function auditClassified(
  deps: SupplierCardsDeps,
  fact: { userId: string; agentId: string; operationId: string; input: Input },
): Promise<void> {
  try {
    await deps.audit.append(
      {
        at: deps.clock.now().toISOString(),
        actor: `user:${fact.userId}`,
        agent: fact.agentId,
        action: SUPPLIER_AUDIT_CLASSIFY,
        details:
          `supplier=${fact.input.supplierId} types=${(fact.input.types ?? []).join(',')} ` +
          `kinds=${(fact.input.kinds ?? []).join(',')} kindsBy=${fact.input.kindsBy}`,
        result: 'ok',
      },
      joinKey(SUPPLIER_AUDIT_CLASSIFY, fact.operationId),
    );
  } catch (error) {
    // Карточка уже записана: сбой журнала не отменяет результат, но виден в логе.
    deps.log?.('supplier_classify_audit_failed', {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
  }
}

/** Записать тип и вид поставщика. */
export const classifySupplier = defineTool<Input, Output, SupplierCardsHost>({
  name: CLASSIFY_SUPPLIER_TOOL,
  description:
    'Записать тип и (или) вид поставщика в существующую карточку сразу, без показа. types ' +
    '(действующий, потенциальный, прочий, не действующий) - только со слов сотрудника. ' +
    'kinds можно ' +
    'определить самому по карточке и материалам (kindsBy=agent, запишется только в пустое ' +
    'поле) или записать ответ сотрудника (kindsBy=employee). Типов и видов может быть ' +
    'несколько: передавайте полный список, он заменяет прежний.',
  sideEffect: true,
  inputSchema,
  outputSchema,
  idempotencyKey: (input) => `suppliers-classify:${stableHash(input)}`,
  // Карточка другой версии - другая операция: иначе повтор того же ответа позже (тип успели
  // сменить) вернул бы старый итог и ничего не записал.
  idempotencyPredecessor: async (input, host) =>
    (await host.supplierCards?.suppliers.getCard(input.supplierId))?.updatedAt ?? '',
  async execute(input, host, context) {
    const userId = assertEmployeeChatTurn(context);
    const deps = requirePort(host.supplierCards, MODULE_NAME);
    if ((input.types ?? []).length === 0 && (input.kinds ?? []).length === 0) {
      throw new DomainError('invalid_input', 'Не переданы ни тип, ни вид поставщика.');
    }
    const access = requirePort(deps.access, 'проверка прав');
    const verdict = await confirmCardVerdict(access, { userId, botId: context.agentId });
    // Сбой справочника - исключение, а не отказ: отказ сохранился бы и для повтора.
    if (verdict === 'unavailable') throw confirmCardUnavailableError();
    if (verdict === 'denied') {
      return { status: 'access_denied', message: ACCESS_DENIED_TEXT, followUps: [] };
    }
    const existing = await deps.suppliers.getCard(input.supplierId);
    if (existing === null) {
      return { status: 'not_found', message: 'Карточка не найдена.', followUps: [] };
    }
    const fields = fieldsToWrite(existing, input);
    const next = sanitizeSupplierCard(
      applyFieldsToCard(existing, fields, {
        userId,
        nowIso: deps.clock.now().toISOString(),
        source: existing.source ?? 'chat',
      }),
    ).card;
    if (sameClassification(existing, next)) {
      const kept = (input.kinds ?? []).length > 0 && fields.supplierKinds === undefined;
      return {
        status: kept ? 'kept' : 'unchanged',
        message: kept ? KEPT_TEXT : 'В карточке уже указано то же самое.',
        followUps: cardFollowUps(existing),
      };
    }
    const saved = await deps.suppliers.saveCard(
      next,
      existing.updatedAt === undefined ? {} : { expectedUpdatedAt: existing.updatedAt },
    );
    await auditClassified(deps, {
      userId,
      agentId: context.agentId,
      operationId: context.operationId,
      input,
    });
    return {
      status: 'saved',
      message: 'Тип и вид поставщика записаны в карточку. Коротко скажите сотруднику, какие.',
      followUps: cardFollowUps(saved),
    };
  },
});
