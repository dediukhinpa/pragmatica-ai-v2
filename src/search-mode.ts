/**
 * Режим поиска из слов сотрудника (.82, R5/R6/R16): «ищи через интернет», «другие регионы не
 * нужны», «а мне нужно в Екатеринбурге». Решает код по грамматике реплики, а не модель: модель
 * на бою переспрашивала и откладывала заявку «Новой задачей». Слов товаров, городов и сайтов
 * здесь нет: город берётся из справочника мест, интернет и база - из общих слов источника.
 *
 * Два режима, оба снимаются обратной просьбой:
 * - `cityOnly`: отказ от других регионов; снимает «покажи другие города», «по всей России»;
 * - `webOnly`: искать только в интернете; снимает просьба искать в базе или в базе и интернете.
 * Просто названный город («найди ... в Екатеринбурге») режим города НЕ включает.
 */
import type { ReadingDirective } from './reading-directive';
import { parsePlaceRequest } from './ru-places';

/** Что делает реплика с режимом: включает, снимает или не трогает (`undefined`). */
export type ModeChange = 'set' | 'release' | undefined;

/** Режимы поиска, названные в реплике. */
export interface SearchMode {
  cityOnly?: ModeChange;
  /** Город рядом со словом «только/именно» (запасной, если справочник по «в» не нашёл). */
  exclusiveCity?: string | undefined;
  webOnly?: ModeChange;
  /** Отказ от готового («а не продаёт готовые», «не со склада») или обратная просьба. */
  madeToOrderOnly?: ModeChange;
  /** Сотрудник просит искать в нашей базе («в базе», «в 1С»): подбор по текущей заявке из базы. */
  base?: 'set' | undefined;
  /** В реплике названа «1С»: её у нас нет, об этом говорится одной фразой. */
  oneC?: true | undefined;
}

