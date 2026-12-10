import { sanitizeWebPageText } from '@business-ai/core';
import {
  productQueryWithoutPackaging,
  significantProductTokens,
  wordStartMatches,
} from './kit/domain/product-search';
import { technologiesOf, technologyMentions } from './kit/domain/shortlist-profile';
import { WEB_DETAIL_MAX_CHARS } from './kit/domain/shortlist-web-details';
import { textHasPrice } from './kit/domain/web-candidate';
import { SENTENCE_BREAK, isAboutPerson } from './page-sentences';

/**
 * Дословные цитаты о товаре или технологии со страницы сайта (список 01.12.2026, п.9). Модель
 * здесь не участвует: цитату выбирает код, поэтому придумать число, цену или срок некому.
 *
 * - Цитата - предложение, в котором назван нужный товар (все его значимые слова рядом) или
 *   только нужная технология. Значение стоит после него, и между ними нет другого товара:
 *   «кружки, футболки от 500 ₽» о цене кружек ничего не говорит. Слова перед названием тоже
 *   важны: «коробка для кружки 50 ₽» - цена коробки, «футболка с вышивкой» - цена футболки.
 * - В карточке товара название, остаток и цена стоят на соседних строках. Строка добавляется к
 *   цитате, только если до значения нет посторонних слов.
 * - Отрицание («не продаём», «нет в наличии») в цитате или на соседней строке - цитаты нет:
 *   лучше «нет данных», чем цена снятого с продажи товара.
 * - Предложения о людях, контакты и ссылки в цитату не попадают.
 */

/**
 * Что сказано в цитате. `summary` (patch-160) - краткое описание артикула: предложение о товаре
 * с его свойствами (материал, объём, размер, цвет), без требования слов о технологии.
 */
export type QuoteAspect = 'price' | 'quantity' | 'terms' | 'description' | 'leadTime' | 'summary';

/** О чём ищется цитата: товар заявки или нужные технологии нанесения (id словаря). */
export type QuoteSubject =
  | { kind: 'product'; name: string }
  | { kind: 'technology'; ids: ReadonlySet<string> };

/** Цитата короче ни о чём не говорит. */
const QUOTE_MIN_CHARS = 10;
/** Описание короче - заголовок раздела («Технология производства кружек»). */
const DESCRIPTION_MIN_CHARS = 40;
/** Сколько строк после названия может занимать карточка товара. */
const CARD_LINES_MAX = 4;
/** Слова товара стоят рядом: на таком расстоянии, знаков. */
const SUBJECT_SPAN_CHARS = 60;
/** Дальше этого от товара значение относится уже не к нему, знаков. */
const VALUE_DISTANCE_CHARS = 120;
/** Соседняя строка длиннее - это другой абзац, а не пометка о наличии. */
const NEIGHBOUR_MAX_CHARS = 60;

/** Заслон на месте предложения о человеке: строки по его сторонам соседними не становятся. */
const HIDDEN_LINE = '[скрыто]';
/** Пометки очистки, ссылки и почта: в цитате их быть не должно. */
const FORBIDDEN = /[[\]@]|https?:\/\/|www\./iu;
/** Обычные условия с «не»: смысла цитаты они не меняют. */
const HARMLESS_NEGATION =
  /(?<!\p{L})не\s+(?:менее|меньше|более|больше|облага\p{L}*|вход\p{L}*|включ\p{L}*)/giu;
/** Отрицание: о чём бы оно ни было, такая цитата не берётся. */
const NEGATION = new RegExp(
  '(?<!\\p{L})(?:не|нет|ни|кроме|отсутств\\p{L}*|недоступ\\p{L}*|прекра[щт]\\p{L}*|' +
    'законч\\p{L}*|распродан\\p{L}*|снят\\p{L}*|закрыт\\p{L}*)(?!\\p{L})',
  'iu',
);

