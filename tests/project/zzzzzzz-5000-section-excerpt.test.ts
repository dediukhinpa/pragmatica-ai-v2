import { describe, expect, test } from 'bun:test';
import type { FileSource } from '@business-ai/core';
import { searchDiskContentOn } from '../../src/agents/order-calc/search-disk-content';
import {
  asksAboutPrice,
  sectionExcerpt,
  sectionText,
  type SectionAwareKnowledge,
} from '../../src/knowledge-section';
import { closeKnowledgeForSupplierSearch } from '../../src/supplier-search-closed';
import { buildOrderDeps } from '../agents/order-support';

/**
 * S6.2 (R20): слайд лежит в двух соседних фрагментах с одним заголовком, цена - во втором;
 * поиск отдаёт первый, и цена в ответ не попадала. Фрагменты синтетические.
 */
const FILE = 'produkciya/Каталоги/Календари 2026.pptx';
const HEAD = '## Слайд 6: Календарь с объёмным пластиковым постером';
const FIRST = [
  HEAD,
  '',
  '[изображение пропущено]',
  '',
  `Формат: ${'описание материала и размеров '.repeat(14)}`,
  'Доплата за печать:',
].join('\n');
const SECOND = [
  HEAD,
  'пантоны и лак: + 10 % к стоимости при малом тираже.',
  '| | Тираж | 100 шт | 300 шт | 500 шт |',
  '|---|---|---|---|',
  '| | Цена за 1 шт с НДС | 1743,00 | 1607,00 | 1471,00 |',
  '',
  '## Слайд 7: Другой календарь',
].join('\n');
const OTHER = '## Слайд 5: Календарь с бумажным постером\nФормат: малый.';
const CHUNKS = [
  { index: 4, content: OTHER },
  { index: 5, content: FIRST },
  { index: 6, content: SECOND },
];
const QUERY = 'цены на календарь с постером из объёмного пластика';

