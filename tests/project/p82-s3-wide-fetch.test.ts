import { describe, expect, test } from 'bun:test';
import { MemoryPriceRelevanceChecker } from '../../src/kit/adapters/memory/price-relevance';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import type { PriceItem } from '../../src/kit/domain/models';
import type { PriceRelevanceInput } from '../../src/kit/ports/price-relevance';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * R15 (.82): на «ленты» из 100 строк чужие занимали предел, а подходящие, стоявшие дальше в
 * выдаче поиска, не доходили до проверки. Теперь поиск берёт шире, а строки с предметом позиции
 * идут первыми. Данные синтетические.
 */
const DATE = '2026-01-01';
const FOREIGN = 150;
const OWN = 12;

const row = (supplierId: string, productName: string): PriceItem => ({
  supplierId,
  productName,
  price: 50,
  currency: 'RUB',
  date: DATE,
});

describe('предел строк не съедают чужие', () => {
  for (const [position, own, foreign] of [
    ['ленты', 'Лента атласная', 'Ленточный конвейер'],
    ['значки', 'Значок металлический', 'Значковая коллекция'],
    ['магниты', 'Магнит акриловый', 'Магнитная рамка'],
  ] as const) {
    test(`«${position}»: все подходящие строки доходят до проверки`, async () => {
      const request: PurchaseRequest = {
        ...ORDER_REQUEST,
        items: [{ name: position, quantity: 100, unit: 'не указана' }],
      };
      const deps = await buildOrderDeps({ request });
      const checked: string[] = [];
      deps.priceRelevance = new MemoryPriceRelevanceChecker((input: PriceRelevanceInput) => {
        for (const item of input.items) for (const name of item.names) checked.push(name.name);
        return {
          results: input.items.map((item) => ({
            item: item.item,
            grades: item.names.map(({ key }) => ({ key, grade: 'exact', reason: 'тест' })),
          })),
        };
      });
      // Чужие стоят в выдаче раньше подходящих (так отдаёт гибридный поиск).
      const rows = [
        ...Array.from({ length: FOREIGN }, (_, at) => row(`f${at}`, `${foreign} ${at}`)),
        ...Array.from({ length: OWN }, (_, at) => row(`o${at}`, `${own} ${at}`)),
      ];
      deps.prices.searchRankedProducts = async (_query, limit) => rows.slice(0, limit);
      await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
      const ownChecked = checked.filter((name) => name.startsWith(own));
      expect(ownChecked.length).toBe(OWN);
    });
  }
});
