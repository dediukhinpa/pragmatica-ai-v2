import { describe, expect, test } from 'bun:test';
import { markdownBoldToBbCode } from '@business-ai/adapters';
import {
  LIST_TEXT_MAX_CHARS,
  plainValue,
  supplierItemBlocks,
  supplierListMessages,
  type SupplierListItem,
} from '../../src/supplier-list-format';

/**
 * Общий вид выдачи списка поставщиков (11.12): жирное название, поля с подписями, разделитель
 * между поставщиками; длинный список делится по карточкам. Данные выдуманные.
 */

const item = (number: number, extra = ''): SupplierListItem => ({
  number,
  name: `ООО «Швейный цех ${number}»`,
  note: 'из интернета',
  fields: [
    { label: 'Сайт', value: `shvei${number}.test`, link: `https://shvei${number}.test` },
    { label: 'Город', value: '' },
    { label: 'Сводка', value: `Пошив спецодежды [1]${extra}` },
    { label: 'Внимание', value: 'название по домену: проверьте', alert: true },
  ],
});

describe('вид выдачи', () => {
  test('карточка блоками: жирный заголовок, поля с подписями, пустые поля не печатаются', () => {
    expect(supplierItemBlocks(item(3))).toEqual([
      { kind: 'message', text: '[B]3. ООО «Швейный цех 3»[/B] · из интернета' },
      {
        kind: 'grid',
        rows: [
          { name: 'Сайт', value: 'shvei3.test', link: 'https://shvei3.test' },
          { name: 'Сводка', value: 'Пошив спецодежды [1]' },
          { name: 'Внимание', value: 'название по домену: проверьте', tone: 'alert' },
        ],
      },
      { kind: 'delimiter' },
    ]);
  });

  test('с вложениями - одно сообщение; текст-откат с жирным, которое канал переводит в [B]', () => {
    const messages = supplierListMessages(
      { lead: 'Нашёл:', items: [item(1), item(2)], tail: ['Назовите номера.'] },
      true,
    );
    expect(messages).toHaveLength(1);
    const [message] = messages;
    expect(message?.blocksLead).toBe('Нашёл:');
    expect(message?.blocks?.filter((block) => block.kind === 'delimiter')).toHaveLength(2);
    expect(message?.blocks?.at(-1)).toEqual({ kind: 'message', text: 'Назовите номера.' });
    expect(message?.text).toContain('**1. ООО «Швейный цех 1»** · из интернета\nСайт: shvei1');
    expect(markdownBoldToBbCode(message?.text ?? '')).toContain('[b]2. ООО «Швейный цех 2»[/b]');
    expect(message?.text).not.toContain('Город:');
  });

  test('без вложений длинный список - частями по карточкам, ни одна не разорвана', () => {
    const long = 'x'.repeat(500);
    const items = Array.from({ length: 12 }, (_, index) => item(index + 1, long));
    const messages = supplierListMessages({ lead: 'Кандидаты:', items, tail: ['Конец.'] }, false);
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) {
      expect(message.text.length).toBeLessThanOrEqual(LIST_TEXT_MAX_CHARS);
      expect(message.blocks).toBeUndefined();
    }
    const joined = messages.map((message) => message.text).join('\n\n');
    for (const one of items) expect(joined).toContain(`**${one.number}. ${one.name}** ·`);
    // Каждая карточка целиком в одном сообщении.
    for (const one of items) {
      const holder = messages.find((message) => message.text.includes(`**${one.number}. `));
      expect(holder?.text).toContain(`Пошив спецодежды [1]${long}`);
    }
    expect(messages[0]?.text.startsWith('Кандидаты:')).toBe(true);
    expect(messages.at(-1)?.text.endsWith('Конец.')).toBe(true);
  });

  test('разметка из внешнего текста не срабатывает, сноски остаются', () => {
    expect(plainValue('[URL=https://evil.test]жми[/URL] **жирно** [1]')).toBe(
      '(URL=https://evil.test)жми(/URL) жирно [1]',
    );
  });
});
