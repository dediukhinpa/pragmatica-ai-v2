import { describe, expect, test } from 'bun:test';
import type { ShortlistEntry, ShortlistProposal } from '../../src/kit/domain/shortlist';
import { mergeCandidates } from '../../src/kit/domain/shortlist';
import {
  accuracyKeyOf,
  arrangeShortlist,
  orderShortlistByRule,
  planShortlist,
  regroupByLocation,
} from '../../src/kit/domain/shortlist-compare';
import {
  REASON_VERDICT_UNKNOWN,
  shortlistReasonText,
} from '../../src/kit/domain/shortlist-reason';
import {
  noMakerInPlaceLines,
  shortlistHeaderLines,
  UNKNOWN_VERDICT_HEAD_TEXT,
} from '../../src/agents/order-calc/shortlist-message';
import {
  arrangeByRequiredPlace,
  confirmedCount,
  placeArranged,
  placeVerdictLine,
  requiredPlaceOf,
  splitByRequiredCity,
  suitableBySubject,
} from '../../src/shortlist-place';

/**
 * Пакет .83, E1: порядок списка строится на ранге вердикта модели (0 тот же, признаки подтверждены;
 * 1 тот же, признак не указан; 2 похожий; 3 противоречие названному признаку; 4 не определено;
 * 5 чужое не показывается). Вердикт - записанный ответ оценки: код его по словам не меняет.
 * Синтетика, без товаров из жалоб.
 */
const LIMIT = 10;
type Verdict = NonNullable<ShortlistEntry['verdict']>;
const verdict = (kind: Verdict['verdict'], states: string[] = [], differs?: string): Verdict =>
  ({
    verdict: kind,
    source: 'batch',
    quote: 'строка прайса',
    ...(differs === undefined ? {} : { differs }),
    traits: states.map((state, at) => ({ trait: `признак ${at}`, state })),
  }) as Verdict;

const SAME = verdict('same', ['confirmed']);
const SAME_ABSENT = verdict('same', ['absent']);
const SIMILAR = verdict('similar', ['absent'], 'другой объём');
const CONTRADICTS = verdict('same', ['contradicts'], 'цвет жёлтый вместо чёрного');
const UNKNOWN = verdict('unknown');
const FOREIGN = verdict('foreign');

const price = (): never => ({ item: 'x', amount: 5, currency: 'RUB' }) as never;
function entry(id: string, patch: Partial<ShortlistEntry> = {}): ShortlistEntry {
  const base = { supplierId: id, name: id, sources: ['knowledge'], score: 1, references: [] };
  return { ...base, prices: [price()], ...patch } as ShortlistEntry;
}
const ids = (list: readonly { supplierId: string }[]): string[] => list.map((e) => e.supplierId);

function shown(pool: ShortlistEntry[], locations: string[] = []): string[] {
  const plan = planShortlist(pool, LIMIT, locations);
  return ids(arrangeShortlist(plan, pool, LIMIT, locations));
}

const MIXED = (): ShortlistEntry[] => [
  entry('unknown', { verdict: UNKNOWN }),
  entry('contradicts', { verdict: CONTRADICTS }),
  entry('similar', { verdict: SIMILAR }),
  entry('no-verdict'),
  entry('same-absent', { verdict: SAME_ABSENT }),
  entry('same', { verdict: SAME }),
];
const EXPECTED_ORDER = ['same', 'same-absent', 'similar', 'contradicts'];

