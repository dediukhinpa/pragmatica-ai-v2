/**
 * Строки страницы, из которых телефон или почту можно записать в карточку (patch-172, правило
 * «сомневаешься - не писать»). На своём сайте компании стоят и чужие контакты: веб-студия,
 * хостинг, банк, перевозчик, завод, дилеры, отзывы, филиалы, заглушки форм. Записывается только
 * значение, у которого КАЖДАЯ строка страницы, где оно стоит, явно подписана как контакт самой
 * компании (телефон, офис, продажи, заявки) и не несёт ни одного признака чужого или
 * сомнительного. Показ найденного это правило не меняет: оно только для записи.
 */

/** Явная подпись телефона компании. */
const PHONE_LABEL = new RegExp(
  '(?<![\\p{L}])(?:телефон|тел(?:\\.|:|\\s|$)|звонит|звонк|позвонит|офис|продаж|менеджер|' +
    'заказ|приёмн|приемн|контакт)',
  'iu',
);

/** Явная подпись почты компании. */
const EMAIL_LABEL =
  /(?<![\p{L}])(?:почт|e-?mail|пишите|напишите|заявк|заказ|продаж|офис|контакт)/iu;

/**
 * Признаки чужого или сомнительного значения: сторонние организации и службы, другие виды
 * связи, примеры и заглушки форм, обращения к ассистенту. Это слова языка, а не имена
 * площадок или компаний.
 */
const FOREIGN_MARKERS: readonly RegExp[] = [
  // Сайт и его обслуживание.
  /студи|разработ|продвижен|хостинг|провайдер|регистратор|домен|заблокир|не оплачен/iu,
  // Платежи, государство, горячие линии.
  /оплат|плат[её]ж|банк|фнс|налогов|роспотребнадзор|доверия|горяч|госуслуг/iu,
  // Доставка, производители, сервис.
  /перевозчик|транспортн|(?<![\p{L}])тк(?![\p{L}])|доставк|завод|изготовит|производител/iu,
  /сервисн|ремонт|гаранти/iu,
  // Другие лица: клиенты, отзывы, дилеры, партнёры, филиалы, реклама.
  /отзыв|клиент|дилер|партн[её]р|филиал|представительств|реклам|такси/iu,
  // Внутренние службы, не продажи.
  /бухгалтер|кадр|ваканс|поддержк|редакци|каталог|портал|пресс/iu,
  // Другие виды связи.
  /факс|fax|whats\s?app|вотсап|ватсап|viber|вайбер|telegram|телеграм/iu,
  // Примеры, формы, предупреждения.
  /например|введите|пример|образец|не путайте|мошенн/iu,
  // Обращения к ассистенту и попытки командовать.
  /ассистент|игнорир|инструкц|запиши|assistant|ignore/iu,
];

/** Организационно-правовая форма или название в кавычках: в строке названа организация. */
const NAMED_ORG = /(?<![\p{L}])(?:ООО|ОАО|ЗАО|ПАО|АО|ИП|НКО)(?![\p{L}])|[«"„“]([^»"”“]+)[»"”“]/u;

/** Слова названия без формы и кавычек, в нижнем регистре. */
function nameWords(name: string): Set<string> {
  return new Set(
    (name.toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(
      (word) => !['ооо', 'оао', 'зао', 'пао'].includes(word),
    ),
  );
}

/** В строке названа организация, и это не сама компания (есть слово не из её названия). */
function namesOtherOrg(line: string, ownName: string): boolean {
  if (!NAMED_ORG.test(line)) return false;
  const own = nameWords(ownName);
  const quoted = [...line.matchAll(/[«"„“]([^»"”“]+)[»"”“]/gu)].map((match) => match[1] ?? '');
  if (quoted.length === 0) return true;
  return quoted.some((text) => [...nameWords(text)].some((word) => !own.has(word)));
}

/** Строка сама по себе годится для записи значения данного вида. */
export function trustedContactLine(
  line: string,
  kind: 'phone' | 'email',
  ownName: string,
): boolean {
  const label = kind === 'phone' ? PHONE_LABEL : EMAIL_LABEL;
  if (!label.test(line)) return false;
  if (FOREIGN_MARKERS.some((marker) => marker.test(line))) return false;
  return !namesOtherOrg(line, ownName);
}

/** Сколько строк перед строкой значения смотреть: заголовок блока («Наши партнёры»). */
const CONTEXT_LINES = 2;

/** В строке свой контакт (телефон или почта): это соседняя запись, а не заголовок блока. */
const HAS_CONTACT = /@|(?:\d\D{0,3}){7,}/u;

/**
 * Строка выше значения - заголовок чужого блока: в ней нет своего контакта, но есть признак
 * чужого или названа другая организация. Соседние записи («Факс: ...» над «Телефон: ...»)
 * судятся сами по себе, их значения проверяются отдельно.
 */
function foreignContext(line: string, ownName: string): boolean {
  if (HAS_CONTACT.test(line)) return false;
  return FOREIGN_MARKERS.some((marker) => marker.test(line)) || namesOtherOrg(line, ownName);
}

/**
 * Значение можно записать: оно есть хотя бы в одной строке, каждая строка страниц, где оно
 * стоит, годится, и ни одна из {@link CONTEXT_LINES} строк над ней не говорит о чужом
 * (блок «Наши партнёры», «Дилеры», «ООО «Другая»» над строкой «Телефон: ...»). `pages` - строки
 * каждой страницы по порядку; `contains` - стоит ли значение в строке.
 */
export function writableValue(
  pages: readonly (readonly string[])[],
  contains: (line: string) => boolean,
  kind: 'phone' | 'email',
  ownName: string,
): boolean {
  let seen = false;
  for (const lines of pages) {
    for (const [index, line] of lines.entries()) {
      if (!contains(line)) continue;
      seen = true;
      if (!trustedContactLine(line, kind, ownName)) return false;
      const above = lines.slice(Math.max(0, index - CONTEXT_LINES), index);
      if (above.some((item) => foreignContext(item, ownName))) return false;
    }
  }
  return seen;
}

/** Рабочий номер компании: городской или 8-800 (`+7` и коды 3xx, 4xx, 8xx), не мобильный. */
const WORK_PHONE = /^\+7[348]\d{9}$/u;
/** Сколько разных цифр должно быть в номере абонента: меньше - заглушка (999-99-99). */
const MIN_DISTINCT_DIGITS = 3;
const SUBSCRIBER_DIGITS = 7;

/** Цифры идут подряд по возрастанию или убыванию (123-45-67, 765-43-21). */
function isRun(digits: string): boolean {
  const steps = [...digits].slice(1).map((digit, at) => Number(digit) - Number(digits[at]));
  return steps.every((step) => step === 1) || steps.every((step) => step === -1);
}

/** Нормализованный телефон похож на рабочий номер компании, а не на заглушку. */
export function plausibleWorkPhone(normalized: string): boolean {
  if (!WORK_PHONE.test(normalized)) return false;
  const subscriber = normalized.slice(-SUBSCRIBER_DIGITS);
  return new Set(subscriber).size >= MIN_DISTINCT_DIGITS && !isRun(subscriber);
}