/** Длительность: «5 дней», «3-5 рабочих дней», «2 недели». */
const DURATION = new RegExp(
  '\\d+(?: *[-–—] *\\d+)? *(?:(?:рабоч|календарн)\\p{L}* +)?' +
    '(?:час(?:а|ов)?|день|дня|дней|сутки|суток|недел\\p{L}{1,2}|месяц\\p{L}{0,2})(?!\\p{L})',
  'giu',
);
/** Срок поставки, а не гарантии, хранения или отсрочки платежа. */
const LEAD_WORDS = /(?<!\p{L})(?:срок|достав|отгру|отправ|изготов|изготавл|постав|производств)/iu;
const OTHER_TERMS = /гарант|годност|хран|отсроч|оплат|возврат|аренд|эксплуатац|служб/iu;
/** Единицы товара после числа. */
const UNITS = '(?:шт|ед|кг|упак|короб|компл|набор|пар|экз)';
/** Остаток: «в наличии 200 шт», «остаток: 200», «200 шт на складе». */
const QUANTITY = new RegExp(
  '(?:в наличии|на складе|остат\\p{L}*|доступно)[ :–—-]*(?:более +|до +)?' +
    `\\d[\\d ]*(?:${UNITS}|(?=[.,;)\n]|$))` +
    `|\\d[\\d ]*${UNITS}\\p{L}*\\.?,? +(?:в наличии|на складе)`,
  'giu',
);
/** Условия заказа с числом: «минимальный тираж 100 шт», «предоплата 50%». */
const TERMS = new RegExp(
  '(?<!\\p{L})(?:тираж|парти|заказ|предоплат|минимальн)\\p{L}*[^.!?\\d]{0,40}' +
    `\\d[\\d ]*(?:${UNITS}|%|₽|руб|р\\.)`,
  'giu',
);
/** Пробелы внутри числа, но не перенос строки: «330\n150 ₽» - это объём и цена. */
const PRICE = /\d[\d ]*(?:[.,]\d+)?\s*(?:₽|руб|р\.)/giu;
/** Слова описания: материалы и технологии. */
const DESCRIPTION = new RegExp(
  '(?<!\\p{L})(?:материал|технолог|метод|способ|изготавлива|производ|состав|подход|нанос)',
  'iu',
);

/**
 * Свойства товара для краткого описания: материал, объём, размер, цвет, «из стали». «Из» - только
 * со строчной буквы: «из Москвы», «из Китая» - откуда, а не из чего (patch-166, H).
 */
const ARTICLE_FACTS = new RegExp(
  '(?<!\\p{L})(?:материал|объ[её]м|размер|цвет|покрыт|вместим|плотност|формат)' +
    '|\\d+(?:[.,]\\d+)? *(?:мл|л|мм|см|г|гр|кг)(?!\\p{L})',
  'iu',
);
/** «Из стали», «из белой керамики»: без флага i, чтобы «\p{Ll}» требовала строчную букву. */
const MADE_OF = /(?<!\p{L})[Ии]з +\p{Ll}{4,}/u;

/** Есть ли в строке свойства товара. */
function hasArticleFacts(text: string): boolean {
  return ARTICLE_FACTS.test(text) || MADE_OF.test(text);
}

/**
 * Обвязка магазина, а не описание товара (patch-166, H): призывы интерфейса («выберите цвет,
 * добавьте в корзину», «нажмите», «оформите»), корзина и избранное, доставка, оплата и самовывоз.
 * Свойства в такой строке - подписи полей выбора, а не сведения о товаре.
 */
const SHOP_CHROME = new RegExp(
  '(?<!\\p{L})(?:выберите|добавьте|нажмите|перейдите|оформите|войдите|укажите|' +
    'зарегистрир\\p{L}*|подпишите\\p{L}*|корзин\\p{L}*|избранн\\p{L}*|сравнени\\p{L}*|' +
    'доставк\\p{L}*|доставля\\p{L}*|самовывоз\\p{L}*|оплат\\p{L}*|каталог\\p{L}*)(?!\\p{L})',
  'iu',
);

