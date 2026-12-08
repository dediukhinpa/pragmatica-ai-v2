import {
  GENERAL_GROUP,
  ORDER_GROUP,
  TASK_LINK_FIELD_KEY,
  getRequestForm,
  type RequestKind,
} from './request-forms';
import type { SupplierCard } from './supplier-card';

/**
 * Шаблон письма-запроса КП поставщику после шорт-листа. Текст строк - шаблон владельца от
 * 07.12.2026 дословно (прежний из ТЗ, разд. 5, им заменён). Шаблон - данные. Агент письма не
 * отправляет: код собирает текст, сотрудник отправляет его сам. Правила прежние: поле без
 * значения не выводится (решение 02.11), вопрос, ответ на который уже есть в карточке
 * поставщика, убирается ("не задаём поставщику вопросы, ответы на которые мы и так знаем").
 */

/** Приветствие и вводная одной строкой, как в шаблоне 07.12. */
const SUPPLIER_REQUEST_INTRO =
  'Добрый день! Прошу предоставить расчет цен и сроков по следующим параметрам:';

/**
 * Общая фраза вместо перечня пропущенных полей. Отступление от шаблона по решению владельца
 * 02.11 (подтверждено 08.12): пустые места `_____` в письме поставщику выглядят как брак, поэтому
 * поля без значения не выводятся, а письмо честно говорит, что остальное будет уточнено позже.
 */
export const SUPPLIER_REQUEST_REST_LINE =
  'Остальные характеристики и условия уточню дополнительно, если потребуется.';

/**
 * Поля шаблона в порядке шаблона 07.12: идентификатор (латиница) и подпись дословно. В
 * «Габарит изделия» тройной пробел шаблона (место под цифры бланка) сведён к одному: в письме
 * со значением он выглядел бы опечаткой.
 */
export const SUPPLIER_REQUEST_FIELDS = [
  { id: 'product', label: 'Продукция' },
  { id: 'desired_term', label: 'Желаемый срок изготовления' },
  { id: 'launch_date', label: 'Дата запуска в работу' },
  { id: 'budget', label: 'Желаемый Бюджет, руб.\\шт.' },
  { id: 'quantity', label: 'Тираж, шт.' },
  { id: 'dimensions', label: 'Габарит изделия, ШхВхГ см х см х см' },
  { id: 'color', label: 'Цвет изделия (возможные варианты)' },
  { id: 'material', label: 'Материал изделия' },
  { id: 'personalization_tech', label: 'Технология персонификации' },
  { id: 'personalization_size', label: 'Размер персонификации (изображения), см' },
  { id: 'personalization_colors', label: 'Количество цветов персонификации' },
  { id: 'sample', label: 'Нужен ли образец (без персонификации), да\\нет' },
  {
    id: 'extra',
    label: 'Дополнительные характеристики продукции и условий поставки (референсы)',
  },
] as const;

/** Идентификатор поля шаблона. */
export type SupplierRequestFieldId = (typeof SUPPLIER_REQUEST_FIELDS)[number]['id'];

/**
 * Идентификаторы, которые могут быть известны по карточке поставщика: поля шаблона и вопрос о
 * налогообложении в строке бюджета. Отдельной строки о сроках поставщика в шаблоне 07.12 нет
 * (сроки спрашивает вводная), поэтому и убирать по карточке нечего.
 */
export type SupplierRequestKnownId = SupplierRequestFieldId | 'vat';

/**
 * Хвост строки бюджета (шаблон 07.12 дословно): наш бюджет с НДС 22% и вопрос про УСН. Вопрос
 * убирается, если налогообложение поставщика уже есть в карточке; «С НДС 22%» остаётся - это
 * сведения о нашем бюджете. Без бюджета строка не выводится целиком (правило 02.11).
 */
const SUPPLIER_REQUEST_BUDGET_VAT = 'С НДС 22%';
const SUPPLIER_REQUEST_VAT_QUESTION = '(если вы на УСН, просьба указать)';

/** Просьбы в конце письма (шаблон 07.12 дословно): аналоги и переписка в одном письме. */
export const SUPPLIER_REQUEST_ANALOGS_LINE =
  'В случае если ваше предложение превышает указанный бюджет или сроки, просим предложить ' +
  'релевантные аналоги, максимально близкие к заданным параметрам.';
