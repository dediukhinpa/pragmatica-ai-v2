import { parseStep, parseVatTarget } from './price-sheet/steps';
import { normalize } from './price-sheet/fill';
import { likenessOf, weightsOf, type AddRequest, type DeleteRequest }
  from './price-sheet/select-rows';
import { turnAttachments } from './turn-captions';

/**
 * Охраны правки прайса (бой 28.12): модель удаляла строки по номерам из readPriceFile, повторяла
 * сделанный процент, выдумывала вес и значения новой строки. Здесь код сверяет вызов с тем, что
 * сотрудник написал в этой реплике. Реплики нет - охраны молчат.
 */

const MS_PER_HOUR = 3_600_000;
/** Сколько реплик сотрудника помним и сколько часов. */
const SAID_MAX_TURNS = 6;
const SAID_TTL_MS = 12 * MS_PER_HOUR;
const SAID_MAX_THREADS = 500;

/** Реплики сотрудника по тредам: только память процесса. */
const saidByThread = new Map<string, Array<{ text: string; at: number }>>();

/** Запомнить слова реплики (без служебных строк о файлах). */
export function noteEmployeeSaid(threadId: string, input: string, now = Date.now()): void {
  const text = turnAttachments(input).text;
  const known = saidByThread.get(threadId) ?? [];
  const others = known.filter((item) => item.text !== text);
  saidByThread.delete(threadId);
  saidByThread.set(threadId, [...others, { text, at: now }].slice(-SAID_MAX_TURNS));
  const [oldest] = saidByThread.keys();
  if (saidByThread.size > SAID_MAX_THREADS && oldest !== undefined) saidByThread.delete(oldest);
}

/** Реплики треда за срок памяти. */
export const employeeSaid = (threadId: string, now = Date.now()): string[] =>
  (saidByThread.get(threadId) ?? [])
    .filter(({ at }) => now - at < SAID_TTL_MS).map(({ text }) => text);

const lower = (text: string): string => text.toLowerCase().replaceAll('ё', 'е');

/** Число записи: «1 200» и «90,50» - те же, что 1200 и 90.5. */
const numberOf = (text: string): number =>
  Number(text.replace(/[ \u00a0]/gu, '').replace(',', '.'));
const NUMBER = /\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?/gu;
/** Числа реплики; разделитель тысяч читается и слитно, и по частям. */
function numbersOf(text: string): Set<number> {
  const whole = [...text.matchAll(NUMBER)].map(([found]) => numberOf(found));
  const parts = (text.match(/\d+(?:[.,]\d+)?/gu) ?? []).map(numberOf);
  return new Set([...whole, ...parts]);
}

/** Шире диапазон номеров не разворачивается. */
const MAX_RANGE = 5000;
/** Число, за которым не стоит единица: «строки с 2 кг» - не номер. */
const ROW = '\\d+(?![\\d.,]|\\s*(?:кг|гр?(?!\\p{L})|%|руб|₽|мл|л(?!\\p{L})|шт))';
/** «строка 6», «строки с 5 по 7», «№ 3, 4 и 8». */
const ROW_LIST = new RegExp(
  `(?:строк\\p{L}*|№)\\s*((?:с\\s+)?${ROW}(?:\\s*(?:-|–|—|,|(?:по|и)\\s)\\s*${ROW})*)`, 'gu',
);
const ROW_ORDINAL = /(\d+)\s*-?(?:ю|ую|я) строк/gu;
const ROW_PART = /(\d+)(?:\s*(?:-|–|—|по\s)\s*(\d+))?/gu;

/** Номера строк, названные именно как номера строк. */
function rowNumbersOf(text: string): Set<number> {
  const out = new Set([...text.matchAll(ROW_ORDINAL)].map(([, row]) => Number(row)));
  for (const [, list = ''] of text.matchAll(ROW_LIST)) {
    for (const [, from = '', to = from] of list.matchAll(ROW_PART)) {
      const [first, last] = [Number(from), Number(to || from)];
      if (last - first > MAX_RANGE) continue;
      for (let row = first; row <= last; row += 1) out.add(row);
    }
  }
  return out;
}

