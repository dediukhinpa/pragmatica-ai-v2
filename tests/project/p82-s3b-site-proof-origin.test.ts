import { describe, expect, test } from 'bun:test';
import {
  mergeCandidates,
  shortlistProposalSchema,
  type ShortlistEntry,
  type SourceResult,
  type SupplierCandidate,
} from '../../src/kit/domain/shortlist';
import { entryLines } from '../../src/agents/order-calc/shortlist-message';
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
  test('текст проверки сайта идёт в строку поставщика', () => {
    const [entry] = mergeCandidates(
      [
        source([
          card('n', {
            siteProof: 'exact',
            siteProofNote: 'на странице: «календарь», https://n.test/p',
          }),
        ]),
      ],
      OPTIONS,
    ).entries;
    const text = entryLines(entry as ShortlistEntry, 0).join('\n');
    expect(text).toContain('На сайте поставщика: на странице: «календарь», https://n.test/p');
  });

  test('обычное доказательство из другого источника awaiting не ухудшает', () => {
    const merged = mergeCandidates(
      [
        source([card('x', { prices: [PRICE] })]),
        { source: 'web', status: 'ok', candidates: [card('x', { siteProof: 'similar' })] },
      ],
      OPTIONS,
    );
    expect(merged.entries.map((e) => e.supplierId)).toEqual(['x']);
    expect(merged.entries[0]?.siteProof).toBeUndefined();
  });

  test('вердикт сайта: тот же - полоса 0, похожий - 1; в причине ссылка на сайт', () => {
    const [exact, similar] = mergeCandidates(
      [
        source([
          card('e', {
            siteProof: 'exact',
            website: 'https://e.test',
            verdict: { verdict: 'same', source: 'site', traits: [] },
          }),
          card('s', {
            siteProof: 'similar',
            website: 'https://s.test',
            verdict: { verdict: 'similar', source: 'site', traits: [], differs: 'другой объём' },
          }),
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

  test('«тот же» по вердикту выше карточки без вердикта', () => {
    expect(
      idsOf([
        card('plain', { cardGroup: 'группа' }),
        card('proved', {
          siteProof: 'exact',
          verdict: { verdict: 'same', source: 'site', traits: [] },
        }),
      ]),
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

describe('R18: заголовок строки из файла-раздела', () => {
  const file = { file: 'Диск К/Раздел/прайс.xlsx', section: 'Раздел' };
  test('поставщик не указан, вероятный с основанием, определённый', () => {
    const none = mergeCandidates([source([card('a', { fileOrigin: file })])], OPTIONS).entries[0];
    expect(entryLines(none as ShortlistEntry, 0)[0]).toContain('поставщик не указан');
    const medium = mergeCandidates(
      [
        source([
          card('b', {
            fileOrigin: {
              ...file,
              supplier: { name: 'Имя', confidence: 'medium', basis: 'в шапке файла' },
            },
          }),
        ]),
      ],
      OPTIONS,
    ).entries[0];
    const lines = entryLines(medium as ShortlistEntry, 0).join('\n');
    expect(lines).toContain('Поставщик: вероятно, Имя');
    expect(lines).toContain('Основание: в шапке файла');
    expect(lines).toContain('Файл: прайс.xlsx');
    expect(lines).not.toContain('Диск К/Раздел');
    const high = mergeCandidates(
      [
        source([
          card('c', {
            fileOrigin: { ...file, supplier: { name: 'Имя', confidence: 'high', basis: 'x' } },
          }),
        ]),
      ],
      OPTIONS,
    ).entries[0];
    expect(entryLines(high as ShortlistEntry, 0)[0]).toContain('Поставщик: Имя');
  });
});
