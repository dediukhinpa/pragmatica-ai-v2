import { z } from 'zod';
import { DomainError, type ValidationIssue } from '@business-ai/core';
import { validateShortlistSelection } from '../../kit/domain/shortlist';
import { schemaValidator, type AgentValidator } from '@business-ai/core';
import { defineTool } from '@business-ai/core';
import type { OrderCalcDeps } from './deps';
import { assertOrderOwner } from './order-access';
import { closeChoiceAsk, loadChoiceConfirmation } from './choice-confirmation';
import { predecessorOf, stableHash } from '@business-ai/core';
import {
  loadProposal,
  loadSelection,
  loadSent,
  saveSelection,
  type RequestSupplier,
} from './state';
import { cardCreateVerdict } from './supplier-card-offer';

interface RecordSelectionInput {
  requestId: string;
  /**
   * Необязателен и набор не задаёт: фиксируется накопленное подтверждение менеджера. Если
   * передан, должен входить в него (иначе отказ): модель не может подменить набор.
   */
  supplierIds?: string[] | undefined;
}
interface RecordSelectionOutput {
  requestId: string;
  selected: number;
  /** Выбранные без контакта: им запрос не уйдёт, пока менеджер не даст контакт. */
  withoutContact: string[];
}

const inputSchema = z.object({
  requestId: z.string().min(1),
  supplierIds: z.array(z.string().min(1)).min(1).optional(),
});

/** Ключ: заявка; какой именно набор - различает состояние-предшественник. */
function selectionKey(input: RecordSelectionInput): string {
  return `order-select:${input.requestId}`;
}

/**
 * Подтверждение человека (S-01): набор берётся из того, что менеджер выбрал через канал
 * (ответ в чате, записанный recordManagerChoice, или старые кнопки с «Готово»). Набор в
 * аргументах модели его не подменяет.
 */
async function confirmationIssues(
  input: RecordSelectionInput,
  proposalVersion: string,
  deps: OrderCalcDeps,
): Promise<ValidationIssue[]> {
  const confirmation = await loadChoiceConfirmation(deps.state, input.requestId);
  if (confirmation === null || confirmation.version !== proposalVersion) {
    return [
      {
        code: 'selection_unconfirmed',
        message:
          'Менеджер ещё не выбрал поставщиков: вызовите askManagerToChoose и ждите его ответа. ' +
          'Когда он ответил, запишите выбор recordManagerChoice.',
      },
    ];
  }
  const outside = (input.supplierIds ?? []).filter((id) => !confirmation.supplierIds.includes(id));
  if (outside.length > 0) {
    return [
      {
        code: 'selection_not_confirmed',
        message:
          `Менеджер не выбирал этих поставщиков: ${outside.join(', ')}. ` +
          'Фиксируйте только тех, кого он выбрал.',
      },
    ];
  }
  if (!confirmation.done) {
    return [
      {
        code: 'selection_not_finished',
        message:
          'Менеджер ещё не завершил выбор. Ничего не фиксируйте и не отправляйте: спросите, ' +
          'кому готовить запросы, и запишите ответ recordManagerChoice.',
      },
    ];
  }
  return [];
}

/** Выбор менеджера — только из предложенного шорт-листа заявки. */
export const selectionValidator: AgentValidator<OrderCalcDeps> = schemaValidator({
  name: 'shortlist-selection',
  tool: 'recordSelection',
  schema: inputSchema,
  async check(input, deps) {
    const proposal = await loadProposal(deps, input.requestId);
    if (proposal === null) {
      return [{ code: 'no_proposal', message: 'Шорт-лист по заявке не собран (buildShortlist).' }];
    }
    const named = input.supplierIds;
    if (named !== undefined) {
      const issues = validateShortlistSelection(named, proposal);
      if (issues.length > 0) return issues;
    }
    return confirmationIssues(input, proposal.version, deps);
  },
});

/** Выбранные, которых нет в общей базе, и все выбранные без адреса почты. */
interface SelectedSuppliers {
  withoutContact: string[];
  requestSuppliers: RequestSupplier[];
}

/**
 * Зафиксировать выбор менеджера: после этого только эти поставщики допустимы как адресаты.
 * Найденные вне базы (веб) заводятся в базу поставщиков под присвоенным id, если у
 * подтвердившего выбор есть право на карточки; без права (и при сбое его проверки) их название
 * и адрес остаются только в записи выбора этой заявки, работа по ней от этого не меняется.
 */
export const recordSelection = defineTool<
  RecordSelectionInput,
  RecordSelectionOutput,
  OrderCalcDeps