/** Слова запроса есть в тексте, с учётом окончаний. */
const mentions = (text: string, wanted: string): boolean =>
  likenessOf(text, wanted) !== 'none';

/** Куда относятся слова части реплики: убрать, сохранить или неясно. */
type Polarity = 'delete' | 'keep' | 'doubt';

const NOT_REMOVE = /(?<!\p{L})не (?:надо |нужно )?(?:удал|убир|убер|убра|трога|выкид)/u;
const NOT_KEEP = /(?<!\p{L})не (?:надо |нужно )?остав/u;
const KEEP_VERB = /(?<!\p{L})остав/u;
const REMOVE_VERB = /(?<!\p{L})(?:удал|убер|убир|убра|исключ|выкин|вычерк)/u;
const EXCEPT = /(?<!\p{L})кроме(?!\p{L})/u;
const ONLY = /(?<!\p{L})только(?!\p{L})/u;

/** Смысл части без «кроме»; нет своих слов - как у предыдущей. */
function polarityOf(part: string, before: Polarity): Polarity {
  if (NOT_KEEP.test(part)) return 'doubt';
  if (NOT_REMOVE.test(part)) return 'keep';
  const removes = REMOVE_VERB.test(part);
  if (KEEP_VERB.test(part)) return removes ? 'doubt' : 'keep';
  if (removes) return 'delete';
  return ONLY.test(part) ? 'keep' : before;
}

/** Реплика по частям: что из них велит убрать, а что сохранить. */
function sidesOf(said: string): Record<Polarity, string> {
  const sides: Record<Polarity, string[]> = { delete: [], keep: [], doubt: [] };
  let before: Polarity = 'delete';
  for (const clause of said.split(/[,;!?\n]|\.(?!\d)| а | но /u)) {
    const [main = '', ...rest] = clause.split(EXCEPT);
    if (main.trim() !== '') {
      before = polarityOf(main, before);
      sides[before].push(main);
    }
    // После «кроме» - обратное тому, что сказано до него
    for (const part of rest) sides[before === 'keep' ? 'delete' : 'keep'].push(part);
  }
  return {
    delete: sides.delete.join('\n'), keep: sides.keep.join('\n'), doubt: sides.doubt.join('\n'),
  };
}

/**
 * Есть ли в реплике то, чем условие задаёт строки, и в ту же ли сторону: «убери всё кроме
 * зефира» не разрешает удалить зефир, а «убери зефир» - оставить только его.
 */
export function saidDelete(request: DeleteRequest, said: string): boolean {
  const { rows, items, text, weight, keep } = request;
  if (rows !== undefined) {
    const named = rowNumbersOf(lower(said));
    if (!rows.every((row) => named.has(row))) return false;
  }
  const sides = sidesOf(lower(said));
  const [wanted, other] = keep === true ? [sides.keep, sides.delete] : [sides.delete, sides.keep];
  // При «оставь» другие части велят убрать прочее: там названное не мешает
  const named = (found: (part: string) => boolean): boolean =>
    found(wanted) && !found(sides.doubt) && (keep === true || !found(other));
  if (keep === true && sides.keep === '') return false;
  if (rows !== undefined && keep !== true && sides.keep !== '') return false;
  if (items !== undefined && !items.every((item) => named((part) => mentions(part, item)))) {
    return false;
  }
  if (text !== undefined && !named((part) => mentions(part, text))) return false;
  if (weight === undefined) return true;
  const [grams] = weightsOf(weight);
  return named((part) => (grams === undefined
    ? mentions(part, weight) : weightsOf(part).includes(grams)));
}

