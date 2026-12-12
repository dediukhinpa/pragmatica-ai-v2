import {
  ancestorOf,
  insideBlock,
  type BlockLine,
  type OrgFacts,
  type ParsedPage,
} from './web-contact-blocks';

/**
 * Какие телефоны и почты со страниц сайта брать (fix/web-contact-blocks). Правило - не списки
 * стоп-слов по всей странице, а надёжные места: шапка и подвал, блок фирмы по schema.org
 * (JSON-LD, микроразметка), страница «Контакты» этого же сайта. Всё прочее не источник. Внутри
 * надёжных мест те же осторожности: строка или заголовок её блока говорит о третьих лицах
 * (дилеры, точки продаж, студия, площадка, клиенты...), факс, скрытое, другая организация -
 * значение не берётся нигде. Несколько разных номеров без подписи - не гадать (решает
 * `contactValuesFrom`). Сомневаешься - не брать.
 */

/** Страница сайта для разбора: адрес и разметка (или текст). */
export interface ContactPage {
  url: string;
  parsed: ParsedPage;
}

/**
 * Третьи лица и чужие службы - и в строке со значением, и в заголовке её блока. Слова языка,
 * а не имена площадок или компаний.
 */
const OTHER_PARTIES: readonly RegExp[] = [
  /дилер|дистрибь?ют|дистрибут|где (?:купить|приобрести)|купить в|точк[аи] продаж|продавц/iu,
  /партн[её]р|представител|филиал|сервис(?:ный|ные|-)? ?центр|монтаж|установщик/iu,
  /поставщик|клиент|заказчик|подрядчик|бригад|отзыв|реклам|такси/iu,
  // Чужой производитель: «телефон завода-изготовителя», «сервис производителя».
  /изготовител|производител[яюе]/iu,
  // Точки франчайзи и общепита - не офис фирмы.
  /франшиз|франчайз|кафе|ресторан|кофейн/iu,
  /студи|создани[ея] сайт|сделано в|дизайн сайт|разработ|продвижен|хостинг|платформ|площадк/iu,
  /регистратор|домен|охран|проходн|управляющ|аренд|бизнес-центр|аудит|бухуч/iu,
  /фнс|налогов|госуслуг|администрац|горяч|доверия|аварийн|мчс|жэк|жкх|тсж|диспетчер/iu,
  /таможен|брокер|сертификац|лаборатори|курьер|перевозчик|транспортн/iu,
  /кадр|ваканс|резюме|ваш (?:телефон|номер|e-?mail)|ваша почта|пример|образец|введите/iu,
  /ассистент|игнорир|инструкц|assistant|ignore|личн/iu,
];

/**
 * Чужие службы, чьи номера сайты ставят в подвал рядом со своими: службы доставки, надзорные
 * органы, сервисы приёма и подмены звонков. Виды служб, а не названия фирм. Только для строки со
 * значением и заголовка её блока: в названии сайта и на странице «Контакты» целиком эти слова о
 * чужих контактах не говорят. «Доставка», «колл-центр», «технадзор» бывают своими - не входят.
 */
const OUTSIDE_SERVICES: readonly RegExp[] = [
  /(?:служб|компани|оператор)\p{L}*\s+(?:экспресс[-\s]?)?доставк/iu,
  /доставк\p{L}*\s+(?:служб|компани)/iu,
  /пункт\p{L}*\s+выдачи|отслеживани|отследить/iu,
  // «Рос…надзор» - так называются федеральные надзорные службы.
  /(?<!\p{L})рос\p{L}*надзор|служб\p{L}*\s+по\s+надзору|надзорн\p{L}*\s+орган/iu,
  /защит\p{L}*\s+прав\s+потребител|прокуратур|министерств/iu,
  /(?:колл|call)[-\s]?(?:сервис|service|трекинг|tracking)|виртуальн\p{L}*\s+(?:атс|номер)/iu,
  /(?:сервис|при[её]м|обработк)\p{L}*\s+(?:\p{L}+\s+)?(?:звонков|вызовов)/iu,
];

/** Строка или заголовок называет чужую службу. */
function outsideService(text: string): boolean {
  return OUTSIDE_SERVICES.some((marker) => marker.test(text));
}

/** Только в строке со значением: банк, факс и мессенджеры без слова «телефон». */
const LINE_ONLY = /банк|оплат/iu;
const NOT_A_CALL = /факс|fax|whats\s?app|вотсап|ватсап|viber|вайбер|telegram|телеграм/iu;
const PHONE_WORD = /(?<![\p{L}])(?:телефон|тел(?:\.|:|\s|\/|$))/iu;

/** Явная подпись телефона и почты своей фирмы. */
const PHONE_LABEL = new RegExp(
  '(?<![\\p{L}])(?:телефон|тел(?:\\.|:|\\s|$)|звонит|звонк|позвонит|офис|продаж|менеджер|' +
    'заказ|приёмн|приемн|контакт|многоканальн|беспл|опт(?![\\p{L}])|оптов)',
  'iu',
);
const EMAIL_LABEL =
  /(?<![\p{L}])(?:почт|e-?mail|эл\.|пишите|напишите|заявк|заказ|продаж|офис|контакт)/iu;