describe('E1: ранг вердикта - первый ключ', () => {
  test('порядок показа: тот же, неуказанный, похожий, противоречие, потом не определено', () => {
    const out = shown(MIXED());
    expect(out.slice(0, 4)).toEqual(EXPECTED_ORDER);
    // E10: строка без вердикта - «не определено», как явный unknown.
    expect(new Set(out.slice(4))).toEqual(new Set(['unknown', 'no-verdict']));
  });

  test('ключ точности растёт с рангом, цена и категория его не меняют', () => {
    const cheap = entry('cheap', { verdict: SIMILAR, categoryConfirmed: true });
    const dearPrice = { ...(price() as object), amount: 9000 } as never;
    const dear = entry('dear', { verdict: SAME, prices: [dearPrice] });
    expect(accuracyKeyOf(dear)).toBeLessThan(accuracyKeyOf(cheap));
    expect(shown([cheap, dear])).toEqual(['dear', 'cheap']);
  });

  test('набор пула, показ и orderShortlistByRule дают один порядок', () => {
    const merged = mergeCandidates(
      [
        {
          source: 'knowledge',
          status: 'ok',
          candidates: MIXED().map((e) => ({
            name: e.name,
            supplierId: e.supplierId,
            score: 1,
            prices: e.prices,
            ...(e.verdict === undefined ? {} : { verdict: e.verdict }),
          })),
        },
      ],
      { limit: LIMIT, externalId: (name: string) => `external:${name}` },
    );
    const pool = merged.entries;
    expect(ids(pool).slice(0, 4)).toEqual(EXPECTED_ORDER);
    expect(shown(pool).slice(0, 4)).toEqual(EXPECTED_ORDER);
    expect(ids(orderShortlistByRule(pool, LIMIT)).slice(0, 4)).toEqual(EXPECTED_ORDER);
  });

  test('при обрезке пула остаётся лучший по рангу', () => {
    const merged = mergeCandidates(
      [
        {
          source: 'knowledge',
          status: 'ok',
          candidates: [
            { name: 'a', supplierId: 'a', score: 1, prices: [price()], verdict: CONTRADICTS },
            { name: 'b', supplierId: 'b', score: 1, prices: [price()], verdict: SAME },
            { name: 'c', supplierId: 'c', score: 1, prices: [price()], verdict: UNKNOWN },
          ],
        },
      ],
      { limit: 1, externalId: (name: string) => `external:${name}` },
    );
    expect(ids(merged.entries)).toEqual(['b']);
  });
});

describe('E1: foreign не показывается и не считается', () => {
  const candidates = [
    { name: 'f', supplierId: 'f', score: 1, prices: [price()], verdict: FOREIGN },
    { name: 's', supplierId: 's', score: 1, prices: [price()], verdict: SAME },
    { name: 'u', supplierId: 'u', score: 1, prices: [price()], verdict: UNKNOWN },
  ];

  test('чужой не попадает в пул и не входит в «ещё N»', () => {
    const merged = mergeCandidates([{ source: 'knowledge', status: 'ok', candidates }], {
      limit: 1,
      externalId: (name: string) => `external:${name}`,
    });
    expect(ids(merged.entries)).toEqual(['s']);
    expect(ids(merged.pool ?? [])).not.toContain('f');
    // «ещё»: только не показанный unknown, чужой не считается.
    expect(merged.truncated).toBe(1);
  });

  test('поставщик с чужой строкой и тем же товаром в другой остаётся', () => {
    const merged = mergeCandidates(
      [
        {
          source: 'knowledge',
          status: 'ok',
          candidates: [
            { name: 'm', supplierId: 'm', score: 1, prices: [price()], verdict: FOREIGN },
            { name: 'm', supplierId: 'm', score: 1, prices: [price()], verdict: SIMILAR },
          ],
        },
      ],
      { limit: LIMIT, externalId: (name: string) => `external:${name}` },
    );
    expect(ids(merged.entries)).toEqual(['m']);
    expect(merged.entries[0]?.verdict?.verdict).toBe('similar');
  });

  test('план порядка тоже не показывает чужого', () => {
    const pool = [entry('f', { verdict: FOREIGN }), entry('s', { verdict: SAME })];
    const out = orderShortlistByRule(pool, LIMIT);
    expect(ids(out)).toEqual(['s']);
  });

  test('названный сотрудником показывается и с чужим вердиктом', () => {
    const named = entry('n', { verdict: FOREIGN, namedByManager: true });
    expect(ids(orderShortlistByRule([named], LIMIT))).toEqual(['n']);
  });
});

