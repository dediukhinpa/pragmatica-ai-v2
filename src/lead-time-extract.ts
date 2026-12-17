import { sanitizeWebPageText } from '@business-ai/core';
import { LEAD_STAGES, type LeadStage } from './kit/domain/shortlist-web-details';
import { isAboutPerson } from './page-sentences';

export { LEAD_STAGES, type LeadStage };

/**
 * Срок со страницы сайта поставщика (177): дословная цитата, вид срока, регион и условие. Модели
 * здесь нет: цитату и разбор делает код, поэтому придумать цифру некому. Правила общие, без
 * товаров, поставщиков и фраз конкретных сайтов.
 *
 * - Срок - длительность («3-5 рабочих дней», «24 часа», «от 1 до 2 дней», «на следующий
 *   рабочий день») рядом со словом о сроке: изготовление, отгрузка, доставка или общий срок.
 *   Слова «срок поставки» не требуются: «изготовим от 3 дней», «выполним за 24 часа».
 * - Слово о сроке ищется ближайшее к цифре: сначала перед ней, иначе сразу после. Ближайшее -
 *   о другом (годность, оплата, возврат, ответ менеджера) - цитаты нет.
 * - Цифра и подпись в разных блоках («24 часа» | «Минимальный срок заказа»): голая цифра берёт
 *   подпись из соседней строки, только если подпись однозначно её (иначе цитаты нет).
 * - Заголовок «Сроки изготовления» или «Сроки доставки» задаёт вид строкам с цифрами под ним
 *   («от 2-5 рабочих дней простые заказы ...»), у которых своего слова о сроке нет.
 * - «Срочно» и «экспресс» из заголовка, вопроса перед ответом или другого места страницы с той
 *   же цифрой переносятся в условие: особый срок не выдаётся за обычный.
 * - Записи чисел приводятся к цифрам до разбора: «2-х», «двух», «суток-двое», «3−5», nbsp,
 *   «в течении», склейка «Краснодару1–2».
 * - Нет цифры, но сказано «сроки по согласованию» - отдельная находка с цитатой.
 * - Ложный срок хуже пустого: сомнительное (даты новостей, частота «7 дней в неделю», значения
 *   вне разумных пределов, две подписи у одной цифры) не берётся.
 */

/** Найденный срок. */
export interface LeadFinding {
  /** Дословный текст страницы (после приведения пробелов). */
  quote: string;
  stage: LeadStage;
  /** Цифры нет: срок «по согласованию» (цитата объясняет). */
  negotiable: boolean;
  /** Где действует срок («по Москве»): у доставки это не общий срок. */
  region?: string | undefined;
  /** Условие («после оплаты», «до 500 шт»). */
  condition?: string | undefined;
  /** Длительность в днях (часы - доли суток): для порядка, в показ не идёт. */
  minDays?: number | undefined;
  maxDays?: number | undefined;
}

/** Предел цитаты: длиннее - смесь нескольких сведений (как у цитат шорт-листа). */
export const LEAD_QUOTE_MAX_CHARS = 240;
/** Цитата короче ни о чём не говорит. */
const LEAD_QUOTE_MIN_CHARS = 6;
/**
 * Слово о сроке не дальше этого от цифры перед ней, знаков: «доставка заказа осуществляется в
 * течение» - 35, «срок изготовления тиража с нанесением логотипа составляет» - 45; при 90
 * проходило «технология производства чая ... длительностью цикла (15-20 суток)».
 */
export const LEAD_CUE_BEFORE_CHARS = 60;
/** Слово о сроке сразу после цифры («24 часа - минимальный срок заказа»), знаков. */
export const LEAD_CUE_AFTER_CHARS = 50;
/** Строка-подпись к голой цифре не длиннее, знаков: длиннее - уже абзац, а не подпись. */
export const LEAD_LABEL_MAX_CHARS = 60;
/** Голая цифра: кроме длительности не больше стольких слов («от», «до», «всего»). */
const BARE_EXTRA_WORDS_MAX = 2;
/** Разумные пределы срока: больше - отсрочка, гарантия или опечатка, а не срок заказа. */
export const LEAD_MAX_DAYS = 120;
export const LEAD_MAX_HOURS = 72;
/** Сколько дней в единице (рабочие дни считаются как дни: порядок, а не календарь). */
const DAYS_PER_WEEK = 7;
const DAYS_PER_MONTH = 30;
const HOURS_PER_DAY = 24;
/** Сколько строк под заголовком «Сроки ...» могут быть его строками: небольшая таблица. */
export const LEAD_HEADING_ROWS_MAX = 6;
/** Подряд строк без цифры внутри блока под заголовком (название позиции перед цифрой). */
const HEADING_GAP_MAX = 1;
/** Строка таблицы сроков не длиннее, знаков: длиннее - уже абзац о другом. */
export const LEAD_ROW_MAX_CHARS = 200;
/** Условие и регион короче этого - вероятно, обрывок. */
const CONDITION_MAX_CHARS = 60;

/** Числительные словами -> цифра (только рядом с единицей срока, см. `normalizeLeadText`). */
export const NUMBER_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:один|одна|одну|одного|одной|одних|одни|одного)$/iu, '1'],
  [/^(?:два|две|двух)$/iu, '2'],
  [/^(?:три|трех|трёх)$/iu, '3'],
  [/^(?:четыре|четырех|четырёх)$/iu, '4'],
  [/^(?:пять|пяти)$/iu, '5'],
  [/^(?:шесть|шести)$/iu, '6'],
  [/^(?:семь|семи)$/iu, '7'],
  [/^(?:восемь|восьми)$/iu, '8'],
  [/^(?:девять|девяти)$/iu, '9'],
  [/^(?:десять|десяти)$/iu, '10'],
  [/^(?:четырнадцать|четырнадцати)$/iu, '14'],
  [/^(?:пятнадцать|пятнадцати)$/iu, '15'],
  [/^(?:двадцать|двадцати)$/iu, '20'],
  [/^(?:тридцать|тридцати)$/iu, '30'],
];
const NUMBER_WORD = new RegExp(
  '(?<![\\p{L}\\p{N}])(один|одна|одну|одного|одной|одних|одни|два|две|двух|три|трех|трёх|' +
    'четыре|четырех|четырёх|пять|пяти|шесть|шести|семь|семи|восемь|восьми|девять|девяти|' +
    'десять|десяти|четырнадцать|четырнадцати|пятнадцать|пятнадцати|двадцать|двадцати|' +
    'тридцать|тридцати)(?![\\p{L}\\p{N}])' +
    // Только перед единицей срока (через «-», «рабочих», второе число): «два цвета» не трогаем.
    '(?=(?:[\\s-]+[\\p{L}\\d]+){0,2}?[\\s-]+(?:рабоч|календарн|час|сут|дн|день|недел|месяц))',
  'giu',
);

/** Единица срока (основа) после числа. */
const UNIT =
  '(?:час(?:а|ов)?|сут(?:ки|ок|кам)?|дн(?:я|ей|ю|ем)?|день|' +
  'недел[\\p{L}]{0,3}|месяц[\\p{L}]{0,3}|мес\\.)';
/** «рабочих», «календарных», «банковских» перед единицей. */
const QUALIFIER = '(?:(?:рабоч|календарн|банковск)[\\p{L}]*\\s+)?';
/** Число и диапазон: «3», «3-5», «2 / 4», «2 или 3». */
const RANGE = '(\\d{1,3})(?:\\s*(?:-|/|или)\\s*(\\d{1,3}))?';
/** Длительность: «от 1 до 2 дней» или «3-5 рабочих дней» (числа - после приведения). */
const DURATION = new RegExp(
  `(?<![\\p{L}\\p{N}.,])(?:от\\s+(\\d{1,3})\\s+до\\s+(\\d{1,3})|${RANGE})\\s*` +
    `(${QUALIFIER})(${UNIT})(?![\\p{L}])`,
  'giu',
);
/** Срок без цифры, но определённый: «на следующий рабочий день», «в день оплаты». */
const DAY_PHRASE = new RegExp(
  '(?<![\\p{L}])(?:(на\\s+следующий\\s+(?:рабочий\\s+)?день)|' +
    '(в\\s+день\\s+(?:заказа|оплаты|обращения|заявки)|день\\s+в\\s+день|в\\s+тот\\s+же\\s+день))' +
    '(?![\\p{L}])',
  'giu',
);
/** Явно названный срок: «Срок доставки: 1-2 дня», «сроки изготовления - от 3 дней». */
const LABELLED_TERM =
  /(?<!\p{L})срок\p{L}*(?:\s+\p{L}+){0,2}?\s*[:-]?\s*(?:(?:от|до)\s+)?\d/iu;
