import { describe, expect, test } from 'bun:test';

import { confirmCardsOnSite } from '../../src/card-site-proof';
import { employeeContext, buildDiscoveryWorld } from './supplier-discovery-support';

/**
 * R13 (D22): карточка по редкому определению подтверждается страницами собственного сайта.
 * Сайты и тексты выдуманные, меню собрано по составу пунктов реальных сайтов.
 */

const POSITION = 'календари с объемными шапками';
const page = (host: string, lines: string[]) => ({
  [host]: [{ url: `https://${host}/`, text: lines.join('\n') }],
});

const SITES = {
  ...page('studio.test', [
    'Услуги типографии',
    'Квартальные календари с постером из объемного пластика',
    'Магниты',
    'Производство полного цикла от разработки дизайна до финишной сборки.',
  ]),
  ...page('pack.test', [
    'Бумажные пакеты',
    'Коробки и упаковка',
    'Производство упаковки на заказ для магазинов и производителей.',
    'Доставка по городу и области, самовывоз со склада.',
  ]),
  ...page('print.test', [
    'Календари квартальные',
    'Визитки и листовки',
    'Объемные буквы для вывесок',
    'Производство рекламной продукции для компаний и магазинов.',
  ]),
};

async function run(targets: Array<{ cardId: string; website: string }>) {
  const world = await buildDiscoveryWorld({ hitsBySearch: [], pages: SITES });
  const found = await confirmCardsOnSite(
    world.deps,
    employeeContext(),
    targets.map((target) => ({ ...target, positions: [POSITION] })),
  );
  return Object.fromEntries([...found].map(([id, value]) => [id, value.proof]));
}

describe('confirmCardsOnSite', () => {
  test('студия: exact, упаковочная: нет, типография с «объёмными буквами»: similar', async () => {
    expect(
      await run([
        { cardId: 'studio', website: 'https://studio.test' },
        { cardId: 'pack', website: 'https://pack.test' },
        { cardId: 'print', website: 'https://print.test' },
      ]),
    ).toEqual({ studio: 'exact', print: 'similar' });
  });

  test('сайт не открылся - не подтверждена', async () => {
    expect(await run([{ cardId: 'dead', website: 'https://dead.test' }])).toEqual({});
  });

  test('у карточки адрес с www, сайт открывается без www - подтверждена', async () => {
    expect(await run([{ cardId: 'studio', website: 'https://www.studio.test' }])).toEqual({
      studio: 'exact',
    });
  });

  test('сверх лимита проверки - не подтверждена', async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      cardId: `s${i}`,
      website: 'https://studio.test',
    }));
    expect(Object.keys(await run(many))).toHaveLength(6);
  });
});