describe('S6.2: раздел целиком', () => {
  test('sectionText склеивает соседей с тем же заголовком и обрезает чужой раздел', () => {
    const text = sectionText(CHUNKS, 5) ?? '';
    expect(text).toContain('1743,00');
    expect(text).toContain('Формат');
    expect(text).not.toContain('Слайд 7');
    expect(text).not.toContain('Слайд 5');
    expect(text).not.toContain('изображение пропущено');
    expect(text.split(HEAD).length).toBe(2);
  });

  test('перекрытие соседних фрагментов в разделе не дублируется', () => {
    const overlap = 'полноцветную печать, металлизированные пантоны, трафаретный лак';
    const text =
      sectionText(
        [
          { index: 1, content: `${HEAD}\nНачало. ${overlap}` },
          { index: 2, content: `${HEAD}\n${overlap} Конец.` },
        ],
        1,
      ) ?? '';
    expect(text.split(overlap).length).toBe(2);
    expect(text).toContain('Конец.');
  });

  test('фрагмент без заголовка раздела не расширяется', () => {
    expect(sectionText([{ index: 0, content: 'просто текст без заголовка' }], 0)).toBeUndefined();
  });

  test('спрашивают о цене - блок цен не отрезается, объём в пределах потолка', () => {
    const section = sectionText(CHUNKS, 5) ?? '';
    const cut = sectionExcerpt(section, 400, true);
    expect(cut.length).toBeLessThanOrEqual(400);
    for (const price of ['1743,00', '1607,00', '1471,00']) expect(cut).toContain(price);
    expect(cut).toContain('Тираж');
    const plain = sectionExcerpt(section, 400, false);
    expect(plain).not.toContain('1743');
    expect(asksAboutPrice(QUERY)).toBe(true);
    expect(asksAboutPrice('найди календарь')).toBe(false);
  });

  async function setup(withSection: boolean) {
    const deps = await buildOrderDeps({ request: null });
    const inner: SectionAwareKnowledge = {
      search: async () => [{ documentId: FILE, snippet: FIRST, score: 1 }],
      ...(withSection
        ? { sectionOf: async () => sectionText(CHUNKS, 5) }
        : {}),
    };
    deps.knowledge = closeKnowledgeForSupplierSearch(inner);
    deps.diskFiles = { list: async () => [] } as unknown as FileSource;
    return deps;
  }

  test('инструмент: в ответе цены из соседнего фрагмента', async () => {
    const out = await searchDiskContentOn(await setup(true), { query: QUERY });
    const snippet = out.files[0]?.snippet ?? '';
    expect(snippet).toContain('1743,00');
    expect(snippet).toContain('1471,00');
  });

  test('порт без раздела - прежний отрывок в 400 знаков', async () => {
    const out = await searchDiskContentOn(await setup(false), { query: QUERY });
    const snippet = out.files[0]?.snippet ?? '';
    expect(snippet.length).toBeLessThanOrEqual(400);
    expect(snippet).not.toContain('1743');
  });

  test('закрытый файл раздела не отдаёт', async () => {
    const closed = 'reestr/Календари 2026.pptx';
    const wrapped = closeKnowledgeForSupplierSearch({
      search: async () => [],
      sectionOf: async () => 'секретный раздел',
    });
    expect(await (wrapped as SectionAwareKnowledge).sectionOf?.(closed, 'x')).toBeUndefined();
  });

  test('общий потолок добавки: у файлов сверх бюджета прежние 400 знаков', async () => {
    const deps = await setup(true);
    const many = Array.from({ length: 8 }, (_, i) => `produkciya/Каталоги/Файл ${i}.pptx`);
    deps.knowledge = {
      search: async () => many.map((id) => ({ documentId: id, snippet: FIRST, score: 1 })),
      sectionOf: async () => sectionText(CHUNKS, 5),
    } as SectionAwareKnowledge;
    const out = await searchDiskContentOn(deps, { query: QUERY });
    const total = out.files.reduce((sum, file) => sum + (file.snippet?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(8 * 400 + 2400);
  });

  test('отрывок с ПДн по-прежнему скрыт', async () => {
    const deps = await setup(true);
    deps.knowledge = {
      search: async () => [
        { documentId: FILE, snippet: 'звоните +7 912 345 67 89, ivan@example.com', score: 1 },
      ],
      sectionOf: async () => `${HEAD}\nзвоните +7 912 345 67 89, ivan@example.com`,
    } as SectionAwareKnowledge;
    const out = await searchDiskContentOn(deps, { query: QUERY });
    expect(out.files[0]?.snippet).toContain('скрыт');
  });

  /** Отрывок инструмента для раздела с заданной строкой. */
  async function excerptFor(line: string): Promise<string> {
    const deps = await setup(true);
    deps.knowledge = {
      search: async () => [{ documentId: FILE, snippet: `${HEAD}\n${line}`, score: 1 }],
      sectionOf: async () => `${HEAD}\n${line}`,
    } as SectionAwareKnowledge;
    const out = await searchDiskContentOn(deps, { query: QUERY });
    return out.files[0]?.snippet ?? '';
  }
  const HIDDEN = 'скрыт';

  test('R25: числа внутри телефонов не считаются ценой - отрывок скрыт', async () => {
    const phones = [
      'каб. 89123456789,15 каб.',
      '8-912-345-67-89,10',
      '8 912 345 67 89,10',
      '+7 (912) 345-67-89,00',
      '912 345,67 89',
      'тел 1743,00 и 8 912 345 67 89',
    ];
    for (const line of phones) expect(await excerptFor(line)).toContain(HIDDEN);
  });

  test('R25: отдельно стоящие цены показываются', async () => {
    for (const line of ['1743,00 1607,00 1471,00', '| 1 743,00 | 12 500,00 |']) {
      const text = await excerptFor(line);
      expect(text).not.toContain(HIDDEN);
      expect(text).toContain(line.includes('|') ? '12 500,00' : '1471,00');
    }
  });

  test('R25: почта и токен рядом с ценами - скрыты', async () => {
    const mixed = [
      '1743,00 1607,00 ivan@example.com',
      '1743,00 1607,00 [PERSON_1]',
    ];
    for (const line of mixed) expect(await excerptFor(line)).toContain(HIDDEN);
  });

  test('S7: раздел рискован, прежний отрывок чист - виден прежний отрывок', async () => {
    const deps = await setup(true);
    const plain = 'Подвес сувенирный: 120 руб. за штуку';
    deps.knowledge = {
      search: async () => [{ documentId: FILE, snippet: plain, score: 1 }],
      sectionOf: async () =>
        `${HEAD}\nдата 2026-07-01 00:00:00 заказ 79123456789 ссылка https://x.example/a`,
    } as SectionAwareKnowledge;
    const out = await searchDiskContentOn(deps, { query: QUERY });
    expect(out.files[0]?.snippet).toBe(plain);
  });

  test('телефон и в разделе, и в прежнем отрывке - скрыто всё', async () => {
    const deps = await setup(true);
    const phone = 'звоните 8 912 345 67 89';
    deps.knowledge = {
      search: async () => [{ documentId: FILE, snippet: phone, score: 1 }],
      sectionOf: async () => `${HEAD}\n${phone}`,
    } as SectionAwareKnowledge;
    const out = await searchDiskContentOn(deps, { query: QUERY });
    expect(out.files[0]?.snippet).toContain(HIDDEN);
  });
});