/** Частота, а не срок: «7 дней в неделю», «24 часа в сутки». */
const FREQUENCY_AFTER = /^\s*(?:в|за)\s+(?:неделю|сутки|день|месяц|год)(?![\p{L}])/iu;

/** Основы слов списком: каждая - с начала слова (`\p{L}` перед ней нет). */
function stems(parts: readonly string[]): RegExp {
  return new RegExp(`(?<!\\p{L})(?:${parts.join('|')})`, 'iu');
}

/**
 * Носители сведений, а не товар (12.12): что можно «отправить» без поставки - документ, файл,
 * сведения, ответ. Срок их отправки - не срок поставки товара. Только как предмет глагола
 * отправки (`sendsInfo`): сами по себе каталог или фото бывают товаром. Слова - целиком (с
 * окончаниями), не начала слов: «фото» не «фотоальбомы», «видео» не «видеорегистраторы»,
 * «письмо» не «письменный». Описание товара - в единственном числе: один каталог клиенту -
 * сведения, «каталоги» - тираж, то есть товар. Список по смыслу:
 * - деловые бумаги: КП, коммерческое предложение, прайс, смета, договор, спецификация;
 * - описание товара: каталог, презентация, буклет, брошюра, фото, видео, визуализация, чертёж,
 *   эскиз, инструкция;
 * - файл и ссылка: файл, ссылка, pdf;
 * - сообщение: информация, сведения, письмо, сообщение, уведомление, трек-номер.
 */
const INFO_OBJECTS: readonly string[] = [
  'кп', 'коммерческ\\p{L}*\\s+предложени\\p{L}*', 'прайс(?:-лист)?\\p{L}{0,2}',
  'смет[аыуеой]{1,2}', 'договор\\p{L}{0,2}', 'спецификаци\\p{L}{1,2}',
  'каталог(?:а|у|ом|е)?', 'презентаци(?:я|и|ю|ей)', 'буклет(?:а|у|ом|е)?', 'брошюр(?:а|ы|у|ой|е)',
  'фото', 'фотографи\\p{L}{1,2}', 'видео', 'видеоролик\\p{L}{0,2}', 'визуализаци\\p{L}{1,2}',
  'черт[её]ж\\p{L}{0,2}', 'эскиз\\p{L}{0,2}', 'инструкци\\p{L}{1,2}',
  'файл\\p{L}{0,2}', 'ссылк\\p{L}{1,2}', 'pdf',
  'информаци\\p{L}{1,2}', 'сведени\\p{L}{1,2}', 'письм[оаеу]', 'письмом', 'сообщени\\p{L}{1,2}',
  'уведомлени\\p{L}{1,2}', 'трек(?:-номер\\p{L}{0,2})?',
];

/**
 * Слова о сроке и о другом, с видом. Основа - с начала слова. Списки - то, что сайты пишут о
 * сроке заказа, и то, о чём бывает число дней кроме него (замечания проверки 11.12).
 */
export const LEAD_CUES: ReadonlyArray<readonly [LeadStage | 'other', RegExp]> = [
  // Изготовление: «изготовим», «производство занимает», «выпуск тиража», «выполним заказ».
  // «производитель» и «выполненных заказов» - не о сроке.
  [
    'production',
    stems([
      'изготов', 'изготавл', 'производств(?:о|а|у|ом|е)(?!\\p{L})', 'производим', 'выпуск',
      'запуск', 'выполн(?!енн)', 'выполня', 'сдела[ею]м', 'напечата', 'печата[ею]м', 'нанес[её]м',
      'нанесени', 'отшив', 'пошив', 'сошь[её]м', 'готовност',
    ]),
  ],
  // «Отправьте заявку» - не отгрузка: только «отправка», «отправим», «отправляем».
  [
    'shipping',
    // «Сборка заказа - 3-5 дней»: подготовка к отгрузке (замер 11.12).
    stems([
      'отгру[зж]', 'отправ(?:к|им|ля|лен|ит)', 'комплектац', 'передади', 'переда[её]м',
      'сборк[аи]\\s+заказ',
    ]),
  ],
  ['delivery', stems(['достав', 'привез', 'привоз', 'курьер'])],
  // Общий срок: «срок поставки», «срок выполнения заказа», «поставим». Не «поставщик».
  ['supply', stems(['срок', 'постав(?!щик)', 'исполнени'])],
  // Не срок заказа: годность, гарантия, оплата и возврат, ответ и звонок, расчёт и макет,
  // акции, «на небольшой срок» (на какой срок, а не за какой).
  [
    'other',
    stems([
      'годност', 'хранени', 'гаранти', 'возврат', 'обмен', 'претенз', 'рекламац', 'ответ',
      'перезвон', 'свяж', 'звон', 'консульт', 'обработ', 'рассмотр', 'отсроч', 'рассроч', 'аренд',
      'эксплуатац', 'служб[аыи](?!\\p{L})', 'действ', 'оплат', 'предоплат', 'сч[её]т', 'отзыв',
      'подписк', 'пробн', 'регистрац', 'модерац', 'бронир', 'резерв', 'опыт', 'работаем',
      'на\\s+рынке', 'скидк', 'акци', 'бонус', 'кэшбэк', 'вакан', 'стаж',
      'на\\s+(?:\\p{L}+\\s+)?срок', 'расч[её]т', 'рассчита', 'просчит', 'разработ', 'подготов',
      'созда[её]м', 'образ[ец]', 'образц', 'макет', 'доработ', 'паспорт', 'документ', 'интервал',
      'ожидани', 'стоимост',
      // Документы, а не товар: «отправим КП/прайс/предложение за 1 час» (11.12). Каталог, фото
      // и файл сюда не входят: их печатают и шьют как товар («печать каталогов за 3 дня»); как
      // предмет отправки их ловит `sendsInfo`.
      'кп(?!\\p{L})', 'коммерческ', 'предложени', 'прайс', 'смет',
      // Свойства готового товара и действия покупателя: «срок реализации 90 дней», «свежесть
      // 5 дней», «держится 3 месяца», «отменить за 2 дня», «сообщите о браке».
      'реализац', 'свежест', 'употреб', 'держит', 'хранит', 'актуальн', 'отмен', 'изменени',
      'брак',
      // Чужие сроки для сравнения: «у конкурентов», «обычные поставщики».
      'конкурент', 'поставщик',
    ]),
  ],
];

/** Одно из этих слов в предложении - оно не о сроке заказа целиком (звонок, отзыв, гарантия). */
export const LEAD_SENTENCE_REJECT = stems([
  'перезвон', 'свяжемся', 'свяжется', 'ответим', 'отзыв', 'годност', 'гарантийн', 'возврат',
  'претенз', 'персональн', 'cookie', 'куки', 'домен', 'забрать', 'забор', 'хранени', '©',
  // Сравнение с чужими сроками: «у конкурентов изготовление от 2 недель».
  'конкурент',
  // Срок по финансовому условию, а не срок поставки: «залоговый срок 7 дней», депозит, рассрочка.
  'залог', 'депозит', 'рассрочк',
]);

/*
 * Получение посылки, а не поставка (179): сколько отправление лежит в отделении или пункте
 * выдачи, как его продлить и получить. Само по себе «отделение» или «пункт выдачи» не признак:
 * «доставка до пункта выдачи 2-3 дня» - срок поставки.
 */
