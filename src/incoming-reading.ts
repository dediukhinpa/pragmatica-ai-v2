/**
 * Чтение реплики сотрудника (D19): смысл реплики читает модель, код проверяет каждое поле ответа
 * и только проверенное применяет. Модуль чистый: схема ответа, проверки, пометка для записи слов
 * и запасной путь. Словарных списков товаров тут нет; слова реплики нужны только для сверки
 * цитат и чисел. Любое нарушение отбрасывает поле, а у «новая заявка» и «возврат» превращает
 * реплику в продолжение: заявка, отложенная по ошибке, хуже лишнего уточнения.
 */
import { z } from 'zod';
import type { ReadingDirective } from './reading-directive';
import { parsePlaceRequest } from './ru-places';
import { makerAskObjects } from './kit/domain/request-supply-kind';
import {
  hasCityOnlyTrace,
  hasMadeToOrderTrace,
  hasResaleRefusal,
  mentionsOtherPlaces,
} from './search-mode';
import { overlapCount, subjectOfProduct, type TaskBoard } from './task-switch';

/** Связь реплики с заявкой. */
export const READING_LINKS = [
  'clarify',
  'new',
  'return',
  'action',
  'list_question',
  'other',
  /** Связь с прежней заявкой неясна: агент спрашивает, а не пересобирает. */
  'unclear',
] as const;
export type ReadingLink = (typeof READING_LINKS)[number];
/** Кого ищут. */
export type ReadingMaker = 'maker' | 'any' | 'none';
/** Что делать с режимом. */
export type ReadingSetting = 'on' | 'off' | 'keep';
/** Режимы поиска, которыми модель управляет. */
export const READING_MODES = ['web', 'base', 'cityOnly', 'madeToOrderOnly'] as const;
export type ReadingMode = (typeof READING_MODES)[number];

/** Проверенное чтение реплики. */
export interface IncomingReading {
  link: ReadingLink;
  /** Товар, названный в реплике (цитата), если есть. */
  product: string | null;
  /** Отложенная задача, к которой возвращаются (цитата); пусто - последняя отложенная. */
  returnTo: string | null;
  maker: ReadingMaker;
  modes: Readonly<Record<ReadingMode, ReadingSetting>>;
  /** Нужный город (подпись справочника). */
  city: string | null;
  /** Города, которые сотрудник исключил (подписи справочника). */
  excludedCities: readonly string[];
  /** Бюджет за единицу, ₽. */
  budget: number | null;
  quantity: number | null;
  /**
   * Явная просьба найти файл, прайс или презентацию на диске: это поиск файлов, а не уточнение
   * заявки (R20). Признак ставит модель разбора; ссылка при нём всегда `action`.
   */
  fileAsk?: true;
  /** Подпись текущей заявки на момент чтения (ставит вызывающий код). */
  currentLabel?: string | null;
  /** Какие поля ответа отброшены проверкой (для журнала: только имена полей). */
  rejected: readonly string[];
}

/** Ответ модели: сырой объект, поля проверяет код. */
export const readingAnswerSchema = z.record(z.string(), z.unknown());

/** Что код знает о заявке и доске треда: по этому проверяется ответ. */
export interface ReadingContext {
  text: string;
  board: TaskBoard;
  /** Позиции заявки, которую уточнят (заявка автора): «новое» сверяется и с ними. */
  requestItems?: readonly string[];
  /**
   * Автор без своей заявки в общем чате: текущая задача доски принадлежит другому автору, и
   * пересечение с ней «новое» не отменяет.
   */
  otherAuthorsCurrent?: boolean;
  /** По заявке уже показан список поставщиков (есть сохранённый шорт-лист). */
  listShown?: boolean;
  /** В текущей заявке уже назван город: «другие города не показывай» относится к нему. */
  requestHasCity?: boolean;
}

/** Слова «город нужен» в уточнении существующей заявки: «мне нужно в…», «надо в…». */
const CITY_NEEDED =
  /(?<!\p{L})(?:нужн\p{L}*|нужен|надо|необходим\p{L}*|обязательн\p{L}*)(?!\p{L})/u;

/** Просьба найти или подобрать: признак полной формулировки, а не короткого уточнения. */
const ASKS_TO_FIND =
  /(?<!\p{L})(?:най\p{L}*|ищ\p{L}*|иска\p{L}*|подбер\p{L}*|подбор\p{L}*|поиск\p{L}*|покаж\p{L}*)/u;