export const SUPPLIER_REQUEST_THREAD_LINE =
  'Для повышения оперативности прошу вести всю переписку в рамках одного письма, не удаляя ' +
  'исходное сообщение, а ответ размещать сверху. Заранее благодарю!';

/** Подпись для сообщения сотруднику о том, что убрано из-за карточки. */
const SUPPLIER_REQUEST_VAT_LABEL = 'Работает ли поставщик на УСН';

/** Значения полей шаблона: идентификатор -> непустая строка. */
export type SupplierRequestValues = Readonly<Partial<Record<SupplierRequestFieldId, string>>>;

/** Поле шаблона для сообщений: идентификатор и подпись. */
export interface SupplierRequestFieldRef {
  id: SupplierRequestKnownId;
  label: string;
}

/** Результат сборки текста запроса. */
export interface RenderedSupplierRequest {
  /** Готовый текст письма по шаблону (без метки заявки: её добавляет вызывающий). */
  text: string;
  /** Что убрано из текста, потому что это уже известно по карточке поставщика. */
  omitted: SupplierRequestFieldRef[];
  /** Поля без значения: в письмо не вошли, сотрудник сам решает, дописывать ли их. */
  blank: SupplierRequestFieldRef[];
}

const WHITESPACE = /\s+/g;

/** Значение в одну строку: переносы и пробелы сводятся к одному пробелу. */
function singleLine(value: string | undefined): string {
  return (value ?? '').replace(WHITESPACE, ' ').trim();
}

/** Строка поля со значением; у бюджета - хвост про НДС (вопрос про УСН - если он не известен). */
function fieldLine(
  field: (typeof SUPPLIER_REQUEST_FIELDS)[number],
  value: string,
  vatKnown: boolean,
): string {
  if (field.id !== 'budget') return `${field.label}: ${value}`;
  const tail = vatKnown
    ? SUPPLIER_REQUEST_BUDGET_VAT
    : `${SUPPLIER_REQUEST_BUDGET_VAT} ${SUPPLIER_REQUEST_VAT_QUESTION}`;
  return `${field.label}: ${value} ${tail}`;
}

/**
 * Собрать текст запроса по шаблону 07.12. Поле без значения в текст не выводится ни при каком
 * `known`: если оно известно по карточке - оно в `omitted`, иначе в `blank` (и тогда после
 * полей появляется общая фраза `SUPPLIER_REQUEST_REST_LINE`). Поле со значением остаётся в
 * тексте всегда: это сведения о нашем заказе, а не вопрос поставщику. Известное по карточке
 * налогообложение убирает вопрос про УСН из строки бюджета. Просьбы об аналогах и о переписке
 * в одном письме идут всегда. Значения не выдумываются и не меняются (кроме сведения к одной
 * строке).
 */
export function renderSupplierRequest(input: {
  values: SupplierRequestValues;
  known: ReadonlySet<SupplierRequestKnownId>;
}): RenderedSupplierRequest {
  const fieldLines: string[] = [];
  const omitted: SupplierRequestFieldRef[] = [];
  const blank: SupplierRequestFieldRef[] = [];
  const vatKnown = input.known.has('vat');
  for (const field of SUPPLIER_REQUEST_FIELDS) {
    const value = singleLine(input.values[field.id]);
    if (value !== '') {
      fieldLines.push(fieldLine(field, value, vatKnown));
      if (field.id === 'budget' && vatKnown) {
        omitted.push({ id: 'vat', label: SUPPLIER_REQUEST_VAT_LABEL });
      }
    } else if (input.known.has(field.id)) {
      omitted.push({ id: field.id, label: field.label });
    } else {
      blank.push({ id: field.id, label: field.label });
    }
  }
  // Блоки письма разделены пустой строкой; пустой блок (нет полей, нет пропусков) не выводится.
  const lines: string[] = [SUPPLIER_REQUEST_INTRO, ''];
  if (fieldLines.length > 0) lines.push(...fieldLines, '');
  if (blank.length > 0) lines.push(SUPPLIER_REQUEST_REST_LINE, '');
  lines.push(SUPPLIER_REQUEST_ANALOGS_LINE, '', SUPPLIER_REQUEST_THREAD_LINE);
  return { text: lines.join('\n'), omitted, blank };
}

