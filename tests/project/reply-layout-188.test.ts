import { describe, expect, test } from 'bun:test';
import { markdownBoldToBbCode } from '@business-ai/adapters';

import { blocks, bold, bullets, labelled } from '../../src/chat-layout';

/** Оформление сообщений кода (patch-188): жирный, построчный перечень, пустые строки. */

describe('разметка переживает конвертацию канала Битрикс24', () => {
  test('заголовок жирным, пункты построчно, блоки через пустую строку', () => {
    const text = blocks(bold('Статус заказа «пледы»'), [bold('Фирма'), ...bullets(['а', 'б'])]);
    expect(text).toBe('[B]Статус заказа «пледы»[/B]\n\n[B]Фирма[/B]\n• а\n• б');
    expect(markdownBoldToBbCode(text)).toBe(text);
  });

  test('скобки и «**» из данных не становятся разметкой', () => {
    expect(bold('ООО [USER=1] **x**')).toBe('[B]ООО (USER=1) x[/B]');
  });

  test('одно значение - строкой, несколько - списком', () => {
    expect(labelled('Не нашли', ['сроки'])).toEqual(['Не нашли: сроки']);
    expect(labelled('Не нашли', ['сроки', 'цены'])).toEqual(['Не нашли:', '• сроки', '• цены']);
  });
});
