import { describe, expect, test } from 'bun:test';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { mergeCandidates } from '../../src/kit/domain/shortlist';
import { orderShortlistByRule, stampModelPlaces } from '../../src/kit/domain/shortlist-compare';
import { arrangeByRequiredPlace, requiredPlaceOf } from '../../src/shortlist-place';

/**
 * .83, E17: порядок первой десятки ставит модель в вызове оценки (`modelOrder` - место в ответе,
 * `modelBatch` - пачка). Внутри пачки порядок модели, между пачками - ранг вердикта. Жёстко кодом:
 * foreign нет, unknown ниже same/similar. Нет `modelOrder` - прежний порядок по рангу.
 * Вердикты и места - записанный ответ оценки, синтетика.
 */
type Verdict = NonNullable<ShortlistEntry['verdict']>;
const same = (state: string): Verdict =>
  ({ verdict: 'same', source: 'batch', traits: [{ trait: 'цвет', state }] }) as Verdict;
const RANK0 = same('confirmed');
const RANK1 = same('absent');
const RANK3 = same('contradicts');
const SIMILAR = { verdict: 'similar', source: 'batch', traits: [] } as Verdict;
const UNKNOWN = { verdict: 'unknown', source: 'failure' } as Verdict;
const FOREIGN = { verdict: 'foreign', source: 'batch' } as Verdict;
const LIMIT = 10;

const price = (): never => ({ item: 'x', amount: 5, currency: 'RUB' }) as never;
function entry(id: string, patch: Partial<ShortlistEntry> = {}): ShortlistEntry {
  const base = { supplierId: id, name: id, sources: ['knowledge'], score: 1, references: [] };
  return { ...base, prices: [price()], ...patch } as ShortlistEntry;
}
const ids = (list: readonly { supplierId: string }[]): string[] => list.map((e) => e.supplierId);
const shown = (pool: ShortlistEntry[]): string[] => ids(orderShortlistByRule(pool, LIMIT));

describe('E17: порядок внутри пачки - по месту в ответе модели', () => {
  test('модель ставит «похожий» выше «того же»: так и показано', () => {
    const pool = [
      entry('a', { verdict: RANK0, modelOrder: 1, modelBatch: 0 }),
      entry('b', { verdict: SIMILAR, modelOrder: 0, modelBatch: 0 }),
      entry('c', { verdict: RANK3, modelOrder: 2, modelBatch: 0 }),
    ];
    expect(shown(pool)).toEqual(['b', 'a', 'c']);
  });

  test('тот же пул без мест модели - запасной порядок по рангу', () => {
    const pool = [
      entry('a', { verdict: RANK0 }),
      entry('b', { verdict: SIMILAR }),
      entry('c', { verdict: RANK3 }),
    ];
    expect(shown(pool)).toEqual(['a', 'b', 'c']);
  });

  test('unknown ниже same/similar, даже если у него место 0', () => {
    const pool = [
      entry('u', { verdict: UNKNOWN, modelOrder: 0, modelBatch: 0 }),
      entry('s', { verdict: SIMILAR, modelOrder: 5, modelBatch: 0 }),
    ];
    expect(shown(pool)).toEqual(['s', 'u']);
  });

  test('foreign не показывается и при месте модели', () => {
    const pool = [
      entry('f', { verdict: FOREIGN, modelOrder: 0, modelBatch: 0 }),
      entry('s', { verdict: RANK0, modelOrder: 1, modelBatch: 0 }),
    ];
    expect(shown(pool)).toEqual(['s']);
  });

  test('строка без места среди строк с местом идёт после своей пачки по рангу', () => {
    const pool = [
      entry('plain', { verdict: RANK0 }),
      entry('m1', { verdict: SIMILAR, modelOrder: 1, modelBatch: 0 }),
      entry('m0', { verdict: RANK1, modelOrder: 0, modelBatch: 0 }),
    ];
    expect(shown(pool)).toEqual(['plain', 'm0', 'm1']);
  });
});

