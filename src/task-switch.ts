/**
 * Смена задачи в диалоге (fix/urgent-215). Человек часто бросает старый разговор и пишет про
 * другое: «шорт-лист вязаных» после ваз, «чайные пары» после книги по шаблону. Бот должен не
 * тащить прежний предмет, а отложить его и завести новую задачу. Правило общее для всех ботов:
 * ни товаров, ни имён в нём нет, только грамматика (слова-предметы реплики сравниваются с
 * предметом текущей задачи) и служебные слова просьб. Платных вызовов нет.
 *
 * Модуль - чистые функции: классификация реплики, операции над «доской задач» треда (текущая и
 * отложенные), строка-объявление о смене. Хранение - `task-switch-state.ts`. Боты подключаются
 * так: хук входящих зовёт `noteIncoming`, блок состояния хода берёт `taskBlockText`, а свои
 * ресурсы (заявка, рабочая книга, шаблон) привязывает к текущей задаче через `attachRef`.
 *
 * Классы реплики: `continue` - продолжение текущей задачи (в том числе «ещё», «собери ещё раз»,
 * «не подходят 1, 2»: всегда к ПОСЛЕДНЕЙ задаче), `answer` - ответ на вопрос бота, `new` -
 * новая задача (другой предмет), `resume` - возврат к отложенной («вернись к вазам»).
 * `service` - служебная просьба про настройки (сводка, уведомления, напоминания): это не задача
 * по предмету, доска не меняется и новая задача не заводится (бой order/1952: «планы каждый
 * день» осели отложенной задачей). Неуверенно - `continue`: ложная смена хуже, чем лишний вопрос.
 */

import { isServiceRequestText } from './agents/order-calc/digest-switch';
import type { IncomingReading } from './incoming-reading';
import { parsePlaceRequest } from './ru-places';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Сколько живёт доска задач без новых реплик: дольше задачи считаются забытыми. */
export const TASK_BOARD_TTL_MS = 24 * HOUR_MS;
/** Сколько отложенных задач хранится (старейшая вытесняется). */
export const PARKED_TASKS_MAX = 5;
/** Сколько слов предмета показывается в подписи задачи. */
export const SUBJECT_LABEL_WORDS_MAX = 5;
/** Сколько основ предмета хранится у задачи (против разрастания при долгом диалоге). */
export const SUBJECT_STEMS_MAX = 12;
/** Короче слово не предмет («и», «с», «по»). */
const MIN_WORD_LENGTH = 3;
/** Длинное слово теряет два последних знака основы, короткое - один. */
const LONG_WORD = 6;
/** Короткая реплика-ответ: не больше стольких слов. */
const SHORT_ANSWER_WORDS_MAX = 4;
/** Латинское слово (бренд, имя собственное) - предмет, даже если «существительного» нет. */
const LATIN_WORD = /^[a-z][a-z-]{2,}$/u;

/** Предмет задачи: подпись для людей и основы слов для сравнения. */
export interface TaskSubject {
  label: string;
  stems: string[];
}