const PICKUP_PLACE = stems(['отделени', 'пункт\\p{L}*\\s+выдач', 'пвз(?!\\p{L})', 'постамат']);
/** Срок продлевает получатель или по его истечении отправление вернут: это хранение. */
const STORAGE_TERM = stems([
  '(?:можно|можете|возможно)(?:\\s+\\p{L}+){0,2}?\\s+продлить',
  '(?:верн[её]т|вернут|возвращ)\\p{L}*\\s+(?:\\p{L}+\\s+)?(?:отправител|обратно|продавцу)',
  'у\\s+вас\\s+(?:есть|будет)\\s[^.!?]{0,40}(?:получить|забрать)',
]);
/** Отправление лежит или выдаётся получателю: вместе с местом выдачи это хранение. */
const WAITS_THERE = stems([
  'жд[её]т', 'ждут', 'будет\\s+(?:ждать|лежать)', 'лежит', 'лежат', 'дожида',
  'ожида(?:ет|ют)\\s+(?:вас|получател|выдач|в\\s)',
  '(?:можно|нужно|необходимо|надо)(?:\\s+\\p{L}+){0,2}?\\s+получить[^.!?]{0,60}в\\s+течение',
  'получить(?:\\s+\\p{L}+){0,4}?\\s+можно\\s+в\\s+течение',
]);
/** «Через» прямо перед сроком: это срок прибытия. */
const ARRIVES_AFTER = /(?<!\p{L})через\s+$/iu;
/**
 * Разговор о получении: признак только для голого «срока» без своего действия («базовый срок -
 * 15 дней»). «Срок доставки: 5 дней, выдача по паспорту» остаётся сроком доставки, «срок
 * поставки 14 дней» под «получением в пункте выдачи» - сроком поставки.
 */
const RECEIPT = stems([
  'паспорт', 'код\\p{L}*\\s+из\\s+(?:смс|sms)', '(?:смс|sms)[-\\s]код', 'код\\p{L}*\\s+получени',
  'получ\\p{L}*\\s+(?:посылк|отправлени)',
]);
const HANDOVER = stems(['получ', 'выдач', 'выда[юёе]', 'вручени']);

/**
 * Слово о самой поставке: срок после него - про заказ, даже если рядом сказано о выдаче
 * («доставим в отделение за 5 дней», «срок поставки 14 дней»). «Доставленный» - уже привезён.
 */
const SUPPLY_ACTION = stems([
  'достав(?!ленн)', 'привез', 'привоз', 'постав(?!щик|ленн)', 'отгру[зж]', 'отправ(?!лени)',
  'изготов', 'производ', 'исполнени', 'выполн',
]);

/**
 * Уже случившееся действие («доставлено в отделение», «отправили», «после доставки»): срок после
 * него не про то, когда привезут. «Будет доставлен» - ещё впереди. Только для выбора между
 * хранением и поставкой.
 */
const DONE_ACTION = new RegExp(
  '(?<!(?<!\\p{L})(?:будет|будут|быть)(?:\\s+\\p{L}+){0,2}\\s+)(?<!\\p{L})' +
    '(?:(?:достав|отправ|прив[её]з)(?:лен[аоы]?|ил[аи]?|[её]н[аоы]?|ли)(?!\\p{L})(?!\\s+будет)' +
    '|(?<=(?<!\\p{L})после\\s+)доставки)',
  'iu',
);

/** Места в тексте, где стоит совпадение шаблона. */
function positionsOf(pattern: RegExp, text: string): number[] {
  return [...text.matchAll(new RegExp(pattern.source, 'giu'))].map((match) => match.index);
}

/**
 * Этот срок - хранение посылки, а не поставка. Судится каждый срок отдельно: его определяет
 * ближайшее перед ним слово (о хранении или о поставке), а если перед ним таких нет -
 * ближайшее после. Иначе настоящий срок доставки пропадал вместе с соседним сроком хранения.
 */
function isStorageTerm(text: string, duration: { start: number; end: number }): boolean {
  // «Через 2 дня заказ будет ждать в пункте выдачи» - как раз срок доставки.
  if (ARRIVES_AFTER.test(text.slice(0, duration.start))) return false;
  const storage = [
    ...positionsOf(STORAGE_TERM, text),
    ...(PICKUP_PLACE.test(text) ? positionsOf(WAITS_THERE, text) : []),
  ];
  if (storage.length === 0) return false;
  const done = new Set(positionsOf(DONE_ACTION, text));
  const supply = positionsOf(SUPPLY_ACTION, text).filter((at) => !done.has(at));
  const marks = [
    ...storage.map((at) => ({ at, waits: true })),
    ...supply.map((at) => ({ at, waits: false })),
  ].sort((a, b) => a.at - b.at);
  const near =
    marks.filter((mark) => mark.at < duration.start).at(-1) ??
    marks.find((mark) => mark.at >= duration.end);
  return near?.waits === true;
}

/** Текст о хранении отправления целиком: так судятся заголовки и соседние строки. */
function isStorageText(text: string): boolean {
  if (STORAGE_TERM.test(text)) return true;
  return PICKUP_PLACE.test(text) && WAITS_THERE.test(text);
}

/** Текст о получении отправления: голый «срок» в нём или сразу после него - не поставка. */
function isReceiptText(text: string): boolean {
  return (
    RECEIPT.test(text) ||
    isStorageText(text) ||
    (PICKUP_PLACE.test(text) && HANDOVER.test(text))
  );
}

/**
 * Дата новости или отзыва рядом со сроком: «12.03.2021», «5 мая 2026», «март 2024». Год без дня
 * и месяца («работаем с 2010 года») - не дата публикации и срок не отменяет.
 */
export const LEAD_DATE = new RegExp(
  '(?<!\\d)\\d{1,2}[./]\\d{1,2}[./](?:19|20)?\\d{2}(?!\\d)|(?<!\\p{L})(?:январ|феврал|март|' +
    'апрел|ма[яй]|июн|июл|август|сентябр|октябр|ноябр|декабр)\\p{L}*\\s+(?:19|20)\\d{2}',
  'iu',
);

/** Признак отзыва рядом со сроком (заголовок, звёзды): это слова покупателя. */
export const LEAD_REVIEW =
  /(?<!\p{L})(?:отзыв|review|новост|благодарн|кейс|портфолио|нам\s+пишут)|[★☆]/iu;
/** Сколько строк до и после срока проверяется на отзыв и дату. */
export const REVIEW_CONTEXT_LINES = 3;

/** Сроки без цифры: «по согласованию», «индивидуально», «зависят от тиража». */
export const LEAD_NEGOTIABLE = stems([
  'по\\s+согласованию', 'согласовыва', 'оговарива', 'обсужда', 'индивидуальн', 'зависят?\\s+от',
  'уточня\\p{L}*\\s+у\\s+менеджер',
]);

/** Где действует срок: «по Москве», «по Москве и МО», «по России», «по Краснодару», «за МКАД». */
export const LEAD_REGION = new RegExp(
  '(?<!\\p{L})(?:[Пп]о|[Вв]|[Вв]\\s+пределах|[Вв]нутри|[Вв]\\s+черте|[Зз]а|[Дд]ля)\\s+' +
    '(?:всей\\s+)?' +
    '(?:МКАД|Москв\\p{L}*(?:\\s+и\\s+(?:МО|Московск\\p{L}*\\s+област\\p{L}*|област\\p{L}*))?|' +
    'МО(?!\\p{L})|СПб|Санкт-Петербург\\p{L}*|Петербург\\p{L}*|Росси\\p{L}*|РФ(?!\\p{L})|' +
    'регион\\p{L}*|област\\p{L}*|город\\p{L}*|г\\.\\s?\\p{Lu}[\\p{L}-]+|\\p{Lu}\\p{Ll}[\\p{L}-]+)' +
    '|(?<!\\p{L})[Вв]\\s+(?:регионы|другие\\s+города)',
  'u',
);

/** Условие срока: «после оплаты», «с момента согласования», «при наличии», «до 500 шт». */
export const LEAD_CONDITION = new RegExp(
  '(?<!\\p{L})(?:после|с\\s+момента|с\\s+даты)\\s+[^.,;:!?()|]{3,60}' +
    '|(?<!\\p{L})при\\s+(?:наличии|заказе|тираже|условии|оплате)[^.,;:!?()|]{0,50}' +
    '|(?<!\\p{L})(?:до|от|свыше|более)\\s+\\d[\\d ]*\\s*' +
    '(?:шт|штук|экз|бутыл|единиц|ед\\.|издели|кг|упаков|пачек|коробок)[\\p{L}.]*' +
    '|(?<!\\p{L})(?:срочн|экспресс)\\p{L}*(?:\\s+(?:заказ|изготовлени|брендировани|печат)\\p{L}*)?',
  'iu',
);

