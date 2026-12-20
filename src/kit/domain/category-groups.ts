import { SERVICE_WORDS, WORD_START_SEPARATORS, wordStartPattern } from './product-search';

/**
 * Группы-синонимы товарных групп поставщиков (04.12.2026). Зачем: сотрудник ищет общим словом
 * («персонализация», «текстиль», «сладости»), а в карточках записаны частные виды («Лазерная
 * гравировка», «пледы», «мармелад»). Прежний поиск подстрокой по «персонализации» находил
 * единицы из сотен подходящих поставщиков.
 *
 * Правила (одни для выгрузки, анкеты, поиска карточек и шорт-листа):
 * - группа расширяется, только если КАЖДОЕ значимое слово запроса - её триггер («нанесение
 *   логотипа»). «Персонализация обуви» не расширяется: иначе нашлись бы все граверы базы, а
 *   не те, кто работает с обувью. Смесь групп («одежда с логотипом») тоже не расширяется:
 *   объединение дало бы сотни лишних, а пересечение одним значением карточки не выразить;
 * - член группы совпал, если все его основы - начала слов ОДНОГО значения (`wordStartPattern`:
 *   у коротких основ только падежные окончания, «мед» не находит «медали»). Один и тот же
 *   список шаблонов проверяют код и SQL (оператор `~`), поэтому память и Postgres не
 *   расходятся;
 * - прежнее условие (подстрока) остаётся: группа только добавляет найденных, а запрос вне
 *   групп работает как раньше.
 *
 * Основы - без «ё», в нижнем регистре: так приводятся и значения карточек. Слова для показа
 * («искала: ...») берутся из словаря, а не из базы.
 */

/** Член группы: слово для показа сотруднику и основы, которые все должны быть в значении. */
export interface CategoryGroupMember {
  /** Как назвать сотруднику («гравировка»). */
  readonly label: string;
  /** Основы («головн» + «убор» = «головные уборы»): все - начала слов одного значения. */
  readonly stems: readonly string[];
}

/** Группа-синоним товарной группы. */
export interface CategoryGroup {
  /** Ключ для журнала: латиница без пробелов (в записи аудита нет значений). */
  readonly id: string;
  /** Название для показа сотруднику. */
  readonly name: string;
  /** Основы слов запроса, по которым узнаётся группа («нанес» - «нанесение логотипа»). */
  readonly triggers: readonly string[];
  /** Что искать в карточке; порядок - порядок показа («искала: ...»). */
  readonly members: readonly CategoryGroupMember[];
  /**
   * Триггеры называют конкретные товары («обвесы», «брелоки»), а не общую область: сверка вида по
   * категориям (`kindVerdict`) не считает их общими словами и товар по ним подтверждает.
   */
  readonly narrow?: true;
}

function member(label: string, ...stems: string[]): CategoryGroupMember {
  return { label, stems };
}

/** Сама одежда: в текстиле она идёт второй, сразу после «текстиля». */
const CLOTHING: CategoryGroupMember = member('одежда', 'одежд');
/**
 * Виды одежды: отдельная группа и часть текстиля. Состав сверен со снимком товарных групп базы
 * (04.12.2026): кроме перечня заказчика там есть рубашки, свитеры, платки, рукавицы, униформа.
 */
const CLOTHING_ITEMS: readonly CategoryGroupMember[] = [
  member('спецодежда', 'спецодежд'),
  member('футболки', 'футболк'),
  member('трикотаж', 'трикотаж'),
  member('худи', 'худи'),
  member('свитшоты', 'свитшот'),
  member('толстовки', 'толстовк'),
  member('бейсболки', 'бейсболк'),
  member('кепки', 'кепк'),
  member('шапки', 'шапк'),
  member('шарфы', 'шарф'),
  member('носки', 'носк'),
  member('варежки', 'варежк'),
  member('рукавицы', 'рукавиц'),
  member('перчатки', 'перчатк'),
  member('ветровки', 'ветровк'),
  member('куртки', 'куртк'),
  member('жилеты', 'жилет'),
  member('халаты', 'халат'),
  member('фартуки', 'фартук'),
  member('головные уборы', 'головн', 'убор'),
  member('поло', 'поло'),
  member('джемперы', 'джемпер'),
  member('свитеры', 'свитер'),
  member('рубашки', 'рубашк'),
  member('платки', 'платк'),
  member('униформа', 'униформ'),
  member('термобельё', 'термобель'),
];