/** Задача диалога: предмет, ссылки на ресурсы бота (заявка, книга, шаблон) и время. */
export interface TaskRecord {
  id: string;
  subject: TaskSubject;
  /** Ресурсы бота по ключам (`requestId`, `bookId`...): только идентификаторы. */
  refs: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

/** Доска задач треда: текущая и отложенные (свежая первой). */
export interface TaskBoard {
  current: TaskRecord | null;
  parked: TaskRecord[];
}

/** Пустая доска. */
export function emptyBoard(): TaskBoard {
  return { current: null, parked: [] };
}

/** Класс реплики. */
export type MessageKind = 'continue' | 'new' | 'answer' | 'resume' | 'service';

/** Результат классификации. */
export interface Classification {
  kind: MessageKind;
  /** Предмет реплики; `null` - в реплике предмета нет. */
  subject: TaskSubject | null;
  /** Для `resume`: id отложенной задачи. */
  resumeId?: string;
  /** Код причины (для журнала и тестов), без текста реплики. */
  reason: string;
}

/** Вход классификатора. */
export interface ClassifyInput {
  text: string;
  board: TaskBoard;
  /** Последнее сообщение бота было вопросом: короткая реплика - ответ на него. */
  awaitingAnswer?: boolean;
  /** Служебные слова бота (его объекты: «книга», «шаблон»), не являющиеся предметом. */
  ignoreWords?: RegExp;
  /** Проверенное чтение реплики моделью (D19); нет - словарные правила (запасной путь). */
  reading?: IncomingReading;
}

/** Нормализация: регистр, «ё», знаки препинания - пробелы. */
function wordsOf(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/**
 * Слова просьб и обиходные слова: не предмет. Целыми словами: «шт» не съедает «шторы». Объекты
 * роя (шорт-лист, заявка, база, поставщик) тоже здесь: они говорят о действии, а не о товаре.
 */
const SERVICE_WORDS = new RegExp(
  '^(?:' +
    [
      'нужн\\p{L}*', 'надо', 'найд\\p{L}*', 'найти', 'подбер\\p{L}*', 'подобр\\p{L}*', 'ищем',
      'ищу', 'поищ\\p{L}*', 'пожалуйста', 'штук\\p{L}*', 'тираж\\p{L}*', 'хочу', 'хотим',
      'нам', 'мне', 'для', 'еще', 'опять', 'снова', 'тоже', 'есть', 'покаж\\p{L}*', 'дай\\p{L}*',
      'собер\\p{L}*', 'собра\\p{L}*', 'сдела\\p{L}*', 'сформир\\p{L}*', 'выгруз\\p{L}*', 'вышли',
      'пришли', 'отправ\\p{L}*', 'давай\\p{L}*', 'теперь', 'тогда', 'или', 'про', 'без', 'над',
      'под', 'при', 'это', 'эти', 'этот', 'эта', 'все', 'как', 'что', 'где', 'там', 'тут', 'так',
      'вот', 'уже', 'его', 'они', 'она', 'оно', 'спасибо', 'благодарю', 'хорошо', 'отлично',
      'понятно', 'ладно', 'привет', 'здравствуй\\p{L}*', 'добрый', 'день', 'вечер', 'утро',
      'шорт', 'лист\\p{L}*', 'битрикс\\p{L}*', 'баз[аыуеой]', 'базы', 'списо\\p{L}*',
      'списк\\p{L}*', 'поставщик\\p{L}*', 'производител\\p{L}*', 'заявк\\p{L}*', 'заказ\\p{L}*',
      'карточк\\p{L}*', 'письм\\p{L}*', 'вариант\\p{L}*', 'позици\\p{L}*', 'товар\\p{L}*',
      'подход\\p{L}*', 'подойд\\p{L}*', 'годятся', 'устраива\\p{L}*', 'нрав\\p{L}*', 'убер\\p{L}*',
      'убра\\p{L}*', 'исключ\\p{L}*', 'замен\\p{L}*', 'друг\\p{L}*', 'остальн\\p{L}*',
      'следующ\\p{L}*', 'дальше', 'больше', 'меньше', 'повтор\\p{L}*', 'заново', 'раз',
      'ранее', 'прежн\\p{L}*', 'предыдущ\\p{L}*', 'прошл\\p{L}*', 'назад', 'верн\\p{L}*',
      'продолж\\p{L}*', 'возвра\\p{L}*', 'обратно', 'нов\\p{L}*', 'задач\\p{L}*', 'отдельн\\p{L}*',
      'сколько', 'стои\\p{L}*', 'цен\\p{L}*', 'срок\\p{L}*', 'почему', 'зачем', 'можно',
      'можете', 'сможете', 'будет', 'будут', 'когда', 'какой', 'какие', 'какая',
      'переключ\\p{L}*', 'бросай\\p{L}*', 'забуд\\p{L}*', 'отлож\\p{L}*', 'работ\\p{L}*',
      // .82 (R5, R6): слова о способе и месте поиска («ищи через интернет», «другие регионы не
      // нужны», «нет, до 800») говорят, КАК искать, а не ЧТО: предмета в них нет. Только точные
      // формы слов: маска вроде «наш*» съела бы товар («нашивки»), «город*» - «городки».
      'ищи', 'ищите', 'искать', 'поиск', 'поиска', 'поиске', 'поиском', 'интернет', 'интернета',
      'интернете', 'интернету', 'интернетом', 'инете', 'сеть', 'онлайн', 'веб', 'сайт', 'сайта',
      'сайте', 'сайты', 'сайтов', 'сайтах', 'только', 'именно', 'исключительно', 'через', 'регион',
      'региона', 'регионе', 'регионы', 'регионов', 'регионах', 'город', 'города', 'городе',
      'городов', 'городах', 'область', 'области', 'областей', 'нет', 'да', 'ага', 'угу', 'нужен',
      'мне', 'акцент', 'акцентом', 'акцента', 'смотри', 'смотрите', 'смотреть', 'проверь',
      'проверьте', 'учитывай', 'учитывайте', 'учитывать', 'предлагаешь', 'предлагаете',
      'предлагай', 'предлагайте', 'предлагать', 'предлагаю', 'предложи', 'предложите', 'гугл',
      'гугле', 'гугла', 'яндекс', 'яндексе', 'яндекса', 'google', 'web', 'наш', 'наша', 'наше',
      'наши', 'нашей', 'нашу', 'нашего', 'нашим', 'нашем', 'место', 'места', 'мест', 'месте',
      'россии', 'россия', 'россию', 'любой', 'любом', 'любого', 'любая', 'любые', 'любых',
      'любое', 'лишь', 'строго',
      // R29, R30: слова о ВИДЕ поставщика («кто делает по индивидуальному дизайну, а не продаёт
      // готовые») и об источнике («в нашей базе, в 1С») - не предмет заявки.
      'кто', 'делает', 'делают', 'продает', 'продают', 'готовые', 'готовых', 'готовый',
      'готовое', 'склад', 'склада', 'складе', 'со', 'нам', 'наличии', 'серийные', 'серийных',
      'серийный',
      'индивидуальный', 'индивидуальному', 'индивидуальные', 'индивидуальным', 'индивидуальной',
      'дизайн', 'дизайну', 'дизайна', 'дизайном', 'например', 'начнем', 'начни', 'начать',
      // .82 (R29): реплика только о ВИДЕ поставщика («изготовители под заказ, готовые не
      // предлагай»): слова вида, места, источника и просьбы - предмета в ней нет. Основы слов
      // вида: изготовитель/изготавливает, производит, выпускает, дилер, посредник, опт.
      'изготов\\p{L}*', 'изготавл\\p{L}*', 'изготовл\\p{L}*', 'производ\\p{L}*',
      'выпуска\\p{L}*', 'дилер\\p{L}*', 'дистрибьютор\\p{L}*',
      'посредник\\p{L}*', 'перепродав\\p{L}*', 'опт', 'оптом', 'оптов\\p{L}*', 'напрямую',
      'тех', 'те', 'тем', 'кого', 'кому', 'которые', 'которых', 'готов\\p{L}*', 'наличие',
      'наличия', 'наличием', 'складск\\p{L}*', 'серийн\\p{L}*', 'мелкосерийн\\p{L}*',
      'штучн\\p{L}*', 'единичн\\p{L}*', 'индивидуальн\\p{L}*', 'эксклюзивн\\p{L}*',
      'продава\\p{L}*', 'торгуют', 'торгует',
      // Ревью 2 (R16, R29): реплика о способе поиска и виде поставщика остаётся продолжением
      // текущей заявки: «посмотри по сайтам», «по нашему эскизу», «кто произведёт под нас».
      'посмотр\\p{L}*', 'сайтам', 'сайтами', 'нашему', 'эскиз\\p{L}*', 'произвед\\p{L}*',
      'того', 'нас', 'перекуп\\p{L}*', 'реселлер\\p{L}*', 'интересу\\p{L}*',
    ].join('|') +
    ')$',
  'u',
);

/**
 * Слова-объекты действия над предметом: «шорт-лист вязаных из базы», «заявка на вазы». Такая
 * реплика - просьба что-то сделать с предметом, а не уточнение предмета прежней задачи.
 */
const ACTION_OBJECT_WORDS = new RegExp(
  '^(?:шорт|лист\\p{L}*|битрикс\\p{L}*|баз[аыуеой]|поставщик\\p{L}*|производител\\p{L}*|' +
    'заявк\\p{L}*|заказ\\p{L}*|найд\\p{L}*|найти|подбер\\p{L}*|подобр\\p{L}*|ищем|ищу|' +
    'собер\\p{L}*|нужн\\p{L}*|надо|хочу|хотим)$',
  'u',
);
/** Из них «слабые»: просьба без объекта - не повод считать реплику сменой темы. */
const WEAK_FORM_WORDS =
  /^(?:найд\p{L}*|найти|(?:подбер|подобр|собер|нужн)\p{L}*|ищем|ищу|надо|хочу|хотим)$/u;

/** Начало вопроса. */
const QUESTION_START = /^(?:почему|зачем|как\p{L}*|что|где|когда|сколько|можно|можете|ли)$/u;

/** Явная смена: «новая задача», «другая задача», «переключись», «забудь», «брось». */
const STRONG_NEW_MARKER = new RegExp(
  String.raw`(?<!\p{L})(?:(?:нов|друг)\p{L}* (?:задач|заявк)\p{L}*|переключ\p{L}*|забудь|брось` +
    String.raw`|бросай)(?!\p{L})`,
  'u',
);
/** Слабый признак смены: сам по себе ничего не решает, лишь усиливает наличие нового предмета. */
const WEAK_NEW_MARKER =
  /(?<!\p{L})(?:теперь|отдельно|отдельн\p{L}*|другое|другой|другую|вместо)(?!\p{L})/u;
/** Слова возврата: «вернись», «вернёмся», «продолжи», «обратно». */
const RETURN_WORD =
  /(?<!\p{L})(?:вернис\p{L}*|вернем\p{L}*|вернут\p{L}*|возвращ\p{L}*|обратно)(?!\p{L})/u;
const CONTINUE_WORD = /(?<!\p{L})продолж\p{L}*(?!\p{L})/u;
/** Указание на отложенную без названия предмета: «к прежней», «к предыдущей», «к отложенной». */
const PARKED_HINT =
  /(?<!\p{L})(?:прежн\p{L}*|предыдущ\p{L}*|прошл\p{L}*|отложен\p{L}*|старой|первой)(?!\p{L})/u;

/** Основа слова: без окончания. */
export function stemOf(word: string): string {
  if (word.length < MIN_WORD_LENGTH + 1) return word;
  return word.slice(0, word.length - (word.length >= LONG_WORD ? 2 : 1));
}

/** Две основы - одно слово: общее начало почти полной длины («ваз» и «ваза», «чайн» и «чайны»). */
function stemsMatch(a: string, b: string): boolean {
  const shortest = Math.min(a.length, b.length);
  let common = 0;
  while (common < shortest && a[common] === b[common]) common += 1;
  return common >= Math.max(MIN_WORD_LENGTH, shortest - 1);
}

/** Сколько основ первой группы есть во второй. */
export function overlapCount(a: readonly string[], b: readonly string[]): number {
  return a.filter((stem) => b.some((other) => stemsMatch(stem, other))).length;
}

/** Слова, после которых называют место («в Казани», «только Омск», «нужен Екатеринбург»). */
const PLACE_PREPOSITIONS = new Set([
  'в', 'во', 'из', 'по', 'для', 'около', 'под', 'именно', 'только', 'лишь', 'исключительно',
  'нужен', 'нужно', 'нужна', 'нужны',
]);
/** Сколько слов подряд бывает в названии города («нижний новгород»). */
const PLACE_WORDS_MAX = 3;

/**
 * Индексы слов-городов: слова после предлога, которые справочник мест признаёт городом. Город
 * называет место поиска, а не предмет задачи (R5: «мне нужно в Екатеринбурге» - уточнение).
 */
function cityWordIndexes(words: readonly string[]): Set<number> {
  const found = new Set<number>();
  for (let at = 0; at < words.length; at += 1) {
    if (!PLACE_PREPOSITIONS.has(words[at] ?? '')) continue;
    for (let count = Math.min(PLACE_WORDS_MAX, words.length - at - 1); count >= 1; count -= 1) {
      const parsed = parsePlaceRequest(words.slice(at + 1, at + 1 + count).join(' '));
      if (parsed.kind === 'target' && parsed.target.cities.length > 0) {
        for (let index = at + 1; index <= at + count; index += 1) found.add(index);
        break;
      }
    }
  }
  return found;
}

/** Предмет реплики: слова без цифр, служебных слов и слов бота; пустой предмет - `null`. */
export function subjectOf(text: string, ignoreWords?: RegExp): TaskSubject | null {
  const seen = new Set<string>();
  const words: string[] = [];
  const all = wordsOf(text);
  const cityWords = cityWordIndexes(all);
  for (const [index, word] of all.entries()) {
    if (cityWords.has(index)) continue;
    if (word.length < MIN_WORD_LENGTH || /\d/u.test(word)) continue;
    if (SERVICE_WORDS.test(word) || ignoreWords?.test(word) === true) continue;
    const stem = stemOf(word);
    if (seen.has(stem)) continue;
    seen.add(stem);
    words.push(word);
  }
  if (words.length === 0) return null;
  return {
    label: words.slice(0, SUBJECT_LABEL_WORDS_MAX).join(' '),
    stems: words.map(stemOf).slice(0, SUBJECT_STEMS_MAX),
  };
}

/** Предмет по цитате товара: те же основы слов, что у доски задач. */
export function subjectOfProduct(product: string): TaskSubject {
  const subject = subjectOf(product);
  if (subject !== null) return subject;
  const words = product
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
  return { label: product, stems: words.map(stemOf) };
}

/** В предмете есть предмет-существительное: латинское имя или слово не на прилагательное. */
function hasNounLike(subject: TaskSubject): boolean {
  const adjective = /(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ых|их|ым|им|ую|юю|ом|ем)$/u;
  return subject.label
    .split(' ')
    .some((word) => LATIN_WORD.test(word) || !adjective.test(word));
}

/** Лучшая отложенная задача под предмет: наибольшее пересечение основ (не менее одной). */
function bestParked(board: TaskBoard, subject: TaskSubject): TaskRecord | null {
  let best: TaskRecord | null = null;
  let bestScore = 0;
  for (const task of board.parked) {
    const score = overlapCount(subject.stems, task.subject.stems);
    if (score > bestScore) {
      best = task;
      bestScore = score;
    }
  }
  return best;
}

/** Результат без смены: продолжение (или ответ). */
function stay(kind: 'continue' | 'answer', subject: TaskSubject | null, reason: string) {
  return { kind, subject, reason } satisfies Classification;
}

/**
 * Решение по проверенному чтению реплики (D19). Новая задача - только при товаре из реплики;
 * возврат - к названной отложенной, без названия - к последней; всё прочее - продолжение.
 */
function classifyByReading(
  reading: IncomingReading,
  input: ClassifyInput,
  answerOrContinue: 'answer' | 'continue',
): Classification {
  const { board } = input;
  if (reading.link === 'new' && reading.product !== null) {
    const subject = subjectOfProduct(reading.product);
    const reason = board.current === null ? 'first_task' : 'model_new';
    return { kind: 'new', subject, reason };
  }
  if (reading.link === 'return') {
    const named =
      reading.returnTo === null
        ? board.parked[0]
        : bestParked(board, subjectOfProduct(reading.returnTo));
    if (named !== undefined && named !== null) {
      return { kind: 'resume', subject: null, resumeId: named.id, reason: 'model_resume' };
    }
  }
  if (reading.link === 'list_question') return stay('continue', null, 'list_question');
  return stay(answerOrContinue, null, `model_${reading.link}`);
}

/**
 * Классификация реплики по правилам. Порядок: возврат к отложенной; явная смена; нет текущей
 * задачи - начало; нет предмета - продолжение (или ответ); предмет пересекается с текущим -
 * продолжение; иначе смена, если есть основания (существительное, объект действия, маркер,
 * несколько слов); сомнение - продолжение.
 */
export function classifyMessage(input: ClassifyInput): Classification {
  const { text, board } = input;
  const normalized = wordsOf(text).join(' ');
  const subject = subjectOf(text, input.ignoreWords);
  const current = board.current;
  const answerOrContinue = input.awaitingAnswer === true ? 'answer' : 'continue';

  // Служебная просьба (настройка рассылки) - не предмет и не смена задачи.
  if (isServiceRequestText(text)) return { kind: 'service', subject: null, reason: 'service' };

  const returning = RETURN_WORD.test(normalized);
  const resuming = returning || CONTINUE_WORD.test(normalized);
  if (input.reading === undefined && resuming && board.parked.length > 0) {
    const named = subject === null ? null : bestParked(board, subject);
    const currentStems = current?.subject.stems ?? [];
    const overlapsCurrent = subject !== null && overlapCount(subject.stems, currentStems) > 0;
    if (named !== null && !overlapsCurrent) {
      return { kind: 'resume', subject, resumeId: named.id, reason: 'resume_named' };
    }
    const hinted = returning && subject === null && PARKED_HINT.test(normalized);
    const latest = board.parked[0];
    if (hinted && latest !== undefined) {
      return { kind: 'resume', subject: null, resumeId: latest.id, reason: 'resume_latest' };
    }
  }

  if (STRONG_NEW_MARKER.test(normalized) && current !== null) {
    return { kind: 'new', subject, reason: 'explicit_new' };
  }
  if (input.reading !== undefined) return classifyByReading(input.reading, input, answerOrContinue);
  if (subject === null) return stay(answerOrContinue, null, 'no_subject');
  if (current === null) return { kind: 'new', subject, reason: 'first_task' };
  if (current.subject.stems.length === 0) return stay('continue', subject, 'adopt_subject');
  if (overlapCount(subject.stems, current.subject.stems) > 0) {
    return stay('continue', subject, 'same_subject');
  }

  const words = wordsOf(text);
  const objectWords = words.filter((word) => ACTION_OBJECT_WORDS.test(word));
  const strongForm = objectWords.some((word) => !WEAK_FORM_WORDS.test(word));
  const marker = WEAK_NEW_MARKER.test(normalized);
  const nounLike = hasNounLike(subject);
  // Вопрос («а сколько стоит?», «какие сроки?») - не просьба о другом предмете.
  const asking = /\?\s*$/u.test(text.trim()) || QUESTION_START.test(words[0] ?? '');
  if (asking && !strongForm) return stay(answerOrContinue, subject, 'question');
  if (input.awaitingAnswer === true && words.length <= SHORT_ANSWER_WORDS_MAX && !strongForm) {
    return stay('answer', subject, 'short_answer');
  }
  // Только прилагательные («нужны белые») - уточнение, а не другой предмет, пока нет объекта
  // действия («шорт-лист вязаных из базы») или явного маркера.
  if (!nounLike && !strongForm && !marker) return stay('continue', subject, 'attribute_only');
  const grounds = strongForm || marker || objectWords.length > 0 || subject.stems.length > 1;
  if (nounLike && grounds) return { kind: 'new', subject, reason: 'other_subject' };
  // D19: запасной путь без модели; сомнение - продолжение текущей заявки. Короткое слово-
  // существительное без маркера, объекта действия и второго слова новой задачей не считается:
  // задача, отложенная по ошибке, хуже лишнего уточнения.
  if (nounLike && words.length <= SHORT_ANSWER_WORDS_MAX) {
    // «Вернись к подсвечникам», когда их нет на доске, - явная просьба о другом предмете.
    if (returning) return { kind: 'new', subject, reason: 'other_noun' };
    return stay('continue', subject, 'uncertain_noun');
  }
  if (!nounLike) return { kind: 'new', subject, reason: 'other_subject_action' };
  return stay('continue', subject, 'uncertain');
}

/** Что изменилось на доске после реплики. */
export type TaskChange =
  | { kind: 'none' }
  | { kind: 'started'; to: TaskRecord }
  | { kind: 'switched'; to: TaskRecord; from: TaskRecord }
  | { kind: 'resumed'; to: TaskRecord; from: TaskRecord | null };

/** Свежая задача. */
function freshTask(id: string, subject: TaskSubject | null, now: Date): TaskRecord {
  const stamp = now.toISOString();
  return {
    id,
    subject: subject ?? { label: '', stems: [] },
    refs: {},
    createdAt: stamp,
    updatedAt: stamp,
  };
}

/** Отложить задачу: свежая первой, лишние старейшие вытесняются. */
function park(parked: readonly TaskRecord[], task: TaskRecord): TaskRecord[] {
  return [task, ...parked.filter((item) => item.id !== task.id)].slice(0, PARKED_TASKS_MAX);
}

/** Предмет текущей задачи, дополненный словами реплики («вазы» + «белые»). */
function mergedSubject(base: TaskSubject, extra: TaskSubject): TaskSubject {
  const fresh = extra.stems.filter((stem) => !base.stems.some((item) => stemsMatch(stem, item)));
  return {
    label: base.label,
    stems: [...base.stems, ...fresh].slice(0, SUBJECT_STEMS_MAX),
  };
}

/**
 * Применить решение к доске. `newId` - идентификатор для новой задачи (его даёт вызывающий:
 * чистая функция случайность не берёт). Доска не мутируется.
 */
export function applyClassification(
  board: TaskBoard,
  decision: Classification,
  now: Date,
  newId: string,
): { board: TaskBoard; change: TaskChange } {
  const { current } = board;
  if (decision.kind === 'service') return { board, change: { kind: 'none' } };
  if (decision.kind === 'resume') {
    const target = board.parked.find((task) => task.id === decision.resumeId);
    if (target === undefined) return { board, change: { kind: 'none' } };
    const rest = board.parked.filter((task) => task.id !== target.id);
    const resumed = { ...target, updatedAt: now.toISOString() };
    const parked = current === null || isBlank(current) ? rest : park(rest, current);
    return {
      board: { current: resumed, parked },
      change: { kind: 'resumed', to: resumed, from: current },
    };
  }
  if (decision.kind === 'new') {
    const task = freshTask(newId, decision.subject, now);
    if (current === null || isBlank(current)) {
      return started(board, task);
    }
    return {
      board: { current: task, parked: park(board.parked, current) },
      change: { kind: 'switched', to: task, from: current },
    };
  }
  if (current === null) {
    const task = freshTask(newId, decision.subject, now);
    return started(board, task);
  }
  const subject =
    decision.subject === null
      ? current.subject
      : current.subject.stems.length === 0
        ? decision.subject
        : mergedSubject(current.subject, decision.subject);
  const touched = { ...current, subject, updatedAt: now.toISOString() };
  return { board: { current: touched, parked: board.parked }, change: { kind: 'none' } };
}

/** Задача начата без парковки: доска с ней текущей. */
function started(board: TaskBoard, task: TaskRecord): { board: TaskBoard; change: TaskChange } {
  return { board: { current: task, parked: board.parked }, change: { kind: 'started', to: task } };
}

/** У задачи нет ни предмета, ни ресурсов: парковать нечего. */
function isBlank(task: TaskRecord): boolean {
  return task.subject.stems.length === 0 && Object.keys(task.refs).length === 0;
}

/**
 * Первая строка ответа при смене задачи. Строка по предмету: нет подписи у новой задачи -
 * строки нет (бот спросит, что нужно). Нет подписи у прежней - говорим «прежняя задача».
 */
export function switchLine(change: TaskChange): string | null {
  if (change.kind === 'switched') {
    if (change.to.subject.label === '') return null;
    const was = change.from.subject.label;
    const from = was === '' ? 'прежняя задача' : `прежняя «${was}»`;
    return `Новая задача: ${change.to.subject.label}; ${from} отложена — вернусь, если напишете.`;
  }
  if (change.kind === 'resumed') {
    const to = change.to.subject.label === '' ? 'прежней задаче' : `«${change.to.subject.label}»`;
    const rest = change.from === null || change.from.subject.label === ''
      ? ''
      : `; «${change.from.subject.label}» отложена — вернусь, если напишете`;
    return `Вернулся к ${to}${rest}.`;
  }
  return null;
}

/** Привязать ресурс бота (`requestId`, `bookId`...) к текущей задаче; нет задачи - без правок. */
export function attachRef(board: TaskBoard, key: string, value: string, now: Date): TaskBoard {
  if (board.current === null) return board;
  const current = {
    ...board.current,
    refs: { ...board.current.refs, [key]: value },
    updatedAt: now.toISOString(),
  };
  return { current, parked: board.parked };
}

/** Последняя задача диалога: текущая, а нет её - свежая отложенная. «Ещё» относится к ней. */
export function lastTask(board: TaskBoard): TaskRecord | null {
  return board.current ?? board.parked[0] ?? null;
}

/** Предмет текущей задачи для сводки сессии и инструментов; нет задачи - `null`. */
export function currentSubjectLabel(board: TaskBoard): string | null {
  const label = board.current?.subject.label ?? '';
  return label === '' ? null : label;
}

/**
 * Текст системного блока хода: текущая задача, отложенные и (при смене) строка, с которой
 * начинается ответ. Пусто - блока нет. Служебная справка, а не просьба сотрудника.
 */
export function taskBlockText(board: TaskBoard, announce: string | null): string | null {
  const current = currentSubjectLabel(board);
  if (current === null && board.parked.length === 0 && announce === null) return null;
  const lines = ['[Справка системы: задачи этого диалога; это не просьба сотрудника.]'];
  if (current !== null) lines.push(`Текущая задача: «${current}». Работай только по её предмету.`);
  const parked = board.parked.filter((task) => task.subject.label !== '');
  if (parked.length > 0) {
    lines.push(`Отложены: ${parked.map((task) => `«${task.subject.label}»`).join(', ')}.`);
    lines.push('Данные отложенных задач в текущую не подмешивай; вернуться - только по просьбе.');
  }
  if (announce !== null) {
    lines.push('Начни ответ ровно с этой строки, отдельным абзацем, затем продолжай по делу:');
    lines.push(announce);
    // .84 F19: по слову владельца новая задача начинается сразу; встречный вопрос - только
    // если предмет непонятен (живой S4: агент спрашивал «услуга или изготовление» без поиска).
    lines.push(
      'Предмет новой задачи назван: сразу сохрани её заявку (saveIntakeRequest без requestId) и ' +
        'начни подбор. Встречный вопрос - только если предмет из слов сотрудника непонятен.',
    );
  }
  return lines.join('\n');
}
