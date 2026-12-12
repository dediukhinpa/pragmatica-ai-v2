import { describe, expect, test } from 'bun:test';
import type { HttpTransport } from '@business-ai/adapters';
import { createDecodingWebPageReader } from '../../src/adapters/decoding-web-page-reader';
import {
  DISCOVERY_PLACE_SEARCHES_PER_CALL,
  findSuppliersForBase,
} from '../../src/supplier-discovery';
import { loadDiscoveryState } from '../../src/supplier-discovery-state';
import { supplierListMessages } from '../../src/supplier-list-format';
import {
  THREAD,
  buildDiscoveryWorld,
  employeeContext,
  hit,
  sentTexts,
  type DiscoveryWorld,
} from './supplier-discovery-support';

/**
 * Регион в поиске кандидатов для базы (fix/candidate-region), сценарий боя 11.12: «в
 * Челябинске» выдало шесть фирм, в Челябинске - одна. Сайты - html через настоящий читатель
 * проекта (подменена только сеть). Данные выдуманные: домены `.test`.
 */

const QUERY = 'металлоконструкции';
const HEAD = '<!doctype html><html><head><meta charset="utf-8"><title>Сайт</title></head>';
const FILLER =
  '<section><p>Изготовление металлоконструкций любой сложности. Собственное производство, ' +
  'работаем с юридическими лицами, гарантия качества.</p></section>';

function site(legal: string, header: string, footer: string, body = ''): string {
  return (
    `${HEAD}<body><header><p>${legal}</p>${header}</header>` +
    `<main>${FILLER}${body}${FILLER}</main><footer>${footer}</footer></body></html>`
  );
}

/** Сайты боя: Пермь, Москва с кодом 351, мобильный 918, без города, отзыв, местный. */
const BATTLE: Readonly<Record<string, string>> = {
  'perm-metal.test': site(
    'ООО «Пермь-Металл»',
    '<p>Тел.: +7 (342) 211-22-33</p>',
    '<p>Адрес: г. Пермь, ул. Мира, 1</p>',
  ),
  'moskva-konst.test': site(
    'ООО «Москонст»',
    '<p>Телефон: +7 (351) 222-33-44</p>',
    '<p>Адрес: 123456, г. Москва, ул. Тверская, 1</p>',
  ),
  'mobil-svarka.test': site('ООО «Сварка-Юг»', '<p>Звоните: +7 918 555-12-34</p>', ''),
  'bez-goroda.test': site('ООО «Безадрес»', '', '<p>© Безадрес</p>'),
  'otzyv-ekb.test': site(
    'ООО «Урал-Конструкция»',
    '',
    '<p>Адрес: г. Екатеринбург, ул. Ленина, 1</p>',
    '<h2>Отзывы</h2><p>Заказывали в Челябинск ангар, доставили в г. Челябинск, ' +
      'ул. Героев Танкограда - спасибо!</p><p>Доставка: Челябинск, Курган, Тюмень</p>',
  ),
  'chel-metall.test': site(
    'ООО «Челмет»',
    '<p>Телефон: +7 (351) 700-12-34</p>',
    '<p>Адрес: 454000, г. Челябинск, Свердловский пр-т, 5</p>',
  ),
};

/** Ещё два местных - во втором поиске. */
const MORE: Readonly<Record<string, string>> = {
  'kopeisk-chel.test': site(
    'ООО «Южуралмет»',
    '',
    '<p>Наш адрес: Челябинск, ул. Энтузиастов, 3</p>',
  ),
  'chel-sklad.test': site(
    'ООО «Склад-74»',
    '',
    '<p>Офис и склад: г. Челябинск, ш. Металлургов, 7</p>',
  ),
};

function useRealReader(world: DiscoveryWorld, pages: Readonly<Record<string, string>>): void {
  const transport: HttpTransport = async ({ url }) => {
    const html = url.pathname === '/' ? pages[url.hostname] : undefined;
    const bytes = html === undefined ? new Uint8Array() : new TextEncoder().encode(html);
    return {
      status: html === undefined ? 404 : 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: (async function* body() {
        yield bytes;
      })(),
      close() {},
    };
  };
  world.deps.webPageReader = createDecodingWebPageReader(
    { timeoutMs: 5000, maxBytes: 2_000_000 },
    { transport, resolver: async () => [{ address: '93.184.216.34', family: 4 }] },
  );
}

const hitsOf = (pages: Readonly<Record<string, string>>) =>
  Object.keys(pages).map((host) => hit(host, host, 'Металлоконструкции'));

async function find(world: DiscoveryWorld, region: string, count?: number) {
  return findSuppliersForBase.execute(
    { query: QUERY, region, ...(count === undefined ? {} : { count }) },
    world.deps,
    employeeContext(),
  );
}

