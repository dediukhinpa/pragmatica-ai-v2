/**
 * Действия над ценой словами сотрудника: «+10%», «×1,22», «+50 руб», «без НДС 22%». Число считает
 * код. Раньше модель сама переводила процент в множитель, а поле для голого процента было одно -
 * ставка НДС: «подними на 10%» уходило как НДС 10 или 22, файла не было (прогон 27.12).
 */

/** Одно действие: умножить или прибавить рубли; `label` - запись для ответа сотруднику. */
export interface PriceStep {
  factor: number;
  add: number;
  label: string;
}

/** Округление результата: до кратного `step`, вверх, вниз или к ближайшему. */
export interface PriceRound {
  step: number;
  mode: 'up' | 'down' | 'nearest';
}

const PERCENT = 100;
/** Множитель не больше: «в 1000 раз» почти наверняка ошибка разбора. */
const MAX_FACTOR = 100;
/** Точность, до которой гасится хвост двоичной дроби перед округлением. */
const FLOAT_DIGITS = 12;

const NUMBER = '(?<n>\\d{1,3}(?: \\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)';
const UP = '(?:\\+|плюс|добав\\p{L}*|прибав\\p{L}*|подним\\p{L}*|подня\\p{L}*|повыс\\p{L}*|' +
  'увелич\\p{L}*|нацен\\p{L}*|накрут\\p{L}*|накин\\p{L}*|начисл\\p{L}*)';
const DOWN = '(?:-|минус|выч\\p{L}*|сниз\\p{L}*|сниж\\p{L}*|уменьш\\p{L}*|убав\\p{L}*|' +
  'отним\\p{L}*|скидк\\p{L}*)';
const REMOVE = `(?:без|убер\\p{L}*|убрать|исключ\\p{L}*|${DOWN})`;
const TIMES = '(?:\\*|×|x|х|умнож\\p{L}*)';
const DIVIDE = '(?:/|:|÷|раздел\\p{L}*|подел\\p{L}*)';

/**
 * «за штуку» после рублей и «к цене», «от каждой цены» в конце действия не меняют. «За кг» не
 * отбрасывается: цена в столбце может быть за штуку.
 */
const UNIT_TAIL = / за (?:шт\p{L}*|ед\p{L}*)$/u;
const PRICE_TAIL = /(?: (?:к|от|с|из))?(?: (?:кажд|вс)\p{L}*)? цен\p{L}*$/u;

const whole = (source: string): RegExp => new RegExp(`^${source}$`, 'u');

/** Число из записи к действию; null - записи с таким числом не бывает. */
type Make = (value: number, shown: string) => PriceStep | null;

const multiply = (factor: number, label: string): PriceStep | null =>
  factor > 0 && factor <= MAX_FACTOR ? { factor, add: 0, label } : null;

/**
 * Рубли: ровно три цифры после точки или запятой - это тысячи («1.000 руб», «1,500 руб»), доли
 * копейки сотрудник не пишет. У множителя три знака - дробь: «умножь на 2,074».
 */
const rubles = (sign: 1 | -1): Make => (value, shown) => {
  const amount = /^[1-9]\d{0,2},\d{3}$/u.test(shown) ? Number(shown.replace(',', '')) : value;
  const text = amount === value ? shown : String(amount);
  return amount > 0 ? { factor: 1, add: sign * amount, label: `${sign > 0 ? '+' : '-'}${text} руб` }
    : null;
};

/** «=N»: поставить цену N, старая цена не участвует. */
const assign: Make = (value, shown) =>
  ({ factor: 0, add: value, label: `=${shown}` });

