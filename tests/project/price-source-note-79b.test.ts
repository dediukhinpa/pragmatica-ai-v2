import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { MemoryModelGateway } from '@business-ai/adapters';

import {
  PRICE_SOURCE_DELETED_NOTE,
  withoutSourceNotes,
} from '../../src/kit/domain/latest-price';
import type { MarketPriceSample } from '../../src/kit/domain/market-price';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { withShortlistReasons } from '../../src/kit/domain/shortlist-reason';
import { ModelShortlistReasonWriter } from '../../src/shortlist-reason-model';

/** Пометка «файла прайса нет на диске» (D9): модель её не видит, не пересказывает и не теряет. */

const SRC = join(import.meta.dir, '../../src');

const rub = (amount: number, extra: Partial<MarketPriceSample> = {}): MarketPriceSample => ({
  amount,
  currency: 'RUB',
  item: 'фонарь',
  ...extra,
});
const entry = (id: string, extra: Partial<ShortlistEntry> = {}): ShortlistEntry => ({
  supplierId: id,
  name: `Фирма ${id}`,
  sources: ['knowledge'],
  score: 1,
  references: [],
  ...extra,
});
const MARKED = entry('a', {
  kinds: ['stock'],
  prices: [rub(420, { priceDate: '2026-11-05', sourceState: 'deleted' })],
  articles: [rub(420, { sku: '1', sourceState: 'deleted' }), rub(455, { sku: '2' })],
});
const GOOD = 'Есть тот же товар, что в заявке, прайс от 05.11.2026.';
const CLEAN = entry('b', { kinds: ['stock'], prices: [rub(500, { priceDate: '2026-11-05' })] });

function writer(models: MemoryModelGateway): ModelShortlistReasonWriter {
  return new ModelShortlistReasonWriter(models, 'alias', () => {});
}
const answer = (texts: string[]): string =>
  JSON.stringify({ reasons: texts.map((text, index) => ({ key: `s${index + 1}`, text })) });

describe('«Почему в списке» словами модели', () => {
  const rows = withShortlistReasons([MARKED, CLEAN], 1);

  test('в код-строке пометка есть, в запросе к модели её нет', async () => {
    expect(rows[0]?.reason).toContain(PRICE_SOURCE_DELETED_NOTE);
    const models = new MemoryModelGateway(() => ({
      model: 'alias',
      content: answer([GOOD, 'Есть тот же товар.']),
    }));
    await writer(models).write(rows, 1, undefined);
    const sent = JSON.stringify(models.requests[0]?.messages);
    expect(sent).not.toContain('удалён');
    expect(sent).not.toContain('диска');
  });

  test('принятая фраза модели получает пометку дословно, чужой не достаётся', async () => {
    const models = new MemoryModelGateway(() => ({
      model: 'alias',
      content: answer([GOOD, 'Есть тот же товар.']),
    }));
    const out = await writer(models).write(rows, 1, undefined);
    expect(out[0]?.reason).toBe(`${GOOD} (${PRICE_SOURCE_DELETED_NOTE})`);
    expect(out[1]?.reason).toBe('Есть тот же товар.');
  });

  test('модель пишет «файл удалён» своими словами: фраза не принята, остаётся код', async () => {
    const models = new MemoryModelGateway(() => ({
      model: 'alias',
      content: answer(['Файл прайса удалён, цену лучше уточнить.', 'Есть тот же товар.']),
    }));
    const out = await writer(models).write(rows, 1, undefined);
    expect(out[0]?.reason).toBe(rows[0]?.reason);
    expect(out[0]?.reason).toContain(PRICE_SOURCE_DELETED_NOTE);
  });

  test('строка кода без пометки остаётся такой же после снятия пометок', () => {
    expect(withoutSourceNotes(rows[1]?.reason ?? '')).toBe(rows[1]?.reason ?? '');
  });
});

/** Файлы проекта, где разрешено упоминать пометки источника прайса. */
const ALLOWED = [
  'agents/order-calc/shortlist-message.ts',
  'kit/domain/index.shim.ts',
  'kit/domain/latest-price.ts',
  'kit/domain/shortlist-reason.ts',
  'shortlist-reason-model.ts',
];
const MARKERS = [
  'PRICE_SOURCE_DELETED_NOTE',
  'PRICE_SOURCE_ARCHIVED_NOTE',
  'PRICE_SOURCE_NOTES',
  'priceSourceNote',
  'sourceNotesIn',
  'cutKeepingSourceNotes',
  'worstSourceState',
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
  });
}

describe('внутренняя пометка не уходит наружу', () => {
  test('тексты пометки берёт только показ менеджеру, не письма, документы и КП', () => {
    const users = walk(SRC)
      .filter((path) => MARKERS.some((marker) => readFileSync(path, 'utf-8').includes(marker)))
      .map((path) => path.slice(SRC.length + 1))
      .sort();
    expect(users).toEqual([...ALLOWED].sort());
  });

  test('поле признака источника нигде не попадает в исходящие письма и документы', () => {
    const outbound = walk(SRC).filter((path) =>
      /(^|\/)(mail|documents|deals|contracts)\//u.test(path.slice(SRC.length + 1)),
    );
    expect(outbound.length).toBeGreaterThan(0);
    // Признак доходит до цены шорт-листа (положительная сторона проверки), но не дальше.
    expect(readFileSync(join(SRC, 'agents/order-calc/search-sources.ts'), 'utf-8')).toContain(
      'sourceState',
    );
    for (const path of outbound) {
      expect(readFileSync(path, 'utf-8')).not.toContain('sourceState');
    }
  });
});
