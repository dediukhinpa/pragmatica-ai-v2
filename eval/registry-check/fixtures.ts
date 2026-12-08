/*
 * Синтетическая разметка страниц реестров для тестов сверки: вымышленные компании, люди и ИНН
 * (ИНН только по форме и контрольной сумме, не настоящих организаций).
 */

/** ИНН с верной контрольной суммой (вымышленный) и ИНН с неверной. */
export const INN_A = '7700000009';
export const INN_B = '7700000016';
export const INN_BAD = '7700000001';

/** Страница компании в духе checko: директор, учредители, учредитель-компания. */
export function companyPage(inn: string): string {
  return `<!doctype html><html><head><title>ООО «Ромашка-Тест»</title></head><body>
<h1>ООО «Ромашка-Тест»</h1><div>ИНН <span id="copy-inn">${inn}</span></div>
<div>Руководитель</div><div>Генеральный директор</div>
<div><a href="/person/1">Тестов Тест Тестович</a></div>
<div>Учредители (3)</div>
<div>Пробная Проба Пробовна</div><div>Доля 50%</div>
<div>ООО «Вымысел»</div><div>Доля 30%</div>
<div>Примеров Пример Примерович</div><div>Доля 20%</div>
<div>Виды деятельности</div><div>Торговля оптовая</div>
</body></html>`;
}

/** Страница с бывшим директором, ликвидатором и учредителем с инициалами. */
export function formerPage(inn: string): string {
  return `<html><body><div>ИНН <span id="copy-inn">${inn}</span></div>
<div>Генеральный директор</div><div>Старов Стар Старович</div><div>до 01.01.2020</div>
<div>Руководитель</div><div>Ликвидатор Вымыслов Вымысл Вымыслович</div>
<div>Учредитель</div><div>Выдумкин В. В.</div>
</body></html>`;
}

/** Учредителей больше предела. */
export function manyOwnersPage(inn: string): string {
  const owners = ['Первов', 'Второв', 'Третьев', 'Четвертов', 'Пятов', 'Шестов']
    .map((surname) => `<div>${surname} Тест Тестович</div><div>Доля 10%</div>`)
    .join('');
  return `<html><body><div>ИНН <span id="copy-inn">${inn}</span></div>
<div>Учредители</div>${owners}<div>Контакты</div></body></html>`;
}

/** Незнакомая строка прерывает список, а после неё ещё человек. */
export function brokenListPage(inn: string): string {
  return `<html><body><div>ИНН <span id="copy-inn">${inn}</span></div>
<div>Учредители</div><div>Пробная Проба Пробовна</div><div>Сведения уточняются</div>
<div>Запасной Запас Запасович</div><div>Доля 50%</div></body></html>`;
}

/** Список list-org: два пункта, нужный - второй. */
export function listorgSearchPage(): string {
  return `<html><body><div class='org_list sr_list'>
<p><a href='/company/111'>ООО «Другая»</a><span class='sr_meta'><i>инн</i><span>${INN_B}</span>
</span></p>
<p><a href='/company/222'>ООО «Ромашка-Тест»</a><span class='sr_meta'><i>инн</i>
<span>${INN_A}</span></span></p></div></body></html>`;
}

/** Страница проверки браузера вместо страницы компании. */
export const CHALLENGE_HTML =
  '<html><head><title>Проверка браузера</title></head><body><p>Проверяем браузер…</p>' +
  '<p>Для просмотра нужен JavaScript.</p></body></html>';

/** Вымышленные ФИО и названия, которых не должно быть в выводе. */
export const PRIVATE_STRINGS = [
  'Тестов',
  'Пробная',
  'Примеров',
  'Ромашка',
  'Вымысел',
  'Старов',
  INN_A,
  INN_B,
];
