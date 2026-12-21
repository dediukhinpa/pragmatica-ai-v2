import { describe, expect, test } from 'bun:test';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { loadProposal, saveSourceResult } from '../../src/agents/order-calc/state';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { checkVerdictItem } from '../../src/candidate-verdict';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type {
  CandidateVerdictChecker,
  CandidateVerdictInput,
} from '../../src/kit/ports/candidate-verdict';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * F26 (пакет 222): «тот же» только с подтверждёнными цветом и объёмом заявки, для всех источников.
 * Подтверждение - по признакам, которые вернула модель (confirmed / contradicts / absent).
 * Данные вымышленные.
 */

const DATE = '2026-01-01';
const VOLUME_ML = 700;
const COLOR = 'чёрный';
const COLOR_TRAIT = `${COLOR} цвет`;
const VOLUME_TRAIT = `${VOLUME_ML} мл`;

const WITH_COLOR_AND_VOLUME: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [
    {
      name: 'термокружка',
      unit: 'шт',
      criteria: { colors: [COLOR], volumesMl: [VOLUME_ML] },
    },
  ],
};
const WITHOUT_COLOR: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [{ name: 'термокружка', unit: 'шт', criteria: { volumesMl: [VOLUME_ML] } }],
};

type State = 'confirmed' | 'contradicts' | 'absent';

/** Модель с записанными ответами: по тексту строки - вердикт `same` и состояния признаков. */
class ScriptedChecker implements CandidateVerdictChecker {
  constructor(private readonly states: (text: string, trait: string) => State) {}

  async check(input: CandidateVerdictInput): Promise<unknown> {
    return {
      results: input.positions.flatMap((position) =>
        position.candidates.map((candidate) => ({
          key: candidate.key,
          verdict: 'same',
          quote: candidate.text.split(/\s+/u).slice(0, 2).join(' '),
          traits: position.traits.map((trait) => ({
            trait,
            state: this.states(candidate.text, trait),
          })),
        })),
      ),
    };
  }
}

const card = (id: string, name: string): SupplierCard => ({
  id,
  name,
  status: 'active',
  contacts: [],
  supplies: { categories: ['термокружки'], brands: [], regions: [] },
  terms: {},
  notes: [],
});

/** Состояния по тексту: Riley - цвет есть, объёма нет; INCRUA - ни цвета, ни объёма. */
const states = (text: string, trait: string): State => {
  if (text.includes('Santorini') || text.includes('700 мл')) return 'confirmed';
  if (text.includes('Riley')) return trait === COLOR_TRAIT ? 'confirmed' : 'absent';
  return trait === VOLUME_TRAIT || trait === COLOR_TRAIT ? 'absent' : 'confirmed';
};

async function priceBaseVerdicts(request: PurchaseRequest, rows: Array<[string, string]>) {
  const deps = await buildOrderDeps({ request });
  deps.candidateVerdict = new ScriptedChecker(states);
  for (const [id, product] of rows) {
    await deps.suppliers.saveCard(card(id, `Поставщик ${id}`));
    await deps.prices.saveImport(
      id,
      [{ supplierId: id, productName: product, price: 1000, currency: 'RUB', date: DATE }] as never,
      `seed-${id}`,
    );
  }
  await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
  await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
  const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
  return new Map(entries.map((entry) => [entry.supplierId, entry.verdict?.verdict]));
}

async function webVerdicts(request: PurchaseRequest, rows: Array<[string, string]>) {
  const deps = await buildOrderDeps({ request });
  deps.candidateVerdict = new ScriptedChecker(states);
  deps.telegramChannel = {} as never;
  await saveSourceResult(deps, REQUEST_ID, {
    source: 'telegram',
    status: 'ok',
    candidates: rows.map(([name, offerText]) => ({
      name,
      reference: `tg://${name}`,
      score: 1,
      offerText,
      city: 'Пермь',
    })),
  } as never);
  await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
  const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
  return new Map(entries.map((entry) => [entry.name, entry.verdict?.verdict]));
}