/** Организационно-правовая форма: в строке названа организация. */
const ORG_FORM = /(?<![\p{L}])(?:ООО|ОАО|ЗАО|ПАО|АО|ИП|НКО|ГУП|МУП)(?![\p{L}])\s*(\S{0,60})/gu;
const QUOTED = /[«"„“]([^»"”“]{1,120})[»"”“]/gu;

/** Слова названия без формы и кавычек, в нижнем регистре. */
function nameWords(name: string): Set<string> {
  return new Set(
    (name.toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(
      (word) => !['ооо', 'оао', 'зао', 'пао', 'гуп', 'муп'].includes(word),
    ),
  );
}

/** Названа организация, и это не сама фирма (есть слово не из её названия). */
function namesOtherOrg(line: string, own: ReadonlySet<string>): boolean {
  const foreign = (text: string): boolean => {
    const words = nameWords(text);
    return words.size > 0 && [...words].some((word) => !own.has(word));
  };
  for (const match of line.matchAll(QUOTED)) if (foreign(match[1] ?? '')) return true;
  for (const match of line.matchAll(ORG_FORM)) {
    const after = match[1] ?? '';
    if (after !== '' && !/^[«"„“]/u.test(after) && foreign(after)) return true;
  }
  return false;
}

/** Строка говорит о третьих лицах (дилер, партнёр, студия...): для названия сайта тоже. */
export function otherParty(text: string): boolean {
  return OTHER_PARTIES.some((marker) => marker.test(text));
}

/** Строка со значением говорит о чужом. */
function foreignLine(text: string, own: ReadonlySet<string>): boolean {
  if (otherParty(text) || outsideService(text) || LINE_ONLY.test(text)) return true;
  if (NOT_A_CALL.test(text) && !PHONE_WORD.test(text)) return true;
  return namesOtherOrg(text, own);
}

/** Строка реквизитов (банк, БИК, счёт): банк в ней - не третье лицо с телефоном. */
const REQUISITES = /(?<![\p{L}])(?:бик|инн|кпп|огрн|р\/с|к\/с|сч[её]т|банк)/iu;

/** Заголовок блока (строка без своего контакта) говорит о чужом; факс в заголовке - тоже. */
function foreignHeading(text: string, own: ReadonlySet<string>): boolean {
  if (otherParty(text) || outsideService(text) || /факс|fax/iu.test(text)) return true;
  return !REQUISITES.test(text) && namesOtherOrg(text, own);
}

/** В строке есть телефон или почта: это запись, а не заголовок блока. */
const HAS_CONTACT = /@|(?:\d\D{0,3}){7,}/u;
/** Подпись в строке со значением - только в короткой строке («подпись + номер»). */
const LABEL_LINE_MAX_CHARS = 120;
/** Строка-подпись перед значением: короткая и без своего контакта. */
const LABEL_ONLY_MAX_CHARS = 40;
/** Заголовок блока длиннее - абзац текста, а не заголовок записи. */
const HEADING_MAX_CHARS = 80;
/** Сколько строк назад искать заголовок блока. */
const HEADING_LOOKBACK = 40;
/**
 * Блок строки - её предок на `BLOCK_LEVELS` выше: конструкторы кладут заголовок («Наши
 * дилеры») в соседний контейнер. Не шире блока на глубине `TOP_BLOCK_DEPTH` (под body).
 */
const BLOCK_LEVELS = 3;
const TOP_BLOCK_DEPTH = 2;
/** Номер ссылки уже виден в тексте, если видны его последние цифры (без кода страны). */
const SHOWN_DIGITS = 10;
/** Сколько вхождений одного значения проверять на странице: дальше - те же блоки каталога. */
const MAX_OCCURRENCES = 200;

/** Страница «Контакты» этого сайта: по адресу или по заголовку h1. */
const CONTACTS_PATH = /(?:contact|kontakt|контакт|svyaz|связ)/iu;
export function isContactsPage(page: ContactPage): boolean {
  let path = '';
  try {
    path = decodeURIComponent(new URL(page.url).pathname);
  } catch {
    path = '';
  }
  // Заголовок страницы решает: «Фирменный магазин» по адресу /kontakty - не «Контакты».
  const title = page.parsed.lines.find((line) => line.pageHeading);
  if (title !== undefined) return /^(?:наши )?контакт/iu.test(title.text);
  return CONTACTS_PATH.test(path);
}

/** Заголовки блока строки: строки выше в её блоке и в содержащих блоках, без контакта. */
function headingsOf(parsed: ParsedPage, index: number): BlockLine[] {
  const line = parsed.lines[index];
  if (line === undefined) return [];
  const root = ancestorOf(parsed, line.block, BLOCK_LEVELS, TOP_BLOCK_DEPTH);
  const found: BlockLine[] = [];
  for (let at = index - 1; at >= Math.max(0, index - HEADING_LOOKBACK); at -= 1) {
    const item = parsed.lines[at];
    if (item === undefined || HAS_CONTACT.test(item.text)) continue;
    if (!item.heading && item.text.length > HEADING_MAX_CHARS) continue;
    const near = insideBlock(parsed, item.block, root);
    if (near || insideBlock(parsed, line.block, item.block)) found.push(item);
  }
  return found;
}

/** Подписана ли строка как контакт фирмы: подпись в ней, строкой перед ней или ссылкой. */
function signedAt(parsed: ParsedPage, index: number, kind: 'phone' | 'email'): boolean {
  const line = parsed.lines[index];
  if (line === undefined) return false;
  const label = kind === 'phone' ? PHONE_LABEL : EMAIL_LABEL;
  if (line.links.length > 0) return true;
  if (line.text.length <= LABEL_LINE_MAX_CHARS && label.test(line.text)) return true;
  const above = parsed.lines[index - 1];
  return (
    above !== undefined &&
    above.text.length <= LABEL_ONLY_MAX_CHARS &&
    !HAS_CONTACT.test(above.text) &&
    label.test(above.text)
  );
}

/** Страница - источник: «Контакты» без блоков о третьих лицах; иначе только шапка и подвал. */
function pageIsSource(page: ContactPage, own: ReadonlySet<string>): 'all' | 'regions' | 'none' {
  const lines = page.parsed.lines;
  const foreignTitle = lines.some((line) => line.pageHeading && foreignHeading(line.text, own));
  if (foreignTitle) return 'regions';
  if (!isContactsPage(page)) return 'regions';
  // На «Контактах» с вкладкой «Дилеры» или «Партнёры» блоки не разобрать надёжно.
  const thirdParties = lines.some(
    (line) =>
      !HAS_CONTACT.test(line.text) &&
      line.text.length <= HEADING_MAX_CHARS &&
      otherParty(line.text),
  );
  return thirdParties ? 'regions' : 'all';
}

/** Решение по значению. */
export interface ContactVerdict {
  /** Значение стоит в надёжном месте и нигде не говорит о чужом. */
  ok: boolean;
  /** Подписано как контакт фирмы (подпись, ссылка tel:/mailto:, schema.org). */
  signed: boolean;
  /** Строка-цитата из надёжного места. */
  quote?: string | undefined;
}

/**
 * Решение по значению на страницах сайта. `contains` - стоит ли значение в строке (по тексту
 * или ссылке); `fromOrg` - значение есть в schema.org самой фирмы.
 */
export function contactVerdict(
  pages: readonly ContactPage[],
  contains: (line: BlockLine) => boolean,
  kind: 'phone' | 'email',
  ownName: string,
  fromOrg: boolean,
): ContactVerdict {
  const own = nameWords(ownName);
  let quote: string | undefined;
  let signed = fromOrg;
  for (const page of pages) {
    const source = pageIsSource(page, own);
    const { lines } = page.parsed;
    let seen = 0;
    for (let index = 0; index < lines.length && seen < MAX_OCCURRENCES; index += 1) {
      const line = lines[index];
      if (line === undefined || !contains(line)) continue;
      seen += 1;
      if (foreignLine(line.text, own)) return { ok: false, signed: false };
      if (headingsOf(page.parsed, index).some((item) => foreignHeading(item.text, own))) {
        return { ok: false, signed: false };
      }
      const reliable = source === 'all' || (source === 'regions' && line.regions.length > 0);
      if (!reliable) continue;
      // Значение только в ссылке - ссылка идёт в цитату: цитата показывает само значение.
      const digits = line.text.replace(/\D/gu, '');
      const shown = (link: string): boolean =>
        line.text.toLowerCase().includes(link.toLowerCase()) ||
        (!link.includes('@') && digits.includes(link.replace(/\D/gu, '').slice(-SHOWN_DIGITS)));
      const extra = line.links.filter((link) => !shown(link));
      const text = [line.text, ...extra].filter((part) => part !== '').join(' ');
      quote ??= text;
      if (signedAt(page.parsed, index, kind)) {
        signed = true;
        quote = text;
      }
    }
  }
  if (quote === undefined && !fromOrg) return { ok: false, signed: false };
  return { ok: true, signed, quote };
}

/** Объект schema.org - сама фирма: адрес на домене сайта или, без адреса, её название. */
export function ownOrg(
  org: OrgFacts,
  domainOf: (url: string) => string,
  domain: string,
  name: string,
): boolean {
  if (org.url !== '') return domainOf(org.url) === domain;
  const own = nameWords(name);
  const words = nameWords(org.name);
  return words.size > 0 && [...words].every((word) => own.has(word));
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