/** «Ещё раз», «так же»: сотрудник сам просит повторить действие или вернуться к исходному. */
const AGAIN = new RegExp(
  'еще раз|повтор|стольк|так(?:ую|ой|ие|ое|ая)? ?же|т[оуеа] ?же|той (?:же )?наценк|с той|' +
  'аналогичн|снова|опять|исходн|первонач|оригинал|друг\\p{L}* (?:столб|колон)',
  'u',
);
/** Число словами: какое именно действие названо, кодом не проверить. */
const NUMBER_WORD = new RegExp(
  '(?<!\\p{L})(?:один|одну|два|две|двух|три|трех|четыр|пять|пяти|шесть|шести|семь|семи|восемь|' +
  'восьми|девять|девяти|десять|десяти|\\p{L}+надцат\\p{L}{1,2}|двадцат[ьи]|тридцат[ьи]|сорок|' +
  '\\p{L}+десят|девяност[оа]|сто|ста|двест\\p{L}|трист\\p{L}|\\p{L}+сот|тысяч\\p{L}*|вдвое|' +
  'втрое|вчетверо|полтора|половин\\p{L}*)(?!\\p{L})',
  'u',
);
/** Реплика сама говорит об округлении: повтор округления - это новая просьба. */
const ROUNDING = /округл|десят|сот[еняи]|цел|тысяч|копе/u;
/** Число округления («до 10», «кратно 5 рублей»): действием над ценой оно не является. */
const ROUND_NUMBER =
  /(?:округл\p{L}*(?: цен\p{L}*)?(?: \p{L}+)? до|кратно)\s+\d+(?:\s*руб\p{L}*)?/gu;
const PERCENT_SAID = /(\d+(?:[.,]\d+)?)\s*(?:%|проц)/gu;

/** Действия прошлого хода: записи `label` и округление `шаг:вид`. */
export interface DoneActions {
  steps: ReadonlySet<string>;
  rounds: ReadonlySet<string>;
}

interface FillCall {
  steps: readonly string[];
  byColumn?: { rules: ReadonlyArray<{ steps: readonly string[] }> } | undefined;
  round?: { to: number; mode: string } | undefined;
}

export const roundKey = ({ to, mode }: { to: number; mode: string }): string => `${to}:${mode}`;

/** Есть ли в вызове уже сделанное действие, которого реплика не называет. */
export function repeatedAction(
  fills: readonly FillCall[], done: DoneActions, input: string,
): boolean {
  const { files, text } = turnAttachments(input);
  const said = lower(text);
  if (files.length > 0 || AGAIN.test(said)) return false;
  const own = said.replace(ROUND_NUMBER, ' ');
  const numbers = numbersOf(own);
  const percents = new Set([...own.matchAll(PERCENT_SAID)].map(([, n = '']) => numberOf(n)));
  const inWords = NUMBER_WORD.test(own);
  return fills.some(({ steps, byColumn, round }) => {
    const all = [...steps, ...(byColumn?.rules.flatMap((rule) => rule.steps) ?? [])];
    const step = !inWords && all.some((item) => {
      const label = parseVatTarget(item) === null ? parseStep(item)?.label : undefined;
      const named = label?.includes('%') === true ? percents : numbers;
      return label !== undefined && done.steps.has(label) &&
        ![...numbersOf(label)].some((value) => named.has(value));
    });
    return step || (round !== undefined && done.rounds.has(roundKey(round)) &&
      !numbersOf(said).has(round.to) && !ROUNDING.test(said));
  });
}

/** «Такую же», «по аналогии»: значения берутся из файла, а не из слов сотрудника. */
const LIKE_OTHER = /так(?:ую|ой|ие|ое) ?же|как у|по аналогии|аналогичн/u;
const CURRENCY = /\s*(?:руб\p{L}*|р\.?|₽)$/u;

/** Есть ли значение в словах сотрудника. */
function saidValue(value: string | number, said: string): boolean {
  const text = lower(String(value)).trim();
  if (text === '') return true;
  const amount = numberOf(text.replace(CURRENCY, ''));
  // Число словами кодом не сверить: значение пропускается
  if (!Number.isNaN(amount)) return numbersOf(said).has(amount) || NUMBER_WORD.test(said);
  const weights = weightsOf(text);
  if (weights.length > 0 && weights.every((item) => weightsOf(said).includes(item))) return true;
  return mentions(said, text);
}

/** Столбцы новых строк со значениями, которых сотрудник не называл. */
export function unsaidColumns(
  adds: readonly AddRequest[], said: readonly string[],
): string[] {
  const all = lower(said.join('\n'));
  if (LIKE_OTHER.test(lower(said.at(-1) ?? ''))) return [];
  return [...new Set(adds.flatMap(({ section, values }) => values
    .filter(({ value }) => !saidValue(value, all) &&
      normalize(String(value)) !== normalize(section ?? ''))
    .map(({ column }) => column)))];
}

