import { describe, expect, test } from 'bun:test';
import { searchWeb } from '../../src/agents/order-calc/search-sources';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { shortlistPlaceOf } from '../../src/shortlist-place';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/**
 * Жалоба 3 (18.12): «где сделать лазерную гравировку на металле в Челябинске» - из интернета
 * приходили не челябинские: город не попадал в веб-запрос и не был требованием. Синтетика.
 */
describe('город из слов сотрудника', () => {
  test('становится обязательным местом шорт-листа без слова «только»', () => {
    const place = shortlistPlaceOf(
      { items: [{ name: 'гравировка на металле', criteria: { city: 'Челябинск' } }] },
      undefined,
      undefined,
      [],
    );
    expect(place.required?.target.label).toBe('Челябинск');
  });

  test('без города в критериях требования нет', () => {
    const place = shortlistPlaceOf(
      { items: [{ name: 'гравировка на металле' }] },
      undefined,
      undefined,
      [],
    );
    expect(place.required).toBeUndefined();
  });

  test('другой город и товар: пледы в Казани', () => {
    const place = shortlistPlaceOf(
      { items: [{ name: 'пледы', criteria: { city: 'Казань' } }] },
      undefined,
      undefined,
      [],
    );
    expect(place.required?.target.label).toBe('Казань');
  });

  test('город добавляется в веб-запрос кодом, если модель его не передала', async () => {
    const request: PurchaseRequest = {
      ...ORDER_REQUEST,
      items: [
        { name: 'лазерная гравировка на металле', unit: 'шт', criteria: { city: 'Челябинск' } },
      ],
    };
    const deps = await buildOrderDeps({ request });
    const asked: string[] = [];
    const original = deps.web.search.bind(deps.web);
    deps.web.search = async (query, limit) => {
      asked.push(query);
      return original(query, limit);
    };
    await searchWeb.execute({ requestId: REQUEST_ID }, deps, CTX);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((query) => query.includes('Челябинск'))).toBe(true);
  });
});