const KEEP_ALL: Readonly<Record<ReadingMode, ReadingSetting>> = {
  web: 'keep',
  base: 'keep',
  cityOnly: 'keep',
  madeToOrderOnly: 'keep',
};

/** Нормализация для сверки цитат: регистр, «ё», знаки - пробелы. */
function flat(text: string): string {
  const words = text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return ` ${words} `;
}

/** Слово короче этого значимым не считается: предлоги и частицы цитату не подтверждают. */
const SIGNIFICANT_MIN_CHARS = 3;
/** Общее начало слов, достаточное для одной основы («блокноты» и «блокнотам»). */
const STEM_PREFIX_CHARS = 5;

/** Значимые слова текста: без регистра, «ё» и знаков, без предлогов. */
function significantWords(text: string): string[] {
  return flat(text)
    .split(' ')
    .filter((word) => word.length >= SIGNIFICANT_MIN_CHARS);
}

/** Слова одной основы: общее начало не короче пяти знаков (у коротких - всего слова). */
function sameStem(left: string, right: string): boolean {
  const need = Math.min(STEM_PREFIX_CHARS, left.length, right.length);
  let common = 0;
  while (common < need && left[common] === right[common]) common += 1;
  // Одна буква расхождения в конце («зонты» и «зонтам») той же основы не меняет.
  const shorter = Math.min(left.length, right.length);
  return common >= need || (shorter >= SIGNIFICANT_MIN_CHARS + 1 && common >= shorter - 1);
}

/** Слова, которые товаром не бывают: ход разговора, а не предмет. */
const NOT_A_PRODUCT = /^(?:заяв|задач|поставщ|предыдущ|прошл|послед|ранее|вариант)/u;

/** Следы режимов в реплике: без них поле ответа модели отбрасывается. */
const MODE_TRACE: Readonly<Record<'web' | 'base' | 'madeToOrderOnly', RegExp>> = {
  web: new RegExp(
    String.raw`(?:интернет|инет|интерн|поисковик|(?<!\p{L})сет[иью](?!\p{L})|сайт|гугл|googl|` +
      String.raw`яндекс|онлайн|веб|` +
      String.raw`(?<!\p{L})web(?!\p{L}))`,
    'u',
  ),
  base: /(?:(?<!\p{L})баз|(?<!\p{L})1\s?[сc](?!\p{L}))/u,
  madeToOrderOnly: new RegExp(
    '(?:изгот|пошив|шьет|шить|сшит|под заказ|индивидуал|производ|склад|готов|серийн|' +
      'полк|чертеж|нанес|перепродав|перекуп|посредник|реселлер)',
    'u',
  ),
};
/** Отрицание рядом со словами изготовления: «ничего изготавливать не надо». */
const NEGATION_NEAR = new RegExp(
  String.raw`(?:изгот|пошив|шить|шьет|производ)\p{L}*(?:\s+\p{L}+){0,2}\s+(?:не|нет)(?!\p{L})|` +
    String.raw`(?:(?<!\p{L})не|(?<!\p{L})без|ничего|(?<!\p{L})ни)\s+(?:\p{L}+\s+){0,2}` +
    String.raw`(?:изгот|пошив|шить|производ)`,
  'u',
);

function negatedNear(text: string): boolean {
  return NEGATION_NEAR.test(flat(text));
}

/**
 * Цитата есть в реплике: каждое значимое слово цитаты встречается в реплике той же основой
 * («блокноты» в цитате, «блокнотам» в реплике). Придуманное слово основы в реплике не найдёт.
 */
export function quotedIn(quote: unknown, text: string): string | null {
  if (typeof quote !== 'string') return null;
  const trimmed = quote.trim();
  if (trimmed === '' || trimmed.length > QUOTE_MAX_CHARS) return null;
  const wanted = significantWords(trimmed);
  if (wanted.length === 0) return null;
  const have = significantWords(text);
  return wanted.every((word) => have.some((other) => sameStem(word, other))) ? trimmed : null;
}
/** Самая длинная цитата, знаков: длиннее - это пересказ, а не цитата. */
const QUOTE_MAX_CHARS = 80;