/**
 * Соответствие полей шаблона ключам форм запроса (раздел 11 ТЗ): для каждого вида запроса -
 * какие ключи формы дают значение поля шаблона. Несколько ключей соединяются через «; ».
 * Одно значение может попасть в два поля шаблона, если форма объединяет их в одно
 * («материал и цвет», «технология и количество цветов»). Поля формы без пары в шаблоне
 * (цветопроба, фурнитура, постпечатные работы и т. п.) идут в «Дополнительные характеристики».
 * Размер персонализации в миллиметрах (11.3) в поле «см» не кладётся: единицы не пересчитываем.
 */
export const FORM_TO_TEMPLATE: Readonly<
  Record<RequestKind, Readonly<Partial<Record<SupplierRequestFieldId, readonly string[]>>>>
> = {
  custom_product: {
    product: ['product'],
    desired_term: ['production_date'],
    budget: ['budget'],
    quantity: ['quantity'],
    dimensions: ['dimensions'],
    color: ['material_color'],
    material: ['material_color'],
    personalization_tech: ['personalization_tech'],
    personalization_colors: ['personalization_tech'],
    personalization_size: ['personalization_size'],
    sample: ['sample'],
  },
  apparel: {
    product: ['item_name'],
    desired_term: ['ready_date'],
    launch_date: ['launch_date'],
    quantity: ['quantity'],
    color: ['color'],
    material: ['material'],
    personalization_tech: ['application_method'],
  },
  personalization: {
    product: ['product'],
    quantity: ['quantity'],
    personalization_tech: ['tech_colors'],
    personalization_colors: ['tech_colors'],
    sample: ['sample'],
  },
  print_leaflet: {
    product: ['name'],
    desired_term: ['ready_date'],
    launch_date: ['launch_date'],
    quantity: ['quantity'],
    dimensions: ['size'],
    material: ['material'],
  },
  print_bag: {
    desired_term: ['ready_date'],
    launch_date: ['launch_date'],
    quantity: ['quantity'],
    dimensions: ['size'],
    material: ['material'],
  },
  print_multipage: {
    product: ['name'],
    desired_term: ['ready_date'],
    launch_date: ['launch_date'],
    quantity: ['quantity'],
  },
  print_wall_calendar: {
    desired_term: ['ready_date'],
    launch_date: ['launch_date'],
    quantity: ['quantity'],
  },
  print_desk_calendar: {
    desired_term: ['ready_date'],
    launch_date: ['launch_date'],
    quantity: ['quantity'],
    dimensions: ['finished_size'],
  },
  other: {
    product: ['product'],
    desired_term: ['deadline'],
    quantity: ['quantity'],
  },
};

/** Текст поля, ответ на которое сотрудник отложил. */
export const SUPPLIER_REQUEST_DEFERRED = 'уточним позже';

/** Разделитель нескольких значений одного поля шаблона и пунктов «дополнительных». */
const VALUES_SEPARATOR = '; ';

/** Группы формы, которые в подписи дополнительной характеристики не повторяются. */
const GENERIC_GROUPS: ReadonlySet<string> = new Set([ORDER_GROUP, GENERAL_GROUP]);

/**
 * Значения полей шаблона из сохранённых характеристик заказа (ключи формы вида `kind`).
 * Пустые значения пропускаются. «Дополнительные характеристики» собираются из заполненных
 * полей формы, у которых нет пары в шаблоне: «подпись: значение», в порядке формы.
 */
export function templateValuesFromForm(
  kind: RequestKind,
  formValues: Readonly<Record<string, string>>,
  deferred: readonly string[] = [],
): SupplierRequestValues {
  const postponed = new Set(deferred);
  const mapping = FORM_TO_TEMPLATE[kind];
  const result: Partial<Record<SupplierRequestFieldId, string>> = {};
  const used = new Set<string>();
  for (const field of SUPPLIER_REQUEST_FIELDS) {
    const keys = mapping[field.id] ?? [];
    for (const key of keys) used.add(key);
    const parts = keys.map((key) => singleLine(formValues[key])).filter((part) => part !== '');
    if (parts.length > 0) {
      result[field.id] = parts.join(VALUES_SEPARATOR);
    } else if (keys.some((key) => postponed.has(key))) {
      // Сотрудник сказал «позже»: поставщику честно пишем, что уточним, а не оставляем пропуск.
      result[field.id] = SUPPLIER_REQUEST_DEFERRED;
    }
  }
  const extras: string[] = [];
  for (const field of getRequestForm(kind).fields) {
    const value = singleLine(formValues[field.key]);
    // Ссылка на задачу - внутренний адрес портала, поставщику она не нужна и не уходит.
    if (used.has(field.key) || field.key === TASK_LINK_FIELD_KEY) continue;
    const shown = value !== '' ? value : postponed.has(field.key) ? SUPPLIER_REQUEST_DEFERRED : '';
    if (shown === '') continue;
    const prefix = GENERIC_GROUPS.has(field.group) ? '' : `${field.group}, `;
    extras.push(`${prefix}${field.label}: ${shown}`);
  }
  if (extras.length > 0) result.extra = extras.join(VALUES_SEPARATOR);
  return result;
}

