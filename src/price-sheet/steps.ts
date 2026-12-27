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
  'увелич\\p{L}*|нацен\\p{L}*)';
const DOWN = '(?:-|минус|выч\\p{L}*|сниз\\p{L}*|сниж\\p{L}*|уменьш\\p{L}*|убав\\p{L}*|' +
  'отним\\p{L}*|скидк\\p{L}*)';
const REMOVE = `(?:без|убер\\p{L}*|убрать|исключ\\p{L}*|${DOWN})`;
const TIMES = '(?:\\*|×|x|х|умнож\\p{L}*)';
const DIVIDE = '(?:/|:|÷|раздел\\p{L}*|подел\\p{L}*)';

const whole = (source: string): RegExp => new RegExp(`^${source}$`, 'u');

/** Число из записи к действию; null - записи с таким числом не бывает. */
type Make = (value: number, shown: string) => PriceStep | null;

const multiply = (factor: number, label: string): PriceStep | null =>
  factor > 0 && factor <= MAX_FACTOR ? { factor, add: 0, label } : null;

const FORMS: ReadonlyArray<readonly [RegExp, Make]> = [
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
    (n, shown) => ({ factor: 1, add: n, label: `+${shown} руб` })],
  [whole(`${DOWN} ?(?:на )?${NUMBER} ?(?:руб\\p{L}*|р|₽)`),
    (n, shown) => ({ factor: 1, add: -n, label: `-${shown} руб` })],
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
    .replace(/процент\p{L}*/gu, '%')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[.;,]+$/u, '')
    .replace(/ (?:к|от|с|из) цен\p{L}*$/u, '');
  for (const [form, make] of FORMS) {
    const found = form.exec(said)?.groups;
    const digits = found?.['n'] ?? found?.['m'];
    if (digits === undefined) continue;
    const value = Number(digits.replaceAll(' ', ''));
    return value > 0 ? make(value, digits.replace('.', ',')) : null;
  }
  return null;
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
