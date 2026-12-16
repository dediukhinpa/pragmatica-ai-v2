import { describe, expect, test } from 'bun:test';
import {
  PRICES_MAIL_READ_PROMPT,
  PRICES_NO_REASK_RULE,
  PRICES_PROMPT,
} from '../../src/agents/prices/prompt';

/** Текст правила одной строкой: переносы строк промпта не мешают сравнению. */
const RULE = PRICES_NO_REASK_RULE.replace(/\s+/gu, ' ');

/** Жалоба 16.12: «все столбцы» -> «все восемь или конкретные? подтвердите». */
describe('промпт прайсов: не переспрашивать отвеченное', () => {
  test('правило входит в оба варианта промпта', () => {
    expect(PRICES_PROMPT).toContain(PRICES_NO_REASK_RULE);
    expect(PRICES_MAIL_READ_PROMPT).toContain(PRICES_NO_REASK_RULE);
  });

  test('«все» после вопроса означает все столбцы с числовыми ценами', () => {
    expect(RULE).toContain('«все», «всё», «оба», «везде»');
    expect(RULE).toContain('все столбцы с числовыми ценами');
    expect(RULE).toContain('Второй раз');
  });

  test('обратимая правка выполняется со сводкой, без второго подтверждения', () => {
    expect(RULE).toContain('без второго подтверждения');
    expect(RULE).toContain('можно вернуть');
    expect(RULE).toContain('не больше одного раза за просьбу');
  });
});
