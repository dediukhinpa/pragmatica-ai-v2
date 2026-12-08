import { describe, expect, test } from 'bun:test';
import { parseRegistryPage } from '../../src/kit/domain/supplier-registry';
import { REGISTRY_OWNERS_MAX, parseRegistryPeople } from '../../src/registry-people';

/** Директор и владельцы со страницы реестра. Разметка и люди вымышлены. */

const DIRECTOR = 'Руководов Иван Петрович';
const OWNER = 'Владелина Анна Сергеевна';
const NONE = { directors: [], owners: [] };
const directorsOf = (html: string) => parseRegistryPeople(html).directors;
const ownersOf = (html: string) => parseRegistryPeople(html).owners;

describe('директор', () => {
  test('имя в той же строке, в следующей или после должности', () => {
    const pages = [
      `<div>Руководитель: <a href="/person/1">${DIRECTOR}</a></div>`,
      `<div>Руководитель</div><a href="/person/1">${DIRECTOR}</a>`,
      `<dt>Руководитель</dt><dd>Генеральный директор</dd><dd>${DIRECTOR}</dd>`,
      `<p>Генеральный директор <b>${DIRECTOR}</b> с 01.02.2020</p>`,
    ];
    for (const html of pages) expect(directorsOf(html)).toEqual([DIRECTOR]);
  });

  test('крупная компания: «Президент», «Председатель правления» и обе подписи сразу', () => {
    const pages = [
      `<div>Председатель правления</div><a href="/person/1">${DIRECTOR}</a>`,
      `<div>Президент: ${DIRECTOR}</div>`,
      `<dt>Президент, председатель правления</dt><dd>${DIRECTOR}</dd>`,
    ];
    for (const html of pages) expect(directorsOf(html)).toEqual([DIRECTOR]);
    expect(directorsOf(`<p>Председатель совета директоров ${DIRECTOR}</p>`)).toEqual([]);
  });

  test('бывший, ликвидатор, управляющий и временный директором не считаются', () => {
    const pages = [
      `<p>Бывший руководитель: ${DIRECTOR}</p>`,
      `<p>Руководитель: ${DIRECTOR} до 12.03.2020</p>`,
      `<div>Руководитель</div><div>Конкурсный управляющий</div><div>${DIRECTOR}</div>`,
      `<div>Руководитель</div><div>Ликвидатор ${DIRECTOR}</div>`,
      `<div>Руководитель: врио ${DIRECTOR}</div>`,
      `<div>Руководитель</div><div>${DIRECTOR}</div><div>с 01.02.2015 по 12.03.2020</div>`,
      `<div>Руководитель: ${DIRECTOR}</div><div>до 12.03.2020</div>`,
    ];
    for (const html of pages) expect(parseRegistryPeople(html)).toEqual(NONE);
  });

  test('неполное имя, посторонний текст перед именем и имя из скрипта не берутся', () => {
    const pages = [
      '<div>Руководитель: Руководов И. П.</div>',
      '<div>Руководитель: Руководов Иван</div>',
      `<div>Руководитель</div><div>Телефон</div><div>${DIRECTOR}</div>`,
      `<div>Директория товаров: ${DIRECTOR}</div>`,
      `<script type="application/ld+json">{"x":"<div>Руководитель: ${DIRECTOR}</div>"}</script>`,
      `<div>Отзыв оставил ${DIRECTOR}</div>`,
    ];
    for (const html of pages) expect(parseRegistryPeople(html)).toEqual(NONE);
  });

  test('двое руководителей возвращаются оба: выбирать одного код не будет', () => {
    const html = `<p>Директор: ${DIRECTOR}</p><p>Директор: ${OWNER}</p>`;
    expect(directorsOf(html)).toEqual([DIRECTOR, OWNER]);
  });
});

describe('владельцы', () => {
  test('несколько владельцев с долями, компания-учредитель пропускается', () => {
    const html = `<h2>Учредители (3)</h2><li>${OWNER}</li><li>Доля 60%</li>
      <li>ООО "Компания"</li><li>10 000 руб.</li><li>${DIRECTOR}</li>`;
    expect(ownersOf(html)).toEqual([OWNER, DIRECTOR]);
  });

  test('незнакомая строка и бывшие учредители завершают список', () => {
    const cases = ['Связанные лица', 'Исключённые учредители', 'История'];
    for (const line of cases) {
      const html = `<h2>Учредители</h2><p>${OWNER}</p><p>${line}</p><p>${DIRECTOR}</p>`;
      expect(ownersOf(html)).toEqual([OWNER]);
    }
    // Дата выхода на следующей строке относится к владельцу перед ней.
    for (const ended of ['Доля 50% до 2019', 'до 12.03.2020', 'с 01.02.2015 по 12.03.2020']) {
      const html = `<h2>Учредители</h2><p>${DIRECTOR}</p><p>Доля 50%</p><p>${OWNER}</p>`;
      expect(ownersOf(`${html}<p>${ended}</p>`)).toEqual([DIRECTOR]);
    }
    // Вышедший владелец отмечен в своей же строке.
    const left = `<h2>Учредители</h2><p>${OWNER} до 12.03.2020</p><p>${DIRECTOR}</p>`;
    expect(ownersOf(left)).toEqual([]);
    expect(ownersOf(`<h2>Бывшие учредители</h2><p>${OWNER}</p>`)).toEqual([]);
    expect(ownersOf(`<h2>Учредители (история)</h2><p>${OWNER}</p>`)).toEqual([]);
  });

  test('слишком длинный список не берётся целиком', () => {
    const names = ['Анна', 'Вера', 'Дарья', 'Елена', 'Жанна', 'Зоя'].map(
      (name) => `<p>Владелина ${name} Сергеевна</p>`,
    );
    expect(ownersOf(`<h2>Учредители</h2>${names.slice(1).join('')}`)).toHaveLength(
      REGISTRY_OWNERS_MAX,
    );
    expect(ownersOf(`<h2>Учредители</h2>${names.join('')}`)).toEqual([]);
  });
});

test('обычный разбор страницы реестра ФИО по-прежнему не читает', () => {
  const html = `<span id="clip_inn">1234567894</span><div>Руководитель: ${DIRECTOR}</div>
    <h2>Учредители</h2><p>${OWNER}</p>`;
  const data = JSON.stringify(parseRegistryPage(html));
  expect(data).toContain('1234567894');
  expect(data).not.toContain('Руководов');
  expect(data).not.toContain('Владелина');
});