/** Слова реплики о ценах всего листа: кроме них там может быть только название позиции. */
const PRICE_TALK = new RegExp(
  '^(?:цен(?:ы|ах|ам|ами|а|у|е|ой)?|стоимост\\p{L}*|прайс\\p{L}*|позици\\p{L}*|товар\\p{L}*|' +
  'все|всем|всех|всей|весь|кажд\\p{L}*|подним\\p{L}*|подня\\p{L}*|повыс\\p{L}*|сниз\\p{L}*|' +
  'сниж\\p{L}*|увелич\\p{L}*|уменьш\\p{L}*|умнож\\p{L}*|раздели\\p{L}*|подели\\p{L}*|' +
  'округл\\p{L}*|пересчита\\p{L}*|посчита\\p{L}*|рассчита\\p{L}*|считай\\p{L}*|измени\\p{L}*|' +
  'сделай\\p{L}*|прибав\\p{L}*|накин\\p{L}*|наценк\\p{L}*|скидк\\p{L}*|процент\\p{L}*|' +
  'руб\\p{L}*|копе\\p{L}*|тысяч\\p{L}*|ндс|ррц|мрц|опт\\p{L}*|розн\\p{L}*|вверх|вниз|' +
  'больш\\p{L}*|меньш\\p{L}*|сторон\\p{L}*|кратно|цел\\p{L}*|десят\\p{L}*|сот\\p{L}*|теперь|' +
  'еще|тоже|пожалуйста|давай\\p{L}*|тогда|если|при|для|этом\\p{L}*|это|раза|уже|потом|затем|' +
  'так|как|вдвое|втрое|полтора)$',
  'u',
);
/** Название столбца после слова «столбец»: «в столбце Закуп», «столбец «Цена 1»». */
const COLUMN_NAME = /(?:столб\p{L}*|колонк\p{L}*)\s+(?:«[^»]*»|"[^"]*"|\S+)/gu;
/** Части реплики о строках и шапке: названия в них - не про цену. */
const ROW_TALK = /(?<!\p{L})(?:удал|убер|убир|убра|остав|добав|исключ|выкин|вычерк)|шапк/u;
const PRICE_HINT = /цен|стоим|руб|₽|\d|подним|подня|повыс|сниз|сниж|увелич|уменьш/u;
const MIN_NOUN = 3;

/** Слова части о цене, не относящиеся к листу целиком: похожи на название позиции. */
export function itemWords(said: string): string[] {
  return lower(said).replace(COLUMN_NAME, ' ')
    .split(/[,;!?\n]|\.(?!\d)| и | а /u)
    .filter((part) => PRICE_HINT.test(part) && !ROW_TALK.test(part))
    .flatMap((part) => part.match(/\p{L}+/gu) ?? [])
    .filter((word) => word.length >= MIN_NOUN && !PRICE_TALK.test(word));
}

/** «Цены», «все», «столбец»: просьба о всём листе, а не об одной позиции. */
const WHOLE_SHEET = /цен(?:ы|ах|ам|ами)(?!\p{L})|столб|колонк|(?<!\p{L})все(?!\p{L})/u;

/** Расчёт всего столбца на просьбу о цене одной позиции файла. */
export function pointsAtItem(said: string, names: readonly string[]): boolean {
  const text = lower(turnAttachments(said).text);
  if (WHOLE_SHEET.test(text)) return false;
  return itemWords(text).some((word) => names.some((name) => mentions(name, word)));
}

const MAX_QUESTION_NAMES = 5;

/** Вопрос перед удалением того, чего сотрудник не называл: названия и полное число строк. */
export function confirmQuestion(
  names: readonly string[], count: number, left: number, keep: boolean, rest: boolean,
): string {
  const shown = names.slice(0, MAX_QUESTION_NAMES).join('; ');
  const more = count > MAX_QUESTION_NAMES ? '; …' : '';
  return `Удалить ${count} позиций: ${shown}${more}?` +
    (keep ? ` Останется: ${left}.` : '') +
    (rest ? ' Остальное из просьбы выполню вместе с удалением.' : '') +
    ' Ответьте «да» или «нет».';
}
