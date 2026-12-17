import { describe, expect, test } from 'bun:test';
import { PRICES_PHOTO_REDIRECT_RULE, PRICES_PROMPT } from '../../src/agents/prices/prompt';

/**
 * Жалоба 6 (prices/1952, 15.12 07:50 и 12:56): просьбы про фото продукции и шаблон сайта пришли
 * в бот прайсов, который фото не готовит; сотрудник остался без ответа. Реплики дословные.
 */
const ASKS = [
  'Заполни шаблон данными из файлов, подготовь фото продукции отдельно',
  'добавь данные из этих файлов в шаблон, фото вынеси отдельными файлами в jpeg',
];
const RULE = PRICES_PHOTO_REDIRECT_RULE.replace(/\s+/gu, ' ');

describe('бот прайсов: фото продукции и шаблон сайта направляются в бот сайта', () => {
  test('правило в промпте', () => {
    expect(PRICES_PROMPT).toContain(PRICES_PHOTO_REDIRECT_RULE);
  });

  test('называет бота сайта и обе дословные формы просьбы', () => {
    expect(RULE).toContain('Актуализация сайта (ИИ агент)');
    for (const ask of ASKS) expect(RULE.toLowerCase()).toContain(ask.toLowerCase());
  });

  test('не обещает фото сам и не молчит: одна фраза с направлением', () => {
    expect(RULE).toContain('не готовишь');
    expect(RULE).toContain('прямо скажи');
  });
});
