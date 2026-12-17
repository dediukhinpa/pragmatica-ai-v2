import { z } from 'zod';
import { defineTool } from '@business-ai/core';
import { assertEmployeeChatTurn } from '@business-ai/core';
import { predecessorOf, readState, stableHash, writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import type { OrderCalcDeps } from './deps';

/**
 * Выключатель утренней сводки по треду (бой order/1952: «не отправляй мне эти планы каждый
 * день» - бот трижды переспросил, ответил «больше приходить не будет», записал только заметку,
 * а рассылка шла по-прежнему). Признак хранится в состоянии процесса (`workflow_state`), схема
 * базы не меняется: ключ - тред сотрудника, значение - `off` и кто/когда выставил. Записи
 * намеренно НЕ входят в область устаревания состояния: отказ от сводки не должен «протухнуть».
 * Сводка (`runOrdersDigest`) такие треды пропускает; решение «выключить / включить» принимает
 * модель по прямой просьбе, код только исполняет и честно отвечает.
 */

/** Пространство состояния: выключена ли сводка в треде (ключ - тред). */
export const ORDER_DIGEST_OFF_NAMESPACE = 'order-calc:digest-off';
/** Имя инструмента выключателя (его же ждёт страховка ответа). */
export const SET_DIGEST_ENABLED_TOOL = 'setDigestEnabled';
/** Ответ сотруднику после выключения (одна фраза, дословно). */
export const DIGEST_OFF_REPLY = 'Отключил, вернуть: „включи сводку“';
/** Ответ сотруднику после включения (симметрично). */
export const DIGEST_ON_REPLY = 'Включил, отключить: „не присылай сводку“';
/** Кто выставил признак, если это не сотрудник. */
export const DIGEST_SWITCH_BY_OPERATOR = 'operator';

const switchSchema = z.object({
  /** Сводка в треде выключена. */
  off: z.boolean(),
  setAt: z.string(),
  by: z.string(),
});
export type DigestSwitch = z.infer<typeof switchSchema>;

/** Текущий признак треда; записи нет - сводка включена (`null`). */
export async function readDigestSwitch(
  store: WorkflowStateStore,
  threadId: string,
): Promise<DigestSwitch | null> {
  return readState(store, ORDER_DIGEST_OFF_NAMESPACE, threadId, switchSchema);
}

/** Сводка в треде выключена. */
export async function isDigestOff(
  deps: Pick<OrderCalcDeps, 'state'>,
  threadId: string,
): Promise<boolean> {
  return (await readDigestSwitch(deps.state, threadId))?.off === true;
}

/**
 * Выставить признак. Повтор с тем же значением ничего не пишет (идемпотентно, время первого
 * выставления сохраняется).
 * @returns изменилось ли состояние
 */
export async function writeDigestSwitch(
  store: WorkflowStateStore,
  threadId: string,
  off: boolean,
  meta: { now: Date; by: string },
): Promise<boolean> {
  const current = await readDigestSwitch(store, threadId);
  if ((current?.off ?? false) === off) return false;
  await writeState(store, ORDER_DIGEST_OFF_NAMESPACE, threadId, {
    off,
    setAt: meta.now.toISOString(),
    by: meta.by,
  });
  return true;
}

const inputSchema = z.object({
  enabled: z
    .boolean()
    .describe('false - сотрудник просит не присылать утреннюю сводку; true - просит включить'),
});
type SwitchInput = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  status: z.enum(['disabled', 'enabled']),
  /** Состояние изменилось (false - уже было так). */
  changed: z.boolean(),
  /** Ответ сотруднику: одна фраза, передай её без изменений. */
  message: z.string(),
});
type SwitchOutput = z.infer<typeof outputSchema>;

/**
 * Выключить или включить утреннюю сводку («План на день») для треда сотрудника. Исполняется
 * сразу, без подтверждений: это обратимая настройка рассылки, вернуть её можно той же фразой.
 */