/**
 * Словарь групп: перечень заказчика, дополненный словами, найденными в товарных группах базы
 * (снимок 04.12.2026: «роспись», «патчи», «индивидуализация», «тара», «цукаты» и др.). Каждое
 * слово показа находится своим же членом группы - это проверяет тест. «Печать» в
 * персонализации оставлена намеренно: заказчик сам назвал её среди видов нанесения, хотя она
 * находит и типографии («печатная продукция»).
 */
export const CATEGORY_GROUPS: readonly CategoryGroup[] = [
  {
    id: 'personalization',
    name: 'персонализация',
    triggers: ['персонализ', 'персониф', 'нанес', 'брендир', 'брендинг', 'кастомиз', 'логотип'],
    members: [
      member('персонализация', 'персонализ'),
      member('нанесение', 'нанес'),
      member('брендирование', 'брендир'),
      member('логотип', 'логотип'),
      member('гравировка', 'гравир'),
      member('тиснение', 'тиснен'),
      member('печать', 'печат'),
      member('шелкография', 'шелкограф'),
      member('шелкотрафарет', 'шелкотрафарет'),
      member('трафаретная печать', 'трафаретн'),
      member('тампопечать', 'тампопечат'),
      member('тампография', 'тампограф'),
      member('сублимация', 'сублимац'),
      member('вышивка', 'вышив'),
      member('вышитые изделия', 'вышит'),
      member('флок', 'флок'),
      member('флокирование', 'флокир'),
      member('термотрансфер', 'термотрансфер'),
      member('термоперенос', 'термоперенос'),
      member('деколь', 'декол'),
      member('DTF', 'dtf'),
      member('ДТФ', 'дтф'),
      member('DTG', 'dtg'),
      member('маркировка', 'маркировк'),
      member('шильды', 'шильд'),
      member('шевроны', 'шеврон'),
      member('нашивки', 'нашивк'),
      member('патчи', 'патч'),
      member('декорирование', 'декорир'),
      member('роспись', 'роспис'),
      member('брендинг', 'брендинг'),
      member('персонификация', 'персониф'),
      member('кастомизация', 'кастомиз'),
      member('кастомный дизайн', 'кастомн'),
      member('индивидуализация', 'индивидуализ'),
    ],
  },
  {
    id: 'textile',
    name: 'текстиль',
    triggers: ['текстил'],
    members: [
      member('текстиль', 'текстил'),
      CLOTHING,
      member('пледы', 'плед'),
      member('полотенца', 'полотенц'),
      member('постельное бельё', 'постельн'),
      member('пошив', 'пошив'),
      member('покрывала', 'покрывал'),
      member('ткани', 'ткан'),
      member('вязаные изделия', 'вязан'),
      ...CLOTHING_ITEMS,
    ],
  },
  {
    id: 'clothing',
    name: 'одежда',
    triggers: ['одежд'],
    members: [CLOTHING, ...CLOTHING_ITEMS],
  },
  {
    id: 'packaging',
    name: 'упаковка',
    triggers: ['упаков'],
    members: [
      member('упаковка', 'упаков'),
      member('коробки', 'короб'),
      member('пакеты', 'пакет'),
      member('тубусы', 'тубус'),
      member('ложементы', 'ложемент'),
      member('шуберы', 'шубер'),
      member('тишью', 'тишью'),
      member('футляры', 'футляр'),
      member('скотч', 'скотч'),
      member('крафт', 'крафт'),
      member('гофрокартон', 'гофро'),
      member('мешочки', 'мешоч'),
      member('обечайки', 'обечайк'),
      member('кульки', 'кульк'),
      member('тара', 'тара'),
    ],
  },
  {
    id: 'printing',
    name: 'полиграфия',
    triggers: ['полиграф', 'типограф'],
    members: [
      member('полиграфия', 'полиграф'),
      member('типография', 'типограф'),
      member('печатная продукция', 'печатн', 'продукц'),
      member('календари', 'календар'),
      member('блокноты', 'блокнот'),
      member('ежедневники', 'ежедневник'),
      member('планинги', 'планинг'),
      member('открытки', 'открытк'),
      member('наклейки', 'наклейк'),
      member('стикеры', 'стикер'),
      member('этикетки', 'этикетк'),
      member('листовки', 'листовк'),
      member('буклеты', 'буклет'),
      member('брошюры', 'брошюр'),
      member('визитки', 'визитк'),
      member('постеры', 'постер'),
      member('плакаты', 'плакат'),
      member('флаеры', 'флаер'),
      member('конверты', 'конверт'),
      member('тетради', 'тетрад'),
      member('офсетная печать', 'офсет'),
    ],
  },
  {
    id: 'souvenirs',
    name: 'сувениры и подарки',
    triggers: ['сувенир', 'подарк', 'подарок', 'подароч', 'мерч'],
    members: [
      member('сувениры', 'сувенир'),
      member('подарки', 'подарк'),
      member('подарок', 'подарок'),
      member('подарочные наборы', 'подароч', 'набор'),
      member('мерч', 'мерч'),
      member('промо', 'промо'),
    ],
  },
  {
    // Аксессуары-подвески на сумку, ключи, телефон: поставщик «брелоков и шармов» делает и обвесы.
    // Такая карточка - близкая категория, ниже карточек с точной категорией. «Связка» берётся
    // только как «связки ключей»: «связка шаров» и прочие значения группу не расширяют; слово
    // «подвесы» - только триггер («подвесы и обвесы»), членом не служит: «подвесные светильники».
    id: 'bag_charms',
    name: 'обвесы, подвесы и брелоки',
    // «Подвесы», а не «подвес»: начало слова задело бы прилагательное «подвесной светильник».
    triggers: ['обвес', 'подвесы', 'подвесов', 'брелок', 'брелк', 'шарм', 'связк'],
    narrow: true,
    members: [
      member('обвесы', 'обвес'),
      member('брелоки', 'брелок'),
      member('шармы', 'шарм'),
      member('связки ключей', 'связк', 'ключ'),
    ],
  },
  {
    id: 'sweets',
    name: 'сладости',
    triggers: ['сладост', 'кондитер'],
    members: [
      member('сладости', 'сладост'),
      member('сладкие подарки', 'сладк'),
      // «Кондитерск», а не «кондитер»: «товары для кондитеров» - оборудование, не сладости.
      member('кондитерские изделия', 'кондитерск'),
      member('шоколад', 'шоколад'),
      member('конфеты', 'конфет'),
      member('мармелад', 'мармелад'),
      member('пастила', 'пастил'),
      member('зефир', 'зефир'),
      member('печенье', 'печень'),
      member('пряники', 'пряник'),
      member('мёд', 'мед'),
      member('варенье', 'варень'),
      member('джем', 'джем'),
      member('конфитюр', 'конфитюр'),
      member('орехи', 'орех'),
      member('сухофрукты', 'сухофрукт'),
      member('цукаты', 'цукат'),
      member('леденцы', 'леденц'),
      member('драже', 'драже'),
      member('нуга', 'нуга'),
      member('вафли', 'вафл'),
      member('грильяж', 'грильяж'),
      member('халва', 'халв'),
      member('десерты', 'десерт'),
    ],
  },
];

