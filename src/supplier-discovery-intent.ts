import { z } from 'zod';
import { writeState } from '@business-ai/core';
import type { WorkflowStateStore } from '@business-ai/core';
import { hasNegation, isQuestion } from './intent-strictness';
import {
  DISCOVERY_SEARCHES_MAX,
  discoveryQueryKey,
  loadDiscoveryState,
} from './supplier-discovery-state';

/**
 * Маршрут «пополнение базы или заявка» (patch-147). Модель ловила «найди поставщиков <товар>»
 * инструментом пополнения базы `findSuppliersForBase`, и сотрудник вместо шорт-листа по заявке
 * получал «новых поставщиков для базы». Решает код, а не промпт: инструмент исполняется, только
 * если в реплике сотрудника ЭТОГО хода есть явная просьба о базе («для базы», «в базу»,
 * «пополни/расширь базу») или это продолжение уже показанного списка базы («покажи ещё»).
 *
 * Как инструмент видит реплику. В контексте инструмента текста хода нет, поэтому хук входящих
 * сообщений чата (`projectOnIncoming`, платформа зовёт его в начале хода по каждому сообщению
 * сотрудника, ходы треда идут по очереди) записывает по треду агента «Поиск поставщика» ТОЛЬКО
 * признаки реплики (есть ли просьба о базе и слово продолжения) и время. Сам текст не хранится:
 * в нём бывают ПДн, а решению он не нужен. Первый вызов инструмента в ходе привязывает запись к
 * номеру хода: реплика одного хода не открывает режим в другом ходе (кнопка, файл без текста),
 * а непривязанная запись старше `DISCOVERY_INTENT_MAX_AGE_MS` не действует. Нет записи - отказ:
 * сомнение трактуется как заявка.
 */

/** Пространство состояния: признаки последней реплики сотрудника; ключ - тред чата. */
export const DISCOVERY_INTENT_NAMESPACE = 'order-calc:discovery-intent';

/** Код отказа инструмента пополнения базы: в реплике хода нет просьбы о базе. */
export const NOT_BASE_REQUEST = 'not_base_request';

const MINUTE_MS = 60_000;
/**
 * Сколько непривязанная запись признаков считается репликой текущего хода. Самый долгий ход -
 * срок хода на бою (14 мин) и кредит ожидания очередей (30 мин): дольше реплика уже не его.
 */
export const DISCOVERY_INTENT_MAX_AGE_MS = 45 * MINUTE_MS;

/**
 * Явная просьба о базе. Текст уже нормализован (`normalizeIntentText`): нижний регистр, «е»
 * вместо «ё», слова через один пробел. «В базе» (поиск по базе) и «базовый» сюда не входят.
 */
const BASE_MARKERS: readonly RegExp[] = [
  // «для базы», «в базу», «для нашей базы», «в общую базу», «во нашу общую базу».
  /(?<!\p{L})(?:для|в|во) (?:(?:наш|общ|сво)\p{L}* ){0,2}баз[уы](?!\p{L})/u,
  // «пополни базу», «расширь нашу базу», «пополнение базы», «дополнить общую базу».
  /(?<!\p{L})(?:пополн|расшир|дополн)\p{L}* (?:(?:наш|общ|сво)\p{L}* ){0,2}баз[уы](?!\p{L})/u,
  // «базу поставщиков пополни», «базу расширь».
  /(?<!\p{L})баз[уа] (?:поставщик\p{L}* )?(?:пополн|расшир|дополн)\p{L}*/u,
];

/** Продолжение уже показанного списка: «покажи ещё», «дальше», «следующих», «остальных». */
const MORE_MARKER =
  /(?<!\p{L})(?:еще|дальше|больше|следующ\p{L}*|остальн\p{L}*|продолж\p{L}*)(?!\p{L})/u;

/**
 * Повтор поиска для базы (patch-157): «повторно», «ещё раз», «заново», «снова». Отдельно от
 * «ещё»: голое «ещё» бывает и у шорт-листа заявки, его принуждение не трогает.
 */
const REPEAT_MARKER = /(?<!\p{L})(?:повторн\p{L}*|еще раз|заново|снова)(?!\p{L})/u;

/** Нормализация реплики для признаков: регистр, «ё», знаки препинания и пробелы. */
export function normalizeIntentText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Есть ли в реплике явная просьба о пополнении базы. */
export function hasBaseMarker(text: string): boolean {
  const normalized = normalizeIntentText(text);
  return BASE_MARKERS.some((marker) => marker.test(normalized));
}