describe('регион просьбы: местные - подтверждённые адресом или телефоном фирмы', () => {
  test('бой 11.12: местный первым отдельным блоком, остальные с честной пометкой', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [hitsOf(BATTLE)] });
    useRealReader(world, BATTLE);
    const out = await find(world, 'в Челябинске', 6);
    expect(out.status).toBe('found');
    expect(out.confirmedInRegion).toBe(1);
    expect(out.shown[0]).toMatchObject({ number: 1, name: 'ООО «Челмет»', inRegion: true });
    expect(out.shown.filter((item) => item.inRegion === true)).toHaveLength(1);
    expect(out.message).toContain(
      'Подтверждено в Челябинске по адресу или телефону фирмы: 1 из 6',
    );
    // Местных мало - добор вторым поиском; выдача кончилась - дальше не ищет.
    expect(world.searches).toHaveLength(2);
    expect(DISCOVERY_PLACE_SEARCHES_PER_CALL).toBe(3);
    expect(world.searches[0]).toBe(`${QUERY} Челябинск`);
    const [list = ''] = sentTexts(world.deps);
    expect(list).toContain('**Подтверждено в Челябинске (адрес или телефон фирмы): 1**');
    expect(list).toContain('**1. ООО «Челмет»** · в Челябинске: адрес на сайте');
    expect(list).toContain('Не подтверждено в Челябинске - другой город или город не найден: 5');
    expect(list).toContain('· другой город: Пермь');
    expect(list).toContain('· противоречие: адрес - Москва, телефон местный');
    expect(list).toContain('Противоречие: Адрес на сайте - Москва, а телефон фирмы с кодом 351');
    expect(list).toContain('· другой город: Екатеринбург');
    expect(list.match(/· город не подтверждён/gu)).toHaveLength(2);
    // Местный стоит первым и в списке, и по номеру: номера идут 1, 2, 3 по показу.
    expect(list.indexOf('ООО «Челмет»')).toBeLessThan(list.indexOf('Пермь-Металл'));
    const numbers = [...list.matchAll(/\*\*(\d+)\. /gu)].map((match) => Number(match[1]));
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6]);
    // Город карточки - из адреса фирмы, а не из отзыва.
    const state = await loadDiscoveryState(world.deps.state, THREAD, world.deps.clock.now());
    const ekb = state?.candidates.find((item) => item.website.includes('otzyv-ekb'));
    expect(ekb?.city).toBe('Екатеринбург');
  });

  test('добор: местных не хватило - ещё поиск, найденные местные встают первыми', async () => {
    const pages = { ...BATTLE, ...MORE };
    const world = await buildDiscoveryWorld({ hitsBySearch: [hitsOf(BATTLE), hitsOf(MORE)] });
    useRealReader(world, pages);
    const out = await find(world, 'челябинские', 3);
    expect(out.confirmedInRegion).toBe(3);
    expect(out.shown.map((item) => item.inRegion)).toEqual([true, true, true]);
    expect(world.searches).toHaveLength(2);
    // Не местные не потеряны: «покажи ещё» покажет их без нового поиска.
    expect(out.remaining).toBeGreaterThan(0);
  });

  test('просьба о субъекте: город субъекта и телефон с его кодом - местные', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [hitsOf(BATTLE)] });
    useRealReader(world, BATTLE);
    const out = await find(world, 'по Челябинской области', 6);
    expect(world.searches[0]).toBe(`${QUERY} Челябинская область`);
    // Челмет (адрес и код 351); Москонст - адрес в Москве при коде 351: противоречие.
    expect(out.confirmedInRegion).toBe(1);
  });

  test('широкий регион не проверяется: список с пометкой, без деления', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [hitsOf(BATTLE)] });
    useRealReader(world, BATTLE);
    const out = await find(world, 'Урал', 6);
    expect(out.confirmedInRegion).toBeUndefined();
    const [list = ''] = sentTexts(world.deps);
    expect(list).toContain('Регион «Урал» слишком широкий для проверки');
    expect(list).not.toContain('Подтверждено');
  });
});

describe('строка группы в общем виде списка', () => {
  const list = {
    lead: 'Список:',
    items: [
      { number: 1, name: 'А', heading: 'Подтверждено:', fields: [] },
      { number: 2, name: 'Б', fields: [] },
    ],
  };

  test('текстом - жирной строкой перед первой карточкой группы', () => {
    const [message] = supplierListMessages(list, false);
    expect(message?.text).toBe('Список:\n\n**Подтверждено:**\n\n**1. А**\n\n**2. Б**');
  });

  test('блоками - сообщением перед карточкой, у остальных карточек её нет', () => {
    const [message] = supplierListMessages(list, true);
    const texts = (message?.blocks ?? []).flatMap((block) =>
      block.kind === 'message' ? [block.text] : [],
    );
    expect(texts).toEqual(['[B]Подтверждено:[/B]', '[B]1. А[/B]', '[B]2. Б[/B]']);
  });
});
