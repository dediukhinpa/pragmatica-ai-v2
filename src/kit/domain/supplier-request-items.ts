import { type RequestItem } from './models';
import {
  SUPPLIER_REQUEST_DEFERRED,
  type SupplierRequestFieldId,
  type SupplierRequestValues,
} from './supplier-request-template';

/**
 * Значения письма-запроса КП из позиций заявки. Зачем: заявка, принятая без проверки полноты
 * (форма не заполнялась), всё равно знает товар и тираж - без них письмо уходило пустым
 * («Продукция не указана», бой .13). Форма проверки полноты главнее: эти значения только
 * дополняют поля, которых в форме нет (см. `mergeTemplateValues`).
 */

/** Разделитель позиций в одном поле письма (как у нескольких значений поля формы). */
const ITEMS_SEPARATOR = '; ';
/** Между названием позиции и её тиражом или характеристиками в списке нескольких позиций. */
const ITEM_NAME_DASH = ' — ';
/** Между названием позиции и её характеристиками в «Дополнительных характеристиках». */
const ITEM_REQUIREMENTS_SEPARATOR = ': ';
/**
 * Единица «штуки» в любом написании: в строке «Тираж, шт.» она уже есть и для одной позиции
 * не повторяется. Другие единицы (кг, м, упак) дописываются: поставщик должен их видеть.
 */
const PIECES_UNIT = /^(шт|штук[аи]?)\.?$/i;
/** Единица для списка нескольких позиций: там у каждого тиража своя единица, и «шт» тоже. */
const PIECES_LABEL = 'шт';

const WHITESPACE = /\s+/g;

/** Значение в одну строку без лишних пробелов. */
function singleLine(value: string | undefined): string {
  return (value ?? '').replace(WHITESPACE, ' ').trim();
}

/** Позиция с непустым названием: позиции без названия письму ничего не дают. */
function namedItems(items: readonly RequestItem[]): RequestItem[] {
  return items.filter((item) => singleLine(item.name) !== '');
}

/** Штуки ли это: пустая единица тоже считается штуками. */
function isPieces(unit: string): boolean {
  const text = singleLine(unit);
  return text === '' || PIECES_UNIT.test(text);
}

/**
 * Тираж позиции: число и единица. `withPieces` - писать ли «шт» явно (для списка нескольких
 * позиций); иначе «шт» опускается, потому что стоит в подписи строки письма.
 */
function quantityText(item: RequestItem, withPieces: boolean): string {
  if (item.quantity === undefined) return '';
  const unit = singleLine(item.unit);
  if (isPieces(unit)) return withPieces ? `${item.quantity} ${PIECES_LABEL}` : `${item.quantity}`;
  return `${item.quantity} ${unit}`;
}

/**
 * Значения полей шаблона по позициям заявки: «Продукция», «Тираж, шт.» и «Дополнительные
 * характеристики» (требования позиции). Одна позиция - значения как есть. Несколько позиций
 * (решение исполнителя .17, владелец не решал): одно письмо на все позиции, поля перечисляют
 * позиции через «; » в порядке заявки, тираж - «название — 200 шт», чтобы поставщик видел, к
 * какой позиции он относится; отдельное письмо на позицию разорвало бы одну переписку на
 * несколько, а шаблон 07.12 рассчитан на одно письмо. Ничего не выдумывается: нет количества -
 * нет тиража, нет требований - нет характеристик.
 */
export function templateValuesFromItems(items: readonly RequestItem[]): SupplierRequestValues {
  const named = namedItems(items);
  const result: Partial<Record<'product' | 'quantity' | 'extra', string>> = {};
  const [single] = named;
  if (single === undefined) return result;
  if (named.length === 1) {
    result.product = singleLine(single.name);
    const quantity = quantityText(single, false);
    if (quantity !== '') result.quantity = quantity;
    const requirements = singleLine(single.requirements);
    if (requirements !== '') result.extra = requirements;
    return result;
  }
  result.product = named.map((item) => singleLine(item.name)).join(ITEMS_SEPARATOR);
  const quantities = named
    .filter((item) => item.quantity !== undefined)
    .map((item) => `${singleLine(item.name)}${ITEM_NAME_DASH}${quantityText(item, true)}`);
  if (quantities.length > 0) result.quantity = quantities.join(ITEMS_SEPARATOR);
  const requirements = named
    .filter((item) => singleLine(item.requirements) !== '')
    .map(
      (item) =>
        `${singleLine(item.name)}${ITEM_REQUIREMENTS_SEPARATOR}${singleLine(item.requirements)}`,
    );
  if (requirements.length > 0) result.extra = requirements.join(ITEMS_SEPARATOR);
  return result;
}

/** Значение есть и это не отложенный ответ «уточним позже». */
function isKnown(value: string | undefined): boolean {
  const text = singleLine(value);
  return text !== '' && text !== SUPPLIER_REQUEST_DEFERRED;
}

/**
 * Значения письма: форма проверки полноты главнее позиций заявки (сотрудник уточнял её сам);
 * позиции заполняют поля, которых в форме нет. Отложенный в форме ответ («уточним позже») не
 * перекрывает известное из заявки: писать поставщику «Продукция уточним позже», когда товар в
 * заявке назван, хуже, чем назвать его.
 */
export function mergeTemplateValues(
  fromForm: SupplierRequestValues,
  fromItems: SupplierRequestValues,
): SupplierRequestValues {
  const result: Partial<Record<SupplierRequestFieldId, string>> = { ...fromItems };
  for (const [id, value] of Object.entries(fromForm) as Array<[SupplierRequestFieldId, string]>) {
    if (isKnown(value) || !isKnown(fromItems[id])) result[id] = value;
  }
  return result;
}

/**
 * Названа ли в значениях письма продукция («уточним позже» - не названа): без неё письмо
 * поставщику ничего не сообщает, и его не показываем, а просим спросить товар и тираж.
 */
export function hasProduct(values: SupplierRequestValues): boolean {
  return isKnown(values.product);
}