/** Есть ли в реплике слово продолжения списка («ещё», «дальше»). */
export function hasMoreMarker(text: string): boolean {
  return MORE_MARKER.test(normalizeIntentText(text));
}

/**
 * Команда «заведи N» по списку базы (patch-157, .22): бой 06:46 - на «заведи 10» модель без
 * вызова ответила по старому списку из истории («в нём 8 кандидатов»). Номера разбирает код:
 * реплика - только глагол и номера («заведи 10», «добавь 1, 3», «заведи 1-3», «заведи все»),
 * без других слов: «добавь 2 позиции в заявку» - не команда. Номера - не ПДн, их можно хранить.
 */
const CARD_VERB =
  /^(?:(?:пожалуйста|давай|давайте) )?(?:заведи|добавь|внеси|занеси|оформи|создай)(?:те)? /u;
/** «Оформи/создай» без слова «карточки/базу» - не про базу («оформи 2» - заказ, заявка). */
const OBJECT_VERB = /(?:оформи|создай)(?:те)? $/u;
const CARD_OBJECT = /^(?:карточк\p{L}*|базу)$/u;
/** Слова, допустимые рядом с номерами: связки, «номер», «кандидат», «в базу». */
const CARD_FILLER = new Set([
  'и', 'в', 'базу', 'нашу', 'общую', 'пожалуйста', 'тех', 'их', 'под',
]);
/** Связки диапазона: только внутри «с X по Y» / «X по Y» (1952: «добавь по 2» - не номер). */
const RANGE_FROM = 'с';
const RANGE_TO = new Set(['по', 'до']);
/** «Первые N»: количество словом. */
const FIRST_N = /^перв(?:ые|ых)$/u;
const COUNT_NUMBERS: Readonly<Record<string, number>> = {
  два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9,
  десять: 10,
};
const CARD_FILLER_STEMS = /^(?:номер|кандидат|поставщик|карточк|компани)\p{L}*$/u;
const CARD_ALL = new Set(['все', 'всех']);
/**
 * Порядковые числительные списка (patch-170): «заведи первого и третьего», «добавь вторую».
 * Основа - номер; окончание любое. Дальше десятого словами номера не называют.
 */
/** Окончания порядковых (1952: «пятнадцать», «пятьсот» - не «пятый»). */
const ORDINAL_END =
  '(?:ый|ой|ий|ая|ую|ое|ые|ого|ому|ым|ых|ыми|ья|ью|ье|ьи|ьего|ьему|ьим|ьих|ьей|ей)';
export const ORDINAL_STEMS: ReadonlyArray<readonly [RegExp, number]> = (
  [
    ['перв', 1], ['втор', 2], ['трет', 3], ['четверт', 4], ['пят', 5], ['шест', 6], ['седьм', 7],
    ['восьм', 8], ['девят', 9], ['десят', 10],
  ] as const
).map(([stem, value]) => [new RegExp(`^${stem}${ORDINAL_END}$`, 'u'), value] as const);
/** Окончание порядкового после цифры: «3-го», «1-й», «2-ую», «4-ым». */
const DIGIT_ORDINAL_END =
  /(\d)\s*-?\s*(?:ый|ий|ой|й|ая|я|ую|ю|ое|е|ого|его|го|ому|ему|му|ым|им|м)(?!\p{L})/gu;
/** Самый длинный диапазон «с 1 по N»: больше - не номера списка. */
const CARD_RANGE_MAX = 50;

/**
 * Номера команды «заведи …», `all` - «заведи все»; не команда - undefined. Команда - только
 * строгое повеление (patch-170): «добавили все?», «не заводи 2» - не команда.
 */