/**
 * Общие слова запроса, которые не мешают группе: «сувенирная продукция», «кондитерские
 * изделия», «услуги нанесения». Сравниваются по началу слова, чтобы работали все падежи.
 */
export const GENERIC_QUERY_STEMS: readonly string[] = [
  'продукц',
  'издели',
  'товар',
  'поставщик',
  'услуг',
];
/** Слова запроса короче этого - предлоги и союзы («с», «и», «в», «со»): группе не мешают. */
const MIN_QUERY_WORD_LENGTH = 3;
/** Сколько слов группы показывать в «искала: ...»; остальные - многоточием. */
export const CATEGORY_GROUP_SHOWN_WORDS = 8;
/** Начало строки «по каким словам искали». */
export const CATEGORY_GROUP_NOTE_PREFIX = 'искала: ';
const ELLIPSIS = '…';

const SEPARATORS = new RegExp(WORD_START_SEPARATORS, 'g');

/** Текст для сравнения - как в SQL-адаптере: нижний регистр, «ё» = «е». */
function foldText(text: string): string {
  return text.toLowerCase().replaceAll('ё', 'е');
}

/**
 * Значение карточки в виде для шаблонов `wordStartPattern`: то же преобразование, что в SQL
 * (`' ' || regexp_replace(replace(lower(v), 'ё', 'е'), <разделители>, ' ', 'g') || ' '`).
 */
export function spacedCategoryValue(value: string): string {
  return ` ${foldText(value).replace(SEPARATORS, ' ')} `;
}

/** Значимые слова запроса: без предлогов, служебных и общих слов. */
function significantQueryWords(query: string): string[] {
  return foldText(query)
    .split(SEPARATORS)
    .filter(
      (word) =>
        Array.from(word).length >= MIN_QUERY_WORD_LENGTH &&
        !SERVICE_WORDS.has(word) &&
        !GENERIC_QUERY_STEMS.some((stem) => word.startsWith(stem)),
    );
}

