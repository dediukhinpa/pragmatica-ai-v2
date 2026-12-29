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

/** Треды, в которых бот перед этим спрашивал: только память процесса. */
const askedThreads = new Map<string, string>();

/**
 * Итог хода бота или отказ инструмента: спрашивал ли он сотрудника. `during` - реплика, на
 * которую отказал инструмент: повторный вызов в том же ходе - ещё не ответ на вопрос.
 */
export function noteBotReply(threadId: string, output: string, during = ''): void {
  askedThreads.delete(threadId);
  if (!output.includes('?')) return;
  askedThreads.set(threadId, during);
  const [oldest] = askedThreads.keys();
  if (askedThreads.size > SAID_MAX_THREADS && oldest !== undefined) askedThreads.delete(oldest);
}

export function botAsked(threadId: string, said: string): boolean {
  const during = askedThreads.get(threadId);
  return during !== undefined && during !== said;
}

/** Тесты: забыть реплики всех тредов. */
export function forgetEmployeeSaidForTests(): void {
  saidByThread.clear();
  askedThreads.clear();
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
/** Перечень и диапазоны: «5», «5-7», «с 5 по 7», «5 и 6», «3, 4». */
const LIST = '\\d+(?:\\s*(?:-|–|—|,\\s|(?:по|и)\\s)\\s*\\d+)*';
const AFTER_WORD = new RegExp(`(?:строк\\p{L}*|№)\\s*(?:с\\s+)?(${LIST})`, 'gu');
const BEFORE_WORD = new RegExp(
  `((?<!(?:все|эти)\\s)(?:с\\s+)?${LIST})\\s*(-?(?:ю|ую|я|й|ые)\\s+)?(строк\\p{L}*)`, 'gu',
);
/** После числа стоит мера или количество: это не номер строки. */
const MEASURED =
  /^(?:[.,]\d|\s*(?:кило|грамм|литр|короб|штук|кг|мл|шт|%|руб|₽|(?:гр?|л|р)(?!\p{L})))/u;
const ROW_PART = /(\d+)(?:\s*(?:-|–|—|по\s)\s*(\d+))?/gu;

/** Номера строк, названные именно как номера строк. */
function rowNumbersOf(text: string): Set<number> {
  const out = new Set<number>();
  const take = (list: string, rest: string): void => {
    if (MEASURED.test(rest)) return;
    for (const [, from = '', to = from] of list.matchAll(ROW_PART)) {
      const [first, last] = [Number(from), Number(to || from)];
      if (last - first > MAX_RANGE) continue;
      for (let row = first; row <= last; row += 1) out.add(row);
    }
  };
  for (const found of text.matchAll(AFTER_WORD)) {
    take(found[1] ?? '', text.slice(found.index + found[0].length));
  }
  for (const [, list = '', ordinal, word = ''] of text.matchAll(BEFORE_WORD)) {
    // «2 строки», «5 строк» - сколько, а не какие; «6 строку», «5 и 6 строки» - какие
    const which = ordinal !== undefined || /\D/u.test(list.trim()) ||
      (word === 'строку' && list !== '1');
    if (which && word !== 'строк') take(list, '');
  }
  return out;
}

/** Слова запроса есть в тексте, с учётом окончаний. */
const mentions = (text: string, wanted: string): boolean =>
  likenessOf(text, wanted) !== 'none';

/** Хвост о ценах, оформлении и фото: удаляемых строк он не касается. */
const HARMLESS = new RegExp(
  '(?:не (?:трога|меня|измен)\\p{L}* (?:цен|фото|оформлени|формул)\\p{L}*|' +
  'сохран\\p{L}* (?:цен|фото|оформлени|формул)\\p{L}*|' +
  'остальн\\p{L}* (?:не (?:трога|меня|измен)\\p{L}*|оставь\\p{L}* как есть))',
  'gu',
);

/**
 * Без вопроса выполняется только реплика, все слова которой названы здесь или взяты из самого
 * вызова. Любое незнакомое слово может отменять просьбу («зефир пригодится»), поэтому это вопрос.
 */
const whole = (forms: string): RegExp => new RegExp(`^(?:${forms})$`, 'u');
/** Слова-обёртка любой просьбы о строках. */
const WRAPPER = whole(
  'позици\\p{L}{1,3}|строк\\p{L}{0,3}|товар\\p{L}{0,3}|все|с|со|по|из|в|и|вес|веса|весом|' +
  'названием|названии|раздел\\p{L}{0,2}|прайс\\p{L}{0,3}|файл\\p{L}{0,3}|таблиц\\p{L}{0,2}|' +
  'лист\\p{L}{0,2}|пожалуйста|плиз|спасибо|здравствуйте|добрый|день|мне|нам|ну|так|давай|' +
  'давайте|хорошо|ладно|теперь|еще|тоже|этот|этом|этого|нашего|нашем|' +
  // Какой файл брать - выбор источника, а не оговорка
  'исходн\\p{L}{1,3}|первоначальн\\p{L}{1,3}|оригинал\\p{L}{0,2}|заново|сначала',
);
const REMOVE_WORD = whole(
  'удали|удалить|удалите|удаляй|удаляйте|удаляем|убери|уберите|убрать|убирай|убирайте|' +
  'убираем|исключи|исключите|исключить|выкинь|выкиньте|вычеркни|вычеркните',
);
const KEEP_VERB = whole('остав(?:ь|ьте|ить)');
const KEEP_WORD = whole('остав(?:ь|ьте|ить)|только');
/** Выбор варианта из вопроса: «все подходящие», «только по названию». */
const VARIANT_WORD = whole(
  'только|подходящ\\p{L}{2}|точно|названи\\p{L}|наименовани\\p{L}|столбц\\p{L}|колонк\\p{L}|весу',
);
/** Слова расчёта: их выполняет сам вызов с fills. */
const PRICE_WORD = whole(
  '(?:подним|подня|повыс|сниз|сниж|увелич|уменьш|накин|прибав|наценк|скидк|сделай|сделать|' +
  'пересчита|посчита|рассчита|считай|умнож|раздели|подели|округл|заполни|измени|поменя|' +
  'впиши|запиши|цен|стоимост|столб|колонк|процент|копе|десят|тысяч|' +
  'опт|розн|ставк|ассортимент)\\p{L}*|постав(?:ь|ьте|ить)?|сот(?:ен|ни|ых|ые)|' +
  'цел(?:ых|ого|иком)|руб(?:ль|ля|лей|лю|ли|лям|лях)?|добав\\p{L}{0,3}|кажд\\p{L}{0,3}|' +
  'наш\\p{L}{0,2}|' +
  'пополам|половин\\p{L}{0,2}|вполовину|трет(?:ь|и)|четверт(?:ь|и)|коэффициент\\p{L}{0,2}|' +
  'нов(?:ый|ую|ая|ое|ом|ой)|весь|всем|всему|всех|всей|вся|всю|да|а|на|до|от|к|у|за|для|при|' +
  'если|случае|вверх|вниз|кратно|плюс|минус|раз|раза|будет|равна|равно|выше|ниже|дороже|' +
  'дешевле|лучше|одной|можешь|можно|нужно|надо|ндс|ррц|р|%|' +
  // «Такую же», «повтори»: сотрудник просит прежнее действие
  'так|же|такую|такой|такое|такая|такие|ту|то|тот|той|как|повтор\\p{L}{0,3}|раз|снова|опять|' +
  'стольк\\p{L}{0,2}|аналогичн\\p{L}{0,3}|другом|другой|другого|другую',
);
const ADD_WORD = whole(
  'добав\\p{L}{1,4}|цен[аыу]|за|после|перед|конец|конце|начало|начале',
);
const HEADER_WORDS = whole('добав\\p{L}{1,4}|шапк\\p{L}|описани\\p{L}|услови\\p{L}|заголов\\p{L}*');
/** Отрицание из названия позиции условием реплику не объясняет. */
const NEGATIONS: ReadonlySet<string> = new Set(['не', 'ни', 'без', 'нет']);
const MIN_CONDITION_WORD = 3;
const THOUSANDTHS = 1000;
/** Без хвоста двоичной дроби: (1,7 - 1) * 100 - ровно 70. */
const tidy = (value: number): number => Math.round(value * THOUSANDTHS) / THOUSANDTHS;
const NOTHING = /(?!)/u;

interface Call {
  deleteRows: readonly DeleteRequest[];
  addRows: readonly AddRequest[];
  fills: ReadonlyArray<Omit<FillCall, 'byColumn'> & {
    source: string; target: string; only?: DeleteRequest | undefined;
    byColumn?: { column?: string; rules: ReadonlyArray<{
      equals?: string; steps: readonly string[];
    }> } | undefined;
  }>;
  header?: { title?: string | undefined; description: string[]; terms: string[] } | undefined;
}

export const wordsOf = (texts: ReadonlyArray<string | number | undefined>): string[] =>
  texts.flatMap((text) => (text === undefined ? [] : normalize(String(text)).split(' ')))
    .filter((word) => word !== '');

/** То же слово в другой форме. */
export const sameWord = (word: string, asked: string): boolean =>
  word === asked || (asked.length >= MIN_CONDITION_WORD && !NEGATIONS.has(asked) &&
    likenessOf(word, asked) === 'exact');

/** Слова оговорки «зефир не трогай», «без зефира», «пусть как был»: исполнены строкой с «*1». */
const EXCEPT_WORD = new RegExp(
  '^(?:кроме|исключ\\p{L}*|за|без|не|нет|только|пусть|как|был[аио]?|есть|прежн\\p{L}*|' +
  'оста\\p{L}*|трога\\p{L}*|трожь|меня\\p{L}*|измен\\p{L}*|повыша\\p{L}*|поднима\\p{L}*|' +
  'счита\\p{L}*|мимо|надо|нужно|распространя\\p{L}*|а|там|старая|старой)$', 'u',
);

/** Реплика кого-то исключает: «без зефира», «зефир не трогай», «пусть как был». */
const EXCEPTS = new RegExp(
  '(?<!\\p{L})(?:кроме|исключ\\p{L}*|без|не (?:трог|меня|повыша|поднима|счита|надо|нужно|' +
  'распростран)\\p{L}*|мимо|как (?:был|есть)|прежн\\p{L}*|оставь|оставьте|оставить)', 'u',
);

/** Исключает ли реплика строки: «без копеек» и «без НДС» - не о строках. */
export const excludesRows = (reply: string): boolean => EXCEPTS.test(
  withoutOthers(reply).replace(/без (?:копе|ндс|округл|скид|наценк|подтвержд)\p{L}*/gu, ' '));

/** Просьба называет часть или исключение: согласие с «весь столбец» их не отменяет. */
export const limitsPart = (request: string): boolean =>
  EXCEPTS.test(normalize(lower(request))) || /(?<!\p{L})(?:только|лишь)(?!\p{L})/iu.test(request);

/**
 * «Остальное не трогай»: прежними остаются не названные строки, а все прочие. К паре «весь столбец»
 * и «названное с *1» это не относится - вышло бы наоборот.
 */
const OTHERS = '(?:вс[её] )?(?:остальн|проч)\\p{L}*(?: (?:цены|позиции|товары|разделы|строки))?';
const STAYS = '(?:как (?:есть|был\\p{L}*)|без изменени\\p{L}*|прежн\\p{L}*)';
const HANDS_OFF = 'не (?:трога|трожь|меня|измен|поднима|повыша)\\p{L}*';
/** Только целая часть фразы: «зефир не трогай, остальные подними» просит обратного. */
const OTHERS_KEPT = new RegExp(
  `(?<=^|[,.;!?\\n]\\s*|\\sа\\s)(?:а )?(?:${OTHERS} (?:${HANDS_OFF}|${STAYS}|` +
  `остав\\p{L}*(?: ${STAYS})?)|(?:${HANDS_OFF}|остав\\p{L}*) ${OTHERS}(?: ${STAYS})?)` +
  '(?=\\s*(?:[,.;!?\\n]|$))', 'gu',
);
const withoutOthers = (reply: string): string =>
  normalize(lower(reply).replace(OTHERS_KEPT, ' '));

/** Расчёт части строк, который исполняет оговорку: цена названных в ней строк остаётся прежней. */
export const keepsNamed = (fill: Call['fills'][number], reply: string): boolean =>
  fill.only !== undefined && fill.steps.length > 0 && fill.steps.every(isIdentity) &&
  EXCEPTS.test(withoutOthers(reply));

/** «*1»: цена остаётся прежней. */
const isIdentity = (step: string): boolean => {
  const parsed = parseStep(step);
  return parsed !== null && parsed.factor === 1 && parsed.add === 0;
};

const stepsOf = (fill: FillCall): string[] =>
  [...fill.steps, ...(fill.byColumn?.rules.flatMap((rule) => rule.steps) ?? [])];

/**
 * Слова реплики, которые не объяснены ни списками, ни самим вызовом. `titles` - подписи столбцов
 * файла.
 */
function unexplained(
  call: Call, said: string, count: number, titles: readonly string[] = [],
): string[] {
  const { deleteRows, addRows, fills, header } = call;
  const only = fills.flatMap((fill) => (fill.only === undefined ? [] : [fill.only]));
  const conditions = [...deleteRows, ...only];
  // «Кроме зефира»: названные строки остаются как были, меняются прочие
  const spared = only.length > 0 && fills.every((fill) =>
    fill.only === undefined || keepsNamed(fill, said));
  const grams = new Set(conditions.flatMap(({ weight }) => weightsOf(weight ?? '')));
  const condition = wordsOf(conditions.flatMap(
    ({ items = [], text: word, weight }) => [...items, word, weight]));
  const values = addRows.flatMap(({ section, after, before, values: cells }) =>
    [section, after, before, ...cells.map(({ value }) => value)]);
  const steps = fills.flatMap(stepsOf);
  const equals = fills.flatMap(({ byColumn }) => byColumn?.rules.map((rule) => rule.equals) ?? []);
  const columns = wordsOf([
    ...fills.flatMap(({ source, target, byColumn }) => [source, target, byColumn?.column]),
    ...steps, ...equals, ...(fills.length > 0 ? titles : []),
  ]);
  const rowsAsked = new Set(conditions.flatMap(({ rows = [] }) => rows));
  const numbers = new Set([
    count,
    ...rowsAsked,
    ...deleteRows.map(({ expected }) => expected ?? 0),
    ...numbersOf([
      ...steps, ...equals, ...fills.map(({ round }) => round?.to), ...values, ...condition,
    ].join('\n')),
    // «+70%» и «коэффициент 1,7» - одно действие
    ...steps.flatMap((step) => {
      const label = parseStep(step)?.label;
      return label === undefined ? [] : writtenAs(label).map(tidy);
    }),
  ]);
  const keep = deleteRows.some((request) => request.keep === true);
  const chosen = conditions.some((request) => request.match !== undefined);
  const added = wordsOf(values);
  const headed = wordsOf(header === undefined
    ? [] : [header.title, ...header.description, ...header.terms]);
  // «Убери» без удаления в вызове объясняет только расчёт «без НДС»
  const removes = deleteRows.length > 0 || steps.some((step) => /без|^-/iu.test(step));
  const text = lower(said)
    .replace(HARMLESS, ' ')
    .replace(/\d+(?:[.,]\d+)?\s*(?:кг|грамм(?:а|ов)?|гр?|мл|л)(?!\p{L})\.?/gu,
      (found) => (grams.has(weightsOf(found)[0] ?? '') ? ' ' : found))
    .replace(/(?<![\p{L}\d])\d+(?:[.,]\d+)?/gu,
      (found) => (numbers.has(numberOf(found)) ? ' ' : found));
  const explained = (word: string): boolean =>
    WRAPPER.test(word) || (keep ? KEEP_WORD : removes ? REMOVE_WORD : NOTHING).test(word) ||
    (chosen && VARIANT_WORD.test(word)) ||
    (only.length > 0 && /^(?:только|остальн\p{L}{0,3})$/u.test(word)) ||
    (spared && EXCEPT_WORD.test(word)) ||
    (rowsAsked.size > 0 && /^(?:ю|ую|я|й|ые)$/u.test(word)) ||
    condition.some((asked) => sameWord(word, asked)) ||
    (fills.length > 0 && (PRICE_WORD.test(word) || spokenNumbers(word).size > 0 ||
      columns.includes(word))) ||
    (addRows.length > 0 && (ADD_WORD.test(word) || added.some((own) => sameWord(word, own)))) ||
    (header !== undefined && (HEADER_WORDS.test(word) || headed.includes(word)));
  return normalize(text).replaceAll('%', ' % ').split(' ')
    .filter((word) => word !== '' && !explained(word));
}

/** Названо ли то, чем условие задаёт строки. */
function namesCondition(request: DeleteRequest, said: string): boolean {
  const { rows, items, text, weight } = request;
  if (rows !== undefined) {
    const named = rowNumbersOf(said);
    if (!rows.every((row) => named.has(row))) return false;
  }
  if (items !== undefined && !items.every((item) => mentions(said, item))) return false;
  if (text !== undefined && !mentions(said, text)) return false;
  if (weight === undefined) return true;
  const [grams] = weightsOf(weight);
  return grams === undefined ? mentions(said, weight) : weightsOf(said).includes(grams);
}

/**
 * Понята ли реплика целиком: проверяемые условия названы, а лишних слов нет. `call` - весь вызов
 * (и сделанное в этом ходе): его слова объясняют части реплики. `count` - сколько строк уйдёт.
 */
export function saidDelete(
  requests: readonly DeleteRequest[], call: Call, reply: string, count: number,
): boolean {
  if (requests.length === 0) return true;
  const said = lower(reply);
  const words = normalize(said).split(' ');
  // Без глагола строки не уходят: «зефир плюс 10%» и просто «зефир» - не просьба удалить
  const ordered = requests.every(({ keep }) =>
    words.some((word) => (keep === true ? KEEP_VERB : REMOVE_WORD).test(word)));
  // «Убрать зефир?» - вопрос сотрудника, а не просьба
  return ordered && !said.includes('?') &&
    requests.every((request) => namesCondition(request, said)) &&
    unexplained(call, said, count).length === 0;
}

/** Раздел назван словами этой реплики. */
export const saidSection = (section: string, reply: string): boolean =>
  mentions(lower(reply), section);

/** Назвал ли сотрудник этот вариант выбора в самой реплике. */
export function saidChoice(match: string, reply: string): boolean {
  const said = lower(reply);
  const wanted = normalize(match);
  if (wanted === 'all') return /(?<!\p{L})все (?:\d+|подходящ)/u.test(said);
  if (wanted === 'название') return /(?:по|в) (?:названи|наименовани)/u.test(said);
  if (wanted === 'точно') return /(?<!\p{L})(?:точно|именно)/u.test(said);
  if (wanted === 'раздел') return /(?:по|в) раздел/u.test(said);
  // Прочее - заголовок столбца
  return /(?:по|в) (?:вес|столбц|колонк|графе)/u.test(said);
}

/** Число названо цифрами в реплике. */
export const saidNumber = (value: number, reply: string): boolean => numbersOf(reply).has(value);

/** «Ещё раз», «так же»: сотрудник сам просит повторить действие или вернуться к исходному. */
const AGAIN = new RegExp(
  'еще раз|повтор|стольк|так(?:ую|ой|ие|ое|ая)? ?же|т[оуеа] ?же|той (?:же )?наценк|с той|' +
  'аналогичн|снова|опять|исходн|первонач|оригинал|друг\\p{L}* (?:столб|колон)',
  'u',
);
/** Основы числительных по величине; длинные раньше коротких. */
const NUMERALS: ReadonlyArray<readonly [RegExp, number]> = ([
  ['один|одна|одну|одно', 1], ['два|две|двух', 2], ['три|трех', 3], ['четыре|четырех', 4],
  ['пять|пяти', 5], ['шесть|шести', 6], ['семь|семи', 7], ['восемь|восьми', 8],
  ['девять|девяти', 9], ['десять|десяти', 10], ['одиннадцат[ьи]', 11], ['двенадцат[ьи]', 12],
  ['тринадцат[ьи]', 13], ['четырнадцат[ьи]', 14], ['пятнадцат[ьи]', 15],
  ['шестнадцат[ьи]', 16], ['семнадцат[ьи]', 17], ['восемнадцат[ьи]', 18],
  ['девятнадцат[ьи]', 19], ['двадцат[ьи]', 20], ['тридцат[ьи]', 30], ['сорок|сорока', 40],
  ['пятьдесят|пятидесяти', 50], ['шестьдесят|шестидесяти', 60],
  ['семьдесят|семидесяти', 70], ['восемьдесят|восьмидесяти', 80], ['девяносто', 90],
  ['сто|ста', 100], ['двести', 200], ['триста', 300], ['четыреста', 400], ['пятьсот', 500],
  ['шестьсот', 600], ['семьсот', 700], ['восемьсот', 800], ['девятьсот', 900],
  ['вдвое', 2], ['втрое', 3], ['вчетверо', 4], ['полтора', 1.5],
] as const).map(([forms, value]) => [new RegExp(`^(?:${forms})$`, 'u'), value] as const);
const THOUSAND = /^тысяч\p{L}{0,2}$/u;
const THOUSAND_VALUE = 1000;

/** Числа, названные словами: соседние числительные складываются («сто пятьдесят»). */
export function spokenNumbers(text: string): Set<number> {
  const out = new Set<number>();
  let sum = 0;
  let open = false;
  for (const word of [...(lower(text).match(/\p{L}+/gu) ?? []), '']) {
    const value = NUMERALS.find(([form]) => form.test(word))?.[1];
    if (value !== undefined) {
      sum += value;
      open = true;
    } else if (THOUSAND.test(word)) {
      sum = (sum || 1) * THOUSAND_VALUE;
      open = true;
    } else if (open) {
      out.add(sum);
      [sum, open] = [0, false];
    }
  }
  return out;
}

/** Глагол повышения или снижения: с ним число без «%» - тоже просьба о проценте. */
const CHANGE_VERB =
  /подним|подня|повыс|сниз|сниж|увелич|уменьш|накин|прибав|убав|наценк|скидк/u;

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
  adds: readonly AddRequest[] = [],
): boolean {
  const { files, text } = turnAttachments(input);
  const said = lower(text);
  if (files.length > 0 || AGAIN.test(said)) return false;
  const own = said.replace(ROUND_NUMBER, ' ');
  // Цена и вес новой позиции - не число действия
  const taken = adds.flatMap(({ values }) => values.flatMap(
    ({ value }) => [...numbersOf(String(value).replace(/(\d),(\d)/gu, '$1.$2'))]));
  const listed = (own.match(/\d+(?:[.,]\d+)?/gu) ?? []).map(numberOf);
  for (const value of taken) {
    const at = listed.indexOf(value);
    if (at >= 0) listed.splice(at, 1);
  }
  const numbers = new Set(listed);
  const percents = new Set([...own.matchAll(PERCENT_SAID)].map(([, n = '']) => numberOf(n)));
  const spoken = spokenNumbers(own);
  const changes = CHANGE_VERB.test(own);
  return fills.some(({ steps, byColumn, round }) => {
    const all = [...steps, ...(byColumn?.rules.flatMap((rule) => rule.steps) ?? [])];
    const step = all.some((item) => {
      const label = parseVatTarget(item) === null ? parseStep(item)?.label : undefined;
      // Процент без «%» засчитывается только рядом с глаголом: «округли до 10» - не он
      const named = (value: number): boolean => (label?.includes('%') !== true
        ? numbers.has(value) || spoken.has(value)
        : percents.has(value) || (changes && (numbers.has(value) || spoken.has(value))));
      return label !== undefined && done.steps.has(label) && ![...numbersOf(label)].some(named);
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
  if (!Number.isNaN(amount)) {
    return numbersOf(said).has(amount) || spokenNumbers(said).has(amount);
  }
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

/** Доли словами: числа, которыми их записывает вызов. */
const FRACTIONS: ReadonlyArray<readonly [RegExp, readonly number[]]> = [
  [/пополам|половин|вполовину/u, [2, 50, 0.5]],
  [/(?<!\p{L})трет(?:ь|и)(?!\p{L})/u, [3, 33, 33.3, 33.33]],
  [/четверт(?:ь|и)(?!\p{L})/u, [4, 25, 0.25]],
];
/** До чего округлить, словами: разряд после «до» или «округли». */
const PLACES: ReadonlyArray<readonly [string, number]> = [
  ['рубл|цел', 1], ['десят(?:ков|ки|ок|и)', 10], ['сот(?:ен|ни|ня|ню)|ста(?!\\p{L})', 100],
  ['тысяч', 1000], ['копе', 0.01],
];
const WEIGHTS = /\d+(?:[.,]\d+)?\s*(?:кг|грамм\p{L}*|гр?|мл|л)(?!\p{L})/gu;
const PERCENT_BASE = 100;
const SAME = 0.005;
const KOPECKS = 0.01;

/** Разряды округления, названные словами; «без копеек» - до рубля. */
function placesOf(said: string): number[] {
  const out = PLACES
    .filter(([forms]) => new RegExp(`(?:до|округл\\p{L}*)[^.]*?(?<!\\p{L})(?:${forms})`, 'u')
      .test(said))
    .map(([, to]) => to);
  return /без копе/u.test(said) ? [...out, 1] : out;
}

/** Числа реплики, которыми можно менять цену: цифрами и словами, веса не в счёт. */
function amountsOf(said: string): number[] {
  const text = lower(said).replace(WEIGHTS, ' ');
  return [
    ...numbersOf(text), ...spokenNumbers(text),
    ...FRACTIONS.filter(([form]) => form.test(text)).flatMap(([, values]) => values),
  ];
}

/** Названо ли в реплике хоть какое-то число для расчёта или округления. */
export const namesAmount = (reply: string): boolean => {
  const said = lower(turnAttachments(reply).text);
  return amountsOf(said).length > 0 || placesOf(said).length > 0;
};

const LOWERS = /снизь|сниж|сниз|скидк|уменьш|убав|минус|дешевле/u;
const RAISES = /подним|подня|повыс|увелич|наценк|накин|прибав|плюс|дороже/u;
/** Глагол или слово изменения цены, процент, знак действия. */
const PRICE_CHANGE = new RegExp(
  '%|проц|[+×*÷]|-\\s?\\d|подним|подня|повыс|сниз|сниж|увелич|уменьш|накин|прибав|убав|выч|' +
  'отним|наценк|скидк|дороже|дешевле|плюс|минус|умнож|раздели|подели|коэффициент|вдвое|втрое|' +
  'вчетверо|пополам|раза|добав|ндс|постав',
  'u',
);
/** Ответ одним числом: «на 10», «десять». */
const BARE_AMOUNT = /^\s*(?:на\s+)?(?:\d+(?:[.,]\d+)?|\p{L}+)(?:\s*руб\p{L}*)?\s*[.!]?\s*$/u;
/** Число с «%», рублями или множителем: только такое берётся из прошлой реплики. */
const QUALIFIED = new RegExp(
  '(?:\\d+(?:[.,]\\d+)?|(?:\\p{L}+ )?\\p{L}+)\\s*(?:%|проц\\p{L}*|руб\\p{L}*|₽|раза?(?!\\p{L}))|' +
  '(?:умнож\\p{L}*|раздели\\p{L}*|подели\\p{L}*|коэффициент\\p{L}*|×|\\*)\\s*(?:на\\s+)?' +
  '\\d+(?:[.,]\\d+)?|вдвое|втрое|вчетверо|пополам|на (?:треть|четверть|половину)',
  'gu',
);
/** Число округления в прошлой реплике: при «округл», «до», «кратно». */
const ROUNDED = /(?:округл\p{L}*|(?<!\p{L})до|кратно)(?:\s+\p{L}+)?\s+(?:\d+(?:[.,]\d+)?|\p{L}+)/gu;

const qualifiedOf = (said: string): number[] =>
  [...lower(said).matchAll(QUALIFIED)].flatMap(([found]) => amountsOf(found));

const roundedOf = (said: string): number[] => {
  const text = lower(said);
  return [...placesOf(text), ...[...text.matchAll(ROUNDED)].flatMap(([found]) => amountsOf(found))];
};

/** Число действия и равные ему записи: «+70%» и «×1,7» - одно и то же. */
function writtenAs(label: string): number[] {
  const [value = 0] = numbersOf(label);
  if (label.includes('НДС') || label.includes('руб') || label.startsWith('=')) return [value];
  if (label.includes('%')) {
    return [value, 1 + value / PERCENT_BASE, 1 - value / PERCENT_BASE];
  }
  return [value, (value - 1) * PERCENT_BASE, (1 - value) * PERCENT_BASE, 1 / value];
}

/** Действие идёт против слов сотрудника: «снизь» с плюсом, «наценка» с минусом. */
function againstWords(label: string, said: string): boolean {
  const step = parseStep(label.replace('×', '*').replace('÷', '/'));
  if (step === null || label.includes('НДС') || label.startsWith('=')) return false;
  const up = step.factor > 1 || step.add > 0;
  const down = step.factor < 1 || step.add < 0;
  const [lowers, raises] = [LOWERS.test(said), RAISES.test(said)];
  return (up && lowers && !raises) || (down && raises && !lowers);
}

/** Что известно о разговоре для проверки чисел расчёта. */
export interface Talk {
  /** Прошлые реплики сотрудника. */
  earlier: readonly string[];
  /** Бот перед этой репликой спрашивал. */
  asked: boolean;
  /** Действия прошлого хода. */
  done?: DoneActions | undefined;
  /** Расчёт из сохранённого вопроса. */
  saved: readonly FillCall[];
}

/**
 * Числа расчёта, которых сотрудник не называл: модель подставляла процент на «подними цены».
 * Прошлые реплики и сохранённый расчёт годятся, только когда эта реплика сама не просит менять
 * цену, а бот спрашивал; «ещё раз» и «так же» - числа последнего выполненного действия.
 * Возвращает вопрос сотруднику или пусто.
 */
export function unsaidAmount(
  fills: readonly FillCall[], reply: string, talk: Talk,
): string | undefined {
  const said = lower(turnAttachments(reply).text);
  const again = AGAIN.test(said);
  const changes = PRICE_CHANGE.test(said);
  const answers = talk.asked && !again && !changes && !namesAmount(reply);
  const done = again ? talk.done : undefined;
  const doneRounds = [...(done?.rounds ?? [])].map((key) => Number(key.split(':')[0]));
  const amounts = [
    ...amountsOf(said),
    ...[...(done?.steps ?? [])].flatMap((label) => [...numbersOf(label)]),
    ...(answers ? [
      ...talk.earlier.flatMap(qualifiedOf),
      ...talk.saved.flatMap(stepsOf).flatMap((step) => [...numbersOf(step)]),
    ] : []),
  ];
  const places = [
    ...placesOf(said), ...doneRounds,
    ...(answers ? [
      ...talk.earlier.flatMap(roundedOf),
      ...talk.saved.flatMap(({ round }) => (round === undefined ? [] : [round.to])),
    ] : []),
  ];
  // «На 10» в ответ на вопрос: слово о цене прозвучало в прошлой реплике
  const meant = changes || again || answers || (talk.asked && BARE_AMOUNT.test(said) &&
    PRICE_CHANGE.test(lower(talk.earlier.at(-1) ?? '')));
  const named = (values: readonly number[]): boolean =>
    values.some((value) => amounts.some((amount) => Math.abs(amount - value) < SAME));
  for (const fill of fills) {
    for (const text of stepsOf(fill)) {
      const vat = parseVatTarget(text);
      const label = vat === null ? parseStep(text)?.label : `${vat.to}% НДС`;
      if (label === undefined) continue;
      const [value] = numbersOf(label);
      const identity = /^[×÷]/u.test(label) && value === 1;
      // Процент и множитель - только когда реплика говорит о цене: «округли до 10» - не «+10%»
      const relative = /[%×÷]/u.test(label);
      if (!identity &&
        ((relative && !meant) || !named(writtenAs(label)) || againstWords(label, said))) {
        return 'На сколько изменить цены?';
      }
    }
    const to = fill.round?.to;
    // До копеек код считает и без просьбы
    if (to !== undefined && to !== KOPECKS && !named([to]) && !places.includes(to)) {
      return 'До какого числа округлить?';
    }
  }
  return undefined;
}

const AROUND_PRICE =
  new RegExp(
    '(?:(?:по|от|за) (?:\\p{L}+|\\d+)(?: руб\\p{L}*)?(?: и)?|\\d+(?: руб\\p{L}*)? (?:и|или)) ' +
    '(?:дороже|дешевле|выше|ниже)', 'u',
  );
/** «По сто рублей и дороже»: число стоит перед сравнением. */
const statesPriceFirst = (said: string): boolean => {
  const found = AROUND_PRICE.exec(normalize(said))?.[0];
  return found !== undefined && amountsOf(found).length > 0;
};

const COMPARISON =
  /(?<!\p{L})(дешевле|дороже|выше|ниже|от|до)[\s,]+(\p{L}+|\d+(?:[.,]\d+)?)(\s*%)?/gu;
const LARGE_NUMERAL = /^(?:сот|тысяч|полтыс)/u;

/**
 * «Дешевле ста», «от 100», «выше 200»: отбор по цене, которого расчёт всего столбца не делает.
 * «На 10% выше» и «округли до 100» условием не являются.
 */
function hasPriceCondition(said: string, rounds: ReadonlySet<number>): boolean {
  return [...said.matchAll(COMPARISON)].some(([, word = '', next = '', percent]) => {
    const amount = numberOf(next);
    // «Округли до ста», «до сотен»: это разряд округления, а не порог цены
    const place = [amount, ...spokenNumbers(next), ...placesOf(`до ${next}`)];
    if (percent !== undefined || (word === 'до' && place.some((value) => rounds.has(value)))) {
      return false;
    }
    return !Number.isNaN(amount) || next === 'чем' || LARGE_NUMERAL.test(next) ||
      spokenNumbers(next).size > 0;
  });
}

/** Что в файле помогает понять реплику о цене. */
export interface SheetFacts {
  /** Подписи столбцов. */
  titles: readonly string[];
  /** Слова названий позиций и разделов. */
  names: ReadonlySet<string>;
  /** Сколько позиций на листах и всего. */
  counts: readonly number[];
  /** Сотрудник уже согласился с вопросом о просьбе. */
  settled: boolean;
}

/** Признак: просят цены без копеек, а округления в вызове нет. */
export const WHOLE_ROUBLES = 'без копеек';

/** Слова, сужающие расчёт до части строк. */
const LIMITS = new RegExp(
  '^(?:кроме|только|лишь|исключая|исключени\\p{L}{1,2}|без|не|ни|частич\\p{L}+|част[ьи]|' +
  'некотор\\p{L}+|нескольк\\p{L}+|отдельн\\p{L}+|выборочно|остальн\\p{L}+|перв\\p{L}+|' +
  'последн\\p{L}+)$', 'u',
);
/**
 * Незнакомое слово отсюда частью прайса не бывает: о нём не спрашивают. Окончания только у
 * существительных: «клиент» - кто просит, а «клиентские позиции» - часть прайса.
 */
const ASIDE = new RegExp(
  '^(?:(?:клиент|заказчик|покупател|маркетплейс|просьб|указани|январ|феврал|апрел|июн|июл|' +
  'август|сентябр|октябр|ноябр|декабр|недел|месяц|руководител|начальник)' +
  '(?:а|у|е|ом|ем|ы|и|я|ю|ей|ов|ам|ям|ь|й)?|срочно|быстро|быстрее|внимательно|аккуратно|верно|' +
  'правильно|именно|конечно|подтверждаю|подтверждаем|согласен|согласна|согласны|' +
  'сегодня|завтра|сейчас|скорее|уже|прошу|будьте|добры|я|мы|вы|вас|он|она|это|чтобы|' +
  'год[ау]?|во|об|про|прос(?:ит|ят|им|ил|ила|или)|март[ае]?|ма[йяе]|угу|ага|ок|окей|делай|' +
  'делайте|выполняй|точно|нет|лучше)$', 'u',
);
/** Оговорки, которые расчёт цен и так выполняет: прочие ячейки он не трогает. */
const SAME_CELLS = '(?:названи[яеий]|наименовани[яеий]|формул[аы]?|фото|фотографи[ияй]|' +
  'оформлени[ея]|раздел[аы]?|строк[аи]?|вес)';
const PRICE_ASIDE = new RegExp(
  `(?<!\\p{L})(?:${SAME_CELLS} (?:не (?:трога|меня|измен)\\p{L}*|остав\\p{L}* как есть)|` +
  `не (?:трога|меня|измен)\\p{L}* ${SAME_CELLS}|` +
  '(?:(?:меня|ничего|больше|только) )*не (?:спрашивай|переспрашивай|уточняй)(?:те)?)(?!\\p{L})',
  'gu',
);
const NO_KOPECKS = /без копе\p{L}*/gu;
/** Эти признаки согласие не снимает: «да» не говорит, кого исключить и какое число верно. */
const FIRM = /^(?:кроме|исключая|только|лишь)$/u;

/**
 * Признаки того, что цену просят менять не всему столбцу или просят сделать что-то ещё.
 * Незнакомое слово («новинки») - повод для одного вопроса: после согласия оно уже ничего не
 * значит, а прежде «подтверждаю» само было таким словом и водило по кругу (бой 29.12).
 */
function partSigns(
  call: Call, said: string, { titles, names, counts, settled }: SheetFacts,
): string[] {
  const rounded = call.fills.some(({ round }) => round !== undefined);
  // Считаются только названные строки: «остальное не трогай» уже исполнено
  const partial = call.fills.length > 0 && call.fills.every(({ only }) => only !== undefined);
  const own = partial ? withoutOthers(said) : said;
  const plain = own.replace(PRICE_ASIDE, ' ').replace(NO_KOPECKS, ' ');
  const left = new Set(unexplained(call, plain, 0, titles));
  const kopecks = !rounded && NO_KOPECKS.test(said) ? [WHOLE_ROUBLES] : [];
  NO_KOPECKS.lastIndex = 0;
  const words = normalize(plain).replaceAll('%', ' % ').split(' ').filter((word) => word !== '');
  return [...kopecks, ...words.filter((word, at) => {
    if (!left.has(word)) return false;
    if (/\d/u.test(word)) {
      // «Во всех 103 позициях» - сколько их, а не какие
      return !counts.includes(numberOf(word)) && !/^все/u.test(words[at - 1] ?? '');
    }
    if (settled && !FIRM.test(word) && LIMITS.test(word)) return false;
    return LIMITS.test(word) || REMOVE_WORD.test(word) || KEEP_VERB.test(word) ||
      names.has(word) || [...names].some((name) => sameWord(word, name)) ||
      (!settled && !ASIDE.test(word));
  })];
}

/**
 * Что в реплике о расчёте говорит о части строк или о несделанном: такой расчёт без вопроса не
 * выполняется. Пусто - цена меняется, как передано; часть не названа - у всего столбца.
 */
export function unclearFill(call: Call, reply: string, facts: SheetFacts): string[] {
  const said = lower(turnAttachments(reply).text);
  const unsaid = call.fills.flatMap(({ only, steps }) => {
    const named = only === undefined || namesCondition(only, said) ? [] : ['условие only'];
    // Цену «=N» называет сотрудник, а не модель
    const prices = steps.filter((step) => step.trim().startsWith('='))
      .flatMap((step) => [...numbersOf(step)])
      .filter((value) => !numbersOf(said).has(value) && !spokenNumbers(said).has(value))
      .map((value) => `цена ${value}`);
    return [...named, ...prices];
  });
  const rounds = new Set(
    call.fills.flatMap(({ round }) => (round === undefined ? [] : [round.to])));
  if (call.fills.some(({ only, byColumn }) => only === undefined && byColumn === undefined) &&
    (hasPriceCondition(said, rounds) || statesPriceFirst(said))) {
    unsaid.push('условие по цене');
  }
  const rows = new Set([...call.deleteRows, ...call.fills.map(({ only }) => only)]
    .flatMap((request) => request?.rows ?? []));
  const lines = [...rowNumbersOf(said)].filter((row) => !rows.has(row))
    .map((row) => `строка ${row}`);
  return [...new Set([...partSigns(call, said, facts), ...lines, ...unsaid])];
}

/** «Ещё», «потом»: второе действие поверх первого, а не вместо него. */
const STACKED = whole('еще|дополнительно|сверху|потом|затем');
const PREPOSITIONS: ReadonlySet<string> = new Set(['на', 'у', 'по', 'для']);

/**
 * Сказано ли прямо, что расчёт идёт по всему столбцу, когда рядом есть расчёт части строк. Слова
 * отбора part этого не доказывают: «всем зефирам» - о зефире.
 */
export function saysWholeColumn(
  reply: string, only: readonly DeleteRequest[], settled = false,
): boolean {
  const words = normalize(lower(turnAttachments(reply).text).replace(HARMLESS, ' ')).split(' ');
  if (words.some((word) => STACKED.test(word))) return false;
  if (settled) return true;
  if (words.some((word) => /^(?:кроме|исключая)$/u.test(word))) return true;
  const part = wordsOf(only.flatMap(({ items = [], text, weight }) => [...items, text, weight]));
  const after = (at: number): boolean => {
    const next = words.slice(at).find((word) => !PREPOSITIONS.has(word));
    return next !== undefined && part.some((own) => sameWord(next, own));
  };
  return words.some((word, at) => {
    const next = words[at + 1] ?? '';
    if (/^остальн/u.test(word)) return true;
    if (word === 'всем') return !after(at + 1);
    const phrase = (/^все[х]?$/u.test(word) && /^цен/u.test(next)) ||
      (/^(?:весь|всего|всему)$/u.test(word) && /^(?:столб|прайс|ассортимент)/u.test(next));
    return phrase && !after(at + 2);
  });
}

/** Согласие с вопросом бота о просьбе целиком. */
const ASSENT_WORD = whole(
  'да|ага|угу|yes|ок|окей|хорошо|ладно|давай|давайте|верно|правильно|конечно|точно|именно|' +
  'подтверждаю|подтверждаем|подтвердил|подтвердила|согласен|согласна|согласны|разумеется|' +
  'естественно|абсолютно|делай|делайте|выполняй|выполняйте|меняй|меняйте|поднимай|поднимайте|' +
  'все|весь|всем|всему|всех|всей|всю|целиком|полностью',
);
/** Слова, с которыми согласие остаётся согласием. */
const ASSENT_FILLER = whole(
  'ну|так|же|их|это|этот|я|уже|по|в|для|на|у|и|пожалуйста|спасибо|плиз|прайс\\p{L}{0,2}|' +
  'столб\\p{L}{0,4}|колонк\\p{L}|позици\\p{L}{1,3}|строк\\p{L}{0,3}|товар\\p{L}{0,3}|' +
  'файл\\p{L}{0,2}|цен\\p{L}{0,2}',
);
const THUMBS = /^\s*(?:\+|👍|✅|👌)+\s*$/u;
/** «Ну что», «где файл»: просьбу ждут, она в силе. */
const WAITING_FOR = new RegExp(
  '^(?:ну что(?: там)?|что там|где(?: же)? файл|файл где|жду(?: файл)?|повтори(?:те)?|' +
  '(?:давай |попробуй )?еще раз|пришли(?:те)? файл)$', 'u',
);

/** Согласие выполнить просьбу целиком: «подтверждаю», «да, все 103», «весь столбец», «+». */
export function isAssent(text: string): boolean {
  if (THUMBS.test(text)) return true;
  if (text.includes('?') || text.includes('%')) return false;
  const said = normalize(text);
  // «Все 103», «103 позиции»: сколько строк, а не новое число
  const words = said.replace(/(?<=все(?:х|м)? )\d+|\d+(?= (?:позиц|строк|товар))/gu, ' ')
    .split(' ').filter((word) => word !== '');
  // «Хорошо, спасибо», «всё, спасибо» - это «хватит»
  if (words.some((word) => /^(?:спасибо|благодарю)$/u.test(word)) &&
    !words.some((word) => /^(?:да|верно|подтвержда)/u.test(word))) return false;
  return words.some((word) => ASSENT_WORD.test(word)) &&
    words.every((word) => ASSENT_WORD.test(word) || ASSENT_FILLER.test(word));
}

/** «Где файл», «ну что»: просьба в силе, но это не ответ на вопрос о ней. */
export const isNudge = (text: string): boolean => WAITING_FOR.test(normalize(text));

/**
 * «Сейчас пришлю», «завтра», «подожди»: просьба ждёт дальше. Словарь закрытый: любое другое слово
 * («сейчас загрузи в базу», «подожди, не надо») - уже не ожидание.
 */
const LATER_WORD = whole(
  'пришлю|скину|кину|отправлю|приложу|прикреплю|вышлю|найду|поищу|сейчас|щас|секунду|секундочку|' +
  'сек|минуту|минутку|минут|подожди|подождите|погоди|погодите|завтра|позже|потом|вечером|чуть',
);
const LATER_FILLER = whole(
  'да|ок|хорошо|ладно|спасибо|пожалуйста|я|его|ее|вам|тебе|уже|через|пару|тогда|и|ну|файл|файлик|' +
  'прайс|таблицу|пять|пока|а',
);
export function isLater(text: string): boolean {
  const words = normalize(text).split(' ').filter((word) => word !== '');
  return words.some((word) => LATER_WORD.test(word)) &&
    words.every((word) => LATER_WORD.test(word) || LATER_FILLER.test(word) || /^\d+$/u.test(word));
}

/** «Подожди, не надо», «пока не надо, я уточню»: отказ среди других слов. */
const STOPS = new RegExp(
  '(?:^| )(?:не (?:надо|нужно|стоит|делай|делайте|поднимай|поднимайте|повышай|повышайте|' +
  'буду|будем|сейчас|меняем|меняй)|отставить|не пришлю|отменяем|отменяю|стоп|стой|отмена|отмени|' +
  'отмените|отбой|передумал|передумала|забудь|забудьте)(?: |$)', 'u',
);
const NOT_A_STOP = /спрашив|спросит/u;

const REFUSES = /нет|не |неа|забуд|неакт|отмен|отбой|сто[пй]|хватит|передум|как есть/u;
const REFUSED = new RegExp(
  '^(?:(?:нет|не (?:надо|нужно|стоит|меняй|меняйте|трогай|трогайте)|ничего|отмена|отмени|' +
  'отмените|отменить|отбой|стоп|стой|хватит|неа|забудь|забудьте|неактуально|не актуально|' +
  'не делай|не делайте|не поднимай|не поднимайте|передумал|передумала|пока|уже|спасибо|все|цены|' +
  'оставь(?:те)?(?: все)? как есть)(?: |$))+$', 'u',
);

/** Отказ от просьбы: `all` - снять её, `no` - «нет» на вопрос, вместо чего - ещё скажут. */
export function isRefusal(text: string): 'all' | 'no' | undefined {
  const said = normalize(text);
  if (said === 'нет' || said === 'не') return 'no';
  if (REFUSED.test(said) && REFUSES.test(said)) return 'all';
  if (/^нет /u.test(said) && isLater(said.slice('нет '.length))) return 'no';
  // Кого или что не надо, скажут уточнением: до него просьбу не выполняем
  return STOPS.test(said) && !NOT_A_STOP.test(said) && !namesAmount(text) ? 'no' : undefined;
}

const MAX_QUESTION_NAMES = 5;

/** Вопрос о расчёте, который назван не целиком понятно. */
export function partQuestion(signs: readonly string[]): string {
  const words = signs.filter((sign) => !sign.startsWith('условие') && !sign.startsWith('цена '));
  const shown = words.slice(0, MAX_QUESTION_NAMES).map((word) => `«${word}»`).join(', ');
  return 'Изменить цены во всём столбце или только у части позиций' +
    `${shown === '' ? '' : ` (в просьбе есть ${shown})`}? Если у части, назовите позиции или ` +
    'раздел, как в файле.';
}

/** Вопрос перед удалением того, чего сотрудник не называл: названия и полное число строк. */
export function confirmQuestion(
  names: readonly string[], count: number, left: number, keep: boolean, rest: string,
): string {
  const shown = names.slice(0, MAX_QUESTION_NAMES).join('; ');
  const more = count > MAX_QUESTION_NAMES ? '; …' : '';
  return `Удалить ${count} позиций: ${shown}${more}?` +
    (keep ? ` Останется: ${left}.` : '') +
    rest + ' Ответьте «да» или «нет».';
}

/** Что ещё выполнится после ответа: вопрос всегда это называет. */
export function restNote(
  rest: {
    fills?: Array<{ only?: unknown }> | undefined; addRows?: unknown[] | undefined;
    header?: unknown;
  } | undefined,
): string {
  const parts = [
    // Согласие на удаление - согласие и на расчёт: что он по всему столбцу, сказано прямо
    ...(rest?.fills?.length
      ? [rest.fills.some((fill) => fill.only === undefined)
        ? 'расчёт цен по всему столбцу' : 'расчёт цен'] : []),
    ...(rest?.header === undefined ? [] : ['шапка']),
    ...(rest?.addRows?.length ? ['добавление позиций'] : []),
  ];
  return parts.length === 0 ? '' : ` После ответа выполню и остальное: ${parts.join(', ')}.`;
}