export function parseCardCommand(text: string): number[] | 'all' | undefined {
  if (hasNegation(text) || isQuestion(text)) return undefined;
  // 1952: дробь, время, процент, разряды («1.5», «10:30», «5%», «2 500») - не номера списка.
  if (/\d\s*[.:%]\s*\d|\d\s*%|\d\s\d{3}(?!\d)/u.test(text)) return undefined;
  const prepared = text
    // «№1» до NFKC: иначе знак становится буквами «No».
    .replace(/№/gu, ' номер ')
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(DIGIT_ORDINAL_END, '$1')
    .replace(/(\d)\s*[-–—]\s*(\d)/gu, '$1 по $2')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const verb = CARD_VERB.exec(`${prepared} `);
  if (verb === null) return undefined;
  const words = prepared.slice(verb[0].length).split(' ').filter((word) => word !== '');
  if (OBJECT_VERB.test(verb[0]) && !words.some((word) => CARD_OBJECT.test(word))) return undefined;
  const numberOf = (word: string | undefined): number | undefined => {
    if (word === undefined) return undefined;
    if (/^\d{1,3}$/u.test(word)) return Number(word);
    return ORDINAL_STEMS.find(([stem]) => stem.test(word))?.[1];
  };
  const numbers: number[] = [];
  let all = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? '';
    const next = words[index + 1];
    const value = numberOf(word);
    if (FIRST_N.test(word) && next !== undefined) {
      // «Первые 3», «первых три» - с первого по N-й.
      const count = /^\d{1,2}$/u.test(next) ? Number(next) : COUNT_NUMBERS[next];
      if (count === undefined) return undefined;
      for (let n = 1; n <= count; n += 1) numbers.push(n);
      index += 1;
    } else if (value !== undefined) {
      const to = RANGE_TO.has(next ?? '') ? numberOf(words[index + 2]) : undefined;
      if (RANGE_TO.has(next ?? '') && to === undefined) return undefined;
      if (to !== undefined) {
        if (to < value || to - value > CARD_RANGE_MAX) return undefined;
        for (let n = value; n <= to; n += 1) numbers.push(n);
        index += 2;
      } else {
        numbers.push(value);
      }
    } else if (word === RANGE_FROM) {
      // «с» - только начало диапазона: «с 1 по 7», «с первой по седьмую».
      if (numberOf(next) === undefined || !RANGE_TO.has(words[index + 2] ?? '')) return undefined;
    } else if (CARD_ALL.has(word)) {
      all = true;
    } else if (!CARD_FILLER.has(word) && !CARD_FILLER_STEMS.test(word)) {
      return undefined;
    }
  }
  // Номер строки списка не больше предела списка: «добавь 500» - тираж, а не номер.
  if (numbers.some((n) => n > CARD_RANGE_MAX)) return undefined;
  if (numbers.length > 0) return [...new Set(numbers)].filter((n) => n > 0);
  return all ? 'all' : undefined;
}

/** Есть ли в реплике просьба повторить («повторно», «ещё раз», «заново»). */
export function hasRepeatMarker(text: string): boolean {
  return REPEAT_MARKER.test(normalizeIntentText(text));
}

const intentSchema = z.object({
  /** В реплике есть явная просьба о базе. */
  base: z.boolean(),
  /** В реплике есть слово продолжения списка. */
  more: z.boolean(),
  /** В реплике есть просьба повторить (patch-157); старые записи без поля - нет. */
  repeat: z.boolean().optional(),
  /** Номера команды «заведи …» (patch-157, .22); `all` - «заведи все». */
  cards: z.union([z.array(z.number().int().positive()), z.literal('all')]).optional(),
  /** Команду «заведи …» этой реплики исполнил код: следующая реплика - ответ на карточки. */
  cardsAsked: z.boolean().optional(),
  /** Прошлая реплика была исполненной командой «заведи …» (её карточки ждут ответа). */
  afterCards: z.boolean().optional(),
  /** Короткий ответ «да» / «нет» (с «все»), без других слов; иначе поля нет. */
  reply: z.enum(['yes', 'no']).optional(),
  /** В ответе «все / всех / обе»: решение для всех ждущих карточек. */
  replyAll: z.boolean().optional(),
  /** Выбор среди нескольких правок одной карточки: «1», «вторую», «обе», «отмени вторую». */
  editChoice: z
    .object({
      numbers: z.array(z.number().int().positive()),
      all: z.boolean(),
      cancel: z.boolean(),
    })
    .optional(),
  /** Когда реплика записана (часы приложения). */
  at: z.string().min(1),
  /** 1952: когда записана прошлая реплика сотрудника треда (граница «свежих» показов). */
  prevAt: z.string().optional(),
  /** Ход, к которому запись привязал первый вызов инструмента. */
  turn: z.number().int().optional(),
});
type IntentRecord = z.infer<typeof intentSchema>;

/**
 * Записать признаки реплики сотрудника треда (зовёт хук входящих сообщений). Каждое сообщение
 * перезаписывает прежнее: решение - по реплике текущего хода, а не по разговору целиком.
 */