describe('F26: правило в одном месте (checkVerdictItem)', () => {
  const traits = [COLOR_TRAIT, VOLUME_TRAIT];
  const item = (answered: Array<{ trait: string; state: State }>) => ({
    key: 'k',
    verdict: 'same' as const,
    quote: 'Термокружка Riley черный',
    traits: answered,
  });
  const text = 'Термокружка Riley черный 990 руб';

  test('цвет подтверждён, объём не назван: похожий', () => {
    const verdict = checkVerdictItem(
      item([{ trait: COLOR_TRAIT, state: 'confirmed' }]),
      text,
      traits,
    );
    expect(verdict.verdict).toBe('similar');
    expect(verdict.differs).toContain(VOLUME_TRAIT);
  });

  test('ни цвет, ни объём не подтверждены: не определено', () => {
    const verdict = checkVerdictItem(item([]), text, traits);
    expect(verdict.verdict).toBe('unknown');
  });

  test('оба подтверждены: тот же', () => {
    const verdict = checkVerdictItem(
      item([
        { trait: COLOR_TRAIT, state: 'confirmed' },
        { trait: VOLUME_TRAIT, state: 'confirmed' },
      ]),
      text,
      traits,
    );
    expect(verdict.verdict).toBe('same');
  });

  test('цвет в заявке не задан: правило по нему не действует', () => {
    const verdict = checkVerdictItem(
      item([{ trait: VOLUME_TRAIT, state: 'confirmed' }]),
      text,
      [VOLUME_TRAIT],
    );
    expect(verdict.verdict).toBe('same');
  });

  test('F27: требование заявки без подтверждения - похожий, с подтверждением - тот же', () => {
    const base = [
      { trait: COLOR_TRAIT, state: 'confirmed' as const },
      { trait: VOLUME_TRAIT, state: 'confirmed' as const },
    ];
    const wanted = [...traits, 'с объёмными шапками'];
    const absent = checkVerdictItem(
      item([...base, { trait: 'с объёмными шапками', state: 'absent' }]),
      text,
      wanted,
    );
    expect(absent.verdict).toBe('similar');
    const confirmed = checkVerdictItem(
      item([...base, { trait: 'с объёмными шапками', state: 'confirmed' }]),
      text,
      wanted,
    );
    expect(confirmed.verdict).toBe('same');
  });

  test('F27: «под заказ» - условие поставки, подтверждения не требует', () => {
    const verdict = checkVerdictItem(
      item([
        { trait: COLOR_TRAIT, state: 'confirmed' },
        { trait: VOLUME_TRAIT, state: 'confirmed' },
      ]),
      text,
      [...traits, 'под заказ'],
    );
    expect(verdict.verdict).toBe('same');
  });
});
});

describe('F26: несколько допустимых цветов и объёмов - подойдёт любой подтверждённый', () => {
  const blue = 'синий цвет';
  const black = 'чёрный цвет';
  const traits = [black, blue, VOLUME_TRAIT];
  const item = (answered: Array<{ trait: string; state: State }>) => ({
    key: 'k',
    verdict: 'same' as const,
    quote: 'Термокружка синяя 700 мл',
    traits: answered,
  });
  const text = 'Термокружка синяя 700 мл';

  test('«чёрный или синий, 700 мл», строка «синяя 700 мл» - тот же', () => {
    const verdict = checkVerdictItem(
      item([
        { trait: black, state: 'contradicts' },
        { trait: blue, state: 'confirmed' },
        { trait: VOLUME_TRAIT, state: 'confirmed' },
      ]),
      text,
      traits,
    );
    expect(verdict.verdict).toBe('same');
  });

  test('ни один из цветов не подтверждён: не тот же', () => {
    const verdict = checkVerdictItem(
      item([
        { trait: black, state: 'absent' },
        { trait: blue, state: 'absent' },
        { trait: VOLUME_TRAIT, state: 'confirmed' },
      ]),
      text,
      traits,
    );
    expect(verdict.verdict).toBe('similar');
  });

  test('составной признак «чёрный с белым» - один признак', () => {
    const verdict = checkVerdictItem(
      item([
        { trait: 'чёрный с белым цвет', state: 'confirmed' },
        { trait: VOLUME_TRAIT, state: 'confirmed' },
      ]),
      text,
      ['чёрный с белым цвет', VOLUME_TRAIT],
    );
    expect(verdict.verdict).toBe('same');
  });

  test('два объёма: подтверждён любой - тот же', () => {
    const verdict = checkVerdictItem(
      item([
        { trait: '500 мл', state: 'contradicts' },
        { trait: VOLUME_TRAIT, state: 'confirmed' },
      ]),
      text,
      ['500 мл', VOLUME_TRAIT],
    );
    expect(verdict.verdict).toBe('same');
  });
});

describe('F26: прайс базы', () => {
  test('Riley без объёма и INCRUA без цвета и объёма не «тот же», Santorini - тот же', async () => {
    const result = await priceBaseVerdicts(WITH_COLOR_AND_VOLUME, [
      ['riley', 'Термокружка Riley черный'],
      ['incrua', 'Термокружка'],
      ['santorini', 'Термокружка Santorini 700 чёрная'],
    ]);
    expect(result.get('riley')).not.toBe('same');
    expect(result.get('incrua')).not.toBe('same');
    expect(result.get('santorini')).toBe('same');
  });

  test('заявка без цвета: «Термокружка 700 мл» - тот же', async () => {
    const result = await priceBaseVerdicts(WITHOUT_COLOR, [['plain700', 'Термокружка 700 мл']]);
    expect(result.get('plain700')).toBe('same');
  });
});

describe('F26: интернет и канал (кандидат с текстом предложения)', () => {
  test('Riley и INCRUA не «тот же», Santorini - тот же', async () => {
    const result = await webVerdicts(WITH_COLOR_AND_VOLUME, [
      ['Кипрей', 'Термокружка Riley черный 990 руб'],
      ['INCRUA', 'Термокружка 1300 руб'],
      ['Gifts Santorini', 'Термокружка Santorini 700 чёрная 1500 руб'],
    ]);
    expect(result.get('Кипрей')).not.toBe('same');
    expect(result.get('INCRUA')).not.toBe('same');
    expect(result.get('Gifts Santorini')).toBe('same');
  });

  test('заявка без цвета: «Термокружка 700 мл» - тот же', async () => {
    const result = await webVerdicts(WITHOUT_COLOR, [['Продавец', 'Термокружка 700 мл 800 руб']]);
    expect(result.get('Продавец')).toBe('same');
  });
});
