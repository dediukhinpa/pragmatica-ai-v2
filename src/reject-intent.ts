import { activeRequestId } from './agents/order-calc/active-request';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import { rejectByNumbers } from './agents/order-calc/request-clarifications';
import { loadProposal } from './agents/order-calc/state';
import { MINUTE_MS } from './reply-grounding';

/**
 * Отказ по номерам списка, разобранный кодом (срочная 66). Однозначные формы реплики -
 * «1 и 2 не подходят», «1, 2 не подходят», «кроме 1 и 2», «убери 1 и 2» (после них допустим
 * хвост без цифр: «..., найди ещё») - записываются хуком входящих до хода модели, как и
 * `saveIntakeRequest`/`showMoreSuppliers`, через `rejectByNumbers`. Остальные формулировки и
 * случаи, когда списка или номера в нём нет, остаются модели.
 */

/**
 * Номера - один или перечисление «1 и 2», «1, 2» (после запятой пробел: «1,5» - не список).
 * Номер не длиннее двух цифр и не часть дробного числа.
 */
const NUMBER = String.raw`\d{1,2}(?![\d,.]*\d)`;
const NUMBERS = String.raw`(${NUMBER}(?:(?:,\s+|\s+и\s+|,\s+и\s+)${NUMBER})*)`;
/** Хвост - только команда «найти ещё»: пусто или «найди ещё», «покажи других», «ещё». */
const MORE = String.raw`(?:ещё|еще|других|другие|других\s+поставщиков|другие\s+варианты|` +
  String.raw`(?:ещё|еще)\s+(?:поставщиков|варианты|вариантов))`;
const TAIL = String.raw`(?:\s*[,;.!]?\s*(?:и\s+)?(?:(?:найди|покажи|подбери|дай)\s+)?${MORE})?` +
  String.raw`\s*[.!]?`;
const PATTERNS: readonly RegExp[] = [
  new RegExp(
    String.raw`^${NUMBERS}\s+(?:не\s+(?:подходят|подходит)|не\s+годятся|не\s+нужны)${TAIL}$`,
    'iu',
  ),
  new RegExp(String.raw`^(?:убери|убрать|исключи|исключить|удали)\s+${NUMBERS}${TAIL}$`, 'iu'),
  new RegExp(String.raw`^кроме\s+${NUMBERS}${TAIL}$`, 'iu'),
  // «1, 3, 5- у этих поставщиков нет вязаных изделий»: причина словами, без цифр и запятых
  // (жалоба 11); «а у 2 есть» и прочие смешанные формы остаются модели.
  new RegExp(
    String.raw`^${NUMBERS}\s*[-–—]\s*у\s+(?:этих|данных)\s+поставщиков\s+нет\s+` +
      String.raw`[\p{L}\s]+?${TAIL}$`,
    'iu',
  ),
];

const MINUTES_PER_HOUR = 60;
/** Сколько после сборки список считается последним показанным: час. */
const REJECT_LIST_MAX_AGE_MS = MINUTES_PER_HOUR * MINUTE_MS;

/** Номера отказа из реплики; null - форма неоднозначна или это не отказ. */
export function parseRejectedNumbers(text: string): number[] | null {
  const plain = text.trim().replace(/\s+/gu, ' ');
  for (const pattern of PATTERNS) {
    const match = pattern.exec(plain);
    if (match?.[1] === undefined) continue;
    const numbers = (match[1].match(/\d+/gu) ?? []).map(Number);
    return numbers.length > 0 && numbers.every((n) => n > 0) ? [...new Set(numbers)] : null;
  }
  return null;
}

/**
 * Записать отказ из реплики, если в треде есть активная заявка с показанным списком и все
 * номера в нём есть. Нет списка или номер вне списка - ничего не пишется (решает модель).
 */
export async function noteRejectionByCode(
  deps: OrderCalcDeps | undefined,
  threadId: string,
  text: string,
): Promise<boolean> {
  if (deps === undefined || threadId === '') return false;
  const numbers = parseRejectedNumbers(text);
  if (numbers === null) return false;
  const requestId = await activeRequestId(deps, threadId);
  if (requestId === null) return false;
  const proposal = await loadProposal(deps, requestId);
  if (proposal === null || numbers.some((number) => number > proposal.entries.length)) {
    return false;
  }
  // Список должен быть свежим (последний показанный в ходе): давний список - номера могли
  // относиться к другому, решает модель.
  const age = deps.clock.now().getTime() - Date.parse(proposal.createdAt);
  if (!(age >= 0 && age <= REJECT_LIST_MAX_AGE_MS)) return false;
  await rejectByNumbers(deps, requestId, numbers);
  return true;
}