>({
  name: 'recordSelection',
  description:
    'Зафиксировать выбор менеджера по заявке requestId. Набор берётся из его подтверждения в ' +
    'чате (записан recordManagerChoice), а не из аргументов: supplierIds не нужен. Пока ' +
    'выбор менеджера не записан, фиксация блокируется.',
  sideEffect: true,
  inputSchema,
  outputSchema: z.object({
    requestId: z.string(),
    selected: z.number().int(),
    withoutContact: z.array(z.string()),
  }),
  idempotencyKey: selectionKey,
  // Выбор до операции и подтверждённый набор: возврат A -> B -> A применяется, а повтор при
  // том же наборе - нет.
  idempotencyPredecessor: async (input, deps) => {
    const current = await loadSelection(deps, input.requestId);
    const confirmed = await loadChoiceConfirmation(deps.state, input.requestId);
    return predecessorOf({
      selected: current === null ? null : [...current.supplierIds].sort(),
      confirmed: confirmed === null ? null : [...confirmed.supplierIds].sort(),
      done: confirmed?.done === true,
    });
  },
  async execute(input, deps, context) {
    await assertOrderOwner(deps, input.requestId, context);
    // Состав предложения и завершённость выбора проверил валидатор до вызова.
    const proposal = await loadProposal(deps, input.requestId);
    const confirmation = await loadChoiceConfirmation(deps.state, input.requestId);
    if (confirmation === null || !confirmation.done) {
      throw new DomainError('conflict', 'Менеджер не завершил выбор поставщиков.');
    }
    // Кому запрос уже ушёл, остаётся в выборе: иначе его ответы перестали бы читаться и
    // КП отклонялись бы (R4-AGT-1). Отозвать отправленное письмо нельзя.
    const sent = await loadSent(deps, input.requestId);
    const ids = [...new Set([...confirmation.supplierIds, ...(sent?.supplierIds ?? [])])];
    const current = await loadSelection(deps, input.requestId);
    const known = new Map((current?.requestSuppliers ?? []).map((item) => [item.id, item]));
    for (const entry of proposal?.entries ?? []) {
      const { supplierId, name, email } = entry;
      known.set(supplierId, { id: supplierId, name, ...(email === undefined ? {} : { email }) });
    }
    const listed = new Set((proposal?.entries ?? []).map((entry) => entry.supplierId));
    // Право того, кто подтвердил выбор: его записал обработчик чата. Инициатор хода не подходит:
    // выбор, начатый кнопкой, фиксируется и в ходе без человека.
    const confirmedBy = confirmation.doneBy ?? confirmation.confirmedBy;
    let mayCreate: boolean | undefined;
    const { withoutContact, requestSuppliers }: SelectedSuppliers = {
      withoutContact: [],
      requestSuppliers: [],
    };
    for (const id of ids) {
      const stored = await deps.suppliers.get(id);
      const supplier = stored ?? known.get(id);
      if (supplier === undefined) continue;
      if (supplier.email === undefined) withoutContact.push(id);
      if (stored !== null) continue;
      mayCreate ??= (await cardCreateVerdict(deps, confirmedBy, context.agentId)) === 'allowed';
      // В базу, как и раньше, заводится только поставщик текущего шорт-листа.
      if (mayCreate && listed.has(id)) {
        await deps.suppliers.upsert({ id, name: supplier.name, email: supplier.email });
      } else {
        requestSuppliers.push({
          id,
          name: supplier.name,
          ...(supplier.email === undefined ? {} : { email: supplier.email }),
        });
      }
    }
    const sameSet =
      current !== null &&
      [...current.supplierIds].sort().join(',') === [...ids].sort().join(',');
    const sameDetails =
      stableHash(current?.requestSuppliers ?? []) === stableHash(requestSuppliers);
    // Тот же набор поверх такого же не переписывается; сменились только сведения о поставщиках
    // вне базы - запись обновляется, но дата выбора остаётся первой.
    if (!sameSet || !sameDetails) {
      await saveSelection(deps, {
        requestId: input.requestId,
        supplierIds: ids,
        createdAt: sameSet ? current.createdAt : deps.clock.now().toISOString(),
        ...(requestSuppliers.length === 0 ? {} : { requestSuppliers }),
      });
    }
    // Вопрос закрывается после записи: ни текст, ни старые кнопки его больше не подтвердят.
    await closeChoiceAsk(deps.state, deps.clock, context.threadId, input.requestId);
    return { requestId: input.requestId, selected: ids.length, withoutContact };
  },
});