/** Предлоги: слово после них уточняет товар («с логотипом», «из белой керамики»). */
const PREPOSITIONS: ReadonlySet<string> = new Set([
  'с', 'со', 'из', 'для', 'под', 'без', 'в', 'во', 'на', 'по', 'при', 'от', 'до', 'за',
]);
/** Служебные слова карточки товара и условий: другим товаром они быть не могут. */
const NEUTRAL_WORD = new RegExp(
  '^(?:цен[аыуе]|стоимост\\p{L}*|сто[ия]т|арт|артикул\\p{L}*|код|объ[её]м\\p{L}*|' +
    'размер\\p{L}*|материал\\p{L}*|цвет\\p{L}*|вес|налич\\p{L}*|склад\\p{L}*|остат\\p{L}*|' +
    'доступно|тираж\\p{L}*|парти\\p{L}*|заказ\\p{L}*|минимальн\\p{L}*|срок\\p{L}*|' +
    'изготов\\p{L}*|изготавл\\p{L}*|производ\\p{L}*|постав\\p{L}*|отгру\\p{L}*|' +
    'отправ\\p{L}*|достав\\p{L}*|делаем|печата\\p{L}*|нанос\\p{L}*|нанес\\p{L}*|' +
    'составля\\p{L}*|занима\\p{L}*|всего|более|менее|не|ндс|руб\\p{L}*|шт\\p{L}*|' +
    'мл|л|г|гр|кг|мм|см|м|ед|экз|опт\\p{L}*|прайс\\p{L}*|р)$',
  'iu',
);
/** Слова перед названием, с которыми это всё ещё оно само: «купить», «наши», «завод». */
const LEAD_IN_WORD = new RegExp(
  '^(?:наш\\p{L}{0,2}|мы|нас|все|купить|закаж\\p{L}*|предлага\\p{L}*|прода[её]\\p{L}*|' +
    'продаж\\p{L}*|выпуска\\p{L}*|новинк\\p{L}*|хит|акци\\p{L}*|компани\\p{L}*|' +
    'фабрик\\p{L}*|завод\\p{L}*|фирм\\p{L}*|поставщик\\p{L}*|ооо|ао|ип|услуг\\p{L}*|' +
    'метод\\p{L}*|способ\\p{L}*|технологи\\p{L}*|логотип\\p{L}*)$',
  'iu',
);
/** Прилагательные и причастия: «белая», «керамических», «оптовая». */
const ADJECTIVE =
  /(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ому|ему|ых|их|ым|им|ую|юю|ыми|ими)$/iu;
/**
 * Название модели сразу после товара: латиницей, в кавычках или кодом формата с цифрой («А5»,
 * «B6»; patch-160: «Ежедневники А5 от 100 шт - цена от 450 руб» терял цену из-за «А5»).
 */
const MODEL_NAME =
  /«[^»\n]{1,30}»|"[^"\n]{1,30}"|[A-Za-z][A-Za-z0-9-]*|(?<!\p{L})\p{Lu}{1,2}\d[\p{L}\p{N}-]*/gu;
/** Знаки, после которых может начаться другой товар. */
const ITEM_BREAK = /[\n,;|•/()]/u;

