import {
  DomainError,
  resolveDelegationInitiator,
  type AccessPolicy,
  type ToolContext,
} from '@business-ai/core';
import { ACTION_WRITE_PRICE_BASE } from './access-actions';
import { PRICES_AGENT_ID } from './agents/prices/deps';
import { DISK_SYNC_THREAD_PREFIX } from './agents/prices/price-disk-sync';

/**
 * Право записи цен в общую базу (`prices.write_base`). Проверяется кодом в момент записи, а не
 * только когда агент её предлагает: между вопросом и ответом проходит время, а решает человек,
 * который отвечает. Правка собственного файла сотрудника и предложения (цены из чата и писем,
 * которые в базу не пишутся) права не требуют.
 */

/** `denied` - права нет или оно не настроено; `unavailable` - справочник или политика дали сбой. */
export type PriceWriteVerdict = 'allowed' | 'denied' | 'unavailable';

/** Причина решения политики, означающая сбой справочника, а не отказ сотруднику. */
const DIRECTORY_UNAVAILABLE = 'directory_unavailable';

/** Отказ сотруднику без права: коротко и с указанием, к кому обратиться. */
export const PRICE_WRITE_DENIED_TEXT =
  'Цены в базу не записаны: права менять цены в базе у вас нет. Обратитесь в отдел закупок.';
/** Временный сбой проверки: это не отказ, после восстановления справочника повтор пройдёт. */
export const PRICE_WRITE_UNAVAILABLE_TEXT =
  'Цены в базу не записаны: сейчас не удалось проверить ваше право. Повторите позже.';

/** Подсказка модели, когда предлагать запись в базу бессмысленно: отказ придёт на ответ «да». */
export const PRICE_BASE_READ_ONLY_NOTE =
  'У сотрудника нет права менять цены в базе: о поставщике и об обновлении базы не спрашивай, ' +
  'в базу ничего не пиши. Одной строкой скажи, что цены в базе не менялись и за их ' +
  'обновлением надо обратиться в отдел закупок.';

/** Кто просит запись: инициатор хода и тред, в котором он идёт. */
export type PriceWriteCaller = Pick<ToolContext, 'initiator' | 'threadId'>;

/** Где лежит политика доступа агента прайсов. */
interface PriceWriteDeps {
  access?: AccessPolicy | undefined;
}

/**
 * Право сотрудника на запись цен по id (без хода): для сообщений, которые бот шлёт сам.
 * Нет политики - отказ, любой сбой - `unavailable`.
 */
export async function employeePriceWriteVerdict(
  access: AccessPolicy | undefined,
  userId: string,
): Promise<PriceWriteVerdict> {
  if (access === undefined) return 'denied';
  const request = { userId, botId: PRICES_AGENT_ID, action: ACTION_WRITE_PRICE_BASE };
  try {
    if (access.decide === undefined) {
      return (await access.isAllowed(request)) ? 'allowed' : 'denied';
    }
    const decision = await access.decide(request);
    if (decision.allowed) return 'allowed';
    return decision.reason === DIRECTORY_UNAVAILABLE ? 'unavailable' : 'denied';
  } catch {
    return 'unavailable';
  }
}

/**
 * Плановый ход синхронизации диска: человека в нём нет, тред построен кодом. Это единственный
 * ход без сотрудника, которому разрешена запись цен: прочие плановые ходы (возобновление,
 * передача задачи без сотрудника) цен в базу не пишут, и пропускать их вслепую нельзя.
 */
export function isUnattendedDiskTurn(caller: PriceWriteCaller): boolean {
  const initiator = resolveDelegationInitiator(caller.initiator);
  return (
    initiator.kind === 'ok' &&
    initiator.userId === undefined &&
    caller.threadId.startsWith(DISK_SYNC_THREAD_PREFIX)
  );
}

/**
 * Вправе ли вызывающий записать цены в базу: сотрудник - по политике, без человека - только
 * плановая синхронизация диска. Неизвестный инициатор - отказ.
 */
export async function priceWriteVerdict(
  deps: PriceWriteDeps,
  caller: PriceWriteCaller,
): Promise<PriceWriteVerdict> {
  if (isUnattendedDiskTurn(caller)) return 'allowed';
  const initiator = resolveDelegationInitiator(caller.initiator);
  if (initiator.kind !== 'ok' || initiator.userId === undefined) return 'denied';
  return employeePriceWriteVerdict(deps.access, initiator.userId);
}

/**
 * Охрана записи цен в базу. Отказ - исключение, а не результат: рантайм ошибки не кэширует,
 * поэтому после выдачи права или восстановления справочника тот же вызов пройдёт заново.
 * @throws DomainError('access_denied') если права нет или его не удалось проверить.
 */
export async function assertMayWritePrices(
  deps: PriceWriteDeps,
  caller: PriceWriteCaller,
): Promise<void> {
  const verdict = await priceWriteVerdict(deps, caller);
  if (verdict === 'allowed') return;
  throw new DomainError(
    'access_denied',
    verdict === 'denied' ? PRICE_WRITE_DENIED_TEXT : PRICE_WRITE_UNAVAILABLE_TEXT,
  );
}