describe('E1: unknown только ниже всех и только на свободные места', () => {
  test('рангов 0-3 меньше предела: unknown добирает остаток', () => {
    const ranked = Array.from({ length: 7 }, (_, at) => entry(`r${at}`, { verdict: SAME }));
    const unknown = Array.from({ length: 5 }, (_, at) => entry(`u${at}`, { verdict: UNKNOWN }));
    const out = shown([...unknown, ...ranked]);
    expect(out).toHaveLength(LIMIT);
    expect(out.slice(0, 7).every((id) => id.startsWith('r'))).toBe(true);
    expect(out.slice(7).every((id) => id.startsWith('u'))).toBe(true);
  });

  test('рангов 0-3 не меньше предела: unknown не показан', () => {
    const ranked = Array.from({ length: LIMIT }, (_, at) => entry(`r${at}`, { verdict: SIMILAR }));
    const out = shown([entry('u', { verdict: UNKNOWN }), ...ranked]);
    expect(out).toHaveLength(LIMIT);
    expect(out).not.toContain('u');
  });
});

describe('E1: город и вид - после ранга', () => {
  const required = requiredPlaceOf(['только в Екатеринбурге']);
  if (required === undefined) throw new Error('нет места');

  test('город не поднимает менее подходящий над более подходящим', () => {
    const out = arrangeByRequiredPlace(
      [
        entry('local-similar', { city: 'Екатеринбург', verdict: SIMILAR }),
        entry('far-same', { city: 'Пермь', verdict: SAME }),
      ],
      required,
    );
    expect(ids(out)).toEqual(['far-same', 'local-similar']);
  });

  test('при равном ранге город первый, с меткой локации; чужой город - с пометкой', () => {
    const out = arrangeByRequiredPlace(
      [
        entry('far', { city: 'Пермь', verdict: SAME }),
        entry('local', { city: 'Екатеринбург', verdict: SAME }),
      ],
      required,
    );
    expect(ids(out)).toEqual(['local', 'far']);
    expect(out[0]?.locationGroup).toBeDefined();
    expect(out[1]?.placeNote).toContain('другой город');
  });

  test('в городе без вердикта «тот же/похожий» метки локации нет', () => {
    const out = arrangeByRequiredPlace(
      [entry('local-unknown', { city: 'Екатеринбург', verdict: UNKNOWN })],
      required,
    );
    expect(out[0]?.locationGroup).toBeUndefined();
    expect(out[0]?.placeNote).toBeDefined();
    const unknownRow = entry('x', { city: 'Екатеринбург', verdict: UNKNOWN });
    expect(confirmedCount([unknownRow], required)).toBe(0);
    expect(suitableBySubject(entry('x', { verdict: CONTRADICTS }))).toBe(true);
    expect(suitableBySubject(entry('x', { verdict: UNKNOWN }))).toBe(false);
  });

  test('вид (R12) - после ранга и города: при равном ранге изготовитель выше склада', () => {
    const out = arrangeByRequiredPlace(
      [
        entry('shop', { city: 'Екатеринбург', kinds: ['stock'], verdict: SAME }),
        entry('maker', { city: 'Екатеринбург', kinds: ['contract'], verdict: SAME }),
        entry('maker-contradicts', {
          city: 'Екатеринбург',
          kinds: ['contract'],
          verdict: CONTRADICTS,
        }),
        entry('shop-similar', { city: 'Екатеринбург', kinds: ['stock'], verdict: SIMILAR }),
      ],
      required,
      { kind: 'contract', basis: 'rule' },
    );
    // Вид ранг не перебивает: склад «тот же» выше изготовителя «с противоречием».
    expect(ids(out)).toEqual(['maker', 'shop', 'shop-similar', 'maker-contradicts']);
  });

  test('regroupByLocation и placeArranged сохраняют порядок рангов', () => {
    const pool = [
      entry('u', { city: 'Екатеринбург', verdict: UNKNOWN }),
      entry('e', { verdict: SAME }),
    ];
    expect(ids(regroupByLocation(pool, ['Екатеринбург']))).toEqual(['e', 'u']);
    expect(ids(placeArranged(pool, 0, required))).toEqual(['e', 'u']);
  });

  test('жёсткое условие города стоит до оценки: без вердикта город решает только место', () => {
    const split = splitByRequiredCity(
      [entry('l', { city: 'Екатеринбург' }), entry('o', { city: 'Пермь' }), entry('n')],
      required,
    );
    expect(ids(split.local)).toEqual(['l']);
    expect(ids(split.other)).toEqual(['o']);
    expect(ids(split.unknown)).toEqual(['n']);
  });
});

