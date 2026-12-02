import { beforeEach, describe, expect, test } from 'bun:test';
import {
  runSupplierCrmPass,
  type SupplierCrmSyncOptions,
} from '../../src/agents/suppliers/crm-sync';
import {
  SUPPLIER_CRM_SYNC_AUTHOR,
  crmCardClarify,
} from '../../src/agents/suppliers/crm-sync-apply';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { INN_ALPHA } from './suppliers-support';
import { OPTIONS, build, company, seed, type World } from './suppliers-crm-sync-support';

/**
 * Карточки, которые завёл проход CRM: тип и вид код не угадывает и в карточку не пишет, а
 * проход каждый раз называет, что у них ещё не указано (решение владельца 02.12). Данные
 * синтетические.
 */

let world: World;
beforeEach(() => {
  world = build();
});

const run = (options: SupplierCrmSyncOptions = {}) =>
  runSupplierCrmPass(world.deps, { ...OPTIONS, ...options });

async function cardOf(id: string): Promise<SupplierCard> {
  const card = await world.suppliers.getCard(id);
  if (card === null) throw new Error('нет карточки');
  return card;
}

/** Сотрудник правит карточку: задаёт типы и (или) виды. */
async function edit(id: string, patch: Partial<SupplierCard>): Promise<void> {
  await world.suppliers.saveCard({ ...(await cardOf(id)), ...patch });
}

/** Первая ночь: компания из CRM заводит карточку; возвращает её id. */
async function createdByCrm(): Promise<string> {
  world.crm.set(company(1, 1, { title: 'Альфа Завод' }));
  const result = await run();
  const [item] = result.items;
  expect(item).toMatchObject({ action: 'created', clarify: ['type', 'kind'] });
  const id = item?.supplierId;
  if (id === undefined || id === null) throw new Error('нет карточки');
  return id;
}

/** Следующая ночь: компания та же, в CRM ничего не изменилось. */
async function nextNight(): Promise<string[] | undefined> {
  world.crm.set(company(1, 2, { title: 'Альфа Завод' }));
  const result = await run();
  expect(result.items[0]?.action).toBe('unchanged');
  return result.items[0]?.clarify;
}

describe('новая карточка из CRM: что уточнить', () => {
  test('тип и вид не заданы: проход их не угадывает и в карточку не пишет', async () => {
    const id = await createdByCrm();
    const card = await cardOf(id);
    expect(card.createdBy).toBe(SUPPLIER_CRM_SYNC_AUTHOR);
    expect(card.statuses).toBeUndefined();
    expect(card.supplierKinds).toBeUndefined();
    // Без правок сотрудника следующая ночь называет то же самое.
    expect(await nextNight()).toEqual(['type', 'kind']);
  });

  test('задан только тип - остаётся вид; задан только вид - остаётся тип', async () => {
    const id = await createdByCrm();
    await edit(id, { statuses: ['active'], status: 'active' });
    expect(await nextNight()).toEqual(['kind']);
    await edit(id, { statuses: undefined, status: 'new', supplierKinds: ['stock'] });
    expect(await nextNight()).toEqual(['type']);
  });

  test('заданы и тип, и вид - уточнять нечего', async () => {
    const id = await createdByCrm();
    await edit(id, { statuses: ['new'], status: 'new', supplierKinds: ['contract'] });
    expect(await nextNight()).toEqual([]);
  });

  test('прежний единственный тип «действующий» или «не действующий» тип не просит', async () => {
    const id = await createdByCrm();
    await edit(id, { statuses: undefined, status: 'inactive' });
    expect(await nextNight()).toEqual(['kind']);
    await edit(id, { statuses: undefined, status: 'active', supplierKinds: ['branding'] });
    expect(await nextNight()).toEqual([]);
  });

  test('дополнение из CRM считает по карточке после записи', async () => {
    const id = await createdByCrm();
    await edit(id, { statuses: ['active'], status: 'active' });
    world.crm.set(company(1, 2, { title: 'Альфа Завод', websites: ['https://alfa.test'] }));
    const result = await run();
    expect(result.items[0]).toMatchObject({ action: 'enriched', clarify: ['kind'] });
  });

  test('пробный проход называет то же, ничего не записав', async () => {
    world.crm.set(company(1, 1, { title: 'Альфа Завод' }));
    const result = await run({ dryRun: true });
    expect(result.items[0]).toMatchObject({ action: 'created', clarify: ['type', 'kind'] });
    expect(await world.suppliers.searchCards({ limit: 5 })).toEqual([]);
  });
});

describe('карточки, которые завёл не проход', () => {
  test('прежняя карточка без типа и вида в пункт не попадает', async () => {
    const card = await seed(world, { name: 'Вега Трейд', inn: INN_ALPHA });
    expect(card.supplierKinds).toBeUndefined();
    world.crm.set(company(10, 1, { title: card.name, inn: INN_ALPHA }));
    const result = await run();
    expect(result.items[0]).toMatchObject({ supplierId: card.id, clarify: [] });
  });

  test('компания без карточки (нет названия): карточку не читали, поля нет', async () => {
    world.crm.set(company(1, 1, { title: '' }));
    const result = await run();
    expect(result.items[0]?.action).toBe('noName');
    expect(result.items[0]).not.toHaveProperty('clarify');
  });

  test('crmCardClarify: автор не проход - пусто при любых типе и виде', () => {
    const base = { status: 'new' as const, statuses: undefined, supplierKinds: undefined };
    expect(crmCardClarify({ ...base, createdBy: 'u-100' })).toEqual([]);
    expect(crmCardClarify({ ...base, createdBy: undefined })).toEqual([]);
    expect(crmCardClarify({ ...base, createdBy: SUPPLIER_CRM_SYNC_AUTHOR })).toEqual([
      'type',
      'kind',
    ]);
  });
});
