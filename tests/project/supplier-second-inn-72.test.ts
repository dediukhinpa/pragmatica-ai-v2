import { beforeEach, describe, expect, test } from 'bun:test';
import { lookupSupplierInBase } from '../../src/agents/suppliers/supplier-lookup';
import { type SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  INN_ALPHA,
  INN_BETA,
  INN_GAMMA,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  turnContext,
  type SupplierWorld,
} from '../agents/suppliers-support';

/**
 * Жалоба 13 (order/60, 16.12 08:11-08:19): «есть ли у ИП ... ИНН ... еще Юридические лица?» -
 * по ИНН второго юрлица (поле «Все юридические лица») карточка не находилась. Данные выдуманные.
 */

let world: SupplierWorld;
const NAME = 'ИП Вымышленов Пётр Петрович';

function card(id: string, name: string, extra: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...extra,
  };
}

beforeEach(async () => {
  world = buildSupplierWorld();
  await world.suppliers.saveCard(
    card('s1', NAME, {
      inn: INN_ALPHA,
      legalEntities: [
        { name: NAME, inn: INN_ALPHA },
        { name: 'ИП Вымышленова Анна Ивановна', inn: INN_BETA },
      ],
    }),
  );
});

const lookup = (input: { name?: string; inn?: string }) =>
  lookupSupplierInBase.execute(input, world.host, turnContext(USER_A, THREAD_A));

describe('поиск поставщика по ИНН любого из его юрлиц', () => {
  test('ИНН основного юрлица находит карточку', async () => {
    expect((await lookup({ inn: INN_ALPHA })).status).toBe('found');
  });

  test('ИНН второго юрлица из поля «Все юридические лица» находит ту же карточку', async () => {
    // Запрос сотрудника дословно (ИНН выдуманный): ИНН берётся из текста запроса.
    const ask = `есть ли у ${NAME} ИНН ${INN_BETA} еще Юридические лица?`;
    const out = await lookup({ inn: /\d{10,12}/u.exec(ask)?.[0] ?? '' });
    expect(out.status).toBe('found');
    expect(out.card?.id).toBe('s1');
  });

  test('чужой ИНН карточку не находит', async () => {
    expect((await lookup({ inn: INN_GAMMA })).status).not.toBe('found');
  });
});
