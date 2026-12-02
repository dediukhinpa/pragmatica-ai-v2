import { z } from 'zod';
import type { ValidationIssue } from '@business-ai/core';

/**
 * Части карточки поставщика от 01.12.2026 (миграция проекта 027): адреса офисов, складов и
 * производств и предложения по контрактной продукции и услугам по нанесению. Вынесены из
 * `supplier-card-full.ts`: у этих частей своя форма элемента и свои проверки.
 *
 * Пределы числа записей совпадают с CHECK миграции 027; длину текстов внутри jsonb база не
 * проверяет, её держит только этот модуль. Тексты замечаний значений полей не содержат.
 */

/** Вид места: офис, склад или производство. */
export const LOCATION_KINDS = ['office', 'warehouse', 'production'] as const;
export type LocationKind = (typeof LOCATION_KINDS)[number];
export const LOCATION_KIND_LABELS: Readonly<Record<LocationKind, string>> = {
  office: 'офис',
  warehouse: 'склад',
  production: 'производство',
};

/** Вид предложения: изготовление под заказ или услуга по нанесению. */
export const OFFERING_KINDS = ['contract', 'branding'] as const;
export type OfferingKind = (typeof OFFERING_KINDS)[number];
export const OFFERING_KIND_LABELS: Readonly<Record<OfferingKind, string>> = {
  contract: 'контрактная продукция',
  branding: 'нанесение',
};

/** Пределы числа записей (совпадают с CHECK миграции 027). */
export const MAX_SUPPLIER_LOCATIONS = 30;
export const MAX_SUPPLIER_OFFERINGS = 50;
/** Пределы длины полей внутри записей. */
export const MAX_LOCATION_CITY_LENGTH = 100;
export const MAX_LOCATION_TEXT_LENGTH = 300;
export const MAX_OFFERING_NAME_LENGTH = 200;
export const MAX_OFFERING_TEXT_LENGTH = 1000;

/**
 * Место поставщика с данными для транспортной компании. Обязателен только вид; место без
 * города и адреса ничего не сообщает и при нормализации отбрасывается.
 */
export interface SupplierLocation {
  kind: LocationKind;
  city?: string | undefined;
  address?: string | undefined;
  /** График работы и приёма машин. */
  schedule?: string | undefined;
  /** Контакт на месте: кому звонить водителю. */
  contact?: string | undefined;
  /** Въезд: пропуск, ограничения по габаритам и тоннажу. */
  entry?: string | undefined;
  /** Погрузка: рампа, погрузчик, способ и время. */
  loading?: string | undefined;
  note?: string | undefined;
}

/** Предложение поставщика: тип изготавливаемой продукции или технология нанесения. */
export interface SupplierOffering {
  kind: OfferingKind;
  /** Тип продукции (для контрактной) или технология (для нанесения). */
  name: string;
  /** Описание, в том числе материалы и технологии. */
  description?: string | undefined;
  /** Условия выполнения заказов: тиражи, сроки, требования к макетам. */
  terms?: string | undefined;
  /** Ориентировочные цены на базовую продукцию или прайс на нанесение. */
  prices?: string | undefined;
  /** КП и кейсы: ссылки или краткое описание. */
  cases?: string | undefined;
  /** Аргументы для продаж. */
  salesPoints?: string | undefined;
  /** Откуда сведения: страница, файл, письмо. */
  source?: string | undefined;
  /** На какую дату сведения верны (как в источнике). */
  date?: string | undefined;
}

type LocationTextKey = Exclude<keyof SupplierLocation, 'kind'>;
type OfferingTextKey = Exclude<keyof SupplierOffering, 'kind' | 'name'>;

/** Текстовые поля места: предел длины и подпись для людей. */
export const LOCATION_TEXT_FIELDS: Readonly<
  Record<LocationTextKey, { limit: number; label: string }>
> = {
  city: { limit: MAX_LOCATION_CITY_LENGTH, label: 'город' },
  address: { limit: MAX_LOCATION_TEXT_LENGTH, label: 'адрес' },
  schedule: { limit: MAX_LOCATION_TEXT_LENGTH, label: 'график' },
  contact: { limit: MAX_LOCATION_TEXT_LENGTH, label: 'контакт на месте' },
  entry: { limit: MAX_LOCATION_TEXT_LENGTH, label: 'въезд' },
  loading: { limit: MAX_LOCATION_TEXT_LENGTH, label: 'погрузка' },
  note: { limit: MAX_LOCATION_TEXT_LENGTH, label: 'примечание' },
};

/** Текстовые поля предложения: предел длины и подпись для людей. */
export const OFFERING_TEXT_FIELDS: Readonly<
  Record<OfferingTextKey, { limit: number; label: string }>