const UNITS: Readonly<Record<string, number>> = {
  один: 1, одна: 1, одну: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7,
  восемь: 8, девять: 9, десять: 10, одиннадцать: 11, двенадцать: 12, тринадцать: 13,
  четырнадцать: 14, пятнадцать: 15, шестнадцать: 16, семнадцать: 17, восемнадцать: 18,
  девятнадцать: 19, двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50, шестьдесят: 60,
  семьдесят: 70, восемьдесят: 80, девяносто: 90, сто: 100, двести: 200, триста: 300,
  четыреста: 400, пятьсот: 500, шестьсот: 600, семьсот: 700, восемьсот: 800, девятьсот: 900,
  полторы: 1.5,
};
/** Множители чисел: «тыс», «млн». */
const THOUSAND_FACTOR = 1_000;
const MILLION = 1_000_000;
const THOUSAND = /^тыс(?:яча|ячи|яч|ячу|ячей|ячам|\.)?$|^тысяч\p{L}*$/u;

/**
 * Числительные во всех падежах: основа слова и значение. Разбор общий (единицы, «-надцать»,
 * десятки, сотни), а не список под фразы: «восемьсот», «восьмисот», «восьмистам» - одно число.
 */
const NUMERAL_FORMS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^одн\p{L}*$|^один$/u, 1],
  [/^дв(?:а|е|ух|ум|умя)$/u, 2],
  [/^тр(?:и|ех|ем|емя)$/u, 3],
  [/^четыр(?:е|ех|ем|ьмя)$/u, 4],
  [/^пят(?:ь|и|ью)$/u, 5],
  [/^шест(?:ь|и|ью)$/u, 6],
  [/^сем(?:ь|и|ью)$/u, 7],
  [/^восем(?:ь|и|ью)$|^восьми$/u, 8],
  [/^девят(?:ь|и|ью)$/u, 9],
  [/^десят(?:ь|и|ью)$|^десять$/u, 10],
  [/^одиннадцат(?:ь|и|ью)$/u, 11],
  [/^двенадцат(?:ь|и|ью)$/u, 12],
  [/^тринадцат(?:ь|и|ью)$/u, 13],
  [/^четырнадцат(?:ь|и|ью)$/u, 14],
  [/^пятнадцат(?:ь|и|ью)$/u, 15],
  [/^шестнадцат(?:ь|и|ью)$/u, 16],
  [/^семнадцат(?:ь|и|ью)$/u, 17],
  [/^восемнадцат(?:ь|и|ью)$/u, 18],
  [/^девятнадцат(?:ь|и|ью)$/u, 19],
  [/^двадцат(?:ь|и|ью)$/u, 20],
  [/^тридцат(?:ь|и|ью)$/u, 30],
  [/^сорок(?:а|у|ом|е)?$/u, 40],
  [/^пятьдесят$|^пятидесят(?:и|ью)?$/u, 50],
  [/^шестьдесят$|^шестидесят(?:и|ью)?$/u, 60],
  [/^семьдесят$|^семидесят(?:и|ью)?$/u, 70],
  [/^восемьдесят$|^восьмидесят(?:и|ью)?$/u, 80],
  [/^девяност(?:о|а|у)$|^девяноста$/u, 90],
  [/^сто$|^ста$/u, 100],
  [/^двест(?:и|а)$|^двухсот$|^двумстам$|^двумястами$/u, 200],
  [/^трист(?:а|ам)$|^трехсот$|^тремстам$|^тремястами$/u, 300],
  [/^четырест(?:а|ам)$|^четырехсот$|^четыремстам$|^четырьмястами$/u, 400],
  [/^пятьсот$|^пятисот$|^пятистам$|^пятьюстами$/u, 500],
  [/^шестьсот$|^шестисот$|^шестистам$|^шестьюстами$/u, 600],
  [/^семьсот$|^семисот$|^семистам$|^семьюстами$/u, 700],
  [/^восемьсот$|^восьмисот$|^восьмистам$|^восемьюстами$/u, 800],
  [/^девятьсот$|^девятисот$|^девятистам$|^девятьюстами$/u, 900],
  [/^полторы$|^полутора$/u, 1.5],
];

/** Значение числительного в любом падеже; не числительное - `undefined`. */
function numeralValue(word: string): number | undefined {
  const exact = UNITS[word];
  if (exact !== undefined) return exact;
  return NUMERAL_FORMS.find(([form]) => form.test(word))?.[1];
}

