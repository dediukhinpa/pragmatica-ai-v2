import { z } from 'zod';
import {
  isWebFillContact,
  CONTACT_ROLES,
  DEFAULT_SUPPLIER_STATUS,
  SINGLE_CONTACT_ROLES,
  SUPPLIER_STATUSES,
  normalizeEmail,
  normalizeSupplierCard,
  primaryStatus,
  supplierCardIdFromHash,
  supplierCardIdSeed,
  type SupplierAssessmentParts,
  type SupplierCard,
  type SupplierCardSource,
  type SupplierContact,
  type SupplierStatus,
  type SupplierTerms,
  hasUnclearName,
  isPastUnclearName,
} from '../../kit/domain/supplier-card';
import {
  SUPPLIER_FULL_KEYS,
  pickFullParts,
  supplierFullFieldsShape,
} from '../../kit/domain/supplier-card-full';
import {
  LOCATION_KINDS,
  OFFERING_KINDS,
  mergeLocations,
  mergeOfferings,
  type SupplierLocation,
  type SupplierOffering,
} from '../../kit/domain/supplier-card-extra';
import { stableHash } from '@business-ai/core';
import { maskEmail } from './card-view';

/**
 * Поля карточки «как пришли»: все необязательные. Это и вход инструментов модели, и то, что
 * лежит в запросе подтверждения. Для новой карточки из полей строится карточка
 * (`cardFromFields`), для существующей поля накладываются поверх (`applyFieldsToCard`):
 * меняется только переданное, остальное сохраняется.
 */

/** Предел длины ИНН на входе: цифры с пробелами и дефисами (сама проверка - в домене). */
export const MAX_INN_INPUT_LENGTH = 32;

/** Реквизиты юрлица, кроме ИНН (разд. 10.1 ТЗ): их можно задать и поправить в карточке. */
const EXTRA_REQUISITE_KEYS = [
  'kpp',
  'ogrn',
  'legalAddress',
  'bankName',
  'bik',
  'settlementAccount',
  'correspondentAccount',
  'directorName',
] as const;

type RequisiteKey = (typeof EXTRA_REQUISITE_KEYS)[number];

// Этап 177: длины и число элементов не режутся схемой (ZodError = отказ сотруднику): лишнее
// обрезается кодом (`card-sanitize.ts`) с предупреждением.
const shortText = (): z.ZodString => z.string().trim().min(1);
const supplyList = z.array(shortText());

/** Контакт на входе: хотя бы одно из полей; `isPrimary` - сделать основным. */
const contactFieldsSchema = z.object({
  fullName: shortText().optional(),
  position: shortText().optional(),
  email: shortText().optional(),
  phone: shortText().optional(),
  messenger: shortText().optional(),
  /** Роли из обязательных; переданный список заменяет прежний у этого контакта. */
  roles: z
    .array(z.enum(CONTACT_ROLES))
    .optional()
    .describe(
      'director - генеральный директор, owner - владелец, pragmatika_manager - сотрудник ' +
        'поставщика, ответственный за работу с Прагматикой',
    ),
  source: shortText()
    .optional()
    .describe('Откуда контакт, если его назвал не сотрудник: страница или реестр и дата'),
  isPrimary: z.boolean().optional(),
});
export type ContactFields = z.infer<typeof contactFieldsSchema>;

/**
 * Какой контакт убрать при правке: по адресу почты (как записан или в маске из поиска) или ФИО.
 * Нужен хотя бы один признак; при двух совпадение по адресу.
 */
const removeContactSchema = z
  .object({
    email: shortText().optional(),
    fullName: shortText().optional(),
  })
  .refine((value) => value.email !== undefined || value.fullName !== undefined, {
    message: 'Укажите почту или ФИО контакта, который нужно убрать.',
  });
type RemoveContactFields = z.infer<typeof removeContactSchema>;

/** Какой адрес убрать: совпасть должны все названные признаки. */
const removeLocationSchema = z
  .object({
    kind: z.enum(LOCATION_KINDS).optional(),
    city: shortText().optional(),
    address: shortText().optional(),
  })
  .refine((value) => value.city !== undefined || value.address !== undefined, {
    message: 'Укажите город или адрес, который нужно убрать.',
  });

/** Какое предложение убрать: по названию, при необходимости ещё и по виду. */
const removeOfferingSchema = z.object({
  kind: z.enum(OFFERING_KINDS).optional(),
  name: shortText(),
});

