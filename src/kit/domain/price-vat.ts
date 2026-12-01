import { z } from 'zod';
import type { PriceItem, PriceVat } from './models';

/**
 * Признак НДС цены из текста файла (список 01.12.2026, п.9: «цена НДС\без НДС»; столбец
 * `price_vat`). Признак берётся только из файла и только однозначный. Его не выводят ни из
 * ставки, ни из сумм, ни из прежних прайсов поставщика: «без НДС» поднимает цену при сравнении
 * поставщиков, и угаданный признак менял бы их порядок. Значения:
 *   * included - с НДС, excluded - без НДС (налог добавится сверху);
 *   * none - НДС нет вообще (УСН, «не облагается»): сверху ничего не добавится, поэтому путать
 *     его с excluded нельзя. «УСН» без слов об НДС ничего не значит: на УСН бывает НДС 5 и 7%.
 * Значение unknown код не пишет: непонятный признак остаётся неразмеченным. Чистые функции.
 */

/** Что текст говорит об НДС. */
export type VatText =
  | { kind: 'absent' }
  /** Упомянут без «с» и «без»: «НДС 20%», «ставка НДС». */
  | { kind: 'bare' }
  /** Сказано и то и другое, либо рядом осталось непонятное упоминание НДС. */
  | { kind: 'conflict' }
  | { kind: 'ok'; vat: PriceVat };

/** Длиннее - это условия договора, а не подпись цены; предел держит и время регулярок. */
const VAT_TEXT_MAX_CHARS = 1000;
/** Быстрая проверка ячейки до разбора. */
const VAT_HINT = /ндс|vat/iu;
const START = '(?<![\\p{L}\\p{N}])';
const END = '(?![\\p{L}\\p{N}])';
const VAT = `(?:ндс|vat)${END}`;
const VAT_WORD = new RegExp(`${START}${VAT}`, 'u');
/** Необязательная ставка внутри фразы: «с 20% НДС», «НДС (20%) включён». */
const RATE = '(?:\\(?\\d{1,2}(?:[.,]\\d)? ?%\\)? ?)?';

const phrase = (source: string): RegExp => new RegExp(source, 'gu');
/**
 * Фразы по порядку: отрицания раньше утверждений, иначе в «не включая НДС» нашлось бы «включая
 * НДС». Найденная фраза вырезается, поэтому её часть второй раз не читается.
 */
const PHRASES: ReadonlyArray<readonly [PriceVat, RegExp]> = [
  ['none', phrase(`${START}не облага\\p{L}* ${VAT}`)],
  ['none', phrase(`${START}${VAT} не облага\\p{L}*`)],
  ['none', phrase(`${START}освобожд\\p{L}* от (?:уплаты )?${VAT}`)],
  ['none', phrase(`${START}не ?(?:явля\\p{L}* )?плательщик\\p{L}* ${VAT}`)],
  ['excluded', phrase(`${START}без (?:учета )?${RATE}${VAT}`)],
  ['excluded', phrase(`${START}не включ\\p{L}* (?:в себя )?${RATE}${VAT}`)],
  ['excluded', phrase(`${START}${VAT} ${RATE}не (?:включ|вход|учт|учит)\\p{L}*`)],
  ['excluded', phrase(`(?:\\+|${START}плюс) ?${RATE}${VAT}`)],
  ['excluded', phrase(`${START}${VAT} ${RATE}сверху${END}`)],
  ['excluded', phrase(`${START}(?:excl(?:\\.|uding)?|without) ?${VAT}`)],
  ['excluded', phrase(`${START}vat (?:not included|excluded|exclusive)${END}`)],
  ['included', phrase(`${START}со? (?:учетом )?${RATE}${VAT}`)],
  ['included', phrase(`${START}(?:включ\\p{L}*|вкл\\.?) (?:в себя )?${RATE}${VAT}`)],
  ['included', phrase(`${START}в (?:т\\.? ?ч\\.?|том числе) ?${RATE}${VAT}`)],
  [
    'included',
    phrase(`${START}${VAT} ${RATE}(?:включ\\p{L}*|вкл${END}|входит|учтен\\p{L}*|в том числе)`),
  ],
  ['included', phrase(`${START}(?:incl(?:\\.|uding)?|with) ?${VAT}`)],
  ['included', phrase(`${START}vat (?:included|inclusive)${END}`)],
];

/** «С/без НДС», «без или с НДС»: названы оба варианта, хотя слово «НДС» одно. */
const WITH_OR_WITHOUT = new RegExp(
  `${START}(?:со?[^\\p{L}]{1,3}(?:(?:или|и) )?без|без[^\\p{L}]{1,3}(?:(?:или|и) )?со?)${END}`,
  'u',
);
/** Ставка 0%: налог вроде бы есть, но сверху ничего не добавится; что имели в виду, неясно. */
const ZERO_RATE = /(?:ндс|vat)[^\p{L}\d]{0,3}0 ?%|(?<![\d.,])0 ?% ?(?:ндс|vat)/u;
/** Оставшаяся ставка («НДС 20%», «20% НДС») ясную фразу рядом не отменяет. */
const BARE_RATE =
  /(?:ндс|vat)[^\p{L}\d]{0,3}\d{1,2}(?:[.,]\d)?(?: ?%|(?!\d))|\d{1,2}(?:[.,]\d)? ?% ?(?:ндс|vat)/gu;