/** Нормализация: регистр, «ё», знаки препинания - пробелы. */
function normalized(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** «Другие регионы»: «из других регионов», «иные города», «остальные области». */
const OTHER_PLACES =
  new RegExp(
    String.raw`(?<!\p{L})(?:друг\p{L}*|ины\p{L}*|проч\p{L}*|остальн\p{L}*` +
    String.raw`|чуж\p{L}*)\s+(?:регион\p{L}*|город\p{L}*|област\p{L}*|мест\p{L}*` +
    String.raw`|точк\p{L}*)`,
    'u',
  );
/** Отказ рядом: «не нужны», «не надо», «не предлагай», «не показывай», «не интересно». */
const REFUSAL =
  new RegExp(
    String.raw`(?<!\p{L})(?:не\s+(?:нужн\p{L}*|над\p{L}*|интересн\p{L}*|подход\p{L}*` +
    String.raw`|хочу|хотим|предлагай\p{L}*|показывай\p{L}*|давай\p{L}*|ищи\p{L}*` +
    String.raw`|смотри\p{L}*|добавляй\p{L}*|включай\p{L}*|годятся)|без|кроме` +
    String.raw`|исключ\p{L}*|убер\p{L}*|убра\p{L}*)(?!\p{L})`,
    'u',
  );
/** Противопоставление: «а мне нужно», «мне нужны именно», «только». */
const CONTRAST = new RegExp(
  String.raw`(?<!\p{L})(?:а|но)\s+(?:мне|нам|нужн\p{L}*|надо)|(?<!\p{L})(?:именно` +
  String.raw`|только|исключительно|строго|лишь)(?!\p{L})`,
  'u',
);
/** Просьба показать остальное: «покажи другие города», «расширь поиск», «и в других». */
const WIDEN =
  new RegExp(
    String.raw`(?<!\p{L})(?:покаж\p{L}*|дай\p{L}*|добав\p{L}*|включ\p{L}*` +
    String.raw`|расшир\p{L}*|смотри\p{L}*|ищи\p{L}*|поищ\p{L}*|пришли\p{L}*` +
    String.raw`|выведи\p{L}*|нужн\p{L}*)(?!\p{L})`,
    'u',
  );
/** Снятие города без «других»: «по всей России», «в любом городе», «не только в X». */
const ANYWHERE =
  new RegExp(
    String.raw`(?<!\p{L})(?:по\s+всей\s+(?:россии|стране)|(?:в|из` +
    String.raw`|по)\s+любом\s+(?:город\p{L}*|регион\p{L}*|област\p{L}*)` +
    String.raw`|из\s+любого\s+(?:города|региона)|везде|не\s+только\s+(?:в|из` +
    String.raw`|по))(?!\p{L})`,
    'u',
  );
/** Слово исключительности перед городом: «только в Казани», «именно из Омска». */
const EXCLUSIVE_CITY =
  new RegExp(
    String.raw`(?<!\p{L})(?:только|именно|исключительно|строго|лишь)\s+(?:(?:в|во|из` +
    String.raw`|по|для|около)\s+)?([\p{L}-]+(?:\s+[\p{L}-]+){0,2})`,
    'iu',
  );
/** Сколько слов города допустимо за словом исключительности. */
const CITY_WORDS_MAX = 3;

/** Слова интернета как источника. */
const WEB_WORD = /^(?:интернет\p{L}*|инете|сет[иь]|онлайн|веб|web)$/u;
/** Имена поисковиков: источником считаются только после предлога и со словом поиска. */
const WEB_BRAND = /^(?:яндекс\p{L}*|гугл\p{L}*|google)$/u;
/** Предлог перед поисковиком: «в гугле», «через яндекс». */
const BRAND_PREPOSITIONS = new Set(['в', 'во', 'через', 'по', 'на', 'из', 'используя']);
/** Слова поиска: «ищи», «найди», «проверь», «погугли». */
const SEARCH_VERB =
  new RegExp(
    String.raw`^(?:ищи|ищите|ищем|ищу|поищи|поищите|искать|поискать|найди|найдите` +
    String.raw`|найти|смотри|смотрите|проверь|проверьте|гугли|погугли)$`,
    'u',
  );
/** Слова просьбы: с ними упоминание интернета - команда, а не рассказ. */
const REQUEST_CUE =
  new RegExp(
    String.raw`^(?:ищи|ищите|поищи|поищите|искать|поискать|найди|найдите|найти|смотри` +
    String.raw`|смотрите|посмотри|посмотрите|глянь|глядь|загляни|загляните|погляди|поглядите` +
    String.raw`|проверь|проверьте|давай|давайте|пробуй|попробуй|попробуйте` +
    String.raw`|можешь|можете|можно|сможешь|сможете|только|исключительно|лишь|через` +
    String.raw`|нужно|надо|нужен|нужны|нужна|хочу|хотим|прошу|пожалуйста|ищем|ищу|тогда)$`,
    'u',
  );
/** Вопрос о причине или способе: «зачем ты ищешь в интернете?» - не команда. */
const QUESTION_WORD = new RegExp(
  String.raw`^(?:зачем|почему|отчего|разве|неужели|как|что|где|когда|куда|откуда` +
  String.raw`|сколько)$`,
  'u',
);
/** Отрицание: «не ищи», «интернета не надо», «без интернета», «хватит». */
const NEGATION_WORD = new RegExp(
  String.raw`^(?:не|ни|нет|нету|пусто|пуст|ничего|нечего|без|нельзя|хватит|прекрати` +
    String.raw`|перестань|отмени|кроме)$`,
  'u',
);
/** Короткая реплика из названия источника («в интернете», «только интернет»): команда. */
const SHORT_COMMAND_WORDS = 3;
/** После «интернет» идёт вид магазина, а не источник: «интернет-магазины». */
const WEB_SHOP_TAIL = /^(?:магазин\p{L}*|торговл\p{L}*|продаж\p{L}*|площадк\p{L}*)$/u;
/** Связка «и интернет тоже»: интернет - добавка, а не единственный источник. */
const ALSO_WORD = /(?<!\p{L})(?:тоже|также|плюс|вместе|помимо|кроме)(?!\p{L})/u;
/** База как источник: «из базы», «по нашей базе», «в битриксе». */
const BASE_SOURCE =
  new RegExp(
    String.raw`(?<!\p{L})(?:из|по|в|только|через)\s+(?:нашей\s+|нашу\s+` +
    String.raw`|общей\s+)?(?:баз[аыуеой](?!\p{L})|битрикс\p{L}*|bitrix\p{L}*|crm|црм)`,
    'u',
  );
/** «Не в базе, а в интернете»: отрицание относится к базе, интернет назван источником. */
const NOT_BASE_BUT_WEB = new RegExp(
  String.raw`(?<!\p{L})а\s+(?:в|из|через|по|на)\s+(?:интернет\p{L}*|инете|сет[иь]` +
  String.raw`|онлайн|веб|web)`,
  'u',
);

/** «1С» латиницей или кириллицей, в том числе «1 с». */
const ONE_C = /(?<![\p{L}\p{N}])1\s?[сc](?![\p{L}\p{N}])/iu;

/** Интернет назван источником поиска (не «интернет-магазин»; поисковик - со словом поиска). */
function webNamed(words: readonly string[]): boolean {
  const hasSearchVerb = words.some((word) => SEARCH_VERB.test(word));
  return words.some((word, index) => {
    if (WEB_WORD.test(word)) return !WEB_SHOP_TAIL.test(words[index + 1] ?? '');
    return (
      WEB_BRAND.test(word) &&
      hasSearchVerb &&
      BRAND_PREPOSITIONS.has(words[index - 1] ?? '')
    );
  });
}

/** Город, названный за словом исключительности; нет - `undefined`. */
function exclusiveCityIn(text: string): string | undefined {
  const match = EXCLUSIVE_CITY.exec(text.replaceAll('ё', 'е'));
  const words = (match?.[1] ?? '').split(/\s+/u).slice(0, CITY_WORDS_MAX);
  for (let count = words.length; count >= 1; count -= 1) {
    const parsed = parsePlaceRequest(words.slice(0, count).join(' '));
    if (parsed.kind === 'target' && parsed.target.cities.length > 0) return parsed.target.label;
  }
  return undefined;
}

/** Режим города: включить, снять или не трогать. `cityNamed` - в реплике назван город. */
function cityMode(
  text: string,
  norm: string,
  cityNamed: boolean,
): Pick<SearchMode, 'cityOnly' | 'exclusiveCity'> {
  const exclusiveCity = exclusiveCityIn(text);
  const named = cityNamed || exclusiveCity !== undefined;
  const withCity = exclusiveCity === undefined ? {} : { exclusiveCity };
  if (OTHER_PLACES.test(norm)) {
    // «Другие регионы не нужны» и «из других, а мне нужно в X» - отказ; «покажи другие» - снятие.
    if (REFUSAL.test(norm)) return { cityOnly: 'set', ...withCity };
    if (CONTRAST.test(norm) && named) return { cityOnly: 'set', ...withCity };
    if (WIDEN.test(norm) || /(?<!\p{L})(?:и|тоже|также)(?!\p{L})/u.test(norm)) {
      return { cityOnly: 'release' };
    }
    if (CONTRAST.test(norm)) return { cityOnly: 'set', ...withCity };
    return {};
  }
  if (ANYWHERE.test(norm)) return { cityOnly: 'release' };
  if (exclusiveCity !== undefined && !/(?<!\p{L})не\s+только/u.test(norm)) {
    return { cityOnly: 'set', ...withCity };
  }
  return {};
}

/** Граница части фразы: знак, тире с пробелами, «а», «но», «зато», «иначе». */
const CLAUSE_BREAK =
  /[,;:.!?—–()]|\s-\s|(?<!\p{L})(?:а|но|зато|поэтому|иначе)(?!\p{L})/u;
/** База названа словом («база», «в базе», «в битриксе», «в 1С»), в том числе без предлога. */
const BASE_WORD =
  /(?<!\p{L})(?:баз[аыуеой]|битрикс\p{L}*|bitrix\p{L}*|crm|црм)(?!\p{L})/u;
/** Вежливая просьба в будущем времени: «посмотришь», «поищешь», «проверишь», «найдёшь». */
const POLITE_FUTURE = /^(?:по|про|на|вы|при)\p{L}{3,}(?:ишь|ешь|ете|ите)$/u;

/** Слова-ответы в начале части: «нет», «нету». */
const ANSWER_PARTICLE = /^(?:нет|нету)$/u;

/** Что сказано об источниках в одной части фразы. */
interface ClauseSources {
  web: boolean;
  base: boolean;
  negated: boolean;
  cue: boolean;
}

/** Части фразы с источниками: отрицание относится к источнику своей части. */
function clausesOf(text: string): ClauseSources[] {
  return text
    .split(CLAUSE_BREAK)
    .map((part) => normalized(part))
    .filter((part) => part !== '')
    .map((part) => {
      const words = part.split(' ');
      const cue = words.some((word) => REQUEST_CUE.test(word) || POLITE_FUTURE.test(word));
      // «Нет ищи в интернете» (без запятой): первое «нет» - ответ на прежний вопрос, а не
      // отрицание источника, если в той же части есть просьба.
      const rest = cue && ANSWER_PARTICLE.test(words[0] ?? '') ? words.slice(1) : words;
      return {
        web: webNamed(words),
        base: BASE_WORD.test(part) || BASE_SOURCE.test(part) || ONE_C.test(part),
        negated: rest.some((word) => NEGATION_WORD.test(word)),
        cue,
      };
    });
}

/**
 * Режим интернета: только он, снять или не трогать. Отрицание относится к источнику своей части
 * фразы: «не нашёл в базе - ищи в интернете» и «не база нужна, а интернет» выбирают интернет,
 * «не ищи в интернете» - снимает.
 */
function webMode(norm: string, text: string): ModeChange {
  const words = norm.split(' ');
  const clauses = clausesOf(text);
  const webClauses = clauses.filter((clause) => clause.web);
  const baseAsked = clauses.some((clause) => clause.base && !clause.negated);
  if (webClauses.length === 0) return baseAsked ? 'release' : undefined;
  // Вопрос о причине («зачем ты ищешь в интернете?») режим не меняет.
  const questionWord = QUESTION_WORD.test(words[0] ?? '') || QUESTION_WORD.test(words[1] ?? '');
  if (questionWord && words.length > 2) return undefined;
  if (webClauses.some((clause) => clause.negated)) return 'release';
  // Интернет без отрицания: «и из базы» или «тоже» делают его добавкой, а не единственным.
  if (baseAsked || ALSO_WORD.test(norm)) return 'release';
  const cue = clauses.some((clause) => clause.cue);
  // Вопрос без слова просьбы («ты ищешь в интернете?») - не команда.
  if (text.includes('?') && !cue) return undefined;
  return cue || words.length <= SHORT_COMMAND_WORDS ? 'set' : undefined;
}

/**
 * Слова готового складского товара: «готовые» (именно полные формы: «готов ждать» и «готовы
 * платить» - про человека, «готовность» - срок), «со склада», «в наличии», «серийные».
 */
const READY_WORD = new RegExp(
  String.raw`^(?:готов(?:ый|ая|ое|ые|ую|ых|ым|ыми|ому|ой)|склад|склада|складе|складу|складом` +
    String.raw`|склад(?:ской|ская|ское|ские|ских|ским)|наличи(?:е|и|я|ю|ем)` +
    String.raw`|серийн(?:ый|ая|ое|ые|ых|ым))$`,
  'u',
);
/** Отказ: только явные «не», «без», «ни», «кроме»; «нет готовых» - рассказ о наличии, не отказ. */
const REFUSAL_WORD = /^(?:не|без|ни|кроме|никаких)$/u;
/** Любое отрицание: два в одной части фразы («без наличия не предлагай») - обратный смысл. */
const ANY_NEGATION_WORD = /^(?:не|без|ни|кроме|никаких|нет|нету|нельзя|нечего|ничего)$/u;
/** Рассказ о результате («не нашёл готовых», «не вижу»): это не отказ от готового. */
const RESULT_WORD =
  /^(?:нашл\p{L}*|нашел|нашла|нашли|вижу|видно|показал\p{L}*|было|получил\p{L}*)$/u;
/** Готовое названо как допустимое: «готовые тоже подойдут», «покажи и готовые». */
const READY_ALLOWED_WORD = /^(?:тоже|также|подойд\p{L}*|покаж\p{L}*|можно|допустим\p{L}*)$/u;
/** Не «только»: «не только готовые» - готовое допускается. */
const NOT_ONLY = /(?<!\p{L})не\s+(?:только|обязательно)(?!\p{L})|необязательно/u;

/** Отказ от готового товара в своей части фразы; разрешение готового снимает отказ. */
function madeToOrderMode(norm: string, text: string): ModeChange {
  if (NOT_ONLY.test(norm)) return 'release';
  let result: ModeChange;
  for (const part of text.split(CLAUSE_BREAK)) {
    const words = normalized(part).split(' ').filter((word) => word !== '');
    if (!words.some((word) => READY_WORD.test(word))) continue;
    const negations = words.filter((word) => ANY_NEGATION_WORD.test(word)).length;
    // Сомнительное (два отрицания) поле не ставит: оно вырезает поставщиков.
    const refused = words.some((word) => REFUSAL_WORD.test(word)) && negations === 1;
    if (refused && !words.some((word) => RESULT_WORD.test(word))) return 'set';
    if (!refused && words.some((word) => READY_ALLOWED_WORD.test(word))) result = 'release';
  }
  return result;
}

/** Изготовление названо прямо: «под заказ», «на заказ», «индивидуальный пошив/изготовление». */
const ONLY_MADE = new RegExp(
  String.raw`(?<!\p{L})(?:(?:под|на)\s+заказ|индивидуальн\p{L}*\s+` +
    String.raw`(?:пошив|изготовлен|производств|заказ))(?!\p{L})`,
  'u',
);

/** Перепродавец: «перепродавцы», «перекупщики», «посредники», «реселлеры». */
const RESALE_WORD = /^(?:перепродав|перекуп|посредник|реселлер)\p{L}*$/u;
/** Отрицание в реплике. */
const RESALE_NEGATION = /^(?:не|нет|без|никаких|кроме)$/u;
/** Сколько слов между отрицанием и перепродавцом ещё считается одной мыслью. */
const RESALE_GAP_WORDS = 2;

/**
 * Отказ от перепродавцов: отрицание рядом со словом перепродавца («перепродавцы не
 * интересуют», «посредники не нужны», «не перекупщики», «без посредников»). «Не только
 * перекупщики» - не отказ. Это отказ от готового товара у посредников, то есть нужен изготовитель.
 */
export function hasResaleRefusal(text: string): boolean {
  const norm = normalized(text);
  if (NOT_ONLY.test(norm)) return false;
  const words = norm.split(' ').filter((word) => word !== '');
  return words.some((word, at) => {
    if (!RESALE_WORD.test(word)) return false;
    const near = words.slice(Math.max(0, at - 1 - RESALE_GAP_WORDS), at + RESALE_GAP_WORDS + 2);
    return near.some((other) => RESALE_NEGATION.test(other));
  });
}

/**
 * След отказа от готового в реплике: отказ рядом со словом «готовое» (правила `madeToOrderMode`),
 * прямое «под заказ», «индивидуальный пошив» или отказ от перепродавцов. Просьба найти
 * производителя следом не считается: это вид поставщика (порядок, а не отсев).
 */
export function hasMadeToOrderTrace(text: string): boolean {
  const norm = normalized(text);
  return (
    madeToOrderMode(norm, text) === 'set' || ONLY_MADE.test(norm) || hasResaleRefusal(text)
  );
}

/** Просьба искать в базе или в «1С»: база названа в части без отрицания, не вопрос «зачем». */
function baseRequested(norm: string, text: string): boolean {
  if (!clausesOf(text).some((clause) => clause.base && !clause.negated)) return false;
  const words = norm.split(' ');
  const questionWord = QUESTION_WORD.test(words[0] ?? '') || QUESTION_WORD.test(words[1] ?? '');
  return !(questionWord && words.length > 2);
}

/**
 * Режимы поиска из реплики. `cityNamed` - справочник нашёл в реплике город (решает вызывающий:
 * так модуль не зависит от разбора критериев). Пустой результат - режимы не названы.
 */
export function searchModeOf(
  text: string,
  cityNamed: boolean,
  directive?: ReadingDirective,
): SearchMode {
  const norm = normalized(text);
  if (norm === '') return {};
  // D19: реплику прочитала модель, ответ проверен кодом: слова правил здесь не решают.
  if (directive?.inert === true) return {};
  if (directive !== undefined && directive.fallback !== true) {
    return modeFromDirective(directive, text);
  }
  const rules = modeByRules(text, norm, cityNamed);
  return directive?.fallback === true ? cautiousMode(rules, text) : rules;
}

/**
 * Запасной путь (модель не ответила): меняется не больше одного режима, и только в реплике без
 * вопроса; несколько режимов сразу или вопрос - неоднозначно, всё остаётся как было.
 */
function cautiousMode(rules: SearchMode, text: string): SearchMode {
  const changed = [rules.cityOnly, rules.webOnly, rules.madeToOrderOnly, rules.base].filter(
    (value) => value !== undefined,
  ).length;
  if (changed <= 1 && !text.includes('?')) return rules;
  return ONE_C.test(text) ? { oneC: true } : {};
}

/** Режимы по словарным правилам, без чтения моделью. */
export function rulesModeOf(text: string, cityNamed: boolean): SearchMode {
  return modeByRules(text, normalized(text), cityNamed);
}

/**
 * След отказа от других мест или исключительности в реплике: противопоставление («а мне
 * нужно», «только», «именно»), отказ рядом со словами «другие регионы» или слово
 * исключительности перед городом. Просто названный город следом не считается.
 */
export function hasCityOnlyTrace(text: string): boolean {
  const norm = normalized(text);
  return (
    CONTRAST.test(norm) ||
    (OTHER_PLACES.test(norm) && REFUSAL.test(norm)) ||
    exclusiveCityIn(text) !== undefined
  );
}

/**
 * В реплике речь о «других» местах («другие города», «остальные области»): при уточнении
 * заявки с названным городом ответ модели «только этот город» так подтверждён, а форма отказа
 * («не интересуют», «не показывай», «не нужны») может быть любой - список форм не растёт.
 */
export function mentionsOtherPlaces(text: string): boolean {
  return OTHER_PLACES.test(normalized(text));
}

/** Есть отказ («не надо», «без», «кроме»): названный рядом город может быть исключённым. */
export function hasRefusal(text: string): boolean {
  return REFUSAL.test(normalized(text));
}

function modeByRules(text: string, norm: string, cityNamed: boolean): SearchMode {
  const city = cityMode(text, norm, cityNamed);
  const web = webMode(norm, text);
  const made = madeToOrderMode(norm, text);
  // Только база: интернет в той же фразе без отрицания («в базе и в интернете») - не «только база».
  const base =
    baseRequested(norm, text) && !clausesOf(text).some((clause) => clause.web && !clause.negated);
  return {
    ...city,
    ...(web === undefined ? {} : { webOnly: web }),
    ...(made === undefined ? {} : { madeToOrderOnly: made }),
    ...(base ? { base: 'set' as const } : {}),
    ...(ONE_C.test(text) ? { oneC: true as const } : {}),
  };
}

/** Подпись города справочника из пометки; не распознан - `undefined`. */
export function placeLabelOf(place: string | undefined): string | undefined {
  if (place === undefined) return undefined;
  const parsed = parsePlaceRequest(place);
  return parsed.kind === 'target' && parsed.target.cities.length > 0
    ? parsed.target.label
    : undefined;
}

/** Режимы из проверенной пометки реплики. */
function modeFromDirective(directive: ReadingDirective, text: string): SearchMode {
  const exclusiveCity = placeLabelOf(directive.place);
  return {
    ...(directive.cityOnly === undefined ? {} : { cityOnly: directive.cityOnly }),
    ...(exclusiveCity === undefined ? {} : { exclusiveCity }),
    ...(directive.web === undefined ? {} : { webOnly: directive.web }),
    ...(directive.madeToOrderOnly === undefined
      ? {}
      : { madeToOrderOnly: directive.madeToOrderOnly }),
    ...(directive.base === 'set' ? { base: 'set' as const } : {}),
    ...(ONE_C.test(text) ? { oneC: true as const } : {}),
  };
}