/** Поля карточки, которые правка может очистить (значение неверно, а нового нет). */
const CLEARABLE_CARD_FIELDS = [
  'inn',
  'website',
  'productionCity',
  'address',
  'strengths',
  'weaknesses',
  'defectRatePercent',
  ...EXTRA_REQUISITE_KEYS,
  // Поля полной карточки (разд. 10 ТЗ): тоже можно очистить.
  ...SUPPLIER_FULL_KEYS,
] as const;

/** Условия на входе. */
const termFieldsSchema = z.object({
  payment: shortText().optional(),
  delivery: shortText().optional(),
  minBatch: shortText().optional(),
  leadTime: shortText().optional(),
  discounts: shortText().optional(),
});

/** Поля карточки на входе (см. описание модуля выше). */
export const supplierCardFieldsSchema = z.object({
  name: shortText().optional(),
  inn: shortText().optional(),
  website: shortText().optional(),
  kpp: shortText().optional(),
  ogrn: shortText().optional(),
  legalAddress: shortText().optional(),
  bankName: shortText().optional(),
  bik: shortText().optional(),
  settlementAccount: shortText().optional(),
  correspondentAccount: shortText().optional(),
  directorName: shortText().optional(),
  /** Единственный тип. Нужно несколько - `statuses` (при обоих полях действует `statuses`). */
  status: z.enum(SUPPLIER_STATUSES).optional(),
  statuses: z
    .array(z.enum(SUPPLIER_STATUSES))
    .optional()
    .describe(
      'Все типы поставщика целиком (список заменяет прежний): active - действующий, ' +
        'new - потенциальный, other - прочий, inactive - не действующий. Только со слов ' +
        'сотрудника или из файла',
    ),
  /** Контакты: новые добавляются, совпавшие по адресу (или ФИО) дополняются. */
  contacts: z.array(contactFieldsSchema).optional(),
  categories: supplyList.optional(),
  brands: supplyList.optional(),
  regions: supplyList.optional(),
  terms: termFieldsSchema.optional(),
  /** Город производства (разд. 10.7 ТЗ). */
  productionCity: shortText().optional(),
  /** Фактический адрес склада и производства (разд. 10.7). */
  address: shortText().optional(),
  /** Сильные стороны: с какими заказами лучше обращаться (разд. 10.9). */
  strengths: shortText().optional(),
  /** Слабые стороны: с какими заказами не стоит обращаться (разд. 10.9). */
  weaknesses: shortText().optional(),
  /** Процент брака по заказам, 0-100 (разд. 10.9). */
  defectRatePercent: z.number().optional(),
  /**
   * Поля полной карточки (разд. 10.1-10.9 ТЗ): виды поставщика, скидки, образцы, НДС,
   * документооборот, юрлица, упаковка, технологии, ссылки на материалы, сервис, оценка.
   * Значение (и список целиком) заменяет прежнее, кроме `locations` и `offerings`: они
   * дополняются, иначе правка одного адреса стирала бы остальные.
   */
  ...supplierFullFieldsShape,
  /** Заметка к карточке: добавляется, автор - сотрудник, нажавший кнопку. */
  note: shortText().optional(),
  /**
   * Убрать контакты (только при правке существующей карточки). Выполняется до добавления
   * `contacts`: пара «убрать + добавить» заменяет контакт, в том числе с неверными прежними
   * данными.
   */
  removeContacts: z.array(removeContactSchema).optional(),
  /** Убрать адреса и предложения (только при правке), выполняется до добавления новых. */
  removeLocations: z.array(removeLocationSchema).optional(),
  removeOfferings: z.array(removeOfferingSchema).optional(),
  /** Очистить поле карточки (только при правке): нужно, когда прежнее значение неверно. */
  clear: z.array(z.enum(CLEARABLE_CARD_FIELDS)).max(CLEARABLE_CARD_FIELDS.length).optional(),
  /** Убрать из списков «что поставляет» (только при правке существующей карточки). */
  removeCategories: supplyList.optional(),
  removeBrands: supplyList.optional(),
  removeRegions: supplyList.optional(),
});
export type SupplierCardFields = z.infer<typeof supplierCardFieldsSchema>;

/** В карточке уже есть заметка с этим текстом (без учёта пробелов по краям). */
function hasNote(notes: readonly { text: string }[], text: string): boolean {
  return notes.some((note) => note.text.trim() === text.trim());
}

/** Источник записи на входе инструментов: файл идёт только через загрузку пачки. */
export const toolSourceSchema = z.enum(['chat', 'email']);

/** Контекст построения карточки: кто и когда, откуда. */
export interface CardBuildContext {
  userId: string;
  nowIso: string;
  source: SupplierCardSource;
}