export const setDigestEnabled = defineTool<SwitchInput, SwitchOutput, OrderCalcDeps>({
  name: SET_DIGEST_ENABLED_TOOL,
  description:
    'Включить или выключить утреннюю сводку («План на день») для этого чата. Вызывай СРАЗУ по ' +
    'прямой просьбе сотрудника: «не присылай сводку», «не отправляй мне эти планы каждый ' +
    'день», «отключи рассылку» - enabled=false; «включи сводку», «верни сводку» - ' +
    'enabled=true. Без переспросов и подтверждений: настройка обратима. Ответ сотруднику - ' +
    'ровно поле message одной фразой; обещать отключение или включение без этого вызова ' +
    'нельзя. Заявку по такой просьбе не заводи.',
  sideEffect: true,
  inputSchema,
  outputSchema,
  idempotencyKey: (input) => `digest-switch:${input.enabled ? 'on' : 'off'}`,
  // Повтор после смены состояния (выключил, включил, снова выключил) - новое действие.
  idempotencyPredecessor: async (_input, deps, threadId) =>
    predecessorOf({
      thread: stableHash(threadId),
      off: (await readDigestSwitch(deps.state, threadId))?.off ?? false,
    }),
  async execute(input, deps, context) {
    const userId = assertEmployeeChatTurn(context);
    const changed = await writeDigestSwitch(deps.state, context.threadId, !input.enabled, {
      now: deps.clock.now(),
      by: userId,
    });
    return input.enabled
      ? { status: 'enabled', changed, message: DIGEST_ON_REPLY }
      : { status: 'disabled', changed, message: DIGEST_OFF_REPLY };
  },
});

/** Объекты просьбы про рассылку: сводка, уведомления, напоминания. */
const DIGEST_OBJECT = /(?<!\p{L})(?:сводк|рассылк|уведомлен|напоминан)\p{L}*/u;
/** «Планы» как рассылка: только вместе с периодичностью («планы каждый день»). */
const PLANS_OBJECT = /(?<!\p{L})план(?:ы|ов|ам|ами|ах)(?!\p{L})/u;
/** Периодичность рассылки (опечатки вроде «каждый них» тоже). */
const PERIODIC = /(?<!\p{L})(?:кажд\p{L}*|ежедневн\p{L}*|по\s+утрам)(?!\p{L})/u;
/** Просьба прекратить, начать или переключить. */
const SWITCH_DIRECTIVE =
  /(?<!\p{L})(?:не\s+(?:присыла|отправля|высыла|шли|пиши|напомина|надо|нужн)\p{L}*|больше\s+не|перестан\p{L}*|хватит|нет\s+необходимост\p{L}*|(?:отключ|выключ|включ|останов|прекрат|возобнов|верн)\p{L}*)/u;

/**
 * Служебная просьба про настройки рассылки (сводка, уведомления, напоминания), а не заявка на
 * товар. Общее правило: объект рассылки + просьба прекратить/включить; «планы» считаются
 * рассылкой только с периодичностью («планы каждый день»). Названия товаров здесь не нужны.
 */
export function isServiceRequestText(text: string): boolean {
  const normalized = text.toLowerCase().replaceAll('ё', 'е');
  const object =
    DIGEST_OBJECT.test(normalized) || (PLANS_OBJECT.test(normalized) && PERIODIC.test(normalized));
  return object && SWITCH_DIRECTIVE.test(normalized);
}

/** Дополнение промпта: выключатель сводки и служебные просьбы (подключается вместе со сводкой). */
export const ORDER_CALC_DIGEST_SWITCH_PROMPT = `

Настройки утренней сводки («План на день»):
- Прямая просьба не присылать сводку («не присылай сводку», «не отправляй мне эти планы каждый
  день», «отключи рассылку») - СРАЗУ вызови setDigestEnabled с enabled=false, без переспросов
  и подтверждений. «Включи сводку», «верни сводку» - setDigestEnabled с enabled=true.
- После вызова ответь одной фразой - полем message из ответа инструмента, ничего не добавляя.
  Без успешного вызова не говори, что сводка отключена или включена, и не обещай этого.
- Просьба про настройки сводки, уведомлений, напоминаний - служебная, а не заявка на товар:
  saveIntakeRequest не вызывай, заметку о ней не записывай, заявку и новую задачу не заводи.`;

/** Отказ saveIntakeRequest, когда «заявка» на деле служебная просьба. */
export const SERVICE_REQUEST_REFUSAL =
  'Это служебная просьба про настройки сводки или уведомлений, а не заявка на товар: заявка ' +
  'не создана. Для сводки вызови setDigestEnabled (enabled=false - отключить, true - ' +
  'включить).';