export async function noteDiscoveryIntent(
  store: WorkflowStateStore,
  threadId: string,
  text: string,
  now: Date,
): Promise<void> {
  if (threadId === '') return;
  const cards = cardsField(text);
  const previous = intentSchema.safeParse(await store.get(DISCOVERY_INTENT_NAMESPACE, threadId));
  const reply = parseCardReply(text);
  const editChoice = parseEditChoice(text);
  const record: IntentRecord = {
    // «Заведи 2 в базу» - команда по списку, а не новый поиск для базы (patch-157, .22).
    base: cards.cards === undefined && hasBaseMarker(text),
    // «Повторно» по показанному списку базы - то же продолжение, что «покажи ещё» (patch-157).
    more: hasMoreMarker(text) || hasRepeatMarker(text),
    repeat: hasRepeatMarker(text),
    ...cards,
    ...(reply === undefined ? {} : { reply: reply.decision, replyAll: reply.all }),
    ...(editChoice === undefined ? {} : { editChoice }),
    at: now.toISOString(),
    ...(previous.success ? { prevAt: previous.data.at } : {}),
  };
  // Запись `done`: ретенция уберёт её по сроку хранения состояния.
  await writeState(store, DISCOVERY_INTENT_NAMESPACE, threadId, record, { done: true });
}

function cardsField(text: string): { cards?: number[] | 'all' } {
  const cards = parseCardCommand(text);
  return cards === undefined || (Array.isArray(cards) && cards.length === 0) ? {} : { cards };
}

/**
 * Команда «заведи …» реплики текущего хода (свежая запись хука) и сразу её погашение: ход без
 * новой реплики (кнопка, файл) ту же команду не повторит.
 */