const USN = /(?<!\p{L})(?:усн|упрощенн\p{L}* систем\p{L}*)(?!\p{L})/u;
const WORD = /\p{L}+/gu;

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/gu, 'е')
    .replace(/\s+/gu, ' ')
    // «безНДС», «НДС20%»: слитная запись того же самого.
    .replace(/(?<!\p{L})(без|со?)(?=ндс)/gu, '$1 ')
    .replace(/(ндс|vat)(?=\d)/gu, '$1 ')
    .trim();
}

/**
 * Один признак из двух мест файла; `undefined` - места противоречат друг другу. «НДС не
 * облагается» уточняет «без НДС», поэтому вместе это none.
 */
export function mergeVat(first: PriceVat, second: PriceVat): PriceVat | undefined {
  if (first === second) return first;
  const pair = new Set([first, second]);
  return pair.has('none') && pair.has('excluded') ? 'none' : undefined;
}

/** Разбор текста: признак и остальные слова (без сказанного об НДС). */
function analyze(raw: string): { read: VatText; words: string[] } {
  if (!VAT_HINT.test(raw)) return { read: { kind: 'absent' }, words: [] };
  const text = normalize(raw);
  if (!VAT_WORD.test(text)) return { read: { kind: 'absent' }, words: [] };
  const conflict: VatText = { kind: 'conflict' };
  if (text.length > VAT_TEXT_MAX_CHARS || WITH_OR_WITHOUT.test(text) || ZERO_RATE.test(text)) {
    return { read: conflict, words: [] };
  }
  const found = new Set<PriceVat>();
  let rest = text;
  for (const [vat, pattern] of PHRASES) {
    rest = rest.replace(pattern, () => {
      found.add(vat);
      return ' | ';
    });
  }
  rest = rest.replace(BARE_RATE, ' ');
  const words = rest.match(WORD) ?? [];
  const [first, ...others] = [...found];
  if (first === undefined) return { read: { kind: 'bare' }, words };
  if (VAT_WORD.test(rest)) return { read: conflict, words };
  let vat: PriceVat | undefined = first;
  for (const other of others) vat = vat === undefined ? undefined : mergeVat(vat, other);
  if (vat === undefined) return { read: conflict, words };
  return { read: { kind: 'ok', vat: vat === 'excluded' && USN.test(text) ? 'none' : vat }, words };
}

/** Что сказано об НДС в тексте (заголовке столбца цены, ячейке). */
export function readVat(text: string): VatText {
  return analyze(text).read;
}

/** Текст упоминает УСН: «без НДС» в таком файле может значить «НДС нет вообще». */
export function mentionsUsn(text: string): boolean {
  return USN.test(normalize(text));
}

/**
 * Слова, с которыми фраза об НДС остаётся фразой о ценах вообще. Список закрытый: любое другое
 * слово («кроме», «для юрлиц», «доставка», «розничные», название товара) ограничивает её смысл.
 */
const COMMON_WORDS: ReadonlySet<string> = new Set(
  (
    'все весь цена цены прайс прайса прайсе лист листа листе указана указаны приведены ' +
    'представлены даны в во на и с руб р рублях рубли rub usd eur товар товары продукция ' +
    'продукцию внимание важно примечание данном настоящем этом усн упрощенная система ' +
    'налогообложения'
  ).split(' '),
);
/** Фраза говорит о ценах во множественном числе: «Цена без НДС» - обычный заголовок столбца. */
const ABOUT_PRICES = /(?<!\p{L})(?:цены|прайс\p{L}*|цена указана)(?!\p{L})/iu;
/** Конец предложения. «Т.ч.» к этому месту уже заменено, чтобы точки в нём не мешали. */
const SENTENCE_END = /(?<=[.!?;])\s+(?=\p{Lu})|[\r\n]+/u;

/** Ячейка, в которой нет ничего, кроме признака НДС: «без НДС», «в т.ч. НДС 20%». */
export function readVatCell(text: string): VatText {
  const { read, words } = analyze(text);
  return words.every((word) => COMMON_WORDS.has(word)) ? read : { kind: 'absent' };
}

/** Признак из общей фразы о ценах («Все цены указаны без НДС»); это не такая фраза - нет. */
export function generalVat(text: string): PriceVat | undefined {
  if (!VAT_HINT.test(text) || text.length > VAT_TEXT_MAX_CHARS) return undefined;
  const about = text
    .replace(/т\.\s?ч\./giu, 'том числе')
    .split(SENTENCE_END)
    .filter((sentence) => readVat(sentence).kind !== 'absent');
  const [only] = about;
  if (only === undefined || about.length > 1 || !ABOUT_PRICES.test(only)) return undefined;
  const read = readVatCell(only);
  return read.kind === 'ok' ? read.vat : undefined;
}

/** Строка без признака НДС: он относится к прежней цене или в этом месте не нужен. */
export function omitVat<T extends Pick<PriceItem, 'priceVat'>>(item: T): Omit<T, 'priceVat'> {
  const { priceVat: _vat, ...rest } = item;
  return rest;
}

/** Сколько позиций с каждым признаком и без него (для сводок). */
export const vatCountsSchema = z.object({
  included: z.number().int(),
  excluded: z.number().int(),
  none: z.number().int(),
  unmarked: z.number().int(),
});
export type VatCounts = z.infer<typeof vatCountsSchema>;

/** Посчитать признаки; `undefined` - признака нет ни у одной позиции. */
export function countVat(items: readonly PriceItem[]): VatCounts | undefined {
  const counts: VatCounts = { included: 0, excluded: 0, none: 0, unmarked: 0 };
  for (const { priceVat } of items) {
    if (priceVat === undefined || priceVat === 'unknown') counts.unmarked += 1;
    else counts[priceVat] += 1;
  }
  return counts.unmarked === items.length ? undefined : counts;
}