describe('E17: несколько пачек - между пачками по рангу, внутри пачки по модели', () => {
  const pool = (): ShortlistEntry[] => [
    entry('p0-first', { verdict: SIMILAR, modelOrder: 0, modelBatch: 0 }),
    entry('p0-second', { verdict: RANK3, modelOrder: 1, modelBatch: 0 }),
    entry('p1-first', { verdict: RANK3, modelOrder: 0, modelBatch: 1 }),
    entry('p1-best', { verdict: RANK0, modelOrder: 1, modelBatch: 1 }),
  ];

  test('пачка с лучшим по рангу идёт первой, порядок внутри неё - модели', () => {
    expect(shown(pool())).toEqual(['p1-first', 'p1-best', 'p0-first', 'p0-second']);
  });

  test('порядок не зависит от порядка строк на входе', () => {
    expect(shown(pool().reverse())).toEqual(shown(pool()));
  });

  test('«ещё 10»: остаток пула идёт тем же порядком', () => {
    const all = shown(pool());
    const rest = pool().filter((row) => !all.slice(0, 2).includes(row.supplierId));
    expect(shown(rest)).toEqual(all.slice(2));
  });
});

describe('E17: у поставщика несколько строк - лучшее место его строк', () => {
  test('слияние берёт место строки с лучшим рангом, чужая не участвует', () => {
    const merged = mergeCandidates(
      [
        {
          source: 'knowledge',
          status: 'ok',
          candidates: [
            { name: 'm', supplierId: 'm', score: 1, prices: [price()], verdict: RANK3,
              modelOrder: 0, modelBatch: 0 },
            { name: 'm', supplierId: 'm', score: 1, prices: [price()], verdict: RANK0,
              modelOrder: 4, modelBatch: 0 },
            { name: 'n', supplierId: 'n', score: 1, prices: [price()], verdict: RANK1,
              modelOrder: 2, modelBatch: 0 },
          ],
        },
      ],
      { limit: LIMIT, externalId: (name: string) => `external:${name}` },
    );
    const byId = new Map(merged.entries.map((row) => [row.supplierId, row]));
    expect(byId.get('m')?.modelOrder).toBe(4);
    expect(ids(merged.entries)).toEqual(['n', 'm']);
  });
});

describe('E17: город сотрудника - жёсткое правило, модель действует внутри групп', () => {
  const pool = (): ShortlistEntry[] => [
    entry('far-best', { city: 'Омск', verdict: RANK0, modelOrder: 0, modelBatch: 0 }),
    entry('here-late', { city: 'Казань', verdict: RANK1, modelOrder: 3, modelBatch: 0 }),
    entry('far-next', { city: 'Омск', verdict: RANK0, modelOrder: 1, modelBatch: 0 }),
    entry('here-early', { city: 'Казань', verdict: SIMILAR, modelOrder: 2, modelBatch: 0 }),
  ];

  test('названный город идёт первым, внутри групп - порядок модели', () => {
    const out = ids(orderShortlistByRule(pool(), LIMIT, ['Казань']));
    expect(out).toEqual(['here-early', 'here-late', 'far-best', 'far-next']);
  });

  test('без названного города - чистый порядок модели', () => {
    expect(ids(orderShortlistByRule(pool(), LIMIT))).toEqual([
      'far-best',
      'far-next',
      'here-early',
      'here-late',
    ]);
  });

  test('требование места (R16): модель не ставит чужой город выше названного', () => {
    const required = requiredPlaceOf(['только в Казани']);
    if (required === undefined) throw new Error('нет места');
    const stamped = stampModelPlaces(pool());
    const out = arrangeByRequiredPlace(stamped, required);
    expect(ids(out)).toEqual(['here-early', 'here-late', 'far-best', 'far-next']);
  });

  test('без названного города порядок модели не меняется требованием места', () => {
    const required = requiredPlaceOf(['только в Казани']);
    if (required === undefined) throw new Error('нет места');
    const rows = [entry('x', { verdict: RANK0, modelOrder: 1, modelBatch: 0 })];
    expect(ids(arrangeByRequiredPlace(stampModelPlaces(rows), required))).toEqual(['x']);
  });
});
