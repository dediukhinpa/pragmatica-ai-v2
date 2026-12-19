import type { PurchaseRequest, RequestCriteria } from '../../kit/domain/models';
import { criteriaForItem } from '../../request-intake-grounding';
import { extractRequestCriteria } from '../../request-criteria';
import type { OrderCalcDeps } from './deps';
import { loadClarifications } from './request-clarifications';

/**
 * Критерии заявки с уточнениями сотрудника (ревью 18.12, п.7): «нет, не дороже 800 руб» после
 * принятия заявки заменяет прежний бюджет. Заявка не перезаписывается (id не меняется), уточнения
 * лежат отдельно, поэтому актуальные критерии считаются на чтении: поле из более позднего
 * уточнения заменяет поле заявки.
 */
function overridden(
  base: RequestCriteria | undefined,
  update: RequestCriteria,
): RequestCriteria {
  return { ...(base ?? {}), ...update };
}

/** Заявка с критериями, обновлёнными уточнениями; без уточнений - та же заявка. */
export async function withClarifiedCriteria(
  deps: Pick<OrderCalcDeps, 'state'>,
  request: PurchaseRequest,
): Promise<PurchaseRequest> {
  const clarifications = await loadClarifications(deps, request.id);
  if (clarifications.length === 0) return request;
  const names = request.items.map((item) => item.name);
  const items = request.items.map((item) => {
    let criteria = item.criteria;
    for (const text of clarifications) {
      const update =
        names.length === 1
          ? extractRequestCriteria(text)
          : criteriaForItem(item.name, names, [text]);
      if (update !== undefined) criteria = overridden(criteria, update);
    }
    return criteria === undefined ? item : { ...item, criteria };
  });
  return { ...request, items };
}
