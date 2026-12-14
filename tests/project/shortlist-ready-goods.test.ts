import { describe, expect, test } from 'bun:test';
import {
  READY_GOODS_NOTE,
  showSuppliers,
} from '../../src/agents/order-calc/shortlist-message';
import { buildShortlistSheets } from '../../src/agents/order-calc/shortlist-xlsx';
import type { MarketPriceSample } from '../../src/kit/domain/market-price';
import {
  REQUEST_SUPPLY_KINDS,
  wantedSupplierKinds,
  type RequestSupplyKind,
} from '../../src/kit/domain/request-supply-kind';
import type { ShortlistEntry, ShortlistProposal } from '../../src/kit/domain/shortlist';

/**
 * Цена складского артикула в контрактном подборе - не цена изготовления (владелец 14.12): она
 * подписана. Отбор поставщиков не меняется. Данные выдуманные.
 */

const price = (patch: Partial<MarketPriceSample> = {}): MarketPriceSample => ({
  amount: 150,
  currency: 'RUB',
  sku: 'VZ-101',
  ...patch,
});

const entry = (patch: Partial<ShortlistEntry> = {}): ShortlistEntry => ({
  supplierId: 's1',
  name: 'ООО «Мануфактура»',
  sources: ['knowledge'],
  score: 1,
  references: [],
  kinds: ['stock', 'contract'],
  articles: [price()],
  ...patch,
});

const proposalOf = (kind: RequestSupplyKind, row: ShortlistEntry): ShortlistProposal => ({
  requestId: 'r-1',
  version: 'v-1',
  createdAt: '2026-12-14T10:00:00.000Z',
  managerThreadId: 'thread-1',
  entries: [row],
  truncated: 0,
  sources: [],
  supplyKind: { kind, basis: 'rule', markers: [] },
});

/** Всё, что видит сотрудник и модель: чат текстом и карточками, история, Excel. */
function shown(kind: RequestSupplyKind, row: ShortlistEntry): string[] {
  const chat = showSuppliers([row], 0, false, kind);
  const sheets = buildShortlistSheets(proposalOf(kind, row));
  return [chat.text, JSON.stringify(chat.blocks), chat.modelText, JSON.stringify(sheets)];
}

describe('пометка цены из прайса', () => {
  for (const kind of REQUEST_SUPPLY_KINDS) {
    test(`${kind}: пометка только в контрактном подборе`, () => {
      const contract = wantedSupplierKinds(kind).product === 'contract';
      for (const output of shown(kind, entry())) {
        expect(output.includes(READY_GOODS_NOTE)).toBe(contract);
      }
    });
  }

  test('цены без разметки артикулов - тоже строки прайса', () => {
    const row = entry({ articles: undefined, prices: [price()] });
    for (const output of shown('contract', row)) expect(output).toContain(READY_GOODS_NOTE);
  });

  test('цена из Telegram-канала прайсом не называется', () => {
    const row = entry({ articles: [price({ fromTelegram: true })] });
    for (const output of shown('contract', row)) expect(output).not.toContain(READY_GOODS_NOTE);
  });

  test('вид подбора неизвестен - без пометки', () => {
    expect(showSuppliers([entry()], 0, false).text).not.toContain(READY_GOODS_NOTE);
  });
});