function toContact(fields: ContactFields): SupplierContact {
  return {
    ...(fields.fullName === undefined ? {} : { fullName: fields.fullName }),
    ...(fields.position === undefined ? {} : { position: fields.position }),
    ...(fields.email === undefined ? {} : { email: normalizeEmail(fields.email) }),
    ...(fields.phone === undefined ? {} : { phone: fields.phone }),
    ...(fields.messenger === undefined ? {} : { messenger: fields.messenger }),
    ...(fields.roles === undefined ? {} : { roles: [...fields.roles] }),
    ...(fields.source === undefined ? {} : { source: fields.source }),
    isPrimary: fields.isPrimary === true,
  };
}

function definedTerms(terms: z.infer<typeof termFieldsSchema> | undefined): SupplierTerms {
  const result: SupplierTerms = {};
  for (const key of ['payment', 'delivery', 'minBatch', 'leadTime', 'discounts'] as const) {
    const value = terms?.[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/** Заданные поля расположения и оценки (разд. 10.7 и 10.9). */
function assessmentOf(fields: SupplierCardFields): SupplierAssessmentParts {
  return {
    ...(fields.productionCity === undefined ? {} : { productionCity: fields.productionCity }),
    ...(fields.address === undefined ? {} : { address: fields.address }),
    ...(fields.strengths === undefined ? {} : { strengths: fields.strengths }),
    ...(fields.weaknesses === undefined ? {} : { weaknesses: fields.weaknesses }),
    ...(fields.defectRatePercent === undefined
      ? {}
      : { defectRatePercent: fields.defectRatePercent }),
  };
}

/**
 * Типы, которые назвал источник: набор, а без него единственный `status`. Не назван ни один -
 * undefined: карточка остаётся без набора, и агент уточнит тип у сотрудника.
 */
function statusesOf(fields: SupplierCardFields): SupplierStatus[] | undefined {
  if (fields.statuses !== undefined && fields.statuses.length > 0) return [...fields.statuses];
  return fields.status === undefined ? undefined : [fields.status];
}

/** Заданные реквизиты юрлица, кроме ИНН. */
function requisitesOf(fields: SupplierCardFields): Partial<Record<RequisiteKey, string>> {
  const result: Partial<Record<RequisiteKey, string>> = {};
  for (const key of EXTRA_REQUISITE_KEYS) {
    const value = fields[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/** Идентификатор новой карточки: из ИНН, а без него из названия (одна компания - один id). */
export function newCardId(fields: Pick<SupplierCardFields, 'name' | 'inn'>, salt = ''): string {
  const seed = supplierCardIdSeed({ name: fields.name ?? '', inn: fields.inn });
  return supplierCardIdFromHash(stableHash(salt === '' ? seed : [seed, salt]));
}

/** Новая карточка из полей. Пустое название даёт пустую строку: поймает проверка карточки. */
export function cardFromFields(
  fields: SupplierCardFields,
  context: CardBuildContext,
  id: string,
): SupplierCard {
  const statuses = statusesOf(fields);
  return {
    id,
    name: fields.name ?? '',
    ...(fields.inn === undefined ? {} : { inn: fields.inn }),
    ...(fields.website === undefined ? {} : { website: fields.website }),
    ...requisitesOf(fields),
    status: primaryStatus(statuses ?? []) ?? DEFAULT_SUPPLIER_STATUS,
    ...(statuses === undefined ? {} : { statuses }),
    contacts: (fields.contacts ?? []).map(toContact),
    supplies: {
      categories: [...(fields.categories ?? [])],
      brands: [...(fields.brands ?? [])],
      regions: [...(fields.regions ?? [])],
    },
    terms: definedTerms(fields.terms),
    ...assessmentOf(fields),
    ...pickFullParts(fields),
    notes:
      fields.note === undefined
        ? []
        : [{ text: fields.note, authorId: context.userId, createdAt: context.nowIso }],
    createdBy: context.userId,
    createdAt: context.nowIso,
    updatedBy: context.userId,
    updatedAt: context.nowIso,
    source: context.source,
  };
}

function sameContact(a: SupplierContact, b: SupplierContact): boolean {
  if (a.email !== undefined && b.email !== undefined) return a.email === b.email;
  const nameA = a.fullName?.trim().toLowerCase();
  const nameB = b.fullName?.trim().toLowerCase();
  return nameA !== undefined && nameA === nameB;
}

/** Контакты без тех, что совпали с `remove` (по адресу, иначе по ФИО). */
function removeContacts(
  current: readonly SupplierContact[],
  remove: readonly RemoveContactFields[],
): SupplierContact[] {
  const matches = (contact: SupplierContact, target: RemoveContactFields): boolean => {
    if (target.email !== undefined) {
      if (contact.email === undefined) return false;
      const wanted = normalizeEmail(target.email);
      // Модель видит адрес только в маске (`i***@host`): по ней контакт тоже находится.
      return normalizeEmail(contact.email) === wanted || maskEmail(contact.email) === target.email;
    }
    const name = target.fullName?.trim().toLowerCase();
    return name !== undefined && contact.fullName?.trim().toLowerCase() === name;
  };
  return current.filter((contact) => !remove.some((target) => matches(contact, target)));
}

function upsertContacts(
  current: readonly SupplierContact[],
  incoming: readonly ContactFields[],
): SupplierContact[] {
  const result = current.map((contact) => ({ ...contact }));
  for (const fields of incoming) {
    const contact = toContact(fields);
    const index = result.findIndex((item) => sameContact(item, contact));
    const found = index < 0 ? undefined : result[index];
    if (found === undefined) {
      result.push(contact);
    } else {
      const merged = { ...found, ...contact, isPrimary: found.isPrimary || contact.isPrimary };
      // patch-172: правка человеком подтверждает контакт из интернета - пометка снимается.
      if (isWebFillContact(found) && contact.source === undefined) delete merged.source;
      result[index] = merged;
    }
    const keep = index < 0 ? result.length - 1 : index;
    // Контакт, объявленный основным, снимает отметку с остальных.
    if (contact.isPrimary) {
      result.forEach((item, position) => {
        item.isPrimary = position === keep;
      });
    }
    // Новый директор (или ответственный) сменяет прежнего: роль переходит, сам контакт остаётся.
    const taken = SINGLE_CONTACT_ROLES.filter((role) => contact.roles?.includes(role) === true);
    result.forEach((item, position) => {
      if (position === keep || item.roles === undefined) return;
      item.roles = item.roles.filter((role) => !taken.includes(role));
    });
  }
  return result;
}

const foldPlace = (value: string | undefined): string =>
  (value ?? '').trim().toLowerCase().replaceAll('ё', 'е');

/** Адреса после правки: сначала убираются названные, затем добавляются и уточняются новые. */
function editLocations(
  current: readonly SupplierLocation[],
  fields: SupplierCardFields,
): SupplierLocation[] {
  const kept = current.filter(
    (item) =>
      !(fields.removeLocations ?? []).some(
        (target) =>
          (target.kind === undefined || target.kind === item.kind) &&
          (target.city === undefined || foldPlace(target.city) === foldPlace(item.city)) &&
          (target.address === undefined || foldPlace(target.address) === foldPlace(item.address)),
      ),
  );
  return mergeLocations(kept, fields.locations ?? [], true);
}

/** Предложения после правки: правила те же, что у адресов. */
function editOfferings(
  current: readonly SupplierOffering[],
  fields: SupplierCardFields,
): SupplierOffering[] {
  const kept = current.filter(
    (item) =>
      !(fields.removeOfferings ?? []).some(
        (target) =>
          (target.kind === undefined || target.kind === item.kind) &&
          foldPlace(target.name) === foldPlace(item.name),
      ),
  );
  return mergeOfferings(kept, fields.offerings ?? [], true);
}

function unionList(
  current: readonly string[],
  add: readonly string[] | undefined,
  remove: readonly string[] | undefined,
): string[] {
  const removed = new Set((remove ?? []).map((item) => item.trim().toLowerCase()));
  const kept = current.filter((item) => !removed.has(item.trim().toLowerCase()));
  return [...kept, ...(add ?? [])];
}

/** Шаг, на который версия правки опережает прежнюю, если часы не ушли вперёд. */
const VERSION_STEP_MS = 1;

/**
 * Время правки как версия карточки: строго позже прежнего `updatedAt`. Две правки в одну
 * миллисекунду (или часы, ушедшие назад) иначе дали бы одинаковую версию, и проверка версии
 * не отличила бы их.
 */
function versionTime(nowIso: string, previous: string | undefined): string {
  const before = previous === undefined ? Number.NaN : Date.parse(previous);
  const now = Date.parse(nowIso);
  if (Number.isNaN(before) || Number.isNaN(now) || now > before) return nowIso;
  return new Date(before + VERSION_STEP_MS).toISOString();
}

/**
 * Поля из файла или «обновить существующую» без прежнего названия: переименованную карточку
 * старая выгрузка назад не называет (пакет 86).
 */
export function keepRenamedName(
  existing: SupplierCard,
  fields: SupplierCardFields,
): SupplierCardFields {
  if (fields.name === undefined || !isPastUnclearName(existing, fields.name)) return fields;
  const { name: _past, ...rest } = fields;
  return rest;
}

/** Сотрудник явно назвал в правке то же название, что помечено: это подтверждение. */
export function confirmsUnclearName(card: SupplierCard, fields: SupplierCardFields): boolean {
  if (fields.name === undefined || !hasUnclearName(card)) return false;
  return hasUnclearName({ name: fields.name, unclearName: card.unclearName });
}

/**
 * Наложить поля на существующую карточку: переданные заменяют прежние значения, контакты
 * дополняются, списки объединяются (с удалением по `remove*`), заметка добавляется.
 * Остальное не меняется. `updatedBy`/`updatedAt` ставит вызывающий через контекст.
 */
export function applyFieldsToCard(
  existing: SupplierCard,
  fields: SupplierCardFields,
  context: CardBuildContext,
): SupplierCard {
  const kept =
    fields.removeContacts === undefined
      ? existing.contacts
      : removeContacts(existing.contacts, fields.removeContacts);
  const card: SupplierCard = {
    ...existing,
    contacts: fields.contacts === undefined ? kept : upsertContacts(kept, fields.contacts),
    supplies: {
      categories: unionList(
        existing.supplies.categories,
        fields.categories,
        fields.removeCategories,
      ),
      brands: unionList(existing.supplies.brands, fields.brands, fields.removeBrands),
      regions: unionList(existing.supplies.regions, fields.regions, fields.removeRegions),
    },
    terms: { ...existing.terms, ...definedTerms(fields.terms) },
    ...assessmentOf(fields),
    ...pickFullParts(fields),
    ...requisitesOf(fields),
    // Такая же заметка уже есть - не повторяем (patch-148): повторная загрузка того же файла с
    // оборотом по юрлицам иначе добавляла бы разбивку заново.
    notes:
      fields.note === undefined || hasNote(existing.notes, fields.note)
        ? existing.notes
        : [
            ...existing.notes,
            { text: fields.note, authorId: context.userId, createdAt: context.nowIso },
          ],
    updatedBy: context.userId,
    updatedAt: versionTime(context.nowIso, existing.updatedAt),
  };
  if (fields.name !== undefined) card.name = fields.name;
  if (fields.inn !== undefined) card.inn = fields.inn;
  if (fields.website !== undefined) card.website = fields.website;
  // patch-172: сайт или срок, внесённые человеком, подтверждены - пометка «из интернета» снимается.
  const confirmed = new Set<string>([
    ...(fields.website === undefined ? [] : ['website']),
    ...(fields.terms?.leadTime === undefined ? [] : ['leadTime']),
  ]);
  if (card.webMarks !== undefined && confirmed.size > 0) {
    card.webMarks = card.webMarks.filter((mark) => !confirmed.has(mark.field));
  }
  const statuses = statusesOf(fields);
  if (statuses !== undefined) {
    card.statuses = statuses;
    card.status = primaryStatus(statuses) ?? card.status;
  }
  if (fields.locations !== undefined || fields.removeLocations !== undefined) {
    card.locations = editLocations(existing.locations ?? [], fields);
  }
  if (fields.offerings !== undefined || fields.removeOfferings !== undefined) {
    card.offerings = editOfferings(existing.offerings ?? [], fields);
  }
  // «Без НДС» отменяет прежнюю ставку (ставка бывает только у плательщика).
  if (fields.vatMode === 'no_vat' && fields.vatRatePercent === undefined) {
    delete card.vatRatePercent;
  }
  // Очистка выполняется последней: поле, заданное и очищенное разом, остаётся пустым.
  for (const field of fields.clear ?? []) delete card[field];
  return card;
}

/** Есть ли в полях хоть что-то, кроме названия: нужно, чтобы отличить пустую правку. */
export function hasAnyField(fields: SupplierCardFields): boolean {
  return Object.values(fields).some((value) => value !== undefined);
}

/**
 * Обновление подменило бы ИНН найденного поставщика: у существующей карточки он задан, а в
 * накладываемых полях другой. Такое «обновление» превратило бы одного поставщика в другого
 * (R7-08), поэтому кнопку «Обновить существующую» в этом случае не предлагают и не принимают.
 */
export function innWouldChange(existing: SupplierCard, fields: SupplierCardFields): boolean {
  if (existing.inn === undefined || fields.inn === undefined) return false;
  // Сравнение после той же нормализации, что и при записи (пробелы и пр.).
  const next = normalizeSupplierCard({ ...existing, inn: fields.inn }).inn;
  return next !== undefined && next !== existing.inn;
}
