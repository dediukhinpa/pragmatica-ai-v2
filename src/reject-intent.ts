import { activeRequestId } from './agents/order-calc/active-request';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import { rejectByNumbers } from './agents/order-calc/request-clarifications';
import { loadProposal } from './agents/order-calc/state';

/**
 * Отказ по номерам списка, разобранный кодом (срочная 66). Однозначные формы реплики -
 * «1 и 2 не подходят», «1, 2 не подходят», «кроме 1 и 2», «убери 1 и 2» (после них допустим
 * хвост без цифр: «..., найди ещё») - записываются хуком входящих до хода модели, как и
 * `saveIntakeRequest`/`showMoreSuppliers`, через `rejectByNumbers`. Остальные формулировки и
 * случаи, когда списка или номера в нём нет, остаются модели.
 */

/** Один номер, перечисление через запятую и «и». */
const NUMBERS = String.raw`(\d{1,2}(?:\s*(?:,|и)\s*\d{1,2})*)`;
/** Хвост без цифр: «найди ещё», «покажи других». */
const TAIL = String.raw`(?:\s*[,.;!]?\s*(?:и\s+)?[^\d]*)?`;
const PATTERNS: readonly RegExp[] = [
  new RegExp(
    String.raw`^${NUMBERS}\s+(?:не\s+(?:подходят|подходит)|не\s+годятся|не\s+нужны)${TAIL}$`,
    'iu',
  ),
  new RegExp(String.raw`^(?:убери|убрать|исключи|исключить|удали)\s+${NUMBERS}${TAIL}$`, 'iu'),
  new RegExp(String.raw`^кроме\s+${NUMBERS}${TAIL}$`, 'iu'),
];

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
  await rejectByNumbers(deps, requestId, numbers);
  return true;
}
