/**
 * Минимальная сумма заказа - не цена товара (.84, пакет 224): «Минимальная сумма заказа
 * 100 000 руб.» модель читала как 100 000 ₽/шт. Цену отбрасывает код, только если её число и
 * есть названная сумма минимального заказа. Минимальный ТИРАЖ («от 100 шт») суммой не является.
 */

/** Фразы: перевод строки, разделители, конец предложения перед заглавной буквой. */
const SEGMENT_SPLIT = /\n|[|•;]|(?<=[.!?])\s+(?=[A-ZА-ЯЁ])/u;
/** Число с разрядами через пробел, точку («5.000») или слитно, с дробной частью. */
const NUMBER = '(\\d{1,3}(?:[ .\\u00a0\\u202f]\\d{3})+(?!\\d)|\\d+)(?:[.,](\\d{1,2}))?';
/** «тыс», «тысяч», «т.р.» после числа. */
const THOUSANDS = '(?:[\\s\\u00a0]*(тыс(?:яч\\p{L}*|\\.)?|т\\.\\s?р\\.?))?';
/** Знак рубля после числа. */
const CURRENCY = '(?:[\\s\\u00a0]*(₽|руб(?:л\\p{L}*)?\\.?|р\\.|р(?!\\p{L})))?';
const MONEY = `${NUMBER}(?!\\d)${THOUSANDS}${CURRENCY}`;
/**
 * Слова между «минимальная сумма» и числом. Список закрытый: «минимальный заказ отсутствует,
 * цена от 35 руб.» суммой заказа не является, иначе снималась бы настоящая цена.
 */
const MIN_GAP =
  '(?:[\\s:()–—-]{1,4}(?:заказ\\p{L}*|сумм\\p{L}*|парти\\p{L}*|на|от|в|размере|составляет|равна|' +
  'это|по|для|при|перв\\p{L}*|опт\\p{L}*|покупк\\p{L}*|доставк\\p{L}*|' +
  'юр\\p{L}*\\.?|физ\\p{L}*\\.?|лиц\\p{L}*|' +
  'одного|наш\\p{L}*|ваш\\p{L}*|лишь|с|ндс|у|нас|интернет-магазин\\p{L}*|' +
  'не|менее|всего|сайте|изготовлени\\p{L}*|производств\\p{L}*|нанесени\\p{L}*)(?!\\p{L})){0,8}' +
  '[\\s:()–—-]{0,4}';
/** «Минимальная сумма заказа ...», «мин. заказ ...»; «без минимального заказа» не в счёт. */
const EXPLICIT_MIN = new RegExp(
  '(?<!\\p{L})(?<!(?:без|нет)\\s)(?:минимальн\\p{L}*|мин\\.)\\s*(?:сумм|заказ|парти)\\p{L}*' +
    MIN_GAP + MONEY,
  'giu',
);
/** «Заказ от 5 000 ₽», «заказы принимаем на сумму от 3 000 руб.». */
const ORDER_FROM = new RegExp(
  '(?<!\\p{L})заказ\\p{L}*(?:\\s+(?:принима\\p{L}*|на\\s+сумму|суммой))*' +
    '\\s+(?:от|не\\s+менее)\\s+' + MONEY,
  'giu',
);
/** Порог доставки или скидки («заказ от N - доставка бесплатно») - не минимальный заказ. */
const THRESHOLD_WORD = /(?<!\p{L})(?:достав|самовывоз|бесплатн|скидк|подар)/iu;
/** Отметка цены за единицу сразу после суммы. */
const PER_UNIT = /^\s*(?:\/|за\s+(?:1\s+|одну\s+)?|по\s+)\s*(?:шт|ед|экз|комплект)/iu;
const ANY_MONEY = new RegExp(MONEY, 'giu');
const THOUSAND = 1000;
/** Расхождение сумм, при котором они считаются одной. */
const AMOUNT_EPSILON = 0.005;

function amountOf(match: RegExpMatchArray): number {
  const whole = (match[1] ?? '').replace(/[\s.\u00a0\u202f]/gu, '');
  const value = Number(`${whole}${match[2] === undefined ? '' : `.${match[2]}`}`);
  return match[3] === undefined ? value : value * THOUSAND;
}

/** Суммы минимального заказа, названные в текстах. */
export function minOrderSumsOf(texts: readonly string[]): number[] {
  return texts
    .flatMap((text) => text.split(SEGMENT_SPLIT))
    .flatMap((segment) => {
      const explicit = [...segment.matchAll(EXPLICIT_MIN)].filter(
        // Без рублей число считается суммой, только если фраза сама говорит о сумме.
        (match) => match[3] !== undefined || match[4] !== undefined || /сумм/iu.test(match[0]),
      );
      const from = THRESHOLD_WORD.test(segment)
        ? []
        : [...segment.matchAll(ORDER_FROM)].filter(
            (match) =>
              match[3] !== undefined || match[4] !== undefined || /сумм/iu.test(match[0]),
          );
      return [...explicit, ...from].map(amountOf);
    });
}

/** Сумма где-то названа ценой за единицу («100 ₽/шт»): это настоящая цена. */
function isNamedPerUnit(amount: number, texts: readonly string[]): boolean {
  return texts.some((text) =>
    [...text.matchAll(ANY_MONEY)].some(
      (match) =>
        Math.abs(amountOf(match) - amount) < AMOUNT_EPSILON &&
        PER_UNIT.test(text.slice((match.index ?? 0) + match[0].length)),
    ),
  );
}

/**
 * Убрать цены, чьё число - минимальная сумма заказа по примечанию, цитате самой цены или по
 * текстам той же карточки (`texts`: страница сайта, условие «мин. заказ»).
 */
export function withoutMinOrderPrices<
  T extends { amount: number; note?: string | undefined; offer?: string | undefined },
>(prices: readonly T[], texts: readonly string[] = []): T[] {
  if (prices.length === 0) return [];
  // Текст страницы разбирается один раз на все цены: он бывает в сотни килобайт.
  const shared = minOrderSumsOf(texts);
  return prices.filter((price) => {
    const named = [price.note ?? '', price.offer ?? ''];
    const own = [...named, ...texts];
    const isSum = [...minOrderSumsOf(named), ...shared].some(
      (sum) => Math.abs(sum - price.amount) < AMOUNT_EPSILON,
    );
    return !isSum || isNamedPerUnit(price.amount, own);
  });
}