> = {
  description: { limit: MAX_OFFERING_TEXT_LENGTH, label: 'описание, материалы и технологии' },
  terms: { limit: MAX_OFFERING_TEXT_LENGTH, label: 'условия выполнения заказов' },
  prices: { limit: MAX_OFFERING_TEXT_LENGTH, label: 'цены' },
  cases: { limit: MAX_OFFERING_TEXT_LENGTH, label: 'КП и кейсы' },
  salesPoints: { limit: MAX_OFFERING_TEXT_LENGTH, label: 'аргументы для продаж' },
  source: { limit: MAX_LOCATION_TEXT_LENGTH, label: 'источник' },
  date: { limit: MAX_LOCATION_CITY_LENGTH, label: 'дата сведений' },
};

export const LOCATION_TEXT_KEYS = Object.keys(LOCATION_TEXT_FIELDS) as LocationTextKey[];
export const OFFERING_TEXT_KEYS = Object.keys(OFFERING_TEXT_FIELDS) as OfferingTextKey[];

/**
 * Пределов длины и числа записей в схемах нет намеренно (этап 177): отказ схемы сотруднику не
 * нужен, лишнее режет `card-sanitize.ts` с предупреждением, а записать его не даст
 * `validateExtraParts`.
 */
const textInput = z.string().trim().min(1).optional();

/** Место: вход инструментов и чтение из базы. */
export const supplierLocationSchema = z.object({
  kind: z.enum(LOCATION_KINDS),
  city: textInput,
  address: textInput,
  schedule: textInput,
  contact: textInput,
  entry: textInput,
  loading: textInput,
  note: textInput,
});

/** Предложение: вход инструментов и чтение из базы. */
export const supplierOfferingSchema = z.object({
  kind: z.enum(OFFERING_KINDS),
  name: z.string().trim().min(1),
  description: textInput,
  terms: textInput,
  prices: textInput,
  cases: textInput,
  salesPoints: textInput,
  source: textInput,
  date: textInput,
});

function cleanText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

const fold = (value: string | undefined): string =>
  (value ?? '').trim().toLowerCase().replaceAll('ё', 'е');

/** Одно и то же место: совпадают вид, город и адрес (без учёта регистра). */
export function sameLocation(a: SupplierLocation, b: SupplierLocation): boolean {
  return a.kind === b.kind && fold(a.city) === fold(b.city) && fold(a.address) === fold(b.address);
}

/** Одно и то же предложение: совпадают вид и название. */
export function sameOffering(a: SupplierOffering, b: SupplierOffering): boolean {
  return a.kind === b.kind && fold(a.name) === fold(b.name);
}

/** Слить повторы: более поздняя запись дополняет и уточняет раннюю. */
function mergeRepeated<T extends object>(items: readonly T[], same: (a: T, b: T) => boolean): T[] {
  const result: T[] = [];
  for (const item of items) {
    const index = result.findIndex((known) => same(known, item));
    const known = result[index];
    if (known === undefined) result.push(item);
    else result[index] = { ...known, ...item };
  }
  return result;
}

/**
 * Дополнить список мест: совпавшее место уточняется, остальные добавляются. Место без адреса,
 * записанное раньше по городу, получает адрес, а не превращается в два места.
 * `overwrite` - правка сотрудника (новое значение важнее), иначе заполняются только пустые поля.
 */
export function mergeLocations(
  current: readonly SupplierLocation[],
  incoming: readonly SupplierLocation[],
  overwrite: boolean,
): SupplierLocation[] {
  const result = [...current];
  for (const item of normalizeLocations(incoming)) {
    const exact = result.findIndex((known) => sameLocation(known, item));
    const byCity = result.findIndex(
      (known) =>
        known.kind === item.kind &&
        known.address === undefined &&
        known.city !== undefined &&
        fold(known.city) === fold(item.city),
    );
    const index = exact >= 0 ? exact : byCity;
    const known = result[index];
    if (known === undefined) result.push(item);
    else result[index] = overwrite ? { ...known, ...item } : { ...item, ...known };
  }
  return result;
}

/** Дополнить список предложений: правила те же, что у мест. */
export function mergeOfferings(
  current: readonly SupplierOffering[],
  incoming: readonly SupplierOffering[],
  overwrite: boolean,
): SupplierOffering[] {
  const result = [...current];
  for (const item of normalizeOfferings(incoming)) {
    const index = result.findIndex((known) => sameOffering(known, item));
    const known = result[index];
    if (known === undefined) result.push(item);
    else result[index] = overwrite ? { ...known, ...item } : { ...item, ...known };
  }
  return result;
}

/** Места в каноническом виде: тексты обрезаны, пустые и повторы убраны. */
export function normalizeLocations(
  items: readonly SupplierLocation[] | undefined,
): SupplierLocation[] {
  const cleaned = (items ?? []).map((item): SupplierLocation => {
    const result: SupplierLocation = { kind: item.kind };
    for (const key of LOCATION_TEXT_KEYS) {
      const value = cleanText(item[key]);
      if (value !== undefined) result[key] = value;
    }
    return result;
  });
  const meaningful = cleaned.filter(
    (item) => item.city !== undefined || item.address !== undefined,
  );
  return mergeRepeated(meaningful, sameLocation);
}

