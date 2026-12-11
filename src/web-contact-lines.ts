import { withinBlockOf, type BlockLine } from './web-contact-blocks';

/**
 * Какие телефоны и почты со страниц сайта компании брать (fix/web-contact-blocks, правило
 * «сомневаешься - не брать»). На своём сайте компании стоят и чужие контакты: дилеры, «где
 * купить», веб-студия, хостинг, банк, управляющая компания, охрана, подрядчики, заказчики,
 * аварийные службы, отзывы, филиалы, заглушки форм. Значение берётся, только если:
 * - хотя бы в одной строке оно стоит рядом с явной подписью контакта самой компании («Телефон»,
 *   «Отдел продаж», «E-mail»...) - в той же короткой строке или в строке-подписи прямо над ним;
 * - ни одна строка, где оно стоит, и ни один заголовок её блока или блоков, её содержащих
 *   (по разметке, а не по числу строк), не говорит о чужом.
 * Признаки чужого - слова языка, а не имена площадок или компаний.
 */

/** Явная подпись телефона компании. */
const PHONE_LABEL = new RegExp(
  '(?<![\\p{L}])(?:телефон|тел(?:\\.|:|\\s|$)|звонит|звонк|позвонит|офис|продаж|менеджер|' +
    'заказ|приёмн|приемн|контакт|многоканальн|беспл|опт(?![\\p{L}])|оптов)',
  'iu',
);

/** Явная подпись почты компании. */
const EMAIL_LABEL =
  /(?<![\p{L}])(?:почт|e-?mail|эл\.|пишите|напишите|заявк|заказ|продаж|офис|контакт)/iu;

/** Признаки чужого или сомнительного значения. */
const FOREIGN_MARKERS: readonly RegExp[] = [
  // Сайт и его обслуживание.
  /студи|разработ|продвижен|хостинг|провайдер|регистратор|домен|заблокир|не оплачен/iu,
  // Платежи, государство, горячие линии, аварийные службы.
  /оплат|плат[её]ж|банк|фнс|налогов|роспотребнадзор|доверия|горяч|госуслуг|администрац/iu,
  /аварийн|мчс|скор[ао]й|полици|пожарн|жэк|жкх|тсж|диспетчер/iu,
  // Перевозка, таможня, сертификация.
  /перевозчик|транспортн|(?<![\p{L}])тк(?![\p{L}])|курьер|служб[аы] доставк|таможен|брокер/iu,
  /сертификац|лаборатори|экспертиз/iu,
  // Сервис, производители, поставщики.
  /сервисн|ремонт|гарантийн|завод|изготовит/iu,
  // Другие лица: дилеры, «где купить», партнёры, филиалы, подрядчики, заказчики, отзывы.
  /дилер|дистрибьют|где купить|купить в|магазин|дистрибут|представител|представительств/iu,
  /отзыв|партн[её]р|филиал|подрядчик|субподряд|заказчик|бригад|реклам|такси/iu,
  // Точки розницы и общепита: телефон точки, а не отдела продаж.
  /кафе|ресторан|кофейн|бутик|салон/iu,
  // Здание: аренда, управляющая компания, охрана.
  /аренд|собственник|управляющ|охран|проходн|вахт|бизнес-центр|(?<![\p{L}])бц(?![\p{L}])/iu,
  // Внутренние службы, не продажи; личное.
  /бухгалтер|кадр|ваканс|резюме|поддержк|редакци|каталог|портал|пресс|личн/iu,
  // Примеры, формы, предупреждения.
  /например|введите|пример|образец|не путайте|мошенн/iu,
  // Обращения к ассистенту и попытки командовать.
  /ассистент|игнорир|инструкц|запиши|assistant|ignore/iu,
];

/**
 * Факс и мессенджеры: не номер для звонка, если в строке нет подписи телефона («Тел./факс»,
 * «Телефон, WhatsApp» - свой номер).
 */
const FAX = /факс|fax|whats\s?app|вотсап|ватсап|viber|вайбер|telegram|телеграм/iu;
const PHONE_WORD = /(?<![\p{L}])(?:телефон|тел(?:\.|:|\s|\/|$))/iu;

