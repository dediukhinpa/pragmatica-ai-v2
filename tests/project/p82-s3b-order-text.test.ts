import { describe, expect, test } from 'bun:test';
import {
  WEB_CHECK_FAILED_TEXT,
  articleText,
  emptyShortlistLines,
  orderRuleLines,
  shortlistHeaderLines,
} from '../../src/agents/order-calc/shortlist-message';
import type {
  ShortlistEntry,
  ShortlistProposal,
  ShortlistVerdict,
} from '../../src/kit/domain/shortlist';
import { shortlistProposalSchema } from '../../src/kit/domain/shortlist';
import { withShortlistReasons } from '../../src/kit/domain/shortlist-reason';

/** .82, поток 3б: R33 (правило порядка и причина), R34 («ориентировочно», «самый свежий»), D20. */
function entry(id: string, patch: Partial<ShortlistEntry> = {}): ShortlistEntry {
  return {
    supplierId: id,
    name: `Поставщик ${id}`,
    sources: ['knowledge'],
    score: 1,
    references: [],
    // .83: вердикт модели «тот же»; без вердикта строка - «не определено» (E10).
    verdict: { verdict: 'same', source: 'batch', traits: [] },
    ...patch,
  } as ShortlistEntry;
}

function proposalOf(entries: ShortlistEntry[], extra: Partial<ShortlistProposal> = {}) {
  return {
    requestId: 'r1',
    version: 'v1',
    createdAt: '2026-12-20T00:00:00.000Z',
    managerThreadId: 'm1',
    entries,
    truncated: 0,
    sources: [],
    ...extra,
  } as ShortlistProposal;
}

const sample = (patch: Record<string, unknown> = {}) =>
  ({
    item: 'Значок',
    amount: 100,
    currency: 'RUB',
    ...patch,
  }) as never;

describe('R33: правило порядка в шапке', () => {
  test('одна строка с ключами, город и вид - только если названы', () => {
    const rows = [entry('a'), entry('b')];
    const plain = orderRuleLines(proposalOf(rows));
    expect(plain).toHaveLength(1);
    expect(plain[0]).toContain('точность');
    expect(plain[0]).toContain('источник');
    expect(plain[0]).not.toContain('город');
    const full = orderRuleLines(
      proposalOf(rows, {
        placeWhere: 'в Екатеринбурге',
        supplyKind: { kind: 'contract', basis: 'rule' } as never,
      }),
    );
    expect(full[0]).toContain('город');
    expect(full[0]).toContain('вид поставщика');
    expect(shortlistHeaderLines(proposalOf(rows)).join('\n')).toContain('Порядок:');
  });

  test('одна строка или пусто: правила нет', () => {
    expect(orderRuleLines(proposalOf([entry('a')]))).toEqual([]);
    expect(orderRuleLines(proposalOf([]))).toEqual([]);
  });

  test('причина называет, почему строка ниже: расходится или не проверено', () => {
    const verdictWith = (state: 'confirmed' | 'contradicts' | 'absent') =>
      ({
        verdict: 'same',
        source: 'batch',
        traits: [{ trait: 'цвет', state }],
      }) as ShortlistVerdict;
    const exact = entry('exact', { prices: [sample()], verdict: verdictWith('confirmed') });
    const conflict = entry('conflict', { prices: [sample()], verdict: verdictWith('contradicts') });
    const unknown = entry('unknown', { prices: [sample()], verdict: verdictWith('absent') });
    const [a, b, c] = withShortlistReasons([exact, conflict, unknown], 1, false).map(
      (row) => row.reason ?? '',
    );
    expect(a).not.toContain('критери');
    expect(b).toContain('расходится');
    expect(c).toContain('в прайсе не указана');
  });
});

describe('R34: давность и пометка «ориентировочно»', () => {
  test('описание файла «цены ориентировочные» видно рядом с ценой', () => {
    const rough = articleText(sample({ description: 'ЦЕНЫ указаны ОРИЕНТИРОВОЧНЫЕ' }), '₽', {
      description: false,
    });
    expect(rough).toContain('(ориентировочно)');
    const plain = articleText(sample({ description: 'Латунь, 2 мм' }), '₽', {
      description: false,
    });
    expect(plain).not.toContain('ориентировочно');
    const both = sample({ note: 'цена ориентировочная', description: 'ориентир' });
    const withNote = articleText(both, '₽', { description: false });
    expect(withNote.match(/ориентиров/gu)).toHaveLength(1);
  });

  test('«самый свежий прайс» не пишется у прайса, названного старше года', () => {
    const old = entry('old', {
      prices: [sample({ priceDate: '2024-01-10', priceStale: true })],
    });
    const older = entry('older', {
      prices: [sample({ priceDate: '2023-05-10', priceStale: true })],
    });
    const reasons = withShortlistReasons([old, older], 1, false).map((row) => row.reason ?? '');
    expect(reasons.join('\n').toLowerCase()).not.toContain('самый свежий');
    const fresh = entry('fresh', { prices: [sample({ priceDate: '2026-11-10' })] });
    const stale = entry('stale', {
      prices: [sample({ priceDate: '2024-01-10', priceStale: true })],
    });
    const mixed = withShortlistReasons([fresh, stale], 1, false).map((row) => row.reason ?? '');
    expect(mixed[0]).toContain('Самый свежий');
    expect(mixed[1]).not.toContain('Самый свежий');
  });
});

describe('D20: проверка сайтов не сработала', () => {
  test('строка в шапке и в пустом ответе, поле проходит схему', () => {
    const base = proposalOf([entry('a'), entry('b')], { webCheckFailed: true });
    expect(shortlistHeaderLines(base).join('\n')).toContain(WEB_CHECK_FAILED_TEXT);
    const empty = proposalOf([], { webCheckFailed: true });
    expect(emptyShortlistLines(empty)).toEqual([WEB_CHECK_FAILED_TEXT]);
    const parsed = shortlistProposalSchema.parse(JSON.parse(JSON.stringify(empty)));
    expect(parsed.webCheckFailed).toBe(true);
  });

  test('проверка не сработала важнее «не нашли»; без признаков строки нет', () => {
    const both = proposalOf([], { webCheckFailed: true, webAllRejected: true });
    expect(emptyShortlistLines(both)).toEqual([WEB_CHECK_FAILED_TEXT]);
    expect(shortlistHeaderLines(proposalOf([entry('a')])).join('\n')).not.toContain(
      'проверить не удалось',
    );
  });
});
