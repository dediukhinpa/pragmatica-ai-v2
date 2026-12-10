import { describe, expect, test } from 'bun:test';
import {
  SUPPLIER_CARDS_PROMPT,
  SUPPLIER_CARDS_PROMPT_WITHOUT_ENRICH,
  SUPPLIER_HELP_TEXT,
  withSupplierCardsGreeting,
} from '../../src/agents/suppliers/prompt';
import { buildFormGuideSheet } from '../../src/agents/suppliers/update-form-guide';
import { PROJECT_GREETING_ACTIONS } from '../../src/chat-hooks';

/**
 * patch-147, решение владельца 09.12: у агента «Поставщики» один табличный путь - анкета Excel.
 * .12 (patch-148, п.1): анкета ещё и добавляет новых поставщиков строкой без ID, поэтому
 * временный ответ .10 «пока по одному в чате или пришлите прежний файл-шаблон» снят. Шаблон
 * звучит только в правиле «не предлагайте»; присланный старый шаблон по-прежнему принимается.
 */

const TEMPLATE_WORD = /шаблон/iu;
const TEMPLATE_RULE = 'Прежний файл-шаблон не предлагайте';
/** Временный ответ .10 про пачку новых: в .12 его быть не должно. */
const RETIRED_BATCH_ANSWER = 'Пока по одному в чате';
const NEW_ROW_RULE = 'строка внизу основного листа без номера (ID)';

/** Пункты промпта верхнего уровня («- ...» с продолжением строк). */
function bullets(prompt: string): string[] {
  return prompt.split(/\n(?=- )/u).filter((part) => part.startsWith('- '));
}

describe('промпт: шаблон - только в правиле «не предлагайте», новые - анкетой', () => {
  for (const [name, prompt] of [
    ['с дополнением карточки', SUPPLIER_CARDS_PROMPT],
    ['без дополнения карточки', SUPPLIER_CARDS_PROMPT_WITHOUT_ENRICH],
  ] as const) {
    test(name, () => {
      const withTemplate = bullets(prompt).filter((part) => TEMPLATE_WORD.test(part));
      expect(withTemplate).toHaveLength(1);
      const [rule = ''] = withTemplate;
      expect(rule).toContain(TEMPLATE_RULE);
      expect(prompt).not.toContain(RETIRED_BATCH_ANSWER);
      // Прежний пункт «загрузить пачкой: файлом-шаблоном» как путь не звучит.
      expect(prompt).not.toContain('загрузить пачкой');
      expect(prompt).not.toContain('по шаблону');
      // Табличный путь - анкета: и для существующих карточек, и для пачки новых.
      const form = bullets(prompt).find((part) => part.includes('issueSupplierUpdateForm'));
      expect(form).toContain('только анкетой Excel');
      expect(form).toContain('НОВЫХ поставщиков');
      expect(form?.replace(/\s+/gu, ' ')).toContain(NEW_ROW_RULE);
      expect(form).not.toContain('новых строк в ней нет');
    });
  }
});

describe('справка и кнопки: только анкета, без шаблона', () => {
  test('справка: пунктов два, анкета есть, шаблона нет', () => {
    expect(SUPPLIER_HELP_TEXT).not.toMatch(TEMPLATE_WORD);
    expect(SUPPLIER_HELP_TEXT).not.toContain('Файлом');
    const numbered = SUPPLIER_HELP_TEXT.split('\n').filter((line) => /^\d+\. /u.test(line));
    expect(numbered.map((line) => line.slice(0, 2))).toEqual(['1.', '2.']);
    expect(numbered[1]).toStartWith('2. Письмом или визиткой');
    expect(SUPPLIER_HELP_TEXT).toContain('«пришли анкету Excel»');
    expect(SUPPLIER_HELP_TEXT).toContain('строками внизу основного листа без номера (ID)');
    expect(SUPPLIER_HELP_TEXT).not.toContain('500 строк');
  });

  test('кнопки приветствия: «Анкета Excel» вместо «Шаблона», действия кода у неё нет', () => {
    const greeting = withSupplierCardsGreeting({ role: 'р', examples: ['п'], buttons: [] });
    const texts = greeting.buttons.flatMap((button) => [button.label, button.prompt]);
    expect(texts.filter((text) => TEMPLATE_WORD.test(text))).toEqual([]);
    expect(greeting.buttons.map((button) => button.label)).toEqual([
      'Добавить поставщика',
      'Помощь по поставщикам',
      'Анкета Excel по поставщикам',
    ]);
    const form = greeting.buttons.at(-1);
    expect(form?.action).toBeUndefined();
    expect(form?.prompt).toContain('анкету Excel');
    expect(greeting.buttons.some((button) => button.action === 'supplier-template')).toBe(false);
    // Справка по-прежнему отвечает кодом.
    expect(typeof PROJECT_GREETING_ACTIONS['supplier-help']).toBe('function');
  });
});

describe('инструкция анкеты: новые строки принимаются, шаблон не предлагается', () => {
  test('первый лист анкеты', () => {
    const sheet = buildFormGuideSheet([], []);
    const text = sheet.rows.flat().map((cell) => cell.text).join('\n');
    expect(text).toContain(NEW_ROW_RULE);
    expect(text).not.toContain('Новых строк она не принимает');
    expect(text).not.toContain('нового поставщика добавьте в чате');
    expect(text).not.toMatch(TEMPLATE_WORD);
  });
});
