/**
 * Условия заказа со страниц сайта поставщика (решение владельца 14.12): доставка, оплата и
 * минимальный заказ дословными фразами страницы. Модели здесь нет: фразы выбирает код по общим
 * словам, без названий фирм, служб доставки и банков конкретных сайтов. Сомнительное не берётся.
 */

import { sanitizeWebPageText } from '@business-ai/core';

import { isAboutPerson, SENTENCE_BREAK } from './page-sentences';
import { WEB_DETAIL_MAX_CHARS } from './kit/domain/shortlist-web-details';

export interface OrderTerms {
  delivery?: string | undefined;
  payment?: string | undefined;
  minOrder?: string | undefined;
}

/** Способов доставки в одной строке, не больше. */
const DELIVERY_METHODS_MAX = 6;
/** Заголовок способа доставки длиннее - это уже абзац. */
const METHOD_MAX_CHARS = 60;
/** На сколько строк ниже заголовка способа ищется его цена. */
const METHOD_PRICE_ROWS = 8;
/** Фраз об оплате в значении, не больше. */
const PAYMENT_PHRASES_MAX = 2;

/** Заголовок способа: «Самовывоз ...», «Курьерская доставка», «Доставка почтой ...». */
const METHOD = new RegExp(
  '^(?:бесплатная\\s+)?(?:самовывоз|курьерск\\p{L}*|доставк\\p{L}*|отправк\\p{L}*)(?!\\p{L})',
  'iu',
);
/** Название раздела, а не способ. */
const SECTION_TITLE = /оплат|услови|стоимост|сроки|виды|способы|информац|заказ|\?/iu;
/** Отдельная строка цены под способом доставки. */
const PRICE_LINE = /^(?:от\s*)?\d[\d  ]*\s*(?:руб(?:\.|лей)?|₽|р\.)$|^бесплатно$/iu;
/** Фраза о доставке, когда заголовков способов нет. */
const DELIVERY_SENTENCE = new RegExp(
  '(?<!\\p{L})(?:достав|самовывоз|отправ(?:им|ля|к))[^.!?]*?' +
    '(?<!\\p{L})(?:самовывоз|курьер|почт|транспортн|тк(?!\\p{L})|пункт|по\\s+(?:всей\\s+)?' +
    '(?:россии|стране|миру|городу)|бесплатн)',
  'iu',
);
const PAYMENT_WORD = /(?<!\p{L})(?:(?:пред)?оплат|расч[её]т)/iu;
const PAYMENT_WAY = new RegExp(
  '(?<!\\p{L})(?:наличн|безнал|перевод|карт(?:ой|ы|у|а)(?!\\p{L})|сч[её]ту|сбп|предоплат|' +
    'при\\s+получении|наложенн)|\\d\\s*%',
  'iu',
);
const PAYMENT_NOISE = /стоимост\p{L}*\s+доставк|политик|персональн|cookie|оферт/iu;
const MIN_ORDER = new RegExp(
  '(?<!\\p{L})(?:минимальн\\p{L}*\\s+(?:сумм|об[ъь][её]м|парти|тираж|заказ)|' +
    'мин\\.\\s*(?:заказ|тираж|сумм|парти)|' +
    'заказ\\p{L}*\\s+(?:принима\\p{L}*\\s+)?(?:от|не\\s+менее)\\s+\\d)',
  'iu',
);

/**
 * Порог доставки или скидки («бесплатная доставка при заказе от 50 000 руб.») - не минимальный
 * заказ: число то же, смысл чужой. Такие фразы минимальным заказом не считаются.
 */
const NOT_MIN_ORDER =
  /(?<!\p{L})(?:достав\p{L}*|самовывоз\p{L}*|бесплатн\p{L}*|скидк\p{L}*|подар\p{L}*)/iu;

/**
 * Фраза - утверждение о минимальном заказе с числом. Заголовок-вопрос («2.Какие минимальные
 * тиражи?») значения не содержит, порог доставки или скидки - значение чужое: лучше «нет данных».
 */
function isMinOrderValue(sentence: string): boolean {
  return (
    MIN_ORDER.test(sentence) &&
    /\d/u.test(sentence) &&
    !sentence.includes('?') &&
    !NOT_MIN_ORDER.test(sentence)
  );
}

/**
 * Фразы страницы без сведений о людях и без ПДн. Правило «о человеке» ищет «личн» внутри слова и
 * прячет «наличными» и «различные»: здесь это сочетание из проверки убрано, остальное то же.
 * Очистка не сработала - фраз нет.
 */
function termSentences(lines: readonly string[]): string[] {
  const own = lines
    .flatMap((line) => line.split(SENTENCE_BREAK))
    .map((sentence) => sentence.replace(/\s+/gu, ' ').trim())
    .filter(
      (sentence) =>
        sentence !== '' && !isAboutPerson(sentence.replace(/(?<=\p{L})личн/giu, '')),
    );
  try {
    return sanitizeWebPageText(own.join('\n'))
      .text.split('\n')
      .map((sentence) => sentence.trim());
  } catch {
    return [];
  }
}

const fits = (sentence: string): boolean => sentence.length <= WEB_DETAIL_MAX_CHARS;

/** Значения через «; », пока помещаются в предел цитаты; лишние отбрасываются целиком. */
function joined(items: readonly string[], max: number): string | undefined {
  let out = '';
  for (const item of [...new Set(items)].slice(0, max)) {
    const next = out === '' ? item : `${out}; ${item}`;
    if (next.length > WEB_DETAIL_MAX_CHARS) break;
    out = next;
  }
  return out === '' ? undefined : out;
}

/** Способы доставки по заголовкам, каждый со своей ценой, если она стоит отдельной строкой. */
function deliveryMethods(lines: readonly string[]): string[] {
  const isMethod = (line: string): boolean =>
    line.length <= METHOD_MAX_CHARS && METHOD.test(line) && !SECTION_TITLE.test(line);
  return lines.flatMap((line, at) => {
    if (!isMethod(line)) return [];
    const below = lines.slice(at + 1, at + 1 + METHOD_PRICE_ROWS);
    const end = below.findIndex(isMethod);
    const price = below.slice(0, end < 0 ? below.length : end).find((row) => PRICE_LINE.test(row));
    return [price === undefined ? line : `${line} - ${price}`];
  });
}

/** Условия заказа по строкам страницы; ПДн из фраз вырезаны. */
export function orderTermsOf(pageLines: readonly string[]): OrderTerms {
  const sentences = termSentences(pageLines).filter(fits);
  const methods = deliveryMethods(sentences);
  // Одна строка без цены - скорее пункт меню, чем перечень способов.
  const listed = methods.length > 1 || methods.some((item) => item.includes(' - '));
  const delivery = listed
    ? joined(methods, DELIVERY_METHODS_MAX)
    : sentences.find((sentence) => DELIVERY_SENTENCE.test(sentence));
  const payment = joined(
    sentences.filter(
      (sentence) =>
        PAYMENT_WORD.test(sentence) &&
        PAYMENT_WAY.test(sentence) &&
        !PAYMENT_NOISE.test(sentence),
    ),
    PAYMENT_PHRASES_MAX,
  );
  const minOrder = sentences.find(isMinOrderValue);
  return {
    ...(delivery === undefined ? {} : { delivery }),
    ...(payment === undefined ? {} : { payment }),
    ...(minOrder === undefined ? {} : { minOrder }),
  };
}