describe('R16: строка «подходящих не нашли» по рангам 0-3', () => {
  const placed = (extra: Partial<ShortlistEntry>): ShortlistEntry =>
    entry('p', { locationGroup: 'Екатеринбург', ...extra });

  test('в городе только не определено: подходящих нет', () => {
    const other = entry('o', { placeNote: 'другой город' });
    expect(placeVerdictLine([other, placed({ verdict: UNKNOWN })])).toBe('none');
  });

  test('в городе только похожие', () => {
    expect(placeVerdictLine([placed({ verdict: SIMILAR })])).toBe('similar');
  });

  test('в городе есть тот же', () => {
    const rows = [placed({ verdict: SAME }), placed({ verdict: SIMILAR })];
    expect(placeVerdictLine(rows)).toBe('exact');
  });
});

describe('E9 и причина строки из вердикта', () => {
  test('причина «не определено» словами владельца, без флагов правил', () => {
    const row = entry('u', { verdict: UNKNOWN, categoryConfirmed: true });
    const text = shortlistReasonText(row, true);
    expect(text.toLowerCase()).toContain(REASON_VERDICT_UNKNOWN);
    expect(text).not.toContain('по категории');
  });

  test('строка без вердикта - то же «не определено» (E10)', () => {
    expect(shortlistReasonText(entry('n'), true).toLowerCase()).toContain(REASON_VERDICT_UNKNOWN);
  });

  test('похожий: отличие модели; противоречие: отличие модели', () => {
    expect(shortlistReasonText(entry('s', { verdict: SIMILAR }), true)).toContain('другой объём');
    expect(shortlistReasonText(entry('c', { verdict: CONTRADICTS }), true)).toContain(
      'цвет жёлтый вместо чёрного',
    );
  });

  test('без цен причина несёт цитату вердикта, а не категорию или группу', () => {
    const text = shortlistReasonText(
      entry('q', {
        prices: undefined,
        verdict: SAME,
        cardGroup: 'группа',
        categoryConfirmed: true,
      }),
      true,
    );
    expect(text).toContain('«строка прайса»');
    expect(text).not.toContain('группе');
    expect(text).not.toContain('категории');
  });

  test('тот же с подтверждёнными признаками: подписи расхождения нет', () => {
    const text = shortlistReasonText(entry('s', { verdict: SAME }), true);
    expect(text).not.toContain(REASON_VERDICT_UNKNOWN);
    expect(text).not.toContain('расходится');
  });
});

function proposal(
  entries: ShortlistEntry[],
  extra: Partial<ShortlistProposal> = {},
): ShortlistProposal {
  return {
    requestId: 'req',
    version: 'v',
    createdAt: '2026-12-21T00:00:00Z',
    managerThreadId: 't',
    entries,
    truncated: 0,
    sources: [],
    ...extra,
  } as unknown as ShortlistProposal;
}

