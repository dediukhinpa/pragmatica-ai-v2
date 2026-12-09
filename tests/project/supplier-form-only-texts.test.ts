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
 * patch-147, решение владельца 09.12: у агента «Поставщики» один табличный путь - анкета Excel
 * (обновляет карточки, которые уже есть). Файл-шаблон не предлагается нигде, кроме одного
 * правила: на просьбу добавить пачку новых поставщиков таблицей агент отвечает «пока по одному
 * в чате или пришлите прежний файл-шаблон». Присланный старый шаблон по-прежнему принимается.
 */

const TEMPLATE_WORD = /шаблон/iu;
const BATCH_RULE = '«Пока по одному в чате или пришлите прежний файл-шаблон»';

/** Пункты промпта верхнего уровня («- ...» с продолжением строк). */
function bullets(prompt: string): string[] {
  return prompt.split(/\n(?=- )/u).filter((part) => part.startsWith('- '));
}

describe('промпт: шаблон - только в правиле про пачку новых поставщиков', () => {
  for (const [name, prompt] of [
    ['с дополнением карточки', SUPPLIER_CARDS_PROMPT],
    ['без дополнения карточки', SUPPLIER_CARDS_PROMPT_WITHOUT_ENRICH],
  ] as const) {
    test(name, () => {
      const withTemplate = bullets(prompt).filter((part) => TEMPLATE_WORD.test(part));
      expect(withTemplate).toHaveLength(1);
      const [rule = ''] = withTemplate;
      expect(rule).toContain('НОВЫХ поставщиков таблицей');
      expect(rule).toContain(BATCH_RULE);
      expect(rule.replace(/\s+/gu, ' ')).toContain('Больше этот файл нигде не предлагайте');
      // Прежний пункт «загрузить пачкой: файлом-шаблоном» как путь не звучит.
      expect(prompt).not.toContain('загрузить пачкой');
      expect(prompt).not.toContain('по шаблону');
      // Табличный путь - анкета, и она только для существующих карточек.
      const form = bullets(prompt).find((part) => part.includes('issueSupplierUpdateForm'));
      expect(form).toContain('только анкетой Excel');
      expect(form).toContain('новых строк в ней нет');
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

describe('инструкция анкеты не обещает новых строк и не предлагает шаблон', () => {
  test('первый лист анкеты', () => {
    const sheet = buildFormGuideSheet([], []);
    const text = sheet.rows.flat().map((cell) => cell.text).join('\n');
    expect(text).toContain('Новых строк она не принимает');
    expect(text).toContain('нового поставщика добавьте в чате');
    expect(text).not.toMatch(TEMPLATE_WORD);
  });
});
