import { describe, expect, test } from 'bun:test';
import { MemoryWebPageReader } from '@business-ai/adapters';
import type { WebPage } from '@business-ai/core';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { createShortlistWebDetails } from '../../src/shortlist-web-details';
import { contactValuesFrom, fillSupplierList } from '../../src/supplier-list-fill';
import { buildDiscoveryWorld, employeeContext } from './supplier-discovery-support';

/**
 * Чужое не приписывается поставщику: номера служб доставки, надзора и сервисов звонков в подвале
 * сайта и сроки третьих лиц (партнёра, чужого завода). Данные выдуманные.
 */

const AT = '2026-12-12T08:00:00.000Z';
const OWN = '+7 (495) 128-45-67';
const ALIEN = '+7 (812) 333-22-11';

function phonesOf(footer: string): string[] {
  const html = `<!doctype html><html><body><p>Мебель на заказ</p>${footer}</body></html>`;
  const pages = [{ url: 'https://sosna.test/', text: '', html }];
  return contactValuesFrom(pages, 'https://sosna.test', 'ООО «Сосна»', AT, new Set(['phone'])).map(
    (value) => value.value,
  );
}

describe('чужие службы в подвале', () => {
  test.each([
    'Служба доставки',
    'Служба экспресс-доставки',
    'Транспортный отдел службы доставки',
    'Пункт выдачи заказов',
    'Росздравнадзор',
    'Федеральная служба по надзору',
    'Защита прав потребителей',
    'Колл-сервис',
    'Коллтрекинг',
    'Виртуальная АТС',
    'Приём входящих звонков',
  ])('«%s» рядом с номером или заголовком блока - номер не берётся', (label) => {
    const inLine = `<footer><p>Телефон: ${OWN}</p><p>${label}: ${ALIEN}</p></footer>`;
    expect(phonesOf(inLine)).toEqual(['+74951284567']);
    const inHeading =
      `<footer><div><div><div><h4>${label}</h4><p><a href="tel:1">${ALIEN}</a></p>` +
      `</div></div></div></footer>`;
    expect(phonesOf(inHeading)).toEqual([]);
  });

  test.each(['Отдел доставки', 'Колл-центр', 'Технадзор', 'Отдел продаж'])(
    '«%s» - свой номер остаётся',
    (label) => {
      expect(phonesOf(`<footer><p>${label}: ${OWN}</p></footer>`)).toEqual(['+74951284567']);
    },
  );
});

async function leadTimesOf(line: string): Promise<string[]> {
  const world = await buildDiscoveryWorld({ hitsBySearch: [] });
  const page: WebPage = { url: 'https://sosna.test/', text: `Фабрика Сосна\n${line}` };
  world.reader = new MemoryWebPageReader({ 'sosna.test': [page] }, {});
  world.deps.webPageReader = world.reader;
  world.deps.webDetails = createShortlistWebDetails(world.deps, {});
  const row: ShortlistEntry = {
    supplierId: 'sosna',
    name: 'ООО «Сосна»',
    sources: ['knowledge'],
    score: 1,
    references: [],
    kinds: ['stock'],
    website: 'sosna.test',
    contacts: '+7 495 765-43-21',
    email: 'info@sosna.test',
  };
  const wanted = { products: ['Стулья деревянные'], technology: '' };
  const fill = await fillSupplierList(world.deps, employeeContext(), [row], { wanted });
  return (fill.suppliers[0]?.values ?? [])
    .filter((value) => value.field === 'leadTime')
    .map((value) => value.value);
}

describe('чужой срок', () => {
  test.each([
    'Стулья деревянные: срок изготовления от завода-партнёра 14 дней',
    'Стулья деревянные: отгрузка со склада поставщика за 5 дней',
    'Стулья деревянные изготавливают наши партнёры, срок 10 дней',
    'Стулья деревянные: срок производителя 20 дней',
    'Стулья деревянные: партнёрское производство, срок изготовления 7 дней',
  ])('«%s» не берётся', async (line) => {
    expect(await leadTimesOf(line)).toEqual([]);
  });

  test.each([
    'Стулья деревянные: срок изготовления 10 рабочих дней',
    'Стулья деревянные от производителя, срок изготовления 7 дней',
  ])('«%s» берётся', async (line) => {
    expect(await leadTimesOf(line)).toEqual([line]);
  });
});
