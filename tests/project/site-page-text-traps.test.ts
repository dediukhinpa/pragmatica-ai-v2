import { describe, expect, test } from 'bun:test';

import { htmlToLines } from '../../src/site-page-text';

/*
 * patch-150: ловушки очистки страницы, съедавшие основной текст (разметка вымышленная).
 * (1) ul/ol с «nav»/«menu» внутри слова класса («canvas», «unavailable») считался меню;
 * (2) самозакрытый или незакрытый svg вырезал весь хвост страницы вместе с каталогом.
 */

const PRICE = 'Кружка Примерная белая 330 мл - 189 руб при тираже от 300 шт';
const OTHER = 'Кружка Примерная чёрная 350 мл - 210 руб при тираже от 100 шт';
const text = (html: string): string => htmlToLines(html).map((line) => line.text).join('\n');
const page = (body: string): string =>
  `<html><body><h1>Кружки керамические</h1>${body}<p>Доставка по России.</p></body></html>`;
const items = `<li><a href="/k/1/">Кружка белая</a> ${PRICE}</li><li>${OTHER}</li>`;

describe('ul/ol: menu и nav - только частью класса', () => {
  test.each(['canvas-list', 'items unavailable'])('класс «%s» - не меню', (cls) => {
    // Каталог из одних ссылок: доля текста вне ссылок мала, спасает только целое слово класса.
    const links = `<li><a href="/k/1/">${PRICE}</a></li><li><a href="/k/2/">${OTHER}</a></li>`;
    expect(text(page(`<ul class="${cls}">${links}</ul>`))).toContain(PRICE);
  });

  test('класс «price-menu» с текстом страницы держит доля текста', () => {
    expect(text(page(`<ul class="price-menu">${items}</ul>`))).toContain(PRICE);
  });

  test('настоящее меню списком вырезается', () => {
    const menu = '<ul class="top-menu"><li><a href="/a/">Пункт Альфа</a></li></ul>';
    const lines = text(page(`${menu}<p>${PRICE}</p>`));
    expect(lines).not.toContain('Пункт Альфа');
    expect(lines).toContain(PRICE);
  });
});

describe('блоки без пары не съедают хвост', () => {
  test('самозакрытый svg перед каталогом и чужой </svg> после', () => {
    const icon = '<svg class="i" viewBox="0 0 1 1"/>';
    const html = page(`${icon}<p>${PRICE}</p><svg><path d="M0"/></svg><p>${OTHER}</p>`);
    const lines = text(html);
    expect(lines).toContain(PRICE);
    expect(lines).toContain(OTHER);
  });

  test('незакрытый svg перед каталогом: только тег', () => {
    expect(text(page(`<svg viewBox="0 0 1 1"><p>${PRICE}</p><p>${OTHER}</p>`))).toContain(PRICE);
  });

  test('незакрытый svg в конце и незакрытый script - хвост вырезан', () => {
    const icon = `<html><body><p>${PRICE}</p><p>${OTHER}</p><svg><text>иконка</text></body></html>`;
    expect(text(icon)).not.toContain('иконка');
    // Текста страницы меньше, чем кода в хвосте: код вырезается всё равно.
    const broken = '<html><body><p>Кружка 189 руб</p><script>var secret = "код";</body></html>';
    const script = text(broken);
    expect(script).toContain('Кружка 189 руб');
    expect(script).not.toContain('secret');
  });
});