/** Предложения в каноническом виде: тексты обрезаны, без названия и повторы убраны. */
export function normalizeOfferings(
  items: readonly SupplierOffering[] | undefined,
): SupplierOffering[] {
  const cleaned = (items ?? []).map((item): SupplierOffering => {
    const result: SupplierOffering = { kind: item.kind, name: item.name.trim() };
    for (const key of OFFERING_TEXT_KEYS) {
      const value = cleanText(item[key]);
      if (value !== undefined) result[key] = value;
    }
    return result;
  });
  return mergeRepeated(
    cleaned.filter((item) => item.name !== ''),
    sameOffering,
  );
}

/** Замечания к местам и предложениям (после нормализации); значений не содержат. */
export function validateExtraParts(card: {
  locations?: readonly SupplierLocation[] | undefined;
  offerings?: readonly SupplierOffering[] | undefined;
}): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const locations = card.locations ?? [];
  if (locations.length > MAX_SUPPLIER_LOCATIONS) {
    issues.push({
      code: 'locations_too_many',
      message: `Адресов не больше ${MAX_SUPPLIER_LOCATIONS}.`,
    });
  }
  locations.forEach((item, index) => {
    const label = `Адрес ${index + 1}`;
    if (!LOCATION_KINDS.includes(item.kind)) {
      issues.push({
        code: 'location_kind_invalid',
        message: `${label}: вид места - офис, склад или производство.`,
      });
    }
    for (const key of LOCATION_TEXT_KEYS) {
      const field = LOCATION_TEXT_FIELDS[key];
      if ((item[key]?.length ?? 0) > field.limit) {
        const message = `${label}, ${field.label}: не длиннее ${field.limit} знаков.`;
        issues.push({ code: 'location_text_too_long', message });
      }
    }
  });
  const offerings = card.offerings ?? [];
  if (offerings.length > MAX_SUPPLIER_OFFERINGS) {
    issues.push({
      code: 'offerings_too_many',
      message: `Предложений не больше ${MAX_SUPPLIER_OFFERINGS}.`,
    });
  }
  offerings.forEach((item, index) => {
    const label = `Предложение ${index + 1}`;
    if (!OFFERING_KINDS.includes(item.kind)) {
      issues.push({
        code: 'offering_kind_invalid',
        message: `${label}: вид - контрактная продукция или нанесение.`,
      });
    }
    if (item.name.length > MAX_OFFERING_NAME_LENGTH) {
      issues.push({
        code: 'offering_text_too_long',
        message: `${label}, название: не длиннее ${MAX_OFFERING_NAME_LENGTH} знаков.`,
      });
    }
    for (const key of OFFERING_TEXT_KEYS) {
      const field = OFFERING_TEXT_FIELDS[key];
      if ((item[key]?.length ?? 0) > field.limit) {
        const message = `${label}, ${field.label}: не длиннее ${field.limit} знаков.`;
        issues.push({ code: 'offering_text_too_long', message });
      }
    }
  });
  return issues;
}

/** Сколько городов показывать одной строкой: дальше строка не читается. */
const MAX_CARD_CITIES = 5;

/**
 * Место поставщика для отбора и показа: города производств и складов. Офис не учитывается: по
 * его городу нельзя судить о сроке и стоимости доставки. Таких мест нет - прежние поля карточки.
 */
export function cardPlace(card: {
  locations?: readonly SupplierLocation[] | undefined;
  productionCity?: string | undefined;
  address?: string | undefined;
}): { city?: string | undefined; address?: string | undefined } {
  const shipping = (card.locations ?? []).filter((item) => item.kind !== 'office');
  const cities = new Map<string, string>();
  for (const { city } of shipping) {
    if (city !== undefined && !cities.has(fold(city))) cities.set(fold(city), city);
  }
  const city =
    cities.size === 0
      ? card.productionCity
      : [...cities.values()].slice(0, MAX_CARD_CITIES).join(', ');
  const address =
    card.address ?? shipping.find((item) => item.address !== undefined)?.address;
  return {
    ...(city === undefined ? {} : { city }),
    ...(address === undefined ? {} : { address }),
  };
}

/**
 * Один город для поискового запроса и сверки с реестром: прежнее поле карточки, а без него
 * первый город из списка мест (здесь годится и офис: по нему находят саму компанию).
 */
export function cardSearchCity(card: {
  locations?: readonly SupplierLocation[] | undefined;
  productionCity?: string | undefined;
}): string | undefined {
  return card.productionCity ?? card.locations?.find((item) => item.city !== undefined)?.city;
}
