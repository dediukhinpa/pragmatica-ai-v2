import { beforeEach, describe, expect, test } from 'bun:test';
import {
  EMPLOYEE_TEXT_NAMESPACE,
  noteEmployeeMessage,
} from '../../src/agents/documents/employee-messages';
import {
  authorTextKey,
  EMPLOYEE_TEXT_RETENTION_DAYS,
  EMPLOYEE_TEXT_STALE_SCOPE,
  forgetEmployeeText,
} from '../../src/request-intake-grounding';
import {
  appendClarification,
  loadClarifications,
  REQUEST_CLARIFICATIONS_NAMESPACE,
} from '../../src/agents/order-calc/request-clarifications';
import { setActiveRequest } from '../../src/agents/order-calc/active-request';
import { pragmatikaProject } from '../../src/project';
import { buildOrderDeps, ORDER_REQUEST, type OrderTestDeps } from '../agents/order-support';

/**
 * .82 R36 (поток 1): слова сотрудника хранятся не дольше переписки и уходят вместе с ней: по
 * сроку (30 суток без реплики) и при «Новом диалоге». Синтетика.
 */
const THREAD = 'order/777';
const OTHER_THREAD = 'order/778';
const MS_PER_DAY = 86_400_000;
const REQ = (id: string) => ({ ...ORDER_REQUEST, id });
let deps: OrderTestDeps;

beforeEach(async () => {
  deps = await buildOrderDeps({ request: null });
});

describe('слова сотрудника: срок и удаление', () => {
  test('срок задан манифестом проекта и короче общего (90 суток)', () => {
    const scope = pragmatikaProject.staleScopes.find(
      (item) => item.scope === EMPLOYEE_TEXT_STALE_SCOPE,
    );
    expect(scope?.retentionDays).toBe(EMPLOYEE_TEXT_RETENTION_DAYS);
    expect(EMPLOYEE_TEXT_RETENTION_DAYS).toBeLessThan(90);
  });

  test('чистка по сроку убирает записи треда и авторов', async () => {
    await noteEmployeeMessage(deps.state, THREAD, 'ручки зелёные');
    await noteEmployeeMessage(deps.state, authorTextKey(THREAD, 'u1'), 'ручки зелёные');
    const after = new Date(Date.now() + (EMPLOYEE_TEXT_RETENTION_DAYS + 1) * MS_PER_DAY);
    const removed = await deps.state.purgeStale(EMPLOYEE_TEXT_STALE_SCOPE, after);
    expect(removed).toBe(2);
    expect(await deps.state.get(EMPLOYEE_TEXT_NAMESPACE, THREAD)).toBeNull();
  });

  test('свежая запись по сроку не уходит', async () => {
    await noteEmployeeMessage(deps.state, THREAD, 'ручки зелёные');
    const before = new Date(Date.now() - MS_PER_DAY);
    expect(await deps.state.purgeStale(EMPLOYEE_TEXT_STALE_SCOPE, before)).toBe(0);
  });

  test('«Новый диалог» стирает слова треда и всех авторов, чужой тред остаётся', async () => {
    await noteEmployeeMessage(deps.state, THREAD, 'ручки зелёные');
    await noteEmployeeMessage(deps.state, authorTextKey(THREAD, 'u1'), 'ручки зелёные');
    await noteEmployeeMessage(deps.state, authorTextKey(THREAD, 'u2'), 'блокноты');
    await noteEmployeeMessage(deps.state, OTHER_THREAD, 'чужое');
    await noteEmployeeMessage(deps.state, authorTextKey(OTHER_THREAD, 'u1'), 'чужое');
    await forgetEmployeeText(deps.state, THREAD);
    for (const key of [THREAD, authorTextKey(THREAD, 'u1'), authorTextKey(THREAD, 'u2')]) {
      expect(await deps.state.get(EMPLOYEE_TEXT_NAMESPACE, key)).toBeNull();
    }
    expect(await deps.state.get(EMPLOYEE_TEXT_NAMESPACE, OTHER_THREAD)).not.toBeNull();
    expect(
      await deps.state.get(EMPLOYEE_TEXT_NAMESPACE, authorTextKey(OTHER_THREAD, 'u1')),
    ).not.toBeNull();
  });

  test('уточнения заявки: срок как у слов треда и удаление при «Новом диалоге» (R36)', async () => {
    expect(EMPLOYEE_TEXT_STALE_SCOPE.namespaces).toContain(REQUEST_CLARIFICATIONS_NAMESPACE);
    // Заявки заводим через активную запись: удаление идёт по ней и по ключам авторов.
    await deps.requests.save(REQ('r-own'));
    await deps.requests.save(REQ('r-author'));
    await deps.requests.save(REQ('r-other'));
    await setActiveRequest(deps, THREAD, 'r-own');
    await setActiveRequest(deps, authorTextKey(THREAD, 'u1'), 'r-author');
    await setActiveRequest(deps, OTHER_THREAD, 'r-other');
    for (const id of ['r-own', 'r-author', 'r-other']) {
      await appendClarification(deps, id, 'до 800 рублей');
    }
    const after = new Date(Date.now() + (EMPLOYEE_TEXT_RETENTION_DAYS + 1) * MS_PER_DAY);
    expect(await deps.state.purgeStale(EMPLOYEE_TEXT_STALE_SCOPE, after)).toBe(3);
    for (const id of ['r-own', 'r-author', 'r-other']) {
      await appendClarification(deps, id, 'до 800 рублей');
    }
    await forgetEmployeeText(deps.state, THREAD);
    expect(await loadClarifications(deps, 'r-own')).toEqual([]);
    expect(await loadClarifications(deps, 'r-author')).toEqual([]);
    expect(await loadClarifications(deps, 'r-other')).toEqual(['до 800 рублей']);
  });
});