/** Особый срочный заказ: «срочный заказ», «экспресс-изготовление». */
const URGENT = /(?<!\p{L})(?:срочн|экспресс)[\p{L}-]*(?:\s+(?:заказ|изготовлени|печат)\p{L}*)?/iu;
/** Ответ говорит об обычном сроке: срочность вопроса или заголовка на него не переносится. */
const ORDINARY = /(?<!\p{L})(?:обычн|стандартн)/iu;
/**
 * Заголовок или вопрос о срочности: сама пометка («Срочный заказ», «Экспресс-изготовление»)
 * либо строка с «?», «:». Ряд слов после пометки - меню, а не заголовок.
 */
const URGENT_HEADING = new RegExp(
  '^(?:срочн|экспресс)\\p{L}*(?:[\\s-]+(?:заказ|изготовлени|печат|производств|доставк)\\p{L}*)?' +
    '\\s*$|[?:]\\s*$',
  'iu',
);
/** «Экспресс-доставка», «срочный курьер»: срочность перевозки, а не изготовления и отгрузки. */
const DELIVERY_URGENT = /(?<!\p{L})(?:срочн|экспресс)\p{L}*[\s-]+(?:доставк|курьер)\p{L}*/giu;
/**
 * «Доставка», «курьером» после пометки: пометка стоит отдельным пунктом и к цифре не
 * относится. Глагол («доставим за 1 день») продолжает пометку, а не начинает новую строку.
 */
const DELIVERY_WORD = /(?<!\p{L})(?:доставк|курьер)/iu;

/**
 * Текст без чужой срочности доставки (пробелы той же длины): у изготовления, отгрузки и общего
 * срока она не в счёт, у доставки - только если между ней и цифрой нет другого слова о доставке.
 */
function ownUrgency(text: string, stage: LeadStage): string {
  return text.replace(DELIVERY_URGENT, (phrase: string, at: number) => {
    const tail = text.slice(at + phrase.length).split(/\d/u)[0] ?? '';
    return stage === 'delivery' && !DELIVERY_WORD.test(tail) ? phrase : ' '.repeat(phrase.length);
  });
}

/** Строка - только пометка срочности, без срока: ссылкой она бывает пунктом меню. */
export function isUrgentLabel(line: string): boolean {
  return URGENT.test(line) && durationsOf(normalizeLeadText(line)).length === 0;
}

/** Пометки очистки, ссылки и почта: такая цитата не берётся. */
const FORBIDDEN = /[[\]@]|https?:\/\/|www\./iu;

/**
 * Текст к разбору: пробелы (nbsp, узкие), минус и тире между числами, «в течении», склейка
 * слова и числа из соседних ячеек, «2-х», числительные словами, «суток-двое». Смысл не
 * меняется, длина - почти: цитата берётся из приведённого текста.
 */