/** Правило «вопрос шаблона уже закрыт полем карточки». */
export interface KnownFromCardRule {
  /** Какой вопрос шаблона убирается. */
  id: SupplierRequestKnownId;
  /** Структурные поля карточки, по которым вопрос считается закрытым (для документации). */
  cardFields: readonly string[];
  /** Заполнено ли поле карточки так, что отвечать поставщику уже нечего. */
  isFilled: (card: SupplierCard) => boolean;
}

const hasText = (value: string | undefined): boolean => (value ?? '').trim() !== '';

/**
 * Явная таблица «вопрос шаблона -> поле карточки». Только структурные поля, текст заметок и
 * условий на поиск слов не разбирается. Пустое поле вопрос не убирает.
 * - Вопрос про УСН в строке бюджета закрыт, если задан режим НДС или ставка (разд. 10.3).
 * - Пустая «Технология персонификации» закрыта, если у поставщика перечислены виды
 *   персонификации (10.6).
 * Прежнее правило о строке «Сроки с учетом ориентиров по запуску заказа» снято вместе со
 * строкой: в шаблоне 07.12 её нет.
 */
export const KNOWN_FROM_CARD_RULES: readonly KnownFromCardRule[] = [
  {
    id: 'vat',
    cardFields: ['vatMode', 'vatRatePercent'],
    isFilled: (card) => card.vatMode !== undefined || card.vatRatePercent !== undefined,
  },
  {
    id: 'personalization_tech',
    cardFields: ['personalizationTypes'],
    isFilled: (card) => (card.personalizationTypes ?? []).some(hasText),
  },
];

/**
 * Вопросы и поля шаблона, которые карточка не убирает никогда, с причиной. Вместе с
 * `KNOWN_FROM_CARD_RULES` покрывают все идентификаторы шаблона (проверяет тест).
 */
export const NEVER_KNOWN_FROM_CARD: ReadonlyArray<{
  id: SupplierRequestKnownId;
  reason: string;
}> = [
  { id: 'product', reason: 'сведения о нашем заказе' },
  {
    id: 'desired_term',
    reason: 'наша потребность: срок производства поставщика в карточке - его условие',
  },
  { id: 'launch_date', reason: 'наша потребность' },
  { id: 'budget', reason: 'наша потребность' },
  { id: 'quantity', reason: 'наш тираж; минимальная партия поставщика - его условие, не вопрос' },
  { id: 'dimensions', reason: 'сведения о нашем заказе' },
  { id: 'color', reason: 'сведения о нашем заказе' },
  { id: 'material', reason: 'материал изделия не равен технологиям производства поставщика' },
  { id: 'personalization_size', reason: 'сведения о нашем заказе' },
  { id: 'personalization_colors', reason: 'сведения о нашем заказе' },
  {
    id: 'sample',
    reason: 'наша потребность на этот заказ; условия образцов поставщика вопросом не являются',
  },
  { id: 'extra', reason: 'сведения о нашем заказе' },
];

/**
 * Что поставщик уже раскрыл в карточке и о чём в запросе не спрашиваем: по таблице
 * `KNOWN_FROM_CARD_RULES`, только по структурным полям. Поля о НАШЕЙ потребности
 * («Желаемый срок изготовления», «Дата запуска в работу», «Нужен ли образец») не убираются.
 */
export function knownFieldsFromCard(card: SupplierCard): ReadonlySet<SupplierRequestKnownId> {
  return new Set(KNOWN_FROM_CARD_RULES.filter((rule) => rule.isFilled(card)).map((r) => r.id));
}