export async function takeCardCommand(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<number[] | 'all' | undefined> {
  const parsed = intentSchema.safeParse(await store.get(DISCOVERY_INTENT_NAMESPACE, threadId));
  if (!parsed.success) return undefined;
  const { cards, ...rest } = parsed.data;
  if (cards === undefined || rest.turn !== undefined) return undefined;
  if (now.getTime() - Date.parse(rest.at) > DISCOVERY_INTENT_MAX_AGE_MS) return undefined;
  // 1952: «команда исполнена» не отмечается - модель могла её не подтвердить; к каким
  // карточкам относится следующий ответ, решает время показа (`prevAt`).
  await writeState(store, DISCOVERY_INTENT_NAMESPACE, threadId, rest, { done: true });
  return cards;
}

/**
 * Ответ «да» / «нет» на карточки (patch-157, 1952) реплики текущего хода и сразу его погашение.
 * К каким карточкам он относится, решает план по `prevAt`: показанные после прошлой реплики
 * сотрудника (или заново перечисленные кодом) - свежие; к давним ответ сам не применяется.
 */
export async function takeCardReply(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<CardReply | undefined> {
  const parsed = intentSchema.safeParse(await store.get(DISCOVERY_INTENT_NAMESPACE, threadId));
  if (!parsed.success) return undefined;
  const { reply, replyAll, ...rest } = parsed.data;
  if (reply === undefined || rest.turn !== undefined) return undefined;
  if (now.getTime() - Date.parse(rest.at) > DISCOVERY_INTENT_MAX_AGE_MS) return undefined;
  await writeState(store, DISCOVERY_INTENT_NAMESPACE, threadId, rest, { done: true });
  return {
    decision: reply,
    all: replyAll === true,
    ...(rest.prevAt === undefined ? {} : { prevAt: rest.prevAt }),
  };
}

/** Выбор среди правок одной карточки: номера, «обе» (`all`), отмена (`cancel`). */
export interface EditChoice {
  numbers: number[];
  all: boolean;
  cancel: boolean;
}

/** Слова-пустышки выбора правки. */
const CHOICE_FILLER = new Set([
  'правку', 'правки', 'правка', 'правок', 'пожалуйста', 'давай', 'давайте', 'и', 'эту', 'тоже',
  'запиши', 'сохрани', 'записать', 'сохранить', 'номер', 'под', 'только',
]);
const CHOICE_ALL = new Set(['обе', 'оба', 'обеих', 'обоих', 'все', 'всех']);
const CHOICE_CANCEL = /^(?:отмен\p{L}*|удал\p{L}*|убер\p{L}*)$/u;

/**
 * Выбор правки по ответу на переспрос «какая из правок» (D28): «1», «вторую», «обе»,
 * «отмени вторую», «отмени обе». Любое незнакомое слово, вопрос или «не» - undefined (ход у
 * модели): молча выбирать нельзя.
 */
export function parseEditChoice(text: string): EditChoice | undefined {
  if (text.includes('?')) return undefined;
  const prepared = text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(DIGIT_ORDINAL_END, '$1')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const words = prepared.split(' ').filter((word) => word !== '');
  if (words.length === 0) return undefined;
  const numbers: number[] = [];
  let all = false;
  let cancel = false;
  for (const word of words) {
    const ordinal = ORDINAL_STEMS.find(([stem]) => stem.test(word))?.[1];
    if (/^\d{1,2}$/u.test(word)) numbers.push(Number(word));
    else if (ordinal !== undefined) numbers.push(ordinal);
    else if (CHOICE_ALL.has(word)) all = true;
    else if (CHOICE_CANCEL.test(word)) cancel = true;
    else if (!CHOICE_FILLER.has(word)) return undefined;
  }
  if (numbers.length === 0 && !all) return undefined;
  if (all && numbers.length > 0) return undefined;
  return { numbers: [...new Set(numbers)], all, cancel };
}

/** Выбор правки реплики текущего хода и сразу его погашение; нет - undefined. */
export async function takeEditChoice(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<EditChoice | undefined> {
  const parsed = intentSchema.safeParse(await store.get(DISCOVERY_INTENT_NAMESPACE, threadId));
  if (!parsed.success) return undefined;
  const { editChoice, ...rest } = parsed.data;
  if (editChoice === undefined || rest.turn !== undefined) return undefined;
  if (now.getTime() - Date.parse(rest.at) > DISCOVERY_INTENT_MAX_AGE_MS) return undefined;
  await writeState(store, DISCOVERY_INTENT_NAMESPACE, threadId, rest, { done: true });
  return editChoice;
}

/** Команда «заведи …» реплики текущего хода без погашения; нет - undefined. */
export async function peekCardCommand(
  store: WorkflowStateStore,
  threadId: string,
): Promise<number[] | 'all' | undefined> {
  const parsed = intentSchema.safeParse(await store.get(DISCOVERY_INTENT_NAMESPACE, threadId));
  if (!parsed.success || parsed.data.turn !== undefined) return undefined;
  return parsed.data.cards;
}

/** Время прошлой реплики сотрудника треда (по записи текущей); нет - undefined. */
export async function previousMessageAt(
  store: WorkflowStateStore,
  threadId: string,
): Promise<string | undefined> {
  const parsed = intentSchema.safeParse(await store.get(DISCOVERY_INTENT_NAMESPACE, threadId));
  return parsed.success ? parsed.data.prevAt : undefined;
}

/** Короткий ответ на карточки: решение, «по всем», время прошлой реплики сотрудника. */
export interface CardReply {
  decision: 'yes' | 'no';
  all: boolean;
  prevAt?: string;
}

/*
 * Разбор ответа (1952, после независимого разбора 12925f8). Правило: запись - только по
 * однозначному согласию, отмена - только по явному отказу; сомнение - undefined (ход у модели).
 * - Согласие: слово согласия («да», «ок»…) или повелительная/неопределённая форма глагола
 *   записи («сохраняй», «запиши», «добавь», «внести»…) без «не» перед ним.
 * - Отказ: глагол отмены («отмени», «удали», «убери»), «не» + глагол записи, «не надо/нужно»,
 *   «ничего/никого/ни одной». Голое «нет» - отказ только без слова «все» (одна карточка).
 * - «Все/всех/обе/оба» - про все карточки. «Всё» (с ё) - обычно «хватит/всё в порядке»: про
 *   все карточки только рядом с глаголом записи или отмены.
 * - Согласие и отказ вместе («нет, всё сохраняй»), «не все», «кроме», вопрос, любое незнакомое
 *   слово - undefined. Прошедшее время («добавили все») - не повеление: незнакомое слово.
 */

/** Частицы согласия без глагола. */
const YES_WORDS = new Set([
  'да', 'ага', 'угу', 'давай', 'давайте', 'конечно', 'согласен', 'согласна', 'подтверждаю',
]);
/**
 * Оценочные слова: согласие, но рядом с «все» без глагола это сказуемое («все хорошо», «всё
 * верно», «всё ок») - про все карточки тогда не считается.
 */
const EVALUATIVE_WORDS = new Set(['ок', 'окей', 'хорошо', 'верно', 'отлично', 'ладно']);
/**
 * Глагол записи: повелительная, неопределённая или «мы»-форма, у каждой основы свои окончания
 * («запись» - существительное, «добавили» - прошедшее время: не глагол записи).
 */
const WRITE_VERB = new RegExp(
  '^(?:сохран(?:яй|яйте|и|ите|ять|ить|яем|им)|запис(?:ывай|ывайте|ывать|ываем|ать)' +
    '|запиш(?:и|ите|ем)|добав(?:ь|ьте|ляй|ляйте|лять|ить|ляем|им)|занос(?:и|ите|ить)' +
    '|занес(?:и|ите|ем|ти)|внос(?:и|ите|ить)|внес(?:и|ите|ем|ти)|завод(?:и|ите|ить)' +
    '|завед(?:и|ите|ем)|оформл(?:яй|яйте|ять))$',
  'u',
);
/** Глаголы и слова отмены. */
const CANCEL_WORDS = new Set([
  'отмена', 'отмени', 'отмените', 'отменить', 'отменяй', 'отменяйте', 'удали', 'удалите',
  'убери', 'уберите',
]);
/** «Ничего / никого / ни одной» - объём отказа по всем, только вместе с «не …» или отменой. */
const NONE_WORDS = new Set(['ничего', 'никого', 'ни', 'одной', 'одного']);
/** «Не надо / не нужно» (только после «не»). */
const NEED_WORDS = new Set(['надо', 'нужно']);
/** Слова «по всем» (с е). */
const REPLY_ALL = new Set(['все', 'всех', 'обе', 'оба', 'обеих']);
/** «Всё» с ё: про все карточки - только с глаголом. */
const ALL_YO = 'всё';
/** Служебные слова ответа. */
const REPLY_FILLER = new Set([
  'их', 'пожалуйста', 'и', 'в', 'базу', 'карточки', 'карточек', 'показанные', 'указанные',
  'эти', 'спасибо', 'поставщиков', 'подходят',
]);

/** Короткий ответ на карточки; сомнение - undefined. */
export function parseCardReply(text: string): { decision: 'yes' | 'no'; all: boolean } | undefined {
  if (text.includes('?')) return undefined;
  // «Всё» отличаем от «все» до нормализации ё.
  const raw = text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const words = raw.split(' ').filter((word) => word !== '');
  if (words.length === 0) return undefined;
  let write = false;
  let refusal = false;
  let refusalVerb = false;
  let evaluative = false;
  let none = false;
  /** Неопределённая форма («сохранить») - согласие только с «да» или «все»: одна - вопрос. */
  let infinitive = false;
  let no = false;
  let yes = false;
  let all = false;
  let allYo = false;
  for (const [index, word] of words.entries()) {
    const before = words[index - 1] ?? '';
    const after = words[index + 1] ?? '';
    if (word === 'не') {
      // «Не все» - про часть карточек; «не» перед чем-то, кроме глагола и «надо», - неясно.
      if (WRITE_VERB.test(after) || NEED_WORDS.has(after)) continue;
      return undefined;
    }
    const verb = word.replaceAll('ё', 'е');
    if (WRITE_VERB.test(verb)) {
      if (before === 'не') refusal = refusalVerb = true;
      else if (/т[ьи]$/u.test(verb)) infinitive = true;
      else write = true;
    } else if (NEED_WORDS.has(word)) {
      if (before !== 'не') return undefined;
      refusal = true;
    } else if (CANCEL_WORDS.has(word)) {
      refusal = refusalVerb = true;
    } else if (NONE_WORDS.has(word)) {
      // «Ничего / никого / ни одной» - только объём отказа; сам отказ - «не …» или отмена.
      if (word === 'ни' && !NONE_WORDS.has(after)) return undefined;
      if ((word === 'одной' || word === 'одного') && before !== 'ни') return undefined;
      none = true;
    } else if (word === 'нет') no = true;
    else if (YES_WORDS.has(word)) yes = true;
    else if (EVALUATIVE_WORDS.has(word)) evaluative = true;
    else if (REPLY_ALL.has(word)) all = true;
    else if (word === ALL_YO) allYo = true;
    else if (!REPLY_FILLER.has(word)) return undefined;
  }
  if (infinitive && !write) {
    if (!yes && !all && !allYo) return undefined;
    write = true;
  }
  // «Всё» - про карточки только при глаголе записи или отмены, иначе это «хватит / в порядке».
  if (allYo && !write && !refusalVerb) return undefined;
  const scoped = all || allYo || none;
  if (none && !refusal) return undefined;
  if (refusal) return write || yes || evaluative ? undefined : { decision: 'no', all: scoped };
  if (no) return write || yes || evaluative || scoped ? undefined : { decision: 'no', all: false };
  // Оценочное слово без глагола записи («хорошо», «ладно», «да, все отлично») - не согласие
  // на запись: это может быть «всё в порядке». Спросит модель.
  if (evaluative && !write) return undefined;
  if (write || yes) return { decision: 'yes', all: scoped };
  return undefined;
}

/** Стабильное имя системного блока-принуждения к поиску для базы (patch-154). */
export const DISCOVERY_FORCE_BLOCK_ID = 'force_discovery';

/**
 * Блок хода для реплики с просьбой о базе (patch-154): модель за один шаг без инструмента
 * пересказала прошлый итог поиска из истории. Выбора инструмента в платформе нет, поэтому код
 * говорит прямо; страховка итога (`tool-summary-guard.ts`) ловит, если не помогло.
 */
export const DISCOVERY_FORCE_TEXT =
  '[Справка системы: в реплике этого хода сотрудник прямо просит поиск поставщиков для базы.] ' +
  'Если инструмент findSuppliersForBase доступен, вызови его до ответа (query - товар из ' +
  'реплики): кандидатов, числа и «заведи N» даёт только он. Прошлые ответы из истории не ' +
  'пересказывай - это не результат этого хода.';

/**
 * Есть ли у треда свежая реплика с просьбой о базе, ещё не привязанная к ходу (её записал хук
 * входящих в начале этого хода). Только чтение: привязку делает первый вызов инструмента.
 */
export async function pendingBaseRequest(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<boolean> {
  const parsed = intentSchema.safeParse(await store.get(DISCOVERY_INTENT_NAMESPACE, threadId));
  if (!parsed.success) return false;
  const record = parsed.data;
  if (record.turn !== undefined || !record.base) return false;
  return now.getTime() - Date.parse(record.at) <= DISCOVERY_INTENT_MAX_AGE_MS;
}

/**
 * Обязан ли ход позвать `findSuppliersForBase` (patch-157): свежая непривязанная реплика с
 * просьбой о базе либо «повторно» при живом показанном списке базы в треде. Решение по
 * ПРОСЬБЕ сотрудника, а не по словам ответа модели. Только чтение, зовётся до хода.
 */
export async function discoveryCallRequired(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<boolean> {
  return (await discoveryCallKind(store, threadId, now)) !== undefined;
}

/** Какая просьба обязывает вызов: «для базы», «повторно» по показанному списку или никакая. */
export async function discoveryCallKind(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<'base' | 'repeat' | undefined> {
  const parsed = intentSchema.safeParse(await store.get(DISCOVERY_INTENT_NAMESPACE, threadId));
  if (!parsed.success) return undefined;
  const record = parsed.data;
  if (record.turn !== undefined) return undefined;
  if (now.getTime() - Date.parse(record.at) > DISCOVERY_INTENT_MAX_AGE_MS) return undefined;
  if (record.base) return 'base';
  if (record.repeat !== true) return undefined;
  const state = await loadDiscoveryState(store, threadId, now);
  return state !== null && state.candidates.some((item) => item.shown) ? 'repeat' : undefined;
}

/**
 * Модель не подтвердила поиск для базы (patch-170): признаки «для базы» и «повторно» реплики
 * снимаются - ни прямой вызов, ни страховка итога не требуют поиска в этом ходе. Остальное
 * (номера, ответ на карточки, продолжение) не меняется.
 */
export async function declineDiscoveryIntent(
  store: WorkflowStateStore,
  threadId: string,
): Promise<void> {
  const parsed = intentSchema.safeParse(await store.get(DISCOVERY_INTENT_NAMESPACE, threadId));
  if (!parsed.success) return;
  const record: IntentRecord = { ...parsed.data, base: false, more: false, repeat: false };
  await writeState(store, DISCOVERY_INTENT_NAMESPACE, threadId, record, { done: true });
}

/** Почему реплика хода не открыла режим: для журнала, без текста. */
export type IntentMiss = 'no_record' | 'other_turn' | 'stale' | 'no_marker';

/** Признаки реплики текущего хода или причина, по которой их нет. */
export type TurnIntent =
  | { kind: 'said'; base: boolean; more: boolean }
  | { kind: 'unknown'; reason: Exclude<IntentMiss, 'no_marker'> };

/**
 * Признаки реплики хода `turn`. Непривязанная свежая запись привязывается к этому ходу (её
 * записал хук в начале хода); запись другого хода и устаревшая не действуют.
 */
export async function turnDiscoveryIntent(
  store: WorkflowStateStore,
  threadId: string,
  turn: number,
  now: Date,
): Promise<TurnIntent> {
  const parsed = intentSchema.safeParse(await store.get(DISCOVERY_INTENT_NAMESPACE, threadId));
  // Повреждённая запись - как отсутствующая: режим закрыт, сомнение - заявка.
  if (!parsed.success) return { kind: 'unknown', reason: 'no_record' };
  const record = parsed.data;
  if (record.turn !== undefined) {
    if (record.turn !== turn) return { kind: 'unknown', reason: 'other_turn' };
    return { kind: 'said', base: record.base, more: record.more };
  }
  if (now.getTime() - Date.parse(record.at) > DISCOVERY_INTENT_MAX_AGE_MS) {
    return { kind: 'unknown', reason: 'stale' };
  }
  await writeState(
    store,
    DISCOVERY_INTENT_NAMESPACE,
    threadId,
    { ...record, turn },
    { done: true },
  );
  return { kind: 'said', base: record.base, more: record.more };
}

/** Текст отказа для модели: куда вести такой запрос. */
export const NOT_BASE_REQUEST_MESSAGE =
  'Это заявка, а не пополнение базы: в реплике сотрудника нет просьбы о базе («для базы», ' +
  '«в базу», «пополни/расширь базу»). Ничего не искалось и не показано. Сразу сохраните ' +
  'заявку saveIntakeRequest source=text (товар - позиция, количество - quantity, ' +
  'характеристики вроде «с логотипом» - requirements), затем searchKnowledgeSuppliers и ' +
  'searchWeb, затем buildShortlist. findSuppliersForBase в этом ходе больше не вызывайте и ' +
  'сотрудника про базу не переспрашивайте.';

/** Ответ инструмента при отказе: тот же формат, что у обычного вызова, без кандидатов. */
export interface NotBaseRequestOutput {
  status: typeof NOT_BASE_REQUEST;
  shown: [];
  remaining: number;
  skippedKnown: number;
  searchesDone: number;
  searchesMax: number;
  exhausted: boolean;
  message: string;
}

/** Что нужно проверке маршрута: состояние, тред чата, ход, запрос модели и часы. */
export interface DiscoveryRouteInput {
  store: WorkflowStateStore;
  threadId: string;
  turn: number;
  query: string;
  region?: string | undefined;
  now: Date;
  log?: ((event: string, fields?: Record<string, string | number | boolean>) => void) | undefined;
}

/**
 * Можно ли исполнять `findSuppliersForBase` в этом ходе. null - можно: в реплике хода есть
 * просьба о базе, либо это «покажи ещё» по уже показанному списку базы с тем же запросом. Иначе
 * - готовый ответ-отказ `not_base_request` (поиска, показа и записи состояния не было).
 */
export async function discoveryRouteRefusal(
  input: DiscoveryRouteInput,
): Promise<NotBaseRequestOutput | null> {
  const intent = await turnDiscoveryIntent(input.store, input.threadId, input.turn, input.now);
  if (intent.kind === 'said') {
    if (intent.base) return null;
    if (intent.more && (await continuesShownList(input))) return null;
  }
  const reason: IntentMiss = intent.kind === 'said' ? 'no_marker' : intent.reason;
  // Событие с причиной, без текста реплики: класс - в `PROJECT_EVENT_SEVERITY`.
  input.log?.('supplier_discovery_not_base_request', { reason });
  return {
    status: NOT_BASE_REQUEST,
    shown: [],
    remaining: 0,
    skippedKnown: 0,
    searchesDone: 0,
    searchesMax: DISCOVERY_SEARCHES_MAX,
    exhausted: false,
    message: NOT_BASE_REQUEST_MESSAGE,
  };
}

/** Продолжение: в треде есть живой список базы по тому же запросу и что-то из него показано. */
async function continuesShownList(input: DiscoveryRouteInput): Promise<boolean> {
  const state = await loadDiscoveryState(input.store, input.threadId, input.now);
  if (state === null) return false;
  if (state.queryKey !== discoveryQueryKey(input.query, input.region)) return false;
  return state.candidates.some((item) => item.shown);
}
