import { z } from 'zod';
import { writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import { hasNegation, isQuestion, isStrictImperative } from './intent-strictness';
import { normalizeIntentText } from './supplier-discovery-intent';

/**
 * Намерение «анкета поставщиков» в реплике хода (patch-154). Бой, тред order/2508: «анкета» ->
 * «я вам уже отправляла…», «отправь повторно» -> «Анкета… отправлена повторно: 1093 поставщика,
 * 3 файла» - за один шаг, выгрузка `issueSupplierUpdateForm` не вызывалась. Выбора инструмента в
 * платформе нет, поэтому код распознаёт просьбу (хук входящих, только признаки, без текста) и
 * блоком хода требует вызвать выгрузку; страховка итога (`tool-summary-guard.ts`) ловит
 * «анкета отправлена» без вызова, если требование не помогло.
 */

/** Пространство состояния: признаки последней реплики об анкете; ключ - тред чата. */
export const FORM_INTENT_NAMESPACE = 'order-calc:form-intent';
/** Стабильное имя системного блока-требования. */
export const FORM_FORCE_BLOCK_ID = 'force_supplier_form';

const MINUTE_MS = 60_000;
/**
 * Сколько действует признак: реплика текущего хода (самый долгий ход с ожиданием очередей - до
 * 45 мин) и окно, в котором «отправь повторно» относится к недавней просьбе об анкете.
 */
export const FORM_INTENT_MAX_AGE_MS = 45 * MINUTE_MS;

/** Слово «анкета» в любой форме. */
const FORM_MARKER = /(?<!\p{L})анкет\p{L}*/u;
/** Глаголы отправки в просьбе: «отправь», «пришли», «скинь», «вышли», «выгрузи». */
const SEND = '(?:отправ|пришл|присыл|скин|вышл|выгруз)';
/** «Отправь повторно», «пришли ещё раз», «заново скинь». */
const RESEND_MARKERS: readonly RegExp[] = [
  new RegExp(String.raw`(?<!\p{L})${SEND}\p{L}*(?: \p{L}+)? (?:повторно|еще раз|заново)`, 'u'),
  new RegExp(String.raw`(?<!\p{L})(?:повторно|еще раз|заново) ${SEND}\p{L}*`, 'u'),
];

/** Блок хода: требование вызвать выгрузку анкеты. */
export const FORM_FORCE_TEXT =
  '[Справка системы: в реплике этого хода сотрудник говорит об анкете поставщиков или просит ' +
  'отправить её повторно.] Если сотрудник просит прислать анкету (в том числе повторно), вызови ' +
  'issueSupplierUpdateForm до ответа: файл отправляет только он, прошлая отправка из истории ' +
  'не в счёт. Не пиши, что анкета отправлена, без этого вызова в этом ходе.';

const formIntentSchema = z.object({
  /** Реплика этого хода просит анкету (или повтор недавней анкеты). */
  pending: z.boolean(),
  /** Когда записана реплика (часы приложения). */
  at: z.string().min(1),
  /** Когда в последний раз сотрудник говорил об анкете: окно для «отправь повторно». */
  lastFormAt: z.string().optional(),
  /** Реплика - «отправь повторно» без слова «анкета» (patch-157); старые записи - нет. */
  resend: z.boolean().optional(),
  /**
   * Реплика - строгое повеление без отрицания и вопроса (patch-170): повтор прошлой выгрузки
   * кодом открывает только она. «Не отправляй повторно», «почему отправила повторно?» - ход
   * модели. Старые записи без поля - нет.
   */
  strict: z.boolean().optional(),
  /** В реплике нет отрицания и вопроса (patch-170): иначе анкету кодом не отправляем. */
  plain: z.boolean().optional(),
});
type FormIntent = z.infer<typeof formIntentSchema>;

/** Есть ли в реплике слово «анкета». */
export function hasFormMarker(text: string): boolean {
  return FORM_MARKER.test(normalizeIntentText(text));
}

/** Есть ли в реплике просьба отправить повторно. */
export function hasResendMarker(text: string): boolean {
  const normalized = normalizeIntentText(text);
  return RESEND_MARKERS.some((marker) => marker.test(normalized));
}

const fresh = (at: string | undefined, now: Date): boolean =>
  at !== undefined && now.getTime() - Date.parse(at) <= FORM_INTENT_MAX_AGE_MS;

/** Записать признаки реплики (зовёт хук входящих сообщений). Каждая реплика перезаписывает. */
export async function noteFormIntent(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  const parsed = formIntentSchema.safeParse(await store.get(FORM_INTENT_NAMESPACE, threadId));
  const lastFormAt = parsed.success ? parsed.data.lastFormAt : undefined;
  const form = hasFormMarker(text);
  const resend = !form && hasResendMarker(text) && fresh(lastFormAt, now);
  const at = now.toISOString();
  const record: FormIntent = {
    pending: form || resend,
    resend,
    strict: isStrictImperative(text),
    plain: !hasNegation(text) && !isQuestion(text),
    at,
    ...(form ? { lastFormAt: at } : lastFormAt === undefined ? {} : { lastFormAt }),
  };
  // Запись `done`: ретенция уберёт её по сроку хранения состояния.
  await writeState(store, FORM_INTENT_NAMESPACE, threadId, record, { done: true });
}

/** Просит ли реплика текущего хода анкету (свежая запись хука). */
export async function pendingFormRequest(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<boolean> {
  const parsed = formIntentSchema.safeParse(await store.get(FORM_INTENT_NAMESPACE, threadId));
  return parsed.success && parsed.data.pending && fresh(parsed.data.at, now);
}

/** Какая просьба об анкете в реплике хода: «анкета», «отправь повторно» после неё или никакая. */
export async function formCallKind(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<'form' | 'resend' | undefined> {
  const parsed = formIntentSchema.safeParse(await store.get(FORM_INTENT_NAMESPACE, threadId));
  if (!parsed.success || !parsed.data.pending || !fresh(parsed.data.at, now)) return undefined;
  // patch-170: отрицание или вопрос - ход модели. Повтор прошлой выгрузки без модели - только
  // по строгому повелению; «анкета» - через ответ модели send (она и подтверждает просьбу).
  if (parsed.data.resend === true) return parsed.data.strict === true ? 'resend' : undefined;
  return parsed.data.plain === true ? 'form' : undefined;
}

/**
 * Аргументы последней выгрузки анкеты треда (patch-157): «отправь повторно» повторяет ровно её,
 * без модели. Только условия выборки (группа, бренд, листы), значений из базы здесь нет.
 */
export const FORM_LAST_ARGS_NAMESPACE = 'order-calc:form-last-args';

const lastArgsSchema = z.object({
  args: z.record(z.string(), z.unknown()),
  at: z.string().min(1),
});

/** Записать аргументы выгрузки анкеты, отправленной в тред. */
export async function saveFormArgs(
  store: WorkflowStateStore,
  threadId: string,
  args: Record<string, unknown>,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  const record = { args, at: now.toISOString() };
  await writeState(store, FORM_LAST_ARGS_NAMESPACE, threadId, record, { done: true });
}

/** Аргументы последней выгрузки в окне «отправь повторно» или null. */
export async function loadFormArgs(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<Record<string, unknown> | null> {
  const parsed = lastArgsSchema.safeParse(await store.get(FORM_LAST_ARGS_NAMESPACE, threadId));
  if (!parsed.success || !fresh(parsed.data.at, now)) return null;
  return parsed.data.args;
}
