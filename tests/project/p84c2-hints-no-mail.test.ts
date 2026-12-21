import { describe, expect, test } from 'bun:test';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import { MemoryKnowledgeSearch } from '../../src/kit/adapters/memory/knowledge-search.owned';
import type { PurchaseRequest } from '../../src/kit/domain/models';
import { CTX } from '../agents/support';
import { ORDER_REQUEST, REQUEST_ID, buildOrderDeps } from '../agents/order-support';

/** .84 Q4e: в подсказках базы знаний нет e-mail адресов, находка из письма остаётся. */

const REQUEST: PurchaseRequest = {
  ...ORDER_REQUEST,
  items: [{ name: 'тубус', quantity: 1, unit: 'шт' }],
};

const MAIL_TEXTS: readonly string[] = [
  'Письмо от info@shop.test: тубус в наличии',
  'Тубус картонный. Писать на sales.dept+tubus@opt-firm.example или звонить',
  'Контакт: Manager <m.test@mail.example>; тубус от 50 шт',
];

describe('Q4e: подсказки базы знаний без адресов почты', () => {
  for (const text of MAIL_TEXTS) {
    test(`адрес убран, находка осталась: ${text.slice(0, 24)}`, async () => {
      const deps = await buildOrderDeps({ request: REQUEST });
      deps.knowledge = new MemoryKnowledgeSearch(
        new Map([
          ['mail:12345', text],
          ['price/тубусы.xlsx', 'Тубус картонный, цена по запросу'],
        ]),
      );
      const out = await searchKnowledgeSuppliers.execute({ requestId: REQUEST_ID }, deps, CTX);
      expect(out.references.map((ref) => ref.documentId)).toContain('mail:12345');
      for (const ref of out.references) expect(ref.snippet).not.toMatch(/@/u);
    });
  }
});