/** Числа реплики после приведения: «1,5 тысяч», «800р», «1 200», «восемьсот», «две тысячи». */
export function numbersIn(text: string): Set<number> {
  const found = new Set<number>();
  const norm = text.normalize('NFKC').toLowerCase().replaceAll('ё', 'е');
  const digits = new RegExp(
    String.raw`(\d{1,3}(?:[ \u00a0]\d{3})+|\d+)(?:[.,](\d+))?` +
      String.raw`(?:\s*(тыс\p{L}*\.?|млн\p{L}*)|(к|k)(?![\p{L}\d]))?`,
    'gu',
  );
  for (const match of norm.matchAll(digits)) {
    const whole = (match[1] ?? '').replace(/[ \u00a0]/gu, '');
    const value = Number(match[2] === undefined ? whole : `${whole}.${match[2]}`);
    const long = match[3];
    let factor = 1;
    if (long !== undefined) factor = long.startsWith('млн') ? MILLION : THOUSAND_FACTOR;
    else if (match[4] !== undefined) factor = THOUSAND_FACTOR;
    if (Number.isFinite(value)) found.add(Math.round(value * factor * 100) / 100);
  }
  // Числа прописью: подряд идущие числительные собираются в одно число; разбор один.
  const words = norm.split(/[^\p{L}]+/u).filter((word) => word !== '');
  let total = 0;
  let current = 0;
  let open = false;
  const flush = (): void => {
    if (open) found.add(total + current);
    total = 0;
    current = 0;
    open = false;
  };
  for (const word of words) {
    const unit = numeralValue(word);
    if (unit !== undefined) {
      current += unit;
      open = true;
    } else if (THOUSAND.test(word)) {
      // «Тысяча штук», «две тысячи»: без числа перед словом - ровно одна тысяча.
      total += (current === 0 ? 1 : current) * THOUSAND_FACTOR;
      current = 0;
      open = true;
    } else flush();
  }
  flush();
  return found;
}

/** Город из цитаты по справочнику ru-places (сокращения и падежи - тем же распознавателем). */
function cityLabel(quote: unknown, text: string): string | null {
  const labelOf = (value: string): string | null => {
    const parsed = parsePlaceRequest(value);
    return parsed.kind === 'target' && parsed.target.cities.length > 0
      ? parsed.target.label
      : null;
  };
  const quoted = quotedIn(quote, text);
  if (quoted !== null) return labelOf(quoted);
  // Падеж у короткого названия мог не совпасть с репликой («Уфе» при «из Уфы», «Уфа» при
  // «в Уфе»): значение модели сверяется по справочнику - в реплике должен стоять тот же город.
  if (typeof quote !== 'string' || quote.trim() === '' || quote.length > QUOTE_MAX_CHARS) {
    return null;
  }
  const wanted = labelOf(quote);
  if (wanted === null) return null;
  const words = significantWords(text);
  for (const size of [2, 1]) {
    for (let at = 0; at + size <= words.length; at += 1) {
      if (labelOf(words.slice(at, at + size).join(' ')) === wanted) return wanted;
    }
  }
  return null;
}

function settingOf(value: unknown): ReadingSetting {
  return value === 'on' || value === 'off' ? value : 'keep';
}

/** Ссылка на уже показанный список: «из них», «у этих», «кто из», «первый». */
const LIST_REFERENCE = new RegExp(
  String.raw`(?<!\p{L})(?:из них|из этих|из показанных|из списка|у них|у этих|кто из|` +
    String.raw`которы[йхе] из|они|они все|перв\p{L}+|втор\p{L}+|трет\p{L}+)(?!\p{L})`,
  'iu',
);
/** Явная просьба искать: вопрос с ней - уже не вопрос о списке. */
const SEARCH_CUE =
  /(?<!\p{L})(?:ищи\p{L}*|найд\p{L}+|подбер\p{L}+|поищ\p{L}+|покажи|загугл\p{L}+)/iu;