describe('шапка: unknown и «в в»', () => {
  test('при показанных не определённых - строка E9 в шапке', () => {
    const rows = [entry('s', { verdict: SAME }), entry('u', { verdict: UNKNOWN })];
    const lines = shortlistHeaderLines(proposal(rows));
    expect(lines).toContain(UNKNOWN_VERDICT_HEAD_TEXT);
    expect(UNKNOWN_VERDICT_HEAD_TEXT).toBe(
      'По части строк модель не смогла определить, тот ли это товар - они в конце списка.',
    );
  });

  test('все определены - строки нет', () => {
    const lines = shortlistHeaderLines(proposal([entry('s', { verdict: SAME })]));
    expect(lines).not.toContain(UNKNOWN_VERDICT_HEAD_TEXT);
  });

  test('«Изготовителей в Екатеринбурге»: предлог один, по подходящим по вердикту', () => {
    const local = (id: string, verdictValue: Verdict): ShortlistEntry =>
      entry(id, { locationGroup: 'Екатеринбург', kinds: ['stock'], verdict: verdictValue });
    const base = {
      placeWhere: 'в Екатеринбурге',
      supplyKind: { kind: 'contract', basis: 'rule' },
    } as unknown as Partial<ShortlistProposal>;
    const lines = noMakerInPlaceLines(proposal([local('a', SAME)], base));
    expect(lines).toEqual([
      'Изготовителей в Екатеринбурге не нашли: из подтверждённых в городе только склады.',
    ]);
    // Склад без вердикта «тот же/похожий» вид не доказывает.
    expect(noMakerInPlaceLines(proposal([local('b', UNKNOWN)], base))).toEqual([]);
  });
});

describe('E1: смешанные строки поставщика: видна лучшая, чужие не просачиваются', () => {
  const FOREIGN_MARK = 'ЧУЖАЯ-СТРОКА';
  const mixed = (): ShortlistProposal => {
    const merged = mergeCandidates(
      [
        {
          source: 'knowledge',
          status: 'ok',
          candidates: [
            {
              name: 'mix',
              supplierId: 'mix',
              score: 1,
              city: 'Чужегород',
              prices: [{ item: FOREIGN_MARK, amount: 999, currency: 'RUB' } as never],
              verdict: { ...FOREIGN, quote: FOREIGN_MARK },
            },
            {
              name: 'mix',
              supplierId: 'mix',
              score: 1,
              prices: [{ item: 'Кружка', amount: 50, currency: 'RUB' } as never],
              verdict: { ...SAME, quote: 'Кружка белая' },
            },
            {
              name: 'mix',
              supplierId: 'mix',
              score: 1,
              prices: [{ item: 'Блюдце', amount: 70, currency: 'RUB' } as never],
              verdict: { ...SIMILAR, quote: 'Блюдце' },
            },
          ],
        },
      ],
      { limit: 1, externalId: (name: string) => `external:${name}` },
    );
    return { entries: merged.entries, pool: merged.pool } as unknown as ShortlistProposal;
  };

  test('вердикт строки и цена - от лучшей, чужая не участвует', () => {
    const entryOf = mixed().entries[0];
    expect(entryOf?.verdict?.verdict).toBe('same');
    expect(JSON.stringify(entryOf)).not.toContain(FOREIGN_MARK);
    expect(entryOf?.city).toBeUndefined();
  });

  test('ни пул «ещё 10», ни причина, ни xlsx не содержат чужую строку', async () => {
    const { buildShortlistSheets } = await import(
      '../../src/agents/order-calc/shortlist-xlsx'
    );
    const proposal = mixed();
    const pool = (proposal as unknown as { pool?: unknown }).pool ?? [];
    expect(JSON.stringify(pool)).not.toContain(FOREIGN_MARK);
    const reason = shortlistReasonText(proposal.entries[0] as ShortlistEntry, {} as never);
    expect(reason).not.toContain(FOREIGN_MARK);
    expect(JSON.stringify(buildShortlistSheets(proposal))).not.toContain(FOREIGN_MARK);
  });
});
