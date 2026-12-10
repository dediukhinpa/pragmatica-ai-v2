import { z } from 'zod';
import type {
  AgentDeclaration,
  AnyToolDefinition,
  Clock,
  JsonObject,
  WorkflowStateStore,
} from '@business-ai/core';
import { issueSupplierUpdateForm } from '../agents/suppliers/update-form-tool';
import { formCallKind, loadFormArgs, saveFormArgs } from '../supplier-form-intent';
import { TO_MODEL, type DirectPlan } from './direct-tool-call';

/**
 * План прямого вызова анкеты поставщиков (patch-157, .22). Бой order/2508: «анкета» и «отправь
 * повторно» - модель за один шаг писала «анкета отправлена…», выгрузка не вызывалась.
 * - «отправь повторно» после анкеты: код повторяет ПОСЛЕДНЮЮ выгрузку треда с теми же
 *   условиями (аргументы помнит обёртка инструмента), модель не участвует;
 * - «анкета»: слово бывает и в вопросе («как заполнить анкету?»), а выгрузка отправляет файл с
 *   данными поставщиков, поэтому модель только отвечает JSON, просит ли сотрудник прислать
 *   анкету (`send`) и с какими условиями; вызов - только при send=true, иначе ход у модели.
 */

export const DIRECT_FORM_TOOL = issueSupplierUpdateForm.name;

export const DIRECT_FORM_RULES =
  'Реплика сотрудника - про анкету поставщиков (Excel для дополнения карточек). Ответь только ' +
  'JSON без пояснений. Сотрудник просит прислать/выгрузить анкету сейчас - {"send":true} и ' +
  'условия, только если он назвал их в этой реплике: "category" - товарная группа, "query" - ' +
  'часть названия поставщика, "brand" - бренд, "status" - active|new|other|inactive, "kind" - ' +
  'stock|contract|branding, "onlyIncomplete":true - только незаполненные, "limit" - число ' +
  'поставщиков, "sections" - листы из contacts|locations|offerings. Вопрос, жалоба или ' +
  'другое (как заполнить, что в ней, почему) - {"send":false}. Пример: «пришли анкету по ' +
  'текстилю» -> {"send":true,"category":"текстиль"}.';

/**
 * Подтверждение повтора анкеты (patch-170): код повторяет прошлую выгрузку, только если модель
 * ответила, что сотрудник сейчас просит прислать анкету ещё раз.
 */
export const DIRECT_FORM_RESEND_CONFIRM =
  'Недавно сотруднику отправляли анкету поставщиков (Excel). Ответь только JSON без пояснений: ' +
  '{"yes":true}, если в реплике сотрудник прямо просит прислать эту анкету ещё раз сейчас; ' +
  '{"yes":false} - если он запрещает или отменяет отправку, спрашивает, жалуется, просит ' +
  'прислать что-то другое (письмо, договор, список) или ты не уверен.';

export const DIRECT_FORM_FAIL_TEXT =
  'Не получилось отправить анкету. Повторите, пожалуйста, запрос.';

const sendSchema = z.object({ send: z.boolean() });

/** Входной JSON инструмента без `undefined` (аргументы вызова - JSON). */
function jsonOf(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/** Разбор ответа извлекателя: send=false - ход модели; условия - по схеме инструмента. */
export function parseFormArguments(value: unknown): JsonObject | null | typeof TO_MODEL {
  const send = sendSchema.safeParse(value);
  if (!send.success) return null;
  if (!send.data.send) return TO_MODEL;
  const rest: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  delete rest['send'];
  const input = issueSupplierUpdateForm.inputSchema.safeParse(rest);
  return input.success ? jsonOf(input.data) : null;
}

const resultSchema = z.object({ status: z.literal('sent'), message: z.string() });

/**
 * Итог хода после выгрузки. Отправленная анкета заканчивает ход сама (`endsTurn`): сюда
 * приходят только отказы инструмента - честный отказ без выдуманного «отправлено».
 */
export function formAnswer(result: unknown): string {
  const parsed = resultSchema.safeParse(result);
  return parsed.success ? parsed.data.message : DIRECT_FORM_FAIL_TEXT;
}

/** План хода треда или undefined: просьбы об анкете в реплике нет. */
export async function directFormPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<DirectPlan | undefined> {
  const kind = await formCallKind(store, threadId, now);
  if (kind === undefined) return undefined;
  const base = { tool: DIRECT_FORM_TOOL, answer: formAnswer, failText: DIRECT_FORM_FAIL_TEXT };
  if (kind === 'resend') {
    const last = await loadFormArgs(store, threadId, now);
    if (last !== null) {
      return { ...base, arguments: jsonOf(last), confirm: DIRECT_FORM_RESEND_CONFIRM };
    }
  }
  return { ...base, extract: { rules: DIRECT_FORM_RULES, parse: parseFormArguments } };
}

/** Журнал: только коды. */
type FormArgsLog = (event: string, fields: Record<string, string | number>) => void;

/** Событие: аргументы выгрузки не записаны («повторно» пойдёт через извлечение). */
export const FORM_ARGS_SAVE_FAILED_EVENT = 'supplier_form_args_save_failed';

/**
 * Запоминать аргументы отправленной анкеты по треду (для «отправь повторно»). Поведение и
 * разметка инструмента не меняются; сбой записи не ломает выгрузку.
 */
export function withFormArgsMemory(
  declaration: AgentDeclaration,
  store: WorkflowStateStore,
  clock: Clock,
  log?: FormArgsLog,
): AgentDeclaration {
  return {
    ...declaration,
    tools: declaration.tools.map((tool): AnyToolDefinition => {
      if (tool.name !== DIRECT_FORM_TOOL) return tool;
      return {
        ...tool,
        execute: async (input, deps, context) => {
          const output: unknown = await tool.execute(input, deps, context);
          if (resultSchema.safeParse(output).success && typeof input === 'object') {
            try {
              const args = input as Record<string, unknown>;
              await saveFormArgs(store, context.threadId, args, clock.now());
            } catch {
              log?.(FORM_ARGS_SAVE_FAILED_EVENT, {});
            }
          }
          return output;
        },
      };
    }),
  };
}