/** Вопрос о показанном списке без просьбы искать заново («а кто из них в Екатеринбурге?»). */
export function asksAboutShownList(text: string): boolean {
  const asks = /^\s*(?:а\s+)?(?:кто|какой|какие|сколько|есть ли)/iu.test(text);
  const question = text.includes('?') || asks;
  return question && LIST_REFERENCE.test(text) && !SEARCH_CUE.test(text);
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/**
 * Проверить ответ модели. `null` - ответ негоден целиком (нет связи с заявкой): идёт запасной
 * путь. Иначе поля проверены, негодные отброшены и названы в `rejected`.
 */
export function validateReading(raw: unknown, context: ReadingContext): IncomingReading | null {
  // Список показан, а в вопросе ссылка на показанных («из них», «у второго»): это вопрос о
  // списке, и город, режимы и подбор он не меняет, что бы ни ответила модель. Просьба в форме
  // вопроса без такой ссылки («а можно только из Томска?») остаётся уточнением.
  const asked = context.listShown === true && asksAboutShownList(context.text);
  const first = validateOnce(asked ? { ...asRecord(raw), link: 'list_question' } : raw, context);
  if (first === null) return first;
  if (first.link === 'clarify' && isBareNumber(context.text)) {
    // Одно число - ответ на вопрос бота: идёт прежним путём (.81), а не новым подбором.
    return { ...first, link: 'action', rejected: [...first.rejected, 'clarify'] };
  }
  if (first.link === 'clarify' && !hasContent(first) && isPaging(context.text)) {
    // Листание списка («покажи ещё 10») - не уточнение и не новый подбор.
    return { ...first, link: 'action', rejected: [...first.rejected, 'clarify'] };
  }
  if (first.link !== 'action') return first;
  // Просьба о файле условий поиска не несёт: слова о предмете в ней - тема файла.
  if (first.fileAsk === true) return first;
  // Действие, в котором названо условие поиска, не пропадает: это уточнение.
  const condition = conditionIn(context.text);
  if (condition === null) return first;
  const asClarify = { ...asRecord(raw), link: 'clarify', city: condition.city };
  const lowered = validateOnce(asClarify, context);
  return lowered === null ? first : { ...lowered, rejected: [...lowered.rejected, 'action'] };
}

/** Чтение несёт хотя бы одно условие поиска. */
function hasContent(reading: IncomingReading): boolean {
  return (
    reading.product !== null ||
    reading.maker !== 'none' ||
    reading.city !== null ||
    reading.excludedCities.length > 0 ||
    reading.budget !== null ||
    reading.quantity !== null ||
    READING_MODES.some((key) => reading.modes[key] !== 'keep')
  );
}

/** Просьба листать показанный список: «покажи ещё», «следующие», «дальше». */
const PAGING = new RegExp(
  String.raw`(?:(?<!\p{L})(?:покажи|показать|выведи|давай)\s+` +
    String.raw`(?:ещ[её]|следующ\p{L}*|дальше|остальн\p{L}*)|` +
    String.raw`^\s*(?:ещ[её]|дальше|следующ\p{L}*)(?!\p{L}))`,
  'iu',
);

function isPaging(text: string): boolean {
  return PAGING.test(text);
}

/** Реплика - одно число («800», «500 шт»): ответ на вопрос бота, путь прежний (.81). */
function isBareNumber(text: string): boolean {
  return /^\s*\d[\d\s.,]*\s*(?:р|руб\p{L}*|₽|шт\p{L}*)?\.?\s*$/iu.test(text);
}

/** Условие поиска в реплике: город, источник или бюджет; нет (или голое имя города) - `null`. */
function conditionIn(text: string): { city: string | null } | null {
  const words = significantWords(text);
  let city: string | null = null;
  for (const size of [2, 1]) {
    for (let at = 0; city === null && at + size <= words.length; at += 1) {
      const parsed = parsePlaceRequest(words.slice(at, at + size).join(' '));
      if (parsed.kind === 'target' && parsed.target.cities.length > 0) city = parsed.target.label;
    }
  }
  // Голое имя города в ответ на вопрос бота идёт прежним путём (.81).
  if (city !== null && words.length <= 1) return null;
  const flatText = flat(text);
  const source = MODE_TRACE.web.test(flatText) || MODE_TRACE.base.test(flatText);
  const budget = numbersIn(text).size > 0 && BUDGET_WORDS.test(flatText);
  return city !== null || source || budget ? { city } : null;
}

/** Слова цены рядом с числом: «до 800», «не дороже», «бюджет». */
const BUDGET_WORDS = /(?:(?<!\p{L})до(?!\p{L})|руб|бюджет|дешев|дорож|цен)/u;

function validateOnce(raw: unknown, context: ReadingContext): IncomingReading | null {
  const answer = asRecord(raw);
  const link = READING_LINKS.find((item) => item === answer['link']);
  if (link === undefined) return null;
  const { text, board } = context;
  const rejected: string[] = [];
  const reject = (field: string): void => {
    rejected.push(field);
  };

  let product = quotedIn(answer['product'], text);
  // «Заявка», «поставщик» и подобные - не товар: реплика о ходе разговора, а не о предмете.
  if (product !== null && significantWords(product).every((w) => NOT_A_PRODUCT.test(w))) {
    product = null;
  }
  if (answer['product'] != null && product === null) reject('product');
  let returnTo = quotedIn(answer['returnTo'], text);
  if (answer['returnTo'] != null && returnTo === null) reject('returnTo');

  // Любая оговорка снижает «новую заявку» до уточнения: ложная смена хуже лишнего вопроса.
  let finalLink: ReadingLink = link;
  if (link === 'new') {
    // F19: решает связь модели. Общее слово с текущей заявкой («металлические» в обеих) не
    // делает предмет тем же: «new» понижается только когда предмет в реплике не назван.
    if (product === null) {
      reject('new');
      finalLink = 'clarify';
    }
  }
  if (link === 'return' && answer['returnTo'] != null && returnTo === null) {
    // Названное не подтверждено репликой. Другого товара в реплике нет («прошлая заявка»):
    // возвращаем последнюю отложенную, как прежний код; иначе к чужой заявке не возвращаем.
    if (product !== null || board.parked.length === 0) {
      reject('return');
      finalLink = 'clarify';
    }
  } else if (link === 'return') {
    const named =
      returnTo === null
        ? board.parked[0]
        : board.parked.find(
            (task) =>
              overlapCount(subjectOfProduct(returnTo as string).stems, task.subject.stems) > 0,
          );
    if (named === undefined) {
      reject('return');
      finalLink = 'clarify';
      returnTo = null;
    }
  }
  if (link === 'clarify' && product !== null && board.current === null) finalLink = 'new';

  const talks = finalLink === 'clarify' || finalLink === 'new' || finalLink === 'return';
  const numbers = numbersIn(text);
  const excluded = (Array.isArray(answer['excludedCities']) ? answer['excludedCities'] : [])
    .map((quote) => cityLabel(quote, text))
    .filter((label): label is string => label !== null);
  let city = talks ? cityLabel(answer['city'], text) : null;
  if (answer['city'] != null && city === null) reject('city');
  if (city !== null && excluded.includes(city)) {
    reject('city');
    city = null;
  }

  const quantityRaw = answer['quantity'];
  let quantity: number | null = null;
  if (typeof quantityRaw === 'number') {
    if (numbers.has(quantityRaw) && quantityRaw > 0) quantity = quantityRaw;
    else reject('quantity');
  }
  const budgetRaw = answer['budget'];
  let budget: number | null = null;
  if (typeof budgetRaw === 'number') {
    const basis = answer['budgetBasis'];
    if (!numbers.has(budgetRaw) || budgetRaw <= 0) reject('budget');
    else if (basis === 'total') {
      // «На всё»: за единицу - только при названном тираже и целой цене; иначе прежняя трактовка.
      const each = quantity === null ? 0 : Math.round(budgetRaw / quantity);
      if (each > 0) budget = each;
      else reject('budget');
    } else budget = budgetRaw;
  }

  const modesIn = asRecord(answer['modes']);
  const modes = { ...KEEP_ALL } as Record<ReadingMode, ReadingSetting>;
  if (talks) {
    for (const key of READING_MODES) modes[key] = settingOf(modesIn[key]);
  }
  // R16: города в самой реплике нет, но он уже назван в текущей заявке («другие города не
  // показывай») - отказ от других мест относится к нему; нет города нигде - поле отбрасывается.
  if (modes.cityOnly === 'on' && city === null && context.requestHasCity !== true) {
    reject('cityOnly');
    modes.cityOnly = 'keep';
  }
  // «Только этот город» включается следом отказа или исключительности в реплике (те же слова
  // отказа и противопоставления, что у правил поиска) либо уточнением существующей заявки со
  // словом «нужен»; новая просьба с названным городом - только порядок, а не отказ от других.
  if (modes.cityOnly === 'on') {
    const hasRequest = board.current !== null || (context.requestItems ?? []).length > 0;
    // Уточнение заявки: «нужен X» или речь о «других» местах (форма отказа любая) - след есть.
    const refined =
      finalLink === 'clarify' &&
      hasRequest &&
      (CITY_NEEDED.test(flat(text)) || mentionsOtherPlaces(text));
    const trace = hasCityOnlyTrace(text) || excluded.length > 0 || refined;
    if (!trace) {
      reject('cityOnly');
      modes.cityOnly = 'keep';
    }
  }
  // Режим меняется только при следах в реплике (как цитата): об интернете, базе или
  // изготовлении в ней нет ни слова - поле отбрасывается; отрицание при словах изготовления
  // не может включать «только под заказ».
  for (const key of ['web', 'base', 'madeToOrderOnly'] as const) {
    if (modes[key] === 'keep') continue;
    const traced = MODE_TRACE[key].test(flat(text));
    // «Найти производителей» - вид поставщика, а не отказ от готового: отсев только со следом.
    const madeOn = key === 'madeToOrderOnly' && modes[key] === 'on';
    // «Перепродавцы не интересуют»: отрицание у перепродавцов, а не у изготовления.
    const denied =
      madeOn &&
      (!hasMadeToOrderTrace(text) || (negatedNear(text) && !hasResaleRefusal(text)));
    if (!traced || denied) {
      reject(key);
      modes[key] = 'keep';
    }
  }
  // D26: полная новая формулировка той же просьбы (назван товар текущей заявки и есть просьба
  // найти) снимает режим источника, если источник в реплике не назван. Короткое уточнение без
  // товара режим сохраняет; отказ от городов и готового здесь не трогается.
  const sameRequestLink = finalLink === 'clarify' || finalLink === 'new';
  if (sameRequestLink && product !== null && ASKS_TO_FIND.test(flat(text))) {
    const here = [
      ...(context.otherAuthorsCurrent === true ? [] : (board.current?.subject.stems ?? [])),
      ...(context.requestItems ?? []).flatMap((name) => subjectOfProduct(name).stems),
    ];
    if (overlapCount(subjectOfProduct(product).stems, here) > 0) {
      for (const key of ['web', 'base'] as const) {
        if (modes[key] === 'keep' && !MODE_TRACE[key].test(flat(text))) modes[key] = 'off';
      }
    }
  }
  if (!talks) product = null;

  const makerRaw = answer['maker'];
  let maker: ReadingMaker = makerRaw === 'maker' || makerRaw === 'any' ? makerRaw : 'none';
  // R2: слова исполнителя и глагол изготовления («какая типография напечатает…») - след в самой
  // реплике: вид «изготовитель» ставится, даже когда модель ответила none. «any» не трогается.
  if (talks && maker === 'none' && makerAskObjects(text).length > 0) maker = 'maker';
  if (!talks) maker = 'none';
  if (maker === 'maker' && product === null && board.current === null) {
    reject('maker');
    maker = 'none';
  }
  // R20: просьба о файле на диске не меняет заявку и не начинает новую; ссылки возврата,
  // вопроса о списке и «неясно» остаются как есть.
  const fileAsk =
    answer['files'] === true && (link === 'clarify' || link === 'new' || link === 'action');
  if (fileAsk && finalLink !== 'action') {
    reject(finalLink);
    finalLink = 'action';
    product = null;
  }
  return {
    link: finalLink,
    product,
    returnTo,
    maker,
    modes,
    city,
    excludedCities: excluded,
    budget,
    quantity,
    ...(fileAsk ? { fileAsk: true as const } : {}),
    rejected,
  };
}

/** Пометка проверенных режимов, города, исключённых городов и бюджета. */
export function directiveOfReading(reading: IncomingReading): ReadingDirective {
  const directive: ReadingDirective = {};
  const pick = (mode: ReadingSetting): 'set' | 'release' | undefined =>
    mode === 'on' ? 'set' : mode === 'off' ? 'release' : undefined;
  directive.web = pick(reading.modes.web);
  directive.base = pick(reading.modes.base);
  directive.cityOnly = pick(reading.modes.cityOnly);
  directive.madeToOrderOnly = pick(reading.modes.madeToOrderOnly);
  if (reading.city !== null) directive.place = reading.city;
  if (reading.budget !== null) directive.budget = reading.budget;
  if (reading.excludedCities.length > 0) directive.excluded = reading.excludedCities;
  const subject = reading.product ?? reading.currentLabel ?? null;
  if (reading.maker === 'maker' && subject !== null) directive.makerFor = subject;
  return directive;
}
