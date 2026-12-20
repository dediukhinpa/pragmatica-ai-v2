import { describe, expect, test } from 'bun:test';
import {
  mergeCandidates,
  shortlistProposalSchema,
  type ShortlistEntry,
  type SourceResult,
  type SupplierCandidate,
} from '../../src/kit/domain/shortlist';
import { precisionBandOf } from '../../src/kit/domain/shortlist-compare';
import { shortlistReasonText } from '../../src/kit/domain/shortlist-reason';

/** .82: D22 (siteProof) и D23 (fileOrigin): слияние, порядок, схема. Синтетика. */
const OPTIONS = { limit: 10, externalId: (name: string): string => `ext-${name}` };
const PRICE = { item: 'Календарь', amount: 50, currency: 'RUB' };

const source = (candidates: SupplierCandidate[]): SourceResult => ({
  source: 'knowledge',
  status: 'ok',
  candidates,
});
const card = (id: string, extra: Partial<SupplierCandidate> = {}): SupplierCandidate => ({
  name: `Поставщик ${id}`,
  supplierId: id,
  score: 0.5,
  ...extra,
});
const idsOf = (candidates: SupplierCandidate[], limit = 10): string[] =>
  mergeCandidates([source(candidates)], { ...OPTIONS, limit }).entries.map((e) => e.supplierId);

describe('D22: siteProof', () => {
  test('awaiting не показывается и места в пределе не занимает', () => {
    const merged = mergeCandidates(
      [
        source([
          card('wait', { siteProof: 'awaiting' }),
          card('a', { prices: [PRICE] }),
          card('b', { prices: [PRICE] }),
        ]),
      ],
      { ...OPTIONS, limit: 2 },
    );
    expect(merged.entries.map((e) => e.supplierId).sort()).toEqual(['a', 'b']);
    expect(merged.truncated).toBe(0);
    expect(merged.pool?.map((e) => e.supplierId)).not.toContain('wait');
  });

  test('одна awaiting - пустой список без «ещё N»', () => {
    const merged = mergeCandidates([source([card('wait', { siteProof: 'awaiting' })])], OPTIONS);
    expect(merged.entries).toEqual([]);
    expect(merged.pool).toBeUndefined();
    expect(merged.truncated).toBe(0);
  });

  test('обычное доказательство из другого источника awaiting не ухудшает', () => {
    const merged = mergeCandidates(
      [
        source([card('x', { prices: [PRICE] })]),
        { source: 'web', status: 'ok', candidates: [card('x', { siteProof: 'awaiting' })] },
      ],
      OPTIONS,
    );
    expect(merged.entries.map((e) => e.supplierId)).toEqual(['x']);
    expect(merged.entries[0]?.siteProof).toBeUndefined();
  });

  test('exact - полоса 0, similar - не ниже полосы 1; в причине ссылка на сайт', () => {
    const [exact, similar] = mergeCandidates(
      [
        source([
          card('e', { siteProof: 'exact', website: 'https://e.test' }),
          card('s', { siteProof: 'similar', website: 'https://s.test' }),
        ]),
      ],
      OPTIONS,
    ).entries.sort((a, b) => a.supplierId.localeCompare(b.supplierId)) as [
      ShortlistEntry,
      ShortlistEntry,
    ];
    expect(precisionBandOf(exact)).toBe(0);
    expect(precisionBandOf(similar)).toBe(1);
    expect(shortlistReasonText(exact, true)).toContain('овар есть на сайте поставщика');
    expect(shortlistReasonText(exact, true)).toContain('https://e.test');
    expect(shortlistReasonText(similar, true)).toContain('есть похожий товар');
  });

  test('exact выше непроверенной карточки', () => {
    expect(
      idsOf([card('plain', { cardGroup: 'группа' }), card('proved', { siteProof: 'exact' })]),
    ).toEqual(['proved', 'plain']);
  });
});

describe('D23: fileOrigin', () => {
  const origin = { file: 'Прайс/раздел.xlsx', section: 'Раздел' };

  test('строка из файла без поставщика ниже остальных при равном остальном', () => {
    const withSupplier = {
      ...origin,
      supplier: { name: 'Имя', confidence: 'high' as const, basis: 'шапка файла' },
    };
    expect(
      idsOf([
        card('nameless', { prices: [PRICE], fileOrigin: origin }),
        card('named', { prices: [PRICE], fileOrigin: withSupplier }),
        card('plain', { prices: [PRICE] }),
      ]).at(-1),
    ).toBe('nameless');
  });

  test('поле проходит схему шорт-листа и не теряется при сохранении', () => {
    const entry = mergeCandidates(
      [source([card('f', { prices: [PRICE], siteProof: 'exact', fileOrigin: origin })])],
      OPTIONS,
    ).entries;
    const proposal = {
      requestId: 'r',
      version: 'v',
      createdAt: '2026-12-20T00:00:00.000Z',
      managerThreadId: 'm',
      entries: entry,
      truncated: 0,
      sources: [],
    };
    const parsed = shortlistProposalSchema.parse(JSON.parse(JSON.stringify(proposal)));
    expect(parsed.entries[0]?.fileOrigin).toEqual(origin);
    expect(parsed.entries[0]?.siteProof).toBe('exact');
    expect(() =>
      shortlistProposalSchema.parse({
        ...proposal,
        entries: [{ ...entry[0], fileOrigin: { file: '', section: 'x' } }],
      }),
    ).toThrow();
  });
});
