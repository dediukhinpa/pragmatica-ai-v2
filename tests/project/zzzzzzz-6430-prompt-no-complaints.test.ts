import { describe, expect, test } from 'bun:test';
import { ORDER_CALC_PROMPT } from '../../src/agents/order-calc/prompt';
import { SUPPLIER_DISCOVERY_PROMPT } from '../../src/supplier-discovery';

/**
 * .83, Q4: примеры в подсказках модели не берутся из жалоб сотрудников: ни предметов, ни городов
 * разбираемых заявок. Подсказка с такими словами подгоняет модель под известные случаи.
 */
const COMPLAINT_WORDS = /подвес|обвес|термокруж|ежедневник|календар|екатеринбург|екб/iu;

describe('подсказки модели без слов из жалоб', () => {
  for (const [name, text] of [
    ['заявки', ORDER_CALC_PROMPT],
    ['пополнения базы', SUPPLIER_DISCOVERY_PROMPT],
  ] as const) {
    test(`подсказка ${name}`, () => {
      expect(COMPLAINT_WORDS.exec(text)?.[0]).toBeUndefined();
    });
  }
});