const FORMS: ReadonlyArray<readonly [RegExp, Make]> = [
  [whole(`= ?${NUMBER} ?(?:руб\\p{L}*|р|₽)?`), assign],
  // Раньше простого процента: «вычти НДС 22%» - это деление на 1,22, а не минус 22%
  [whole(`${REMOVE} ?(?:ндс ?${NUMBER} ?%|${NUMBER.replace('<n>', '<m>')} ?% ?ндс)`),
    (n, shown) => multiply(PERCENT / (PERCENT + n), `без НДС ${shown}%`)],
  [whole(`${UP} ?(?:ндс ?${NUMBER} ?%|${NUMBER.replace('<n>', '<m>')} ?% ?ндс)`),
    (n, shown) => multiply((PERCENT + n) / PERCENT, `+${shown}% НДС`)],
  [whole(`${UP} ?(?:на )?${NUMBER} ?%`),
    (n, shown) => multiply((PERCENT + n) / PERCENT, `+${shown}%`)],
  [whole(`${DOWN} ?(?:на )?${NUMBER} ?%`),
    (n, shown) => multiply((PERCENT - n) / PERCENT, `-${shown}%`)],
  [whole(`${UP} ?(?:на )?${NUMBER} ?(?:руб\\p{L}*|р|₽)`),
    rubles(1)],
  [whole(`${DOWN} ?(?:на )?${NUMBER} ?(?:руб\\p{L}*|р|₽)`),
    rubles(-1)],
  [whole(`(?:${TIMES} ?(?:на )?${NUMBER}|${UP} ?в ${NUMBER.replace('<n>', '<m>')} ?раза?)`),
    (n, shown) => multiply(n, `×${shown}`)],
  [whole(`(?:${DIVIDE} ?(?:на )?${NUMBER}|${DOWN} ?в ${NUMBER.replace('<n>', '<m>')} ?раза?)`),
    (n, shown) => multiply(1 / n, `÷${shown}`)],
];

/** Разобрать действие; null - запись непонятна, угадывать знак или процент нельзя. */
export function parseStep(text: string): PriceStep | null {
  const said = text
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[−–—]/gu, '-')
    .replace(/(\d),(\d)/gu, '$1.$2')
    .replace(/проц(?:ент\p{L}*)?(?!\p{L})\.?/gu, '%')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[.;,]+$/u, '')
    // «подними цену на 10%», «+10% к каждой цене», «+50 руб за штуку»: слова без числа и знака
    .replace(/^(?:сделай\p{L}* |со )/u, '')
    .replace(UNIT_TAIL, '')
    .replace(PRICE_TAIL, '')
    .replace(/(?<= )(?:вс\p{L}* )?цен\p{L}* /u, '');
  for (const [form, make] of FORMS) {
    const found = form.exec(said)?.groups;
    const digits = found?.['n'] ?? found?.['m'];
    if (digits === undefined) continue;
    const value = Number(digits.replaceAll(' ', ''));
    return value > 0 ? make(value, digits.replace('.', ',')) : null;
  }
  return null;
}

/** «к НДС N% по столбцу X»: у строк разные ставки, цены приводятся к одной. */
export interface VatTarget {
  to: number;
  column: string;
}

const RATE = '(\\d+(?:[.,]\\d+)?) ?%';
const VAT_TARGET = new RegExp(
  `^(?:привести |приведи )?к (?:ндс ${RATE}|${RATE} ?ндс) по столбцу (.+)$`, 'iu',
);

/** Приведение к одной ставке; null - это обычное действие. */
export function parseVatTarget(text: string): VatTarget | null {
  const [, after, before, column] = VAT_TARGET.exec(text.trim().replace(/\s+/gu, ' ')) ?? [];
  const rate = after ?? before;
  if (rate === undefined || column === undefined) return null;
  const to = Number(rate.replace(',', '.'));
  return to < PERCENT ? { to, column: column.replace(/^[«"]|[»"]$/gu, '').trim() } : null;
}

/** Применить действия по порядку. */
export const applySteps = (price: number, steps: readonly PriceStep[]): number =>
  steps.reduce((value, { factor, add }) => value * factor + add, price);

/** Округлить до кратного шагу без хвоста двоичной дроби; половина - вверх. */
export function roundTo(value: number, { step, mode }: PriceRound): number {
  const units = Number((value / step).toPrecision(FLOAT_DIGITS));
  const whole = { up: Math.ceil, down: Math.floor, nearest: Math.round }[mode](units);
  return Number((whole * step).toPrecision(FLOAT_DIGITS));
}