export function normalizeLeadText(text: string): string {
  return (
    text
      // Сущности, которые не раскрыла очистка разметки («1&minus;2 дня»).
      .replace(/&(?:minus|ndash|mdash|#8722|#8211|#8212);/giu, '-')
      .replace(/&(?:nbsp|#160);/giu, ' ')
      .replace(/[\u00A0\u2007\u2009\u200A\u202F\u205F\u3000]/gu, ' ')
      .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/gu, '')
      // «3−5», «3 – 5», «3—5»: любой знак тире или минуса между числами - дефис.
      .replace(/(\d)\s*[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D-]\s*(?=\d)/gu, '$1-')
      .replace(/(?<!\p{L})в\s+течени[ие](?!\p{L})/giu, 'в течение')
      // Склейка ячеек: «Краснодару1–2 рабочих дня», «3дня».
      .replace(/(\p{Ll})(\d)/gu, '$1 $2')
      .replace(/(\d)(?=(?:час|сут|дн|день|недел|месяц)\p{L}*)/giu, '$1 ')
      // «2-х», «5-ти», «7-ми» - падежные окончания у цифр.
      .replace(/(\d)-(?:х|ти|ми|и|ух|ех|ёх)(?!\p{L})/giu, '$1')
      .replace(/(?<!\p{L})(сутки|суток)[\s-]+двое(?!\p{L})/giu, '1-2 суток')
      .replace(/(?<!\p{L})(день|дня)[\s-]+два(?!\p{L})/giu, '1-2 дня')
      .replace(/(?<!\p{L})(неделю|недели)[\s-]+две(?!\p{L})/giu, '1-2 недели')
      .replace(NUMBER_WORD, (word: string) => numberOf(word) ?? word)
      .replace(/(\d)\s*-\s*(?=\d)/gu, '$1-')
      .replace(/[^\S\n]+/gu, ' ')
      .trim()
  );
}

function numberOf(word: string): string | undefined {
  return NUMBER_WORDS.find(([pattern]) => pattern.test(word))?.[1];
}

/** Длительность в днях по числу и единице; вне пределов - `undefined`. */
function toDays(value: number, unit: string, qualifier: string): number | undefined {
  // Банковские дни - срок оплаты, а не заказа.
  if (/банковск/iu.test(qualifier)) return undefined;
  const lower = unit.toLowerCase();
  if (lower.startsWith('час')) {
    return value > LEAD_MAX_HOURS || value === 0 ? undefined : value / HOURS_PER_DAY;
  }
  const days = lower.startsWith('недел')
    ? value * DAYS_PER_WEEK
    : lower.startsWith('мес')
      ? value * DAYS_PER_MONTH
      : value;
  return days > LEAD_MAX_DAYS || value === 0 ? undefined : days;
}

/** Найденная в тексте длительность. */
interface Duration {
  start: number;
  end: number;
  minDays: number;
  maxDays: number;
}

/** Длительности текста (приведённого); сомнительные отброшены. */
export function durationsOf(text: string): Duration[] {
  const found: Duration[] = [];
  for (const match of text.matchAll(DURATION)) {
    const [whole, fromA, toA, fromB, toB, qualifier = '', unit = ''] = match;
    const low = Number(fromA ?? fromB);
    const high = Number(toA ?? toB ?? low);
    const start = match.index;
    const end = start + whole.length;
    if (FREQUENCY_AFTER.test(text.slice(end))) continue;
    // «на 2-3 дня», «запас на 1-3 месяца» - на какой срок, а не за какой.
    if (/(?<!\p{L})на\s+$/iu.test(text.slice(0, start))) continue;
    // «с 10 до 19 часов» - часы работы, а не срок.
    if (/(?<!\p{L})с\s+\d{1,2}(?:[.:]\d{2})?\s*до\s*$/iu.test(text.slice(0, start))) continue;
    const minDays = toDays(low, unit, qualifier);
    const maxDays = toDays(high, unit, qualifier);
    if (minDays === undefined || maxDays === undefined || maxDays < minDays) continue;
    found.push({ start, end, minDays, maxDays });
  }
  for (const match of text.matchAll(DAY_PHRASE)) {
    const days = match[1] === undefined ? 0 : 1;
    const start = match.index;
    found.push({ start, end: start + match[0].length, minDays: days, maxDays: days });
  }
  return found.sort((a, b) => a.start - b.start);
}

/** Слово о сроке или о другом с местом в тексте. */
interface Cue {
  stage: LeadStage | 'other';
  start: number;
  end: number;
}

/** Между словами только окончание первого и пробел: одно словосочетание (второе - строчное). */
const SAME_PHRASE = /^\p{L}{0,4}[^\S\n]+$/u;

function cuesOf(text: string): Cue[] {
  const cues: Cue[] = [];
  for (const [stage, pattern] of LEAD_CUES) {
    const global = new RegExp(pattern.source, 'giu');
    for (const match of text.matchAll(global)) {
      cues.push({ stage, start: match.index, end: match.index + match[0].length });
    }
  }
  // Слово о другом поглощает слово вида внутри себя («на небольшой срок») и подчиняет слово
  // сразу за собой («интервал доставки», «стоимость отгрузки»): это не срок заказа.
  const others = cues.filter((cue) => cue.stage === 'other');
  const subordinate = (cue: Cue): boolean =>
    others.some(
      (other) =>
        (other.start <= cue.start && other.end >= cue.end) ||
        (other.end <= cue.start &&
          SAME_PHRASE.test(text.slice(other.end, cue.start)) &&
          /\p{Ll}/u.test(text.charAt(cue.start))),
    );
  return cues
    .map((cue): Cue =>
      cue.stage !== 'other' && (subordinate(cue) || notOwnAction(text, cue))
        ? { ...cue, stage: 'other' }
        : cue,
    )
    .sort((a, b) => a.start - b.start);
}

/**
 * Слово вида - не действие, срок которого назван (11.12):
 * - точка отсчёта или предмет чужого действия: «после изготовления», «до отгрузки», «при
 *   доставке», «заказы на изготовление», «предоплата за производство»;
 * - глагол прошедшего времени: «изготовили за 3 дня» - рассказ о прошлом заказе (отзыв, кейс,
 *   новость), а не обещание срока.
 */
function notOwnAction(text: string, cue: Cue): boolean {
  if (REFERENCE_BEFORE.test(text.slice(Math.max(0, cue.start - 20), cue.start))) return true;
  if (cue.stage === 'shipping' && sendsInfo(text, cue)) return true;
  const word = /^\p{L}+/u.exec(text.slice(cue.start))?.[0] ?? '';
  return cue.stage !== 'supply' && PAST_VERB.test(word);
}

/**
 * «Отправим каталог», «передадим вам ссылку», «отправка трек-номера»: предмет отправки -
 * носитель сведений, а не товар. Только у глаголов отправки и передачи: «отгружаем» - всегда
 * товар. Предмет - слова сразу после глагола (местоимение пропускается), до первого предлога,
 * знака препинания или цифры: в «отправим заказ по договору» договор - основание, не предмет.
 */
function sendsInfo(text: string, cue: Cue): boolean {
  const tail = text.slice(cue.start).split(/[.,;:!?()|·•\d]/u)[0] ?? '';
  const [verb = '', ...rest] = tail.match(/[\p{L}-]+/gu) ?? [];
  if (!SEND_VERB.test(verb)) return false;
  const object: string[] = [];
  for (const word of rest) {
    if (PREPOSITION.test(word) || object.length >= OBJECT_WORDS_MAX) break;
    if (!PRONOUN.test(word)) object.push(word);
  }
  return INFO_OBJECT.test(object.join(' '));
}

/** Глагол отправки или передачи (не «отгрузка»: отгружают товар). */
const SEND_VERB = /^(?:отправ|переда)/iu;
/** Предлог: дальше - основание, способ или адресат, а не предмет отправки. */
const PREPOSITION =
  /^(?:по|согласно|с|со|в|во|на|для|через|после|до|при|за|от|к|ко|из|о|об|про|без|вместе)$/iu;
/** Кому отправляют: «вам», «клиенту» - не предмет. */
const PRONOUN = /^(?:вам|вас|тебе|им|ему|ей|клиент\p{L}*|покупател\p{L}*|заказчик\p{L}*)$/iu;
/** Сколько слов предмета смотреть: «коммерческое предложение» - два слова. */
const OBJECT_WORDS_MAX = 3;

/** Слово (или пара слов) списка целиком: без продолжения буквами или дефисом. */
const INFO_OBJECT = new RegExp(`(?<![\\p{L}-])(?:${INFO_OBJECTS.join('|')})(?![\\p{L}-])`, 'iu');

/** Предлог перед словом вида: оно - точка отсчёта или предмет, а не действие со сроком. */
const REFERENCE_BEFORE =
  /(?<!\p{L})(?:после|до|перед|при|на|за|с\s+момента|со\s+дня|с\s+даты)\s+$/iu;
/** Окончание глагола прошедшего времени: «изготовил(и/а)», «доставили», «сделали». */
const PAST_VERB = /\p{L}{3,}(?:[аеиоуяыю]л|[аеиоуяыю]л[аио]|[аеиоуяыю]лись|[аеиоуяыю]лся)$/iu;

/**
 * О чём длительность: ближайшее слово перед ней (не дальше `LEAD_CUE_BEFORE_CHARS`, между ними
 * нет другой длительности). Перед цифрой слова нет - слово сразу после неё, без знаков
 * препинания и не дальше одного слова («24 часа минимальный срок заказа»): подпись самой
 * цифры. «Срок» перед уточнением («срок изготовления») уступает уточнению.
 */
function topicOf(
  text: string,
  duration: Duration,
  durations: readonly Duration[],
): { cue: Cue; after: boolean } | null {
  const cues = cuesOf(text);
  const otherDuration = (from: number, to: number): boolean =>
    durations.some((item) => item !== duration && item.start >= from && item.end <= to);
  const before = cues
    .filter(
      (cue) =>
        cue.end <= duration.start &&
        duration.start - cue.end <= LEAD_CUE_BEFORE_CHARS &&
        !otherDuration(cue.end, duration.start),
    )
    .at(-1);
  if (before !== undefined) return { cue: refine(before, cues), after: false };
  const after = cues.find((cue) => {
    if (cue.start < duration.end) return false;
    const gap = text.slice(duration.end, cue.start);
    const words = gap.match(/\p{L}+/gu) ?? [];
    return gap.length <= LEAD_CUE_AFTER_CHARS && words.length <= 1 && !/[.,;:!?()|·•]/u.test(gap);
  });
  if (after === undefined) return null;
  // Подпись о другом («Изготовление образца», «хранение»): цифра не о сроке заказа.
  if (cuesOf(tightLabel(text, after)).some((cue) => cue.stage === 'other')) return null;
  return { cue: refine(after, cues), after: true };
}

/** Слово перед цифрой, без которого срок меняет смысл: «от 3 дней» - не «3 дня». */
const BOUND_BEFORE =
  /(?<!\p{L})(?:от|до|за|около|всего|не\s+более|не\s+менее|в\s+течение)\s+$/iu;

/** Подпись после цифры в короткой цитате не длиннее, знаков. */
const TIGHT_LABEL_MAX_CHARS = 40;

/** Короткая цитата «цифра и подпись после неё»: от слова-границы до конца подписи. */
function tightQuote(text: string, duration: Duration, cue: Cue): string {
  const head = text.slice(0, duration.start);
  const bound = BOUND_BEFORE.exec(head);
  const start = bound === null ? duration.start : duration.start - bound[0].length;
  return text.slice(start, cue.start + tightLabel(text, cue).length).trim();
}

/** Подпись с этого слова: до знака препинания, цифры или слова с большой буквы (новый блок). */
function tightLabel(text: string, cue: Cue): string {
  const tail = text.slice(cue.start, cue.start + TIGHT_LABEL_MAX_CHARS);
  const stop = tail.slice(1).search(/[.,;:!?()|·•\d]|\s\p{Lu}/u);
  return stop < 0 ? tail : tail.slice(0, stop + 1);
}

/** «Срок» сразу перед словом вида («срок изготовления», «сроки доставки») - вид этого слова. */
function refine(cue: Cue, cues: readonly Cue[]): Cue {
  if (cue.stage !== 'supply') return cue;
  const next = cues.find((other) => other.start > cue.start && other.start - cue.end <= 3);
  return next !== undefined && next.stage !== 'supply' ? next : cue;
}

/** Вид из подписи без цифры (`null` - подпись не о сроке или говорит о другом). */
function labelStage(label: string): LeadStage | null {
  const cues = cuesOf(label);
  if (cues.length === 0 || cues.some((cue) => cue.stage === 'other')) return null;
  const [first] = cues;
  if (first === undefined) return null;
  const { stage } = refine(first, cues);
  return stage === 'other' ? null : stage;
}

/** Голая цифра: строка - длительность и не больше двух служебных слов. */
function isBareValue(text: string): boolean {
  const durations = durationsOf(text);
  if (durations.length !== 1) return false;
  const [only] = durations;
  if (only === undefined) return false;
  const rest = `${text.slice(0, only.start)} ${text.slice(only.end)}`;
  const words = rest.match(/\p{L}+/gu) ?? [];
  return words.length <= BARE_EXTRA_WORDS_MAX && words.every((word) => word.length <= 7);
}

/** Строка-подпись: короткая, без цифры срока, со словом о сроке. */
function isLabel(text: string | undefined): boolean {
  if (text === undefined || text.length > LEAD_LABEL_MAX_CHARS) return false;
  return durationsOf(text).length === 0 && labelStage(text) !== null;
}

/** Регион и условие из цитаты; регион - только рядом со словом о доставке или отгрузке. */
/** Слово после предлога - время или порядок, а не место. */
const NOT_PLACE =
  /\s(?:день|дни|дня|сутки|суток|час\p{L}*|недел\p{L}*|месяц\p{L}*|следующ\p{L}*|тот)$/iu;

function detailsOf(
  quote: string,
  near: string,
  stage: LeadStage,
): Pick<LeadFinding, 'region' | 'condition'> {
  // Текст прописными («ПО МОСКВЕ»): регион ищется в записи с большой буквы только в начале
  // слова; длина та же, вырезается исходный текст.
  const caps = quote === quote.toUpperCase();
  const words = caps
    ? quote.toLowerCase().replace(/(?<!\p{L})\p{L}/gu, (letter) => letter.toUpperCase())
    : quote;
  const match = LEAD_REGION.exec(words);
  // «В ДЕНЬ ЗАКАЗА», «ЗА СУТКИ» - время, а не место.
  const found = match !== null && NOT_PLACE.test(match[0]) ? null : match;
  const region =
    found === null ? undefined : quote.slice(found.index, found.index + found[0].length).trim();
  // Условие начинается в своей части цитаты (`near` - её начало до следующего слова вида), но
  // может её продолжать: «после дня отгрузки заказа». Обрезается до следующего блока строки.
  const conditionMatch = LEAD_CONDITION.exec(ownUrgency(quote, stage));
  const raw =
    conditionMatch !== null && conditionMatch.index < near.length
      ? conditionMatch[0].trim()
      : undefined;
  // Текст целиком прописными: большая буква не начинает нового блока.
  const rawCaps = raw === undefined || raw === raw.toUpperCase();
  const cut = rawCaps ? -1 : raw.slice(1).search(/\s\p{Lu}/u);
  const condition = raw === undefined || cut < 0 ? raw : raw.slice(0, cut + 1);
  return {
    ...(region === undefined ? {} : { region: region.slice(0, CONDITION_MAX_CHARS) }),
    ...(condition === undefined ? {} : { condition: condition.slice(0, CONDITION_MAX_CHARS) }),
  };
}

/** Цитату можно показать: длина, без ссылок, почты, сведений о людях и ПДн. */
export function isShowableQuote(quote: string): boolean {
  if (quote.length < LEAD_QUOTE_MIN_CHARS || quote.length > LEAD_QUOTE_MAX_CHARS) return false;
  if (FORBIDDEN.test(quote) || isAboutPerson(quote)) return false;
  try {
    // Очистка что-то пометила (телефон, ФИО, адрес) - цитату не берём целиком.
    return sanitizeWebPageText(quote).text === quote;
  } catch {
    return false;
  }
}

/** Предложение о сроке не годится целиком: дата новости, отзыв, звонок, гарантия. */
function rejectedSentence(text: string): boolean {
  // Вопрос («Доставляете ли за 1 день?») - не утверждение: ответ стоит рядом и берётся сам.
  if (/\?\s*$/u.test(text)) return true;
  return LEAD_DATE.test(text) || LEAD_SENTENCE_REJECT.test(text);
}

/**
 * Кусок длинного предложения вокруг цифры и слова о сроке: от границы части (запятая, точка с
 * запятой, двоеточие, тире) до следующей. Короткое предложение - целиком.
 */
function clauseAround(text: string, from: number, to: number): string {
  if (text.length <= LEAD_QUOTE_MAX_CHARS) return text;
  const head = text.slice(0, from);
  const startAt = Math.max(head.lastIndexOf(', '), head.lastIndexOf('; '), head.lastIndexOf(': '));
  const tail = text.slice(to).search(/[;.!?]\s|,\s(?=\p{Lu})/u);
  const start = startAt < 0 ? 0 : startAt + 2;
  const end = tail < 0 ? text.length : to + tail + 1;
  return text.slice(start, end).trim();
}

/** Предложения строки: длинные строки делятся по концу предложения. */
function sentencesOf(line: string): string[] {
  return line
    .split(/(?<=[\p{L}\p{N})»"]{2,}[.!?])\s+(?=[\p{Lu}\d«"])/u)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/** Слова о срочности из заголовка или вопроса перед сроком. */
function urgencyOf(lead: string | undefined): string | undefined {
  if (lead === undefined || lead.length > LEAD_LABEL_MAX_CHARS) return undefined;
  if (!URGENT_HEADING.test(lead) || durationsOf(lead).length > 0) return undefined;
  return lead;
}

/** Находка с пометкой срочности из `lead` в условии (если её там ещё нет). */
function asUrgent(item: LeadFinding, lead: string | undefined): LeadFinding {
  if (lead === undefined || item.negotiable) return item;
  // Заголовок без «?» и «:» читается вместе с цитатой: «Доставка 3 дня» под пунктом меню
  // «Экспресс-доставка» - обычный срок.
  const context = /[?:]\s*$/u.test(lead) ? lead : `${lead} ${item.quote}`;
  const match = URGENT.exec(ownUrgency(context, item.stage));
  if (match === null || match.index >= lead.length) return item;
  const urgent = match[0];
  if (URGENT.test(item.condition ?? '') || ORDINARY.test(item.quote)) return item;
  const condition = item.condition === undefined ? urgent : `${urgent}, ${item.condition}`;
  return { ...item, condition: condition.slice(0, CONDITION_MAX_CHARS) };
}

/**
 * Та же цифра изготовления или общего срока в другом месте страницы названа срочной
 * («срочный заказ выполним за 24 часа») - и здесь это срочный срок, а не обычный.
 */
function spreadUrgency(found: readonly LeadFinding[]): LeadFinding[] {
  const isUrgent = (item: LeadFinding): boolean => URGENT.test(item.condition ?? '');
  const sameTerm = (a: LeadFinding, b: LeadFinding): boolean =>
    STAGE_RANK[a.stage] === 0 &&
    STAGE_RANK[b.stage] === 0 &&
    a.minDays === b.minDays &&
    a.maxDays === b.maxDays;
  return found.map((item) => {
    const twin = found.find((other) => isUrgent(other) && sameTerm(other, item));
    const urgent = URGENT.exec(twin?.condition ?? '')?.[0];
    return asUrgent(item, urgent === undefined ? undefined : `${urgent}:`);
  });
}

/** Вид из заголовка «Сроки ...»; `null` - строка не такой заголовок. */
function headingStage(line: string): LeadStage | null {
  if (line.length > LEAD_LABEL_MAX_CHARS || !HEADING_START.test(line)) return null;
  // Длинный ряд слов - меню или шапка таблицы по городам, а не заголовок блока.
  if ((line.match(/[\p{L}-]+/gu) ?? []).length > HEADING_WORDS_MAX) return null;
  if (durationsOf(line).length > 0 || rejectedSentence(line) || isStorageText(line)) return null;
  if (LEAD_ROW_OFF_TOPIC.test(line)) return null;
  const cues = cuesOf(line);
  if (cues.some((cue) => cue.stage === 'other')) return null;
  const stages = new Set(cues.map((cue) => cue.stage).filter((stage) => stage !== 'supply'));
  const [only] = stages;
  // «Сроки изготовления и доставки» - общий срок; два действия без «и» - меню.
  if (stages.size > 1) return /\sи\s|\//u.test(line) ? 'supply' : null;
  if (only !== undefined && only !== 'other') return only;
  // Без действия - только сам срок заказа: «Сроки проведения» и подобное не берутся.
  return GENERAL_HEADING.test(line) ? 'supply' : null;
}

/**
 * «Сроки ...», «Наши сроки ...», «Минимальные сроки ...»: перед «срок» - только определение
 * («Город Срок доставки» - шапка таблицы, а не заголовок).
 */
const HEADING_START = /^(?:\p{L}+(?:ые|ие|ый|ий|и)\s+)?сроки?(?!\p{L})/iu;
/** Слов в заголовке блока не больше: «Наши сроки изготовления и доставки» - пять. */
const HEADING_WORDS_MAX = 5;
/** Заголовок общего срока целиком. */
const GENERAL_HEADING =
  /^(?:\p{L}+\s+)?сроки?(?:\s+(?:выполнения|исполнения|поставки|заказов?|работ))*\s*:?$/iu;

/**
 * О чём строка таблицы со своим сроком, но не о сроке заказа. По смыслу, а не по сайтам:
 * получение покупателем (сколько хранят и когда забрать), предложение продавца (сколько оно
 * действует), проба вместо заказа, услуги после покупки. Только для строк под заголовком и
 * голой цифры с подписью: своего слова о сроке у них нет, судить больше не по чему.
 */
export const LEAD_ROW_OFF_TOPIC = stems([
  // получение покупателем
  'самовыв', 'забрать', 'забер', 'забира', 'выдач', 'брон[ьи](?!\\p{L})',
  // предложение продавца
  'распродаж', 'ликвидац', 'акци', 'скидк',
  // проба вместо заказа
  'тест', 'пробн', 'примерк', 'демо',
  // после покупки
  'возврат', 'обмен', 'ремонт', 'обслуживан', 'гаранти',
]);

/** Служебные слова при цифре: строка только из них и цифры не называет, чей это срок. */
const VALUE_FILLER = /^(?:от|до|за|в|течение|около|всего|не|более|менее|ориентировочно|и)$/iu;

/** Строка - одна цифра срока без названия позиции. */
function isValueOnly(line: string): boolean {
  const durations = durationsOf(line);
  if (durations.length !== 1) return false;
  const [only] = durations;
  const rest = `${line.slice(0, only?.start)} ${line.slice(only?.end)}`;
  return (rest.match(/\p{L}+/gu) ?? []).every((word) => VALUE_FILLER.test(word));
}

/** Строка может быть названием позиции в ячейке таблицы: короткая, без цифры и слов о сроке. */
function isNameLine(line: string | undefined): boolean {
  if (line === undefined || line.length > LEAD_LABEL_MAX_CHARS) return false;
  return durationsOf(line).length === 0 && cuesOf(line).length === 0 && !/\?\s*$/u.test(line);
}

/** Строка блока под заголовком: цифры есть, своего слова о сроке или о другом нет. */
function headingRow(heading: string, stage: LeadStage, row: string): LeadFinding | undefined {
  if (LEAD_ROW_OFF_TOPIC.test(row)) return undefined;
  if (row.length > LEAD_ROW_MAX_CHARS || rejectedSentence(row)) return undefined;
  const durations = durationsOf(row);
  if (durations.length === 0 || cuesOf(row).length > 0) return undefined;
  if (durations.some((item) => isStorageTerm(row, item))) return undefined;
  const quote = `${heading} ${row}`;
  if (!isShowableQuote(quote)) return undefined;
  return {
    quote,
    stage,
    negotiable: false,
    ...stageDetails(stage, quote),
    minDays: Math.min(...durations.map((item) => item.minDays)),
    maxDays: Math.max(...durations.map((item) => item.maxDays)),
  };
}

/** Разбор блоков под заголовками «Сроки ...». */
interface HeadingBlocks {
  /** Номер строки -> находка. */
  rows: Map<number, LeadFinding>;
  /** Голые цифры таблицы, чью позицию не установить: срок товара не выдаётся за общий. */
  orphans: Set<number>;
}

/**
 * Строки под заголовком «Сроки ...». Блок кончается на абзаце, вопросе, строке со своим словом
 * о сроке или о другом и на двух строках без цифры подряд. Таблица отдельными блоками: «название,
 * цифра» - название идёт в цитату; «цифра, название» - чья цифра, неясно, такие не берутся.
 */
function headingBlocks(lines: readonly string[]): HeadingBlocks {
  const rows = new Map<number, LeadFinding>();
  const orphans = new Set<number>();
  lines.forEach((heading, at) => {
    const stage = headingStage(heading);
    if (stage === null) return;
    const namesFirst = isNameLine(lines[at + 1]);
    let name: string | undefined;
    let gap = 0;
    for (let index = at + 1; index <= at + LEAD_HEADING_ROWS_MAX; index += 1) {
      const row = lines[index];
      if (row === undefined || cuesOf(row).length > 0 || /\?\s*$/u.test(row)) break;
      if (durationsOf(row).length === 0) {
        gap += 1;
        if (gap > HEADING_GAP_MAX || !isNameLine(row) || LEAD_ROW_OFF_TOPIC.test(row)) break;
        name = row;
        continue;
      }
      gap = 0;
      let title = heading;
      if (isValueOnly(row)) {
        const table = isNameLine(lines[index + 1]) && isValueOnly(lines[index + 2] ?? '');
        if (namesFirst && name !== undefined) title = `${heading} ${name}`;
        else if (namesFirst || name !== undefined || table) {
          orphans.add(index);
          name = undefined;
          continue;
        }
      }
      name = undefined;
      const finding = headingRow(title, stage, row);
      // С названием позиции цифра берётся только вместе с ним.
      if (title !== heading) orphans.add(index);
      if (finding !== undefined) rows.set(index, finding);
    }
  });
  return { rows, orphans };
}

/**
 * Подпись при голой цифре повторяется с разными значениями (карточки товаров: «название, срок
 * изготовления, цифра») - это сроки разных позиций, а названия в паре нет.
 */
function perItemLabels(paired: ReadonlyArray<readonly [string, LeadFinding]>): Set<LeadFinding> {
  const terms = new Map<string, Set<string>>();
  for (const [label, item] of paired) {
    const own = terms.get(label) ?? new Set<string>();
    terms.set(label, own.add(`${item.minDays}-${item.maxDays}`));
  }
  return new Set(
    paired.filter(([label]) => (terms.get(label)?.size ?? 0) > 1).map(([, item]) => item),
  );
}

/**
 * Сроки одной строки (предложения), без подписей из соседних строк. `previous` - предложение
 * или строка перед ним: по ним голый «срок» узнаётся как срок получения посылки.
 */
function inlineFindings(sentence: string, previous = ''): LeadFinding[] {
  if (rejectedSentence(sentence)) return [];
  const durations = durationsOf(sentence);
  const results: LeadFinding[] = [];
  for (const duration of durations) {
    const found = topicOf(sentence, duration, durations);
    if (found === null || found.cue.stage === 'other') continue;
    const topic = found.cue;
    if (isStorageTerm(sentence, duration)) continue;
    const bare = topic.stage === 'supply' && !SUPPLY_ACTION.test(sentence);
    if (bare && (isReceiptText(sentence) || isReceiptText(previous))) continue;
    // Подпись после цифры - короткая цитата: в строке-полосе цифр («50 000+ заказов 24 часа
    // минимальный срок заказа 5+ брендов») остальное о другом.
    const quote = found.after
      ? tightQuote(sentence, duration, topic)
      : clauseAround(
          sentence,
          Math.min(topic.start, duration.start),
          Math.max(topic.end, duration.end),
        );
    if (!isShowableQuote(quote) || topic.stage === 'other') continue;
    const stage = topic.stage === 'supply' ? (soleStage(sentence) ?? 'supply') : topic.stage;
    // Условие ищется в своей части цитаты: до следующего слова о сроке после цифры («за 4-7 дней
    // или отгрузка со склада при наличии» - наличие относится к отгрузке).
    const from = Math.max(0, sentence.indexOf(quote));
    const after = Math.max(duration.end, topic.end);
    const next = cuesOf(sentence).find((cue) => cue.start >= after && cue.stage !== 'other');
    const end = Math.min(from + quote.length, next?.start ?? sentence.length);
    const near = sentence.slice(from, end);
    results.push({
      quote,
      stage,
      negotiable: false,
      ...stageDetails(stage, quote, near),
      minDays: duration.minDays,
      maxDays: duration.maxDays,
    });
  }
  if (durations.length === 0 && LEAD_NEGOTIABLE.test(sentence)) {
    const negotiable = negotiableFinding(sentence);
    if (negotiable !== undefined) results.push(negotiable);
  }
  return results;
}

/**
 * Общий «срок» уточняется видом, если в предложении названо ровно одно действие: «курьером ...
 * срок от 2 дней» - доставка, «срок ... относится к производству» - изготовление. Иначе
 * (ни одного или несколько) - общий срок остаётся.
 */
function soleStage(sentence: string): LeadStage | undefined {
  const stages = new Set(
    cuesOf(sentence)
      .map((cue) => cue.stage)
      .filter((stage): stage is Exclude<LeadStage, 'supply'> =>
        stage === 'production' || stage === 'shipping' || stage === 'delivery'),
  );
  return stages.size === 1 ? [...stages][0] : undefined;
}

/** Регион имеет смысл у доставки и отгрузки; условие - у любого вида. */
function stageDetails(
  stage: LeadStage,
  quote: string,
  near: string = quote,
): Pick<LeadFinding, 'region' | 'condition'> {
  const { region, condition } = detailsOf(quote, near, stage);
  // Регион у общего срока тоже: «по Москве в срок от 1 часа» - не общий срок поставщика.
  const withRegion = stage !== 'production';
  return {
    ...(withRegion && region !== undefined ? { region } : {}),
    ...(condition === undefined ? {} : { condition }),
  };
}

/**
 * «Сроки изготовления - по согласованию»: в предложении слово «срок» и слово вида либо сам
 * «срок поставки». Без слова «срок» («условия доставки согласуем») - это не о сроке.
 */
function negotiableFinding(sentence: string): LeadFinding | undefined {
  if (!/(?<!\p{L})срок/iu.test(sentence)) return undefined;
  const cues = cuesOf(sentence);
  if (cues.some((cue) => cue.stage === 'other')) return undefined;
  const first = cues.find((cue) => cue.stage !== 'other');
  if (first === undefined || !isShowableQuote(sentence)) return undefined;
  const { stage } = refine(first, cues);
  if (stage === 'other') return undefined;
  return { quote: sentence, stage, negotiable: true, ...stageDetails(stage, sentence) };
}

/**
 * Голая цифра и подпись в соседней строке. Подпись перед цифрой годится, если она не подпись
 * предыдущей голой цифры (раскладка «цифра, затем подпись»), и наоборот. Подходят обе - цифра
 * ничья, цитаты нет.
 */
function pairedFinding(lines: readonly string[], index: number): LeadFinding | undefined {
  const value = lines[index] ?? '';
  if (!isBareValue(value) || rejectedSentence(value)) return undefined;
  const bare = (at: number): boolean => isBareValue(lines[at] ?? '');
  const prev = isLabel(lines[index - 1]) && !bare(index - 2) ? lines[index - 1] : undefined;
  const next = isLabel(lines[index + 1]) && !bare(index + 2) ? lines[index + 1] : undefined;
  if ((prev === undefined) === (next === undefined)) return undefined;
  const label = prev ?? next ?? '';
  if (rejectedSentence(label)) return undefined;
  if (LEAD_ROW_OFF_TOPIC.test(value) || LEAD_ROW_OFF_TOPIC.test(label)) return undefined;
  const stage = labelStage(label);
  const [duration] = durationsOf(value);
  if (stage === null || duration === undefined) return undefined;
  const before = lines[prev === undefined ? index - 1 : index - 2] ?? '';
  const unnamed = stage === 'supply' && !SUPPLY_ACTION.test(label);
  if (unnamed && (isReceiptText(label) || isReceiptText(before))) return undefined;
  const quote = prev === undefined ? `${value} ${label}` : `${label} ${value}`;
  if (durationsOf(quote).some((item) => isStorageTerm(quote, item))) return undefined;
  if (!isShowableQuote(quote)) return undefined;
  return {
    quote,
    stage,
    negotiable: false,
    ...stageDetails(stage, quote),
    minDays: duration.minDays,
    maxDays: duration.maxDays,
  };
}

/**
 * Все сроки страницы по строкам видимого текста (строка - блок разметки или предложение).
 * Одинаковые цитаты - один раз.
 */
export function leadFindingsOf(rawLines: readonly string[]): LeadFinding[] {
  const lines = rawLines.map(normalizeLeadText).filter((line) => line !== '');
  const { rows, orphans } = headingBlocks(lines);
  const found: LeadFinding[] = [];
  const paired: Array<readonly [string, LeadFinding]> = [];
  lines.forEach((line, index) => {
    // Отзыв покупателя («отгрузка в день оплаты») и новость - чужие или старые слова: рядом
    // заголовок отзывов, звёзды оценки или дата.
    const context = [
      ...lines.slice(Math.max(0, index - REVIEW_CONTEXT_LINES), index),
      ...lines.slice(index + 1, index + 1 + REVIEW_CONTEXT_LINES),
    ];
    if (context.some((item) => LEAD_REVIEW.test(item) || LEAD_DATE.test(item))) return;
    const sentences = sentencesOf(line);
    const own = orphans.has(index) ? undefined : pairedFinding(lines, index);
    // Срочность из строки-заголовка над сроком или из вопроса перед ответом.
    const above = urgencyOf(lines[index - 1]);
    if (own !== undefined) {
      const marked = asUrgent(own, above);
      paired.push([own.quote.replace(line, '').trim(), marked]);
      found.push(marked);
      return;
    }
    const inline = sentences.flatMap((sentence, at) => {
      const urgent = at === 0 ? above : urgencyOf(sentences[at - 1]);
      const previous = sentences[at - 1] ?? lines[index - 1] ?? '';
      return inlineFindings(sentence, previous).map((item) => asUrgent(item, urgent));
    });
    const row = inline.length === 0 ? rows.get(index) : undefined;
    found.push(...(row === undefined ? inline : [asUrgent(row, above)]));
  });
  const perItem = perItemLabels(paired);
  return spreadUrgency(
    found.filter(
      (item, index) =>
        !perItem.has(item) && found.findIndex((other) => other.quote === item.quote) === index,
    ),
  );
}

/** Порядок вида при выборе: общий срок и изготовление важнее отгрузки, доставка - последней. */
const STAGE_RANK: Readonly<Record<LeadStage, number>> = {
  production: 0,
  supply: 0,
  shipping: 1,
  delivery: 2,
};

/** Место находки в выборе: меньше - лучше. */
function rankOf(item: LeadFinding): number {
  const base = STAGE_RANK[item.stage];
  // Доставка в один город - не общий срок: после доставки без региона.
  const regional = item.region === undefined ? 0 : 1;
  // Срочный заказ - особый случай, обычный срок важнее.
  const urgent = URGENT.test(item.condition ?? '') ? 1 : 0;
  // Без цифры - только если цифр нет вовсе (ниже отбирается отдельно).
  return item.negotiable ? Number.MAX_SAFE_INTEGER : base * 4 + regional * 2 + urgent;
}

/** Срок словами без цифры («на следующий день», «в день оплаты»). */
function isDayPhrase(item: LeadFinding): boolean {
  return new RegExp(DAY_PHRASE.source, 'iu').test(item.quote) && !hasNumberTerm(item.quote);
}

/** В цитате есть длительность цифрой. */
function hasNumberTerm(quote: string): boolean {
  return new RegExp(DURATION.source, 'iu').test(quote);
}

/**
 * Явное «Срок доставки: N» точнее, чем «на следующий день» того же вида и региона: словесный
 * срок тогда не показывается.
 */
function dropVaguer(found: readonly LeadFinding[]): LeadFinding[] {
  return found.filter(
    (item) =>
      !isDayPhrase(item) ||
      !found.some(
        (other) =>
          other.stage === item.stage &&
          other.region === item.region &&
          LABELLED_TERM.test(other.quote),
      ),
  );
}

/**
 * Что показать, не больше `limit`: лучшая находка с цифрой, затем лучшая другого вида (обычно
 * доставка с регионом). Цифр нет - одна находка «по согласованию». Порядок равных - порядок
 * страниц (первыми - страницы, читанные первыми).
 */
export function pickLeadFindings(found: readonly LeadFinding[], limit: number): LeadFinding[] {
  const numeric = dropVaguer(found.filter((item) => !item.negotiable));
  if (numeric.length === 0) return found.filter((item) => item.negotiable).slice(0, 1);
  const ordered = numeric
    .map((item, order) => ({ item, order }))
    .sort((a, b) => rankOf(a.item) - rankOf(b.item) || a.order - b.order)
    .map(({ item }) => item);
  const picked: LeadFinding[] = [];
  for (const item of ordered) {
    if (picked.length >= limit) break;
    const sameKind = picked.some(
      (other) => other.stage === item.stage && other.region === item.region,
    );
    if (!sameKind) picked.push(item);
  }
  return picked;
}