function flat(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/**
 * Строки страницы для цитат: каждая - предложение или строка карточки товара. ПДн вырезаны;
 * очистка не сработала - строк нет.
 */
export function quotableLines(text: string): string[] {
  const sentences = text
    .split(SENTENCE_BREAK)
    .map(flat)
    .filter((sentence) => sentence !== '')
    .map((sentence) => (isAboutPerson(sentence) ? HIDDEN_LINE : sentence));
  try {
    return sanitizeWebPageText(sentences.join('\n')).text.split('\n').map(flat);
  } catch {
    return [];
  }
}

/** Слово товара: как написано в заявке и основа для сравнения. */
interface ProductWord {
  word: string;
  token: string;
}

function plainWord(word: string): string {
  return word.toLowerCase().replaceAll('ё', 'е');
}

/** Значимые слова товара: без тары, служебных слов и чисел. */
function productWords(name: string): ProductWord[] {
  const words = productQueryWithoutPackaging(name).match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.flatMap((word) =>
    significantProductTokens(word).map((token) => ({ word: plainWord(word), token })),
  );
}

/**
 * Слово страницы - то же слово товара. Прилагательные сравниваются без окончаний («керамическая»
 * и «керамические»), остальное - по началу слова, как при поиске по прайсам.
 */
function isSameWord(wanted: ProductWord, pageWord: string): boolean {
  const page = plainWord(pageWord);
  if (ADJECTIVE.test(wanted.word) && ADJECTIVE.test(page)) {
    return wanted.word.replace(ADJECTIVE, '') === page.replace(ADJECTIVE, '');
  }
  return wordStartMatches(wanted.token, page);
}

/** Место названия в тексте. */
interface Span {
  start: number;
  end: number;
}

/** Где в тексте название товара: все его значимые слова стоят рядом. */
function productSpans(text: string, name: string): Span[] {
  const wanted = productWords(name);
  if (wanted.length === 0) return [];
  const words = [...text.matchAll(/[\p{L}\p{N}]+/gu)].flatMap((match) => {
    const matched = wanted.filter((word) => isSameWord(word, match[0]));
    const start = match.index;
    return matched.length === 0 ? [] : [{ start, end: start + match[0].length, matched }];
  });
  return words.flatMap((last) => {
    const near = words.filter(
      (word) => word.end <= last.end && last.end - word.start <= SUBJECT_SPAN_CHARS,
    );
    const whole = wanted.every((word) => near.some((item) => item.matched.includes(word)));
    return whole ? [{ start: Math.min(...near.map((word) => word.start)), end: last.end }] : [];
  });
}

/** Слова части текста, среди которых нет другого товара. */
function isNeutralPart(part: string, extra?: RegExp): boolean {
  const words = part.match(/\p{L}+/gu) ?? [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? '';
    if (NEUTRAL_WORD.test(word) || ADJECTIVE.test(word) || extra?.test(word) === true) continue;
    if (!PREPOSITIONS.has(word.toLowerCase())) return false;
    // Предлог: пропускаются определения и одно слово после них.
    while (ADJECTIVE.test(words[index + 1] ?? '')) index += 1;
    index += 1;
  }
  return true;
}

/**
 * Название - главное в своей части строки, а не дополнение к другому товару. «Прайс на вышивку»
 * говорит о вышивке, а «печать на кружках» - не о кружках, поэтому «на» годится только перед
 * технологией.
 */
function isMain(text: string, span: Span, subject: QuoteSubject, company: RegExp | null): boolean {
  const part = text.slice(0, span.start).split(ITEM_BREAK).at(-1) ?? '';
  const before = company === null ? part : part.replace(company, ' ');
  const words = (before.match(/\p{L}+/gu) ?? []).filter((word) => !ADJECTIVE.test(word));
  const last = words.at(-1)?.toLowerCase() ?? '';
  const allowed = subject.kind === 'technology' && last === 'на';
  if (PREPOSITIONS.has(last) && !allowed) return false;
  return isNeutralPart(before, LEAD_IN_WORD);
}

/** Где в тексте предмет цитаты; пусто - текст не о нём. */
function subjectSpans(text: string, subject: QuoteSubject, company: RegExp | null): Span[] {
  const main = (span: Span): boolean => isMain(text, span, subject, company);
  if (subject.kind === 'product') return productSpans(text, subject.name).filter(main);
  // В тексте только нужные технологии: иначе неизвестно, к какой относятся цена и условия.
  const own = [...technologiesOf(text)];
  if (own.length === 0 || !own.every((id) => subject.ids.has(id))) return [];
  return technologyMentions(text).filter((item) => subject.ids.has(item.id) && main(item));
}

/** Между товаром и значением нет другого товара. */
function isNeutralBetween(text: string): boolean {
  const [first = '', ...rest] = text.split(ITEM_BREAK);
  // Название модели стоит сразу за товаром; после запятой это может быть уже другой товар.
  return (
    isNeutralPart(first.replace(MODEL_NAME, ' ')) && rest.every((part) => isNeutralPart(part))
  );
}

/** Где стоят значения. У описания значения нет: достаточно слов о материале или технологии. */
function valueStarts(
  text: string,
  aspect: Exclude<QuoteAspect, 'description' | 'summary'>,
): number[] {
  if (aspect === 'leadTime' && (!LEAD_WORDS.test(text) || OTHER_TERMS.test(text))) return [];
  const pattern = { price: PRICE, quantity: QUANTITY, terms: TERMS, leadTime: DURATION }[aspect];
  return [...text.matchAll(pattern)]
    .filter((match) => aspect !== 'price' || textHasPrice(match[0]))
    .map((match) => match.index);
}

/** Как искать цитаты. */
export interface QuoteOptions {
  /**
   * Строки стоят на странице подряд: карточку товара можно собрать из соседних. `false` -
   * строки собраны из разных мест (отраслевой сайт), берутся только целые предложения.
   */
  joinLines: boolean;
  limit: number;
  /** Название поставщика: перед товаром оно другим товаром не считается. */
  company?: RegExp | null | undefined;
  /**
   * Общие условия заказа без названия товара («Минимальный тираж 50 шт») берутся, если страница
   * вообще о нужном товаре (patch-160). Только для сайта самого поставщика: на
   * отраслевом сайте такие условия могут быть чьи угодно.
   */
  generalTerms?: boolean | undefined;
}

/** Что ищется в одной строке. */
interface QuoteQuery {
  subject: QuoteSubject;
  aspect: QuoteAspect;
  options: QuoteOptions;
}

/** В тексте есть то, что ищется, и относится оно к нужному товару или технологии. */
function tells(text: string, { subject, aspect, options }: QuoteQuery): boolean {
  const spans = subjectSpans(text, subject, options.company ?? null);
  if (spans.length === 0) return false;
  if (aspect === 'description') {
    return text.length >= DESCRIPTION_MIN_CHARS && DESCRIPTION.test(text);
  }
  if (aspect === 'summary') {
    return (
      text.length >= DESCRIPTION_MIN_CHARS && (DESCRIPTION.test(text) || hasArticleFacts(text))
    );
  }
  return valueStarts(text, aspect).some((start) =>
    spans.some(
      ({ end }) =>
        start >= end &&
        start - end <= VALUE_DISTANCE_CHARS &&
        isNeutralBetween(text.slice(end, start)),
    ),
  );
}

function hasNegation(text: string): boolean {
  return NEGATION.test(text.replace(HARMLESS_NEGATION, ' '));
}

/** Короткая соседняя строка с отрицанием относится к той же карточке товара. */
function negatesNeighbour(line: string | undefined): boolean {
  return line !== undefined && line.length <= NEIGHBOUR_MAX_CHARS && hasNegation(line);
}

/** Цитата, которая начинается с этой строки; нет подходящей - `undefined`. */
function quoteAt(lines: readonly string[], start: number, query: QuoteQuery): string | undefined {
  const { subject, aspect, options } = query;
  const isAbout = (line: string): boolean =>
    subjectSpans(line, subject, options.company ?? null).length > 0;
  if (!isAbout(lines[start] ?? '')) return undefined;
  // Описание - целое предложение: соседние строки его не дополняют.
  const whole = aspect === 'description' || aspect === 'summary';
  const extra = options.joinLines && !whole ? CARD_LINES_MAX : 0;
  for (let size = 1; size <= extra + 1 && start + size <= lines.length; size += 1) {
    // Товар назван снова: цитата начнётся с этой строки.
    if (size > 1 && isAbout(lines[start + size - 1] ?? '')) return undefined;
    const text = lines.slice(start, start + size).join('\n');
    if (text.length > WEB_DETAIL_MAX_CHARS) return undefined;
    if (!tells(text, query)) continue;
    const quote = flat(text);
    if (quote.length < QUOTE_MIN_CHARS || FORBIDDEN.test(quote)) return undefined;
    if (isAboutPerson(quote) || hasNegation(quote)) return undefined;
    const around = [lines[start - 1], lines[start + size]];
    return options.joinLines && around.some(negatesNeighbour) ? undefined : quote;
  }
  return undefined;
}

/** Разделитель частей строки прайса: «Тампопечать от 15 руб, шелкография от 20 руб». */
const CLAUSE_BREAK = /(?<=[,;])\s+/u;

/**
 * Строки для поиска о технологии (patch-160). Строка прайса, где названо несколько технологий,
 * делится на части по запятым: цена каждой стоит в её части, и цитата - дословная часть, а не
 * вся строка. Прежде такая строка отбрасывалась целиком (правило «только нужные технологии»), а
 * так выглядят почти все прайсы нанесения - на бою находилось 0 цитат. Часть с двумя
 * технологиями («Вышивка и тампопечать от 10 ₽») по-прежнему не подходит.
 */
function linesFor(lines: readonly string[], subject: QuoteSubject): readonly string[] {
  if (subject.kind !== 'technology') return lines;
  return lines.flatMap((line) =>
    technologiesOf(line).size > 1
      ? line.split(CLAUSE_BREAK).map((part) => part.replace(/[,;]$/u, '').trim())
      : [line],
  );
}

/**
 * Общие условия заказа (patch-160): строка из одних служебных слов и чисел на странице о нужном
 * товаре. Отрицания, контакты и сведения о людях - не берутся.
 */
function generalTermsQuote(
  lines: readonly string[],
  subjects: readonly QuoteSubject[],
  options: QuoteOptions,
  taken: readonly string[],
): string | undefined {
  const company = options.company ?? null;
  // Только о товаре: у производителя общий тираж - о его продукции, а не об услуге нанесения.
  const about = subjects.some(
    (subject) =>
      subject.kind === 'product' &&
      lines.some((line) => subjectSpans(line, subject, company).length > 0),
  );
  if (!about) return undefined;
  return lines.find((line) => {
    // Вся строка - служебные слова и числа: «Минимальная сумма заказа чая» - уже о другом товаре.
    if (line.search(TERMS) < 0 || !isNeutralPart(line)) return false;
    if (line.length < QUOTE_MIN_CHARS || line.length > WEB_DETAIL_MAX_CHARS) return false;
    if (FORBIDDEN.test(line) || isAboutPerson(line) || hasNegation(line)) return false;
    return !taken.includes(line);
  });
}

/** Первая новая цитата с таким сведением: предметы по порядку, затем строки по порядку. */
function firstQuote(
  lines: readonly string[],
  subjects: readonly QuoteSubject[],
  aspect: QuoteAspect,
  options: QuoteOptions,
  taken: readonly string[],
): string | undefined {
  for (const subject of subjects) {
    const own = linesFor(lines, subject);
    for (let index = 0; index < own.length; index += 1) {
      const quote = quoteAt(own, index, { subject, aspect, options });
      if (quote !== undefined && !taken.includes(quote)) return quote;
    }
  }
  if (aspect === 'terms' && options.generalTerms === true) {
    return generalTermsQuote(lines, subjects, options, taken);
  }
  return undefined;
}

/**
 * Краткое описание с карточки артикула (patch-163): первое предложение со свойствами товара
 * (материал, объём, размер, цвет). Название в нём не требуется: на карточке оно стоит в
 * заголовке, а описание - отдельными предложениями ниже, и прежнее правило «название и свойство
 * в одном предложении» на живом запросе дало 0 описаний из 18. Карточку узнаёт вызывающий (номер
 * артикула или ссылка из прайса). Отрицания, контакты, ссылки и сведения о людях не берутся.
 */
export function cardSummary(
  lines: readonly string[],
  taken: readonly string[] = [],
): string | undefined {
  return lines.find(
    (line) =>
      line.length >= DESCRIPTION_MIN_CHARS &&
      line.length <= WEB_DETAIL_MAX_CHARS &&
      (DESCRIPTION.test(line) || hasArticleFacts(line)) &&
      !SHOP_CHROME.test(line) &&
      !FORBIDDEN.test(line) &&
      !isAboutPerson(line) &&
      !hasNegation(line) &&
      !taken.includes(line),
  );
}

/**
 * Главное слово названия позиции - первое значимое слово, не прилагательное («Ежедневник
 * датированный 2027 А5 с логотипом» -> «Ежедневник»). Нет - у названия одно слово или главного
 * нет: искать по нему нечего сверх полного названия (patch-160).
 */
export function productHeadName(name: string): string | undefined {
  const words = productWords(name);
  if (words.length <= 1) return undefined;
  return words.find((word) => !ADJECTIVE.test(word.word))?.word;
}

/**
 * Цитаты со страницы, не больше `limit`: по одной на каждый вид сведений в порядке `aspects`.
 */
export function findQuotes(
  lines: readonly string[],
  subjects: readonly QuoteSubject[],
  aspects: readonly QuoteAspect[],
  options: QuoteOptions,
): string[] {
  const found: string[] = [];
  for (const aspect of aspects) {
    if (found.length >= options.limit) break;
    const quote = firstQuote(lines, subjects, aspect, options, found);
    if (quote !== undefined) found.push(quote);
  }
  return found;
}
