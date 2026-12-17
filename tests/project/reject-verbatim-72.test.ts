import { describe, expect, test } from 'bun:test';
import { loadRejectedSuppliers } from '../../src/agents/order-calc/request-clarifications';
import { saveProposal } from '../../src/agents/order-calc/state';
import { setActiveRequest } from '../../src/agents/order-calc/active-request';
import { noteRejectionByCode, parseRejectedNumbers } from '../../src/reject-intent';
import { REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Жалоба 11 (order/60, 15.12 12:51): «1, 3, 5- у этих поставщиков нет вязаных изделий» после
 * шорт-листа; отклонённые поставщики возвращались в следующий список.
 */

const THREAD = 'manager-thread';
const VERBATIM = '1, 3, 5- у этих поставщиков нет вязаных изделий';
const LIST_SIZE = 6;

describe('отказ по номерам с причиной «у этих поставщиков нет …»', () => {
  test('номера разбираются из дословной фразы', () => {
    expect(parseRejectedNumbers(VERBATIM)).toEqual([1, 3, 5]);
    expect(parseRejectedNumbers('1, 3, 5 - у этих поставщиков нет вязаных изделий')).toEqual([
      1, 3, 5,
    ]);
    expect(parseRejectedNumbers('2 и 4 - у этих поставщиков нет вязаных')).toEqual([2, 4]);
  });

  test('похожие, но неоднозначные фразы остаются модели', () => {
    expect(parseRejectedNumbers('1, 3 - у этих поставщиков нет, а у 2 есть')).toBeNull();
    expect(parseRejectedNumbers('у этих поставщиков нет вязаных изделий')).toBeNull();
    expect(parseRejectedNumbers('в наличии 5- штук нет')).toBeNull();
  });

  test('отказ записан кодом: 1, 3 и 5 больше не вернутся', async () => {
    const deps = await buildOrderDeps();
    await setActiveRequest(deps, THREAD, REQUEST_ID);
    await saveProposal(deps, {
      requestId: REQUEST_ID,
      version: 'v1',
      createdAt: deps.clock.now().toISOString(),
      managerThreadId: THREAD,
      entries: Array.from({ length: LIST_SIZE }, (_, i) => ({
        supplierId: `s${i + 1}`,
        name: `Поставщик ${i + 1}`,
        sources: ['knowledge' as const],
        score: 1,
        references: [],
      })),
      truncated: 0,
      sources: [],
    });
    expect(await noteRejectionByCode(deps, THREAD, VERBATIM)).toBe(true);
    const rejected = await loadRejectedSuppliers(deps, REQUEST_ID);
    expect(rejected.map((item) => item.id)).toEqual(['s1', 's3', 's5']);
  });
});
