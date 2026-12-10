import { z } from 'zod';
import type { WorkflowStateStore } from '@business-ai/core';
import { prepareSupplierRequestText } from '../agents/order-calc/prepare-supplier-request-text';
import { pendingLetterRequest } from '../supplier-letter-intent';
import { TO_MODEL, type DirectPlan } from './direct-tool-call';

/**
 * План прямого вызова письма поставщику (patch-157, .22): реплика о письме при активной заявке
 * треда - `prepareSupplierRequestText` вызывает код, текст письма показывает сам инструмент.
 * Модель только отвечает JSON: просит ли сотрудник письмо сейчас (`make`), показать ли
 * прежнее ещё раз (`reshow`), нужно ли письмо и ранее выбранным (`includePreviouslyChosen`),
 * есть ли в реплике правки значений заказа (`edits`). Правки и вопросы - ход у модели как
 * обычно (ключи полей формы знает она); отказ инструмента (нет выбора и т.п.) объясняет модель.
 */

export const DIRECT_LETTER_TOOL = prepareSupplierRequestText.name;

export const DIRECT_LETTER_RULES =
  'Реплика сотрудника - про письмо (текст запроса) поставщикам по заявке. Ответь только JSON ' +
  'без пояснений: {"make":true|false,"reshow":true|false,"includePreviouslyChosen":' +
  'true|false,"edits":true|false}. make=true - просит подготовить или показать письмо сейчас. ' +
  'reshow=true - показать уже готовое письмо ещё раз без правок. includePreviouslyChosen=true ' +
  '- письмо и тем, кому уже готовили («напомни письмо», «пересобери»). edits=true - в реплике ' +
  'новые значения заказа (тираж, сроки, цвет и т.п.). Вопрос или другое - make=false.';

const extractSchema = z.object({
  make: z.boolean(),
  reshow: z.boolean().optional(),
  includePreviouslyChosen: z.boolean().optional(),
  edits: z.boolean().optional(),
});

export const DIRECT_LETTER_FAIL_TEXT =
  'Не получилось подготовить текст запроса поставщикам. Повторите, пожалуйста, запрос.';

/** Ответ извлекателя -> аргументы без requestId (его добавляет план) или ход модели. */
export function parseLetterFlags(
  value: unknown,
): { reshow?: true; includePreviouslyChosen?: true } | null | typeof TO_MODEL {
  const parsed = extractSchema.safeParse(value);
  if (!parsed.success) return null;
  const { make, reshow, includePreviouslyChosen, edits } = parsed.data;
  if (!make || edits === true) return TO_MODEL;
  return {
    ...(reshow === true ? { reshow: true as const } : {}),
    ...(includePreviouslyChosen === true ? { includePreviouslyChosen: true as const } : {}),
  };
}

/** Итог, если письмо показано, а ход почему-то не закончился инструментом. */
export const LETTER_SHOWN_TEXT =
  'Текст запроса показан выше: отправьте его поставщикам со своей почты.';

const shownSchema = z.object({ shownSupplierIds: z.array(z.string()) });

/**
 * Итог после инструмента. Показанное письмо заканчивает ход само (`endsTurn`); сюда приходят
 * «никому не показано» и отказы - их объясняет модель по результату инструмента.
 */
export function letterAnswer(result: unknown): string | typeof TO_MODEL {
  const parsed = shownSchema.safeParse(result);
  if (parsed.success && parsed.data.shownSupplierIds.length > 0) return LETTER_SHOWN_TEXT;
  return TO_MODEL;
}

/** План хода или undefined: реплика не о письме или активной заявки в треде нет. */
export async function directLetterPlan(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
  activeRequest: (threadId: string) => Promise<string | null>,
): Promise<DirectPlan | undefined> {
  if (!(await pendingLetterRequest(store, threadId, now))) return undefined;
  const requestId = await activeRequest(threadId);
  if (requestId === null) return undefined;
  return {
    tool: DIRECT_LETTER_TOOL,
    extract: {
      rules: DIRECT_LETTER_RULES,
      parse: (value) => {
        const flags = parseLetterFlags(value);
        return flags === null || flags === TO_MODEL ? flags : { requestId, ...flags };
      },
    },
    answer: letterAnswer,
    failText: DIRECT_LETTER_FAIL_TEXT,
  };
}
