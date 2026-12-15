import { describe, expect, test } from 'bun:test';

import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { loadProposal, loadSourceResult } from '../../src/agents/order-calc/state';
import { linkChannelCards, withChannelCards } from '../../src/channel-cards';
import {
  MemoryTelegramChannelSource,
  MemoryTelegramPostExtractor,
} from '../../src/kit/adapters/memory/telegram-channel-source';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { mergeCandidates, type SourceResult } from '../../src/kit/domain/shortlist';
import { CTX } from '../agents/support';
import { REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/** Строка Telegram-канала склеивается с карточкой того же поставщика. Данные синтетические. */

const AD_PHRASE = 'каждое изделие делаем золотыми руками мастеров';

interface Card {
  id: string;
  name: string;
  website?: string | undefined;
}

async function repositoryOf(cards: readonly Card[]): Promise<MemorySupplierRepository> {
  const suppliers = new MemorySupplierRepository();
  for (const card of cards) {
    await suppliers.upsert({ id: card.id, name: card.name });
    const saved = await suppliers.getCard(card.id);
    if (saved === null) throw new Error('карточка не создана');
    await suppliers.saveCard({
      ...saved,
      ...(card.website === undefined ? {} : { website: card.website }),
    });
  }
  return suppliers;
}

/** Какой карточке отдана строка канала с этим названием и текстом поста. */
async function linkedTo(
  cards: readonly Card[],
  name: string,
  text = `${name}. Вазы на заказ`,
): Promise<string | undefined> {
  const suppliers = await repositoryOf(cards);
  const [candidate] = await linkChannelCards({ suppliers }, [
    { candidate: { name, score: 1 }, text },
  ]);
  return candidate?.supplierId;
}

const ART: Card = { id: 'sup-art', name: 'ArtLine', website: 'https://artline.example/' };

describe('карточка по названию и домену', () => {
  test('регистр, кавычки, юридическая форма и пробел в названии не мешают', async () => {
    for (const name of ['ArtLine', 'artline', 'ООО «ArtLine»', 'Art Line', 'ART-LINE']) {
      expect(await linkedTo([ART], name)).toBe('sup-art');
    }
  });

  test('название поста другое, но в посте сайт, по имени которого названа карточка', async () => {
    const text = 'Мастерская Арт Лайн. Вазы. Сайт: www.artline.example';
    expect(await linkedTo([ART], 'Мастерская Арт Лайн', text)).toBe('sup-art');
  });

  test('две карточки с одним названием: без домена не склеивается, домен решает', async () => {
    const cards = [ART, { id: 'sup-other', name: 'ArtLine', website: 'https://line.example' }];
    expect(await linkedTo(cards, 'ArtLine')).toBeUndefined();
    expect(await linkedTo(cards, 'ArtLine', 'ArtLine, https://line.example/catalog')).toBe(
      'sup-other',
    );
  });

  test('сомнение: чужой сайт в посте, короткое название, только часть названия', async () => {
    expect(await linkedTo([ART], 'ArtLine', 'ArtLine artline-shop.example')).toBeUndefined();
    expect(await linkedTo([{ id: 'sup-s', name: 'Арт' }], 'Арт')).toBeUndefined();
    expect(await linkedTo([ART], 'ArtLine Studio')).toBeUndefined();
    expect(await linkedTo([ART], 'Line')).toBeUndefined();
  });

  test('почта, мессенджер и маркетплейс в посте - не чужой сайт', async () => {
    const text = 'ArtLine info@mail.example https://t.me/artline_shop https://www.ozon.ru/seller/1';
    expect(await linkedTo([ART], 'ArtLine', text)).toBe('sup-art');
  });

  test('сбой базы: строка остаётся как была', async () => {
    const suppliers = await repositoryOf([ART]);
    suppliers.listPage = () => Promise.reject(new Error('down'));
    const [candidate] = await linkChannelCards({ suppliers }, [
      { candidate: { name: 'ArtLine', score: 1 }, text: 'ArtLine' },
    ]);
    expect(candidate).toEqual({ name: 'ArtLine', score: 1 });
  });
});

describe('слияние', () => {
  const channel: SourceResult = {
    source: 'telegram',
    status: 'ok',
    candidates: [{ name: 'ArtLine', score: 1, reference: 'tg:c/1' }],
  };
  const externalId = (name: string): string => `external:${name}`;

  test('одно название у двух карточек: строка канала отдельная', () => {
    const base: SourceResult = {
      source: 'knowledge',
      status: 'ok',
      candidates: [
        { name: 'ArtLine', supplierId: 'a', score: 1 },
        { name: 'ArtLine', supplierId: 'b', score: 1 },
      ],
    };
    const merged = mergeCandidates([base, channel], { limit: 10, externalId });
    expect(merged.entries.map((entry) => entry.supplierId).sort()).toEqual([
      'a',
      'b',
      'external:artline',
    ]);
  });

  test('карточка, уже найденная по базе, второй раз не добавляется', () => {
    const own = { name: 'ArtLine', supplierId: 'a', score: 1 };
    const results: SourceResult[] = [
      { source: 'knowledge', status: 'ok', candidates: [own] },
      { ...channel, candidates: [{ name: 'ArtLine', supplierId: 'a', score: 1 }] },
    ];
    expect(withChannelCards(results, [own])).toEqual(results);
  });
});

describe('шорт-лист целиком', () => {
  async function shortlist() {
    const deps = await buildOrderDeps({
      request: {
        id: REQUEST_ID,
        dealRef: 'D-1',
        items: [{ name: 'Ваза фарфоровая', quantity: 10, unit: 'шт' }],
        createdAt: '2026-11-01T00:00:00.000Z',
      },
    });
    await deps.suppliers.upsert({ id: ART.id, name: ART.name, email: 'hello@artline.example' });
    const card = await deps.suppliers.getCard(ART.id);
    if (card === null) throw new Error('карточка не создана');
    await deps.suppliers.saveCard({ ...card, website: ART.website });
    const post = {
      channel: 'suppliers',
      messageId: 7,
      date: '2026-11-01T10:00:00.000Z',
      text: 'ArtLine. Ваза ручной работы. Подробнее: https://artline.example/',
    };
    deps.telegramChannel = {
      source: new MemoryTelegramChannelSource([post]),
      extractor: new MemoryTelegramPostExtractor(() => ({
        name: 'ArtLine',
        leadTime: AD_PHRASE,
      })),
      maxPosts: 5,
    };
    await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
    return deps;
  }

  test('пост получает карточку; рекламная фраза сроком не становится', async () => {
    const deps = await shortlist();
    const stored = await loadSourceResult(deps, REQUEST_ID, 'telegram');
    expect(stored?.candidates).toMatchObject([{ name: 'ArtLine', supplierId: ART.id }]);
    expect(stored?.candidates[0]?.leadTime).toBeUndefined();
    expect(stored?.candidates[0]?.telegramFields ?? []).not.toContain('leadTime');
  });

  test('одна строка с сайтом и почтой карточки, из базы и из канала', async () => {
    const deps = await shortlist();
    await buildShortlist.execute({ requestId: REQUEST_ID }, deps, CTX);
    const entries = (await loadProposal(deps, REQUEST_ID))?.entries ?? [];
    const own = entries.filter((entry) => /art ?line/iu.test(entry.name));
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({
      supplierId: ART.id,
      website: ART.website,
      email: 'hello@artline.example',
      sources: ['knowledge', 'telegram'],
    });
    expect(JSON.stringify(own[0])).not.toContain(AD_PHRASE);
  });
});