/**
 * Группа, в которую попадает запрос: каждое значимое слово - триггер одной и той же группы.
 * Нет значимых слов, хоть одно слово вне триггеров или подходят несколько групп - undefined,
 * и поиск идёт прежним способом.
 */
export function categoryGroupOf(query: string): CategoryGroup | undefined {
  const words = significantQueryWords(query);
  if (words.length === 0) return undefined;
  const common = CATEGORY_GROUPS.filter((group) =>
    words.every((word) => group.triggers.some((trigger) => word.startsWith(trigger))),
  );
  return common.length === 1 ? common[0] : undefined;
}

/**
 * Условия группы для поиска: каждое - шаблоны, которые все должны найтись в одном значении.
 * Члены с одной основой сведены в одно условие-альтернативу (короче запрос и меньше
 * параметров), члены из нескольких основ идут каждый своим условием. Этот список проверяют и
 * код (`categoryValueInGroup`), и SQL-адаптер.
 */
export function categoryGroupConditions(group: CategoryGroup): string[][] {
  const single: string[] = [];
  const multi: string[][] = [];
  for (const item of group.members) {
    const [only] = item.stems;
    if (item.stems.length === 1 && only !== undefined) single.push(wordStartPattern(only));
    else multi.push(item.stems.map(wordStartPattern));
  }
  return [...(single.length === 0 ? [] : [[`(?:${single.join('|')})`]]), ...multi];
}

const compiled = new WeakMap<CategoryGroup, RegExp[][]>();

function compiledConditions(group: CategoryGroup): RegExp[][] {
  const known = compiled.get(group);
  if (known !== undefined) return known;
  const conditions = categoryGroupConditions(group).map((patterns) =>
    patterns.map((pattern) => new RegExp(pattern)),
  );
  compiled.set(group, conditions);
  return conditions;
}

/** Значение карточки («Лазерная гравировка») относится к группе. */
export function categoryValueInGroup(group: CategoryGroup, value: string): boolean {
  const spaced = spacedCategoryValue(value);
  return compiledConditions(group).some((patterns) =>
    patterns.every((pattern) => pattern.test(spaced)),
  );
}

/** Поля карточки, где ищется группа. */
export interface CategoryGroupFields {
  supplies: { categories: readonly string[] };
  personalizationTypes?: readonly string[] | undefined;
  technologies?: readonly string[] | undefined;
}

/**
 * Значения, по которым ищется группа: товарные группы, а также виды персонализации и технологии
 * (у многих поставщиков нанесения вид записан только там).
 */
export function categoryGroupValues(card: CategoryGroupFields): string[] {
  return [
    ...card.supplies.categories,
    ...(card.personalizationTypes ?? []),
    ...(card.technologies ?? []),
  ];
}

/** Карточка относится к группе: хоть одно её значение содержит члена группы. */
export function cardInCategoryGroup(group: CategoryGroup, card: CategoryGroupFields): boolean {
  return categoryGroupValues(card).some((value) => categoryValueInGroup(group, value));
}

/**
 * Какие члены группы есть в карточке - слова словаря, а не значения базы (для строки «почему
 * в списке»). Порядок - порядок словаря.
 */
export function matchedCategoryGroupLabels(
  group: CategoryGroup,
  card: CategoryGroupFields,
): string[] {
  const spaced = categoryGroupValues(card).map(spacedCategoryValue);
  const labels = group.members
    .filter((item) =>
      spaced.some((value) =>
        item.stems.every((stem) => new RegExp(wordStartPattern(stem)).test(value)),
      ),
    )
    .map((item) => item.label);
  return [...new Set(labels)];
}

/** Слова из списка через запятую; длиннее предела - обрезано многоточием. */
export function shortWordList(words: readonly string[], max: number): string {
  const unique = [...new Set(words)];
  const shown = unique.slice(0, max).join(', ');
  return unique.length > max ? `${shown}${ELLIPSIS}` : shown;
}

/** «искала: персонализация, нанесение, брендирование, …» - слова словаря, не значения базы. */
export function categoryGroupSearchNote(group: CategoryGroup): string {
  const labels = group.members.map((item) => item.label);
  return `${CATEGORY_GROUP_NOTE_PREFIX}${shortWordList(labels, CATEGORY_GROUP_SHOWN_WORDS)}`;
}

/**
 * Предложение для сводки сотруднику: «Товарная группа «персонализация» - искала: …». Точка
 * ставится, только если список не оборван многоточием.
 */
export function categoryGroupSentence(group: CategoryGroup): string {
  const note = categoryGroupSearchNote(group);
  return `Товарная группа «${group.name}» - ${note}${note.endsWith(ELLIPSIS) ? '' : '.'}`;
}