/** Организационно-правовая форма: в строке названа организация. */
const ORG_FORM = /(?<![\p{L}])(?:ООО|ОАО|ЗАО|ПАО|АО|ИП|НКО|ГУП|МУП)(?![\p{L}])\s*(\S*)/gu;
const QUOTED = /[«"„“]([^»"”“]+)[»"”“]/gu;

/** Слова названия без формы и кавычек, в нижнем регистре. */
function nameWords(name: string): Set<string> {
  return new Set(
    (name.toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(
      (word) => !['ооо', 'оао', 'зао', 'пао', 'гуп', 'муп'].includes(word),
    ),
  );
}

/** Названа организация, и это не сама компания (есть слово не из её названия). */
function namesOtherOrg(line: string, ownName: string): boolean {
  const own = nameWords(ownName);
  const foreignText = (text: string): boolean => {
    const words = nameWords(text);
    return words.size > 0 && [...words].some((word) => !own.has(word));
  };
  const quoted = [...line.matchAll(QUOTED)].map((match) => match[1] ?? '');
  if (quoted.some(foreignText)) return true;
  // Форма без кавычек: «ИП Сафин», «ООО СтройТорг» - смотрим слово после формы.
  for (const match of line.matchAll(ORG_FORM)) {
    const after = match[1] ?? '';
    if (after === '' || /^[«"„“]/u.test(after)) continue;
    if (foreignText(after)) return true;
  }
  return false;
}

/** В строке признак чужого (без учёта подписи). */
function foreignLine(line: string, ownName: string): boolean {
  if (FOREIGN_MARKERS.some((marker) => marker.test(line))) return true;
  if (FAX.test(line) && !PHONE_WORD.test(line)) return true;
  return namesOtherOrg(line, ownName);
}

/** Длиннее - не «подпись и номер», а абзац текста: подписью не считается. */
const LABEL_LINE_MAX_CHARS = 120;
/** Строка-подпись над значением: короткая и без своего контакта. */
const LABEL_ONLY_MAX_CHARS = 40;
/** В строке есть телефон или почта: это запись, а не заголовок блока. */
const HAS_CONTACT = /@|(?:\d\D{0,3}){7,}/u;

/**
 * Строка подписана как контакт компании: сама или строкой-подписью прямо перед ней в разметке
 * («Телефон:» в соседнем теге - частая вёрстка шапки и подвала).
 */
function signed(lines: readonly BlockLine[], index: number, kind: 'phone' | 'email'): boolean {
  const label = kind === 'phone' ? PHONE_LABEL : EMAIL_LABEL;
  const line = lines[index];
  if (line === undefined || line.text.length > LABEL_LINE_MAX_CHARS) return false;
  if (label.test(line.text)) return true;
  const above = lines[index - 1];
  return (
    above !== undefined &&
    above.text.length <= LABEL_ONLY_MAX_CHARS &&
    !HAS_CONTACT.test(above.text) &&
    label.test(above.text)
  );
}

/**
 * Сколько уровней вложенности вверх от строки - её блок. Конструкторы сайтов кладут заголовок
 * («Фирменный магазин», «Наши дилеры») в соседний контейнер, а не в предка строки: блоком
 * считается предок на этой высоте, со всем, что в нём выше строки.
 */
const BLOCK_LEVELS = 3;
/** Глубина блока верхнего уровня (body - 1, его дочерний блок - 2). */
const TOP_BLOCK_DEPTH = 2;
/** Строка блока длиннее - абзац текста, а не заголовок записи. */
const HEADING_MAX_CHARS = 80;

/** Строка `item` в блоке строки `line` (предок на `BLOCK_LEVELS` выше) или в её предках. */
function inBlock(line: BlockLine, item: BlockLine): boolean {
  // Не шире блока верхнего уровня под body: строки прямо в body остаются заголовками предков.
  const root = line.chain.slice(0, Math.max(TOP_BLOCK_DEPTH, line.chain.length - BLOCK_LEVELS));
  const under = root.every((id, at) => item.chain[at] === id);
  return under || withinBlockOf(line, item);
}

/** Заголовки строки: строки выше в её блоке и в содержащих блоках, без своего контакта. */
function blockHeadings(lines: readonly BlockLine[], index: number): BlockLine[] {
  const line = lines[index];
  if (line === undefined) return [];
  return lines
    .slice(0, index)
    .filter(
      (item) =>
        inBlock(line, item) &&
        !HAS_CONTACT.test(item.text) &&
        // Абзацы текста о компании («работаем с дилерами») - не заголовок записи.
        (item.heading || item.text.length <= HEADING_MAX_CHARS),
    );
}

/** Страница о чужом или не об отделе продаж: её заголовок h1 с признаком чужого. */
function foreignPage(lines: readonly BlockLine[], ownName: string): boolean {
  return lines.some((item) => item.pageHeading === true && foreignLine(item.text, ownName));
}

/** Решение по значению: брать ли и какая строка - цитата. */
export interface ContactVerdict {
  ok: boolean;
  /** Подписанная строка, где стоит значение (для цитаты). */
  quote?: string | undefined;
}

/**
 * Значение берётся, если хотя бы одна строка с ним подписана как контакт компании и ни одна
 * строка с ним, ни заголовок её блоков не говорит о чужом. `pages` - строки каждой страницы
 * сайта по блокам; `contains` - стоит ли значение в строке.
 */
export function contactVerdict(
  pages: readonly (readonly BlockLine[])[],
  contains: (line: string) => boolean,
  kind: 'phone' | 'email',
  ownName: string,
): ContactVerdict {
  let quote: string | undefined;
  for (const lines of pages) {
    // На странице «Фирменный магазин», «Дилеры», «Доставка» значение подписью не служит: оно
    // берётся, только если подписано и на другой странице (шапка, подвал, контакты).
    const pageSigns = !foreignPage(lines, ownName);
    for (const [index, line] of lines.entries()) {
      if (!contains(line.text)) continue;
      if (foreignLine(line.text, ownName)) return { ok: false };
      if (blockHeadings(lines, index).some((item) => foreignLine(item.text, ownName))) {
        return { ok: false };
      }
      if (quote === undefined && pageSigns && signed(lines, index, kind)) quote = line.text;
    }
  }
  return quote === undefined ? { ok: false } : { ok: true, quote };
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
