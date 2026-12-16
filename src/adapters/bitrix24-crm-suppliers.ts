/**
 * Компании-поставщики Bitrix24 CRM. Компании обоих признаков читает `crm.item.list`
 * (entityTypeId 4): воронка «Поставщики» - по `categoryId`, тип компании - по `typeId` в
 * основном направлении. Строка `crm.item.list` несёт всё нужное: название, мультиполя `fm`,
 * `contactIds`, комментарий и пользовательские поля анкеты (`ufCrm_*`, коды - в
 * `bitrix24-crm-profile-fields.ts`, подписи вариантов списков - из `crm.company.fields`). Затем
 * реквизиты (`crm.requisite.list`: ИНН, КПП, ОГРН, руководитель, полное название, ОКВЭД) и
 * контакты (`crm.item.list` entityTypeId 3 по `contactIds`, уволенные не отдаются).
 *
 * Почему не `crm.company.list`: компании воронки «Поставщики» он отдаёт без пользовательских
 * полей и мультиполей (бой, 08.12.2026: сверка видела 0 из 190). Адаптер только читает. Все
 * запросы идут через общий клиент портала (один ограничитель частоты на процесс) с фоновым
 * приоритетом.
 *
 * Чего портал не отдал, то не пустое: у такой компании названы непрочитанные части (`unread`),
 * неразобранные строки списка считаются (`unreadable`), а id компаний более раннего прохода
 * возвращаются (`coveredIds`). Иначе неполный ответ выглядел бы как «в CRM этого нет».
 */

import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { DomainError } from '@business-ai/core';
import { z } from 'zod';
import { MAX_CONTACTS } from '../kit/domain/supplier-card';
import { CRM_PROFILE_FIELDS, CRM_SUPPLIERS_CURSOR_MARGIN_MS } from '../kit/ports/crm-suppliers';
import type {
  CrmProfileField,
  CrmProfileValue,
  CrmSupplierCompany,
  CrmSupplierContact,
  CrmSupplierPart,
  CrmSuppliers,
  CrmSuppliersCursor,
  CrmSuppliersPage,
  CrmSuppliersQuery,
} from '../kit/ports/crm-suppliers';
import { itemFieldKey, itemValue } from './bitrix24-company-types';
import {
  BITRIX24_CONTACT_FIRED_FIELD,
  BITRIX24_CONTACT_NOTE_FIELD,
  BITRIX24_CONTACT_ROLE_FIELD,
  BITRIX24_PROFILE_FIELD_CODES,
  BITRIX24_TECH_INN_FIELD,
} from './bitrix24-crm-profile-fields';
import {
  CONTACT_ENTITY_TYPE_ID,
  fmValues,
  isYes,
  listItemPages,
  profileValueOf,
  readFieldInfos,
  type ItemFieldInfos,
  type ValueStats,
} from './bitrix24-item-fields';
import { BACKGROUND_PRIORITY, PORTAL_PAGE_SIZE, listAllPages } from './bitrix24-lists';
import { portalFailure } from './portal-errors';
import { legalFieldText, parseLegalEntitiesText } from './bitrix24-legal-entities-text';
import type { LegalEntitiesField } from './bitrix24-legal-field';

/** Тип сущности «компания» в реквизитах и `crm.item.*`. */
const COMPANY_ENTITY_TYPE_ID = 4;
/** Основное направление компаний: там компании признака «тип компании». */
const DEFAULT_COMPANY_CATEGORY = 0;
/** Размер страницы списков Bitrix24 и порции id в фильтрах. */
const CHUNK_SIZE = 50;
/**
 * Предел страниц списка компаний за один вызов (защита от бесконечного перебора). Исчерпание
 * не ошибка: чтение останавливается, курсор просмотра стоит на последней строке, дальше
 * читает следующая порция.
 */
const MAX_COMPANY_PAGES = 400;
/** Предел страниц реквизитов и контактов на порцию из {@link CHUNK_SIZE} компаний. */
const MAX_AUX_PAGES = 20;
/**
 * Контактов компании не больше предела карточки. Меньший предел терял бы их навсегда: список
 * контактов карточки CRM заполняет один раз, пока он пуст.
 */
export const CRM_SUPPLIER_MAX_CONTACTS = MAX_CONTACTS;
/** Сколько значений мультиполя (почта, телефон, сайт) берётся из компании. */
const MAX_MULTI_FIELD_VALUES = 5;
/** Окончание ISO-времени с миллисекундами и Z: портал ждёт смещение в виде `+00:00`. */
const ISO_UTC_TAIL = /\.\d{3}Z$/;
const UTC_OFFSET = '+00:00';

/**
 * Признак «поставщик» на портале: тип компании (справочник `COMPANY_TYPE`, значение вроде
 * `SUPPLIER`) либо категория компаний (воронка «Поставщики»). Результат портала дополнительно
 * сверяется с признаком на стороне адаптера: портал мог проигнорировать ключ фильтра и отдать
 * все компании.
 */
export type Bitrix24SupplierMarker =
  | { kind: 'companyType'; value: string }
  | { kind: 'category'; id: number };

/** Журнал адаптера. */
export type CrmSuppliersLogger = (
  event: string,
  fields: Record<string, string | number>,
) => void;

/** Настройки адаптера. */
export interface Bitrix24CrmSuppliersOptions {
  /** Общий клиент портала (один ограничитель на приложение). */
  portal: Bitrix24PortalClient;
  /**
   * Признаки «поставщик»: компания - поставщик, если подходит под ЛЮБОЙ из них (объединение).
   * Не пусто, вид признака не повторяется. Bitrix24 не умеет надёжного «ИЛИ» в фильтре списка
   * компаний, поэтому каждый признак - отдельный проход чтения со своим курсором; порядок
   * списка - порядок проходов (компания из нескольких множеств отдаётся первым подходящим).
   */
  markers: readonly Bitrix24SupplierMarker[];
  /** Журнал: только счётчики, без названий, ИНН, ФИО, телефонов и почты. */
  logger?: CrmSuppliersLogger | undefined;
  /**
   * Поле «Все юридические лица» (задача 201): ИНН из него идут в `legalInns` компании. Не
   * задано - читаются только реквизиты. Общий с чтением карточки компании (один кэш описания).
   */
  legalField?: LegalEntitiesField | undefined;
}

const textSchema = z.string().nullish();
const idSchema = z.union([z.string().regex(/^\d{1,15}$/), z.number().int().nonnegative()]);
/** Строка списка компаний в виде, по которому идёт курсор и сверка признака. */
const companyRowSchema = z
  .object({
    ID: idSchema,
    TITLE: textSchema,
    COMPANY_TYPE: textSchema,
    CATEGORY_ID: z.union([z.string(), z.number()]).nullish(),
    DATE_MODIFY: textSchema,
  })
  .passthrough();
/** Ответ `crm.item.list`: записи лежат в `result.items`, поля в camelCase. */
const itemPageSchema = z.object({ items: z.array(z.unknown()) });
const itemRowSchema = z
  .object({
    id: idSchema,
    title: textSchema,
    typeId: textSchema,
    categoryId: z.union([z.string(), z.number()]).nullish(),
    updatedTime: textSchema,
  })
  .passthrough();
/** `contactIds` компании: нет поля или не список - контакты неизвестны. */
const contactIdsSchema = z.array(idSchema);
const requisiteRowSchema = z
  .object({
    ID: idSchema,
    ENTITY_ID: idSchema,
    RQ_INN: textSchema,
    RQ_KPP: textSchema,
    RQ_OGRN: textSchema,
    RQ_OGRNIP: textSchema,
    RQ_DIRECTOR: textSchema,
    RQ_COMPANY_FULL_NAME: textSchema,
    RQ_OKVED: textSchema,
  })
  .passthrough();
/** Только владелец реквизита: остальное в строке не разобралось. */
const requisiteOwnerSchema = z.object({ ENTITY_ID: idSchema }).passthrough();
const contactItemSchema = z
  .object({
    id: idSchema,
    name: textSchema,
    lastName: textSchema,
    secondName: textSchema,
    post: textSchema,
  })
  .passthrough();

/** Пользовательские поля анкеты и запасной ИНН - именами `crm.item.list`. */
const PROFILE_KEYS = [
  ...CRM_PROFILE_FIELDS.map((field) => itemFieldKey(BITRIX24_PROFILE_FIELD_CODES[field])),
  itemFieldKey(BITRIX24_TECH_INN_FIELD),
];
/** Поля компании в `crm.item.list`: мультиполя (`fm`) и связи без `select` портал не отдаёт. */
const ITEM_SELECT = [
  'id',
  'title',
  'typeId',
  'categoryId',
  'updatedTime',
  'fm',
  'contactIds',
  'comments',
  ...PROFILE_KEYS,
];
const REQUISITE_SELECT = [
  'ID',
  'ENTITY_ID',
  'RQ_INN',
  'RQ_KPP',
  'RQ_OGRN',
  'RQ_OGRNIP',
  'RQ_DIRECTOR',
  'RQ_COMPANY_FULL_NAME',
  'RQ_OKVED',
];
const CONTACT_SELECT = [
  'id',
  'name',
  'lastName',
  'secondName',
  'post',
  'fm',
  itemFieldKey(BITRIX24_CONTACT_ROLE_FIELD),
  itemFieldKey(BITRIX24_CONTACT_NOTE_FIELD),
  itemFieldKey(BITRIX24_CONTACT_FIRED_FIELD),
];

/** Непустой текст без краёв либо undefined. */
function clean(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? undefined : trimmed;
}


/** Время изменения в ISO (UTC) либо null, если портал не отдал разбираемую дату. */
function isoOf(value: string | null | undefined): string | null {
  const ms = Date.parse(value ?? '');
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Порядок курсора: время изменения, затем числовой id. */
function isAfter(
  row: { modifiedAt: string; id: string },
  cursor: { modifiedAt: string; id: string },
): boolean {
  const byTime = Date.parse(row.modifiedAt) - Date.parse(cursor.modifiedAt);
  return byTime > 0 || (byTime === 0 && Number(row.id) > Number(cursor.id));
}

/** Порции по {@link CHUNK_SIZE}. */
function chunksOf<T>(items: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let from = 0; from < items.length; from += CHUNK_SIZE) {
    chunks.push(items.slice(from, from + CHUNK_SIZE));
  }
  return chunks;
}

/** Код типа компании в каноническом виде: без пробелов по краям, заглавными (как в справочнике). */
function normalizedType(value: string): string {
  return value.trim().toUpperCase();
}

/** Признак с каноническим кодом типа (категория не меняется). */
function normalizedMarker(marker: Bitrix24SupplierMarker): Bitrix24SupplierMarker {
  return marker.kind === 'companyType'
    ? { kind: 'companyType', value: normalizedType(marker.value) }
    : marker;
}

/**
 * Признак «поставщик» у строки совпадает с данным. Портал мог не понять ключ фильтра и отдать все
 * компании - такие строки отбрасываются; нет самого поля - тоже (fail closed).
 */
function matchesMarker(
  marker: Bitrix24SupplierMarker,
  row: {
    COMPANY_TYPE?: string | null | undefined;
    CATEGORY_ID?: string | number | null | undefined;
  },
): boolean {
  if (marker.kind === 'companyType') {
    return clean(row.COMPANY_TYPE)?.toUpperCase() === normalizedType(marker.value);
  }
  return row.CATEGORY_ID !== null && row.CATEGORY_ID !== undefined
    ? Number(row.CATEGORY_ID) === marker.id
    : false;
}

/**
 * Реквизиты компании: первый реквизит с ИНН (порядок по id), ОГРН либо ОГРНИП. Реквизита с
 * ИНН нет - руководитель, полное название и ОКВЭД из первого реквизита.
 */
interface CompanyRequisites {
  inn?: string;
  kpp?: string;
  ogrn?: string;
  director?: string;
  fullLegalName?: string;
  okved?: string;
}

/** Идентификатор прохода: вид и значение признака (курсор не переносится на другое значение). */
export function bitrix24SupplierPassId(marker: Bitrix24SupplierMarker): string {
  return marker.kind === 'category' ? `category-${marker.id}` : `companyType-${marker.value}`;
}

/** Строка списка: `raw` - для курсора и сверки признака, `item` - строка `crm.item.list`. */
interface ListedRow {
  raw: unknown;
  item: Record<string, unknown>;
}

/** Контакт портала: карточка для порта (null - пустая) либо признак «уволен». */
type PortalContact = { fired: true } | { fired: false; card: CrmSupplierContact | null };

/** Текст поля строки `crm.item.list` (строка или число) либо undefined. */
function itemText(item: Record<string, unknown>, code: string): string | undefined {
  const value = itemValue(item, code);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' ? clean(value) : undefined;
}

/**
 * Id контактов компании по порядку портала; нет поля или не список - null (контакты
 * неизвестны, а не пусты).
 */
function contactIdsOf(item: Record<string, unknown>): string[] | null {
  const parsed = contactIdsSchema.safeParse(item['contactIds']);
  return parsed.success ? [...new Set(parsed.data.map(String))] : null;
}

/** Анкета компании: смысловой ключ -> значение; пустое и непереводимое не отдаётся. */
function profileOf(
  item: Record<string, unknown>,
  infos: ItemFieldInfos,
  stats: ProfileStats,
): Partial<Record<CrmProfileField, CrmProfileValue>> {
  const profile: Partial<Record<CrmProfileField, CrmProfileValue>> = {};
  for (const field of CRM_PROFILE_FIELDS) {
    const code = BITRIX24_PROFILE_FIELD_CODES[field];
    const raw = itemValue(item, code);
    const info = infos.get(itemFieldKey(code));
    // Значение есть, а описания поля портал не отдал: тип неизвестен (id варианта списка
    // выглядит как число), поэтому значение не отдаётся, а считается.
    if (info === undefined && raw !== null && raw !== undefined && raw !== '') {
      stats.undescribed += 1;
    }
    const value = profileValueOf(raw, info, stats);
    if (value !== undefined) profile[field] = value;
  }
  return profile;
}

/** Отметить у компании непрочитанную часть. */
function markUnread(company: CrmSupplierCompany, part: CrmSupplierPart): void {
  const unread = (company.unread ??= []);
  if (!unread.includes(part)) unread.push(part);
}

/** Состояние одного чтения списка компаний. */
interface ReadState {
  /** Новых (после курсора) компаний с признаком «поставщик» в результате. */
  fresh: number;
  mismatched: number;
  /** Компании более раннего прохода (подходят и под его признак). */
  covered: Set<string>;
  /** Строки, которые не удалось разобрать. */
  unreadable: number;
  /** Последняя просмотренная строка после курсора запроса. */
  viewed: CrmSuppliersCursor | null;
  /** Последняя строка, встреченная в этом чтении (защита от повторов при сдвиге списка). */
  last: CrmSuppliersCursor | null;
}

/** Счётчики разбора анкеты для журнала: значения, которые не удалось перевести. */
interface ProfileStats extends ValueStats {
  /** Значение есть, описания поля нет. */
  undescribed: number;
}

/**
 * Компании-поставщики на методах Bitrix24 CRM. Признаков может быть несколько (объединение):
 * проход `i` читает компании своего признака и пропускает те, что подходят под признак более
 * раннего прохода (их отдаёт тот проход). Так компания из двух множеств читается один раз без
 * общего состояния между проходами и между запусками, а курсоры проходов независимы. Курсор -
 * пара «время изменения, id»: список читается в порядке `updatedTime, id` от времени курсора
 * минус запас (`CRM_SUPPLIERS_CURSOR_MARGIN_MS`). Страницы запрашиваются по ключу (нижняя
 * граница времени = время последней прочитанной строки), а не по смещению от начала: правка
 * компании посреди чтения сдвигает порядок, и смещение пропустило бы строку. Смещение остаётся
 * только внутри группы строк с одинаковым временем (массовая правка), чтобы такая группа не
 * зацикливала чтение.
 */
export class Bitrix24CrmSuppliers implements CrmSuppliers {
  private readonly portal: Bitrix24PortalClient;
  private readonly markers: readonly Bitrix24SupplierMarker[];
  readonly passes: readonly string[];
  private readonly logger: CrmSuppliersLogger;
  private readonly legalField: LegalEntitiesField | undefined;
  /** Имя поля «Все юридические лица» в строках списка на время чтения; нет поля - null. */
  private legalKey: string | null = null;

  constructor(options: Bitrix24CrmSuppliersOptions) {
    this.portal = options.portal;
    this.legalField = options.legalField;
    // Код типа нормализуется: фильтр портала сравнивает без учёта регистра, а локальная сверка
    // строки - нет, и строчная настройка отбросила бы все компании.
    this.markers = options.markers.map(normalizedMarker);
    if (this.markers.length === 0) throw new Error('Нужен хотя бы один признак «поставщик».');
    const kinds = new Set(this.markers.map((marker) => marker.kind));
    if (kinds.size !== this.markers.length) {
      throw new Error('Вид признака «поставщик» не должен повторяться.');
    }
    this.passes = this.markers.map(bitrix24SupplierPassId);
    this.logger = options.logger ?? ((): void => undefined);
  }

  async listSupplierCompanies(query: CrmSuppliersQuery): Promise<CrmSuppliersPage> {
    try {
      return await this.read(query);
    } catch (error) {
      throw portalFailure(error, 'Поставщики CRM Bitrix24');
    }
  }

  private async read(query: CrmSuppliersQuery): Promise<CrmSuppliersPage> {
    const passIndex = query.pass === undefined ? 0 : this.passes.indexOf(query.pass);
    const own = this.markers[passIndex];
    if (own === undefined) {
      throw new DomainError('invalid_input', 'Неизвестный проход чтения поставщиков CRM.');
    }
    // Поле «Все юридические лица»: код нужен для `select` (без него портал поля не отдаёт).
    this.legalKey = (await this.legalField?.key(query.signal)) ?? null;
    // Признаки более ранних проходов: такие компании отдаёт тот проход, здесь они пропускаются.
    const priorMarkers = this.markers.slice(0, passIndex);
    const found: CrmSupplierCompany[] = [];
    // Строка `crm.item.list` отданной компании: из неё анкета, контакты и запасной ИНН.
    const items = new Map<string, Record<string, unknown>>();
    const state: ReadState = {
      fresh: 0,
      mismatched: 0,
      covered: new Set(),
      unreadable: 0,
      viewed: null,
      last: null,
    };
    const floor =
      query.after === null
        ? null
        : Date.parse(query.after.modifiedAt) - CRM_SUPPLIERS_CURSOR_MARGIN_MS;
    // Позиция следующего запроса: нижняя граница времени и сколько строк с ровно этим временем
    // уже прочитано. Смещение нужно только внутри группы с одинаковым временем (она может не
    // уместиться в страницу), а не от начала списка: сдвиг списка правками посреди чтения не
    // теряет строки.
    let base: number | null = floor;
    let tieOffset = 0;
    let hasMore = false;
    reading: for (let page = 0; page < MAX_COMPANY_PAGES; page += 1) {
      const rows = await this.readRows(own, base, tieOffset, query.signal);
      let tailTime: number | null = null;
      let tailCount = 0;
      for (const { raw, item } of rows) {
        const parsed = companyRowSchema.safeParse(raw);
        const modifiedAt = parsed.success ? isoOf(parsed.data.DATE_MODIFY) : null;
        if (!parsed.success || modifiedAt === null) {
          state.unreadable += 1;
          continue;
        }
        const time = Date.parse(modifiedAt);
        if (time === tailTime) tailCount += 1;
        else [tailTime, tailCount] = [time, 1];
        if (floor !== null && time < floor) continue;
        const key = { modifiedAt, id: String(parsed.data.ID) };
        // Строка уже встречалась в этом чтении (сдвиг списка): повторно не берётся.
        if (state.last !== null && !isAfter(key, state.last)) continue;
        const replayed = query.after !== null && !isAfter(key, query.after);
        const mine = matchesMarker(own, parsed.data);
        if (!mine || priorMarkers.some((marker) => matchesMarker(marker, parsed.data))) {
          // Чужая компания (портал мог проигнорировать фильтр) либо компания более раннего
          // прохода: пройдена курсором, но не отдаётся. Только первая - признак сбоя фильтра.
          if (mine) state.covered.add(key.id);
          if (!replayed) {
            if (!mine) state.mismatched += 1;
            state.viewed = key;
          }
          state.last = key;
          continue;
        }
        if (!replayed && state.fresh >= query.limit) {
          hasMore = true;
          break reading;
        }
        state.last = key;
        if (!replayed) {
          state.fresh += 1;
          state.viewed = key;
        }
        const company = this.companyOf(parsed.data, item, key.id, modifiedAt);
        // Правленная посреди чтения компания встречается дважды: остаётся свежая версия в конце.
        const earlier = found.findIndex((entry) => entry.id === key.id);
        if (earlier >= 0) found.splice(earlier, 1);
        found.push(replayed ? { ...company, replayed: true } : company);
        items.set(key.id, item);
      }
      if (rows.length < PORTAL_PAGE_SIZE) break;
      if (tailTime === null) {
        tieOffset += rows.length;
      } else if (tailTime === base) {
        tieOffset += tailCount;
      } else {
        base = tailTime;
        tieOffset = tailCount;
      }
      if (page === MAX_COMPANY_PAGES - 1) hasMore = true;
    }
    const stats = await this.attachProfiles(found, items, query.signal);
    await this.attachRequisites(found, items, query.signal);
    const contacts = await this.attachContacts(found, items, query.signal);
    // Только счётчики: названия, реквизиты и контакты в журнал не идут.
    this.logger('bitrix24_crm_suppliers', {
      pass: this.passes[passIndex] ?? '',
      companies: found.length,
      hasMore: hasMore ? 1 : 0,
      markerMismatch: state.mismatched,
      covered: state.covered.size,
      unreadable: state.unreadable,
      unread: found.filter((company) => company.unread !== undefined).length,
      profileValues: found.reduce(
        (sum, company) => sum + Object.keys(company.profile ?? {}).length,
        0,
      ),
      unknownOptions: stats.unknownOptions,
      undescribed: stats.undescribed,
      firedContacts: contacts.fired,
    });
    return {
      companies: found,
      hasMore,
      viewedUntil: state.viewed,
      markerMismatch: state.mismatched,
      coveredIds: [...state.covered],
      unreadable: state.unreadable,
    };
  }

  /**
   * Страница компаний `crm.item.list`, строки - в виде строки для курсора и сверки признака.
   * Воронка - фильтр `categoryId`; тип компании - `typeId` в основном направлении (компании
   * других направлений старые методы не отдают, а воронка поставщиков читается своим проходом).
   * Признак и время изменения берутся из ответа: защита `markerMismatch` сверяет ответ портала.
   */
  private async readRows(
    marker: Bitrix24SupplierMarker,
    base: number | null,
    tieOffset: number,
    signal: AbortSignal | undefined,
  ): Promise<ListedRow[]> {
    const filter: Record<string, unknown> =
      marker.kind === 'category'
        ? { categoryId: marker.id }
        : { categoryId: DEFAULT_COMPANY_CATEGORY, typeId: marker.value };
    if (base !== null) {
      filter['>=updatedTime'] = new Date(base).toISOString().replace(ISO_UTC_TAIL, UTC_OFFSET);
    }
    const reply = await this.portal.client.callPage(
      'crm.item.list',
      {
        entityTypeId: COMPANY_ENTITY_TYPE_ID,
        filter,
        order: { updatedTime: 'ASC', id: 'ASC' },
        select: this.legalKey === null ? ITEM_SELECT : [...ITEM_SELECT, this.legalKey],
        // Без `-1`: поведение «без подсчёта всего» у crm.item.list не проверено, а в списке
        // сотни записей, подсчёт дёшев.
        start: tieOffset,
      },
      itemPageSchema,
      { priority: BACKGROUND_PRIORITY, signal, retryUnknown: true },
    );
    return reply.result.items.map((raw) => {
      const parsed = itemRowSchema.safeParse(raw);
      // Неразобранная строка уходит как есть: её посчитает проверка строки (unreadable).
      if (!parsed.success) return { raw, item: {} };
      return {
        raw: {
          ID: parsed.data.id,
          TITLE: parsed.data.title,
          COMPANY_TYPE: parsed.data.typeId,
          CATEGORY_ID: parsed.data.categoryId,
          DATE_MODIFY: parsed.data.updatedTime,
        },
        item: parsed.data,
      };
    });
  }

  /**
   * Компания порта из строки `crm.item.list`: название, сайты, почта и телефоны (`fm`),
   * комментарий. Нет `fm` в строке - мультиполя не прочитаны (часть `details`): без почты и
   * сайта сопоставление ошиблось бы и завело вторую карточку.
   */
  private companyOf(
    row: z.infer<typeof companyRowSchema>,
    item: Record<string, unknown>,
    id: string,
    modifiedAt: string,
  ): CrmSupplierCompany {
    const fm = item['fm'];
    const comments = itemText(item, 'comments');
    const company: CrmSupplierCompany = {
      id,
      title: clean(row.TITLE) ?? '',
      modifiedAt,
      websites: fmValues(fm, 'WEB', MAX_MULTI_FIELD_VALUES),
      emails: fmValues(fm, 'EMAIL', MAX_MULTI_FIELD_VALUES),
      phones: fmValues(fm, 'PHONE', MAX_MULTI_FIELD_VALUES),
      contacts: [],
      ...(comments === undefined ? {} : { comments }),
    };
    // Непрочитана только компания без ключа `fm` в ответе. Пустой `fm` (на бою 14 из 202) -
    // компания прочитана, у неё просто нет телефонов, почты и сайта (решение владельца 08.12):
    // иначе они выпали бы из сверки и упёрлись бы в CRM_SUPPLIERS_MISSING_MAX_PERCENT.
    if (!('fm' in item)) markUnread(company, 'details');
    return company;
  }

  /**
   * Анкета компаний: подписи вариантов списков из описания полей (`crm.company.fields`, один
   * запрос на чтение и только если есть компании).
   */
  private async attachProfiles(
    companies: CrmSupplierCompany[],
    items: ReadonlyMap<string, Record<string, unknown>>,
    signal: AbortSignal | undefined,
  ): Promise<ProfileStats> {
    const stats: ProfileStats = { unknownOptions: 0, undescribed: 0 };
    if (companies.length === 0) return stats;
    const infos =
      this.legalField === undefined
        ? await readFieldInfos(this.portal.client, 'crm.company.fields', signal)
        : await this.legalField.infos(signal);
    for (const company of companies) {
      company.profile = profileOf(items.get(company.id) ?? {}, infos, stats);
    }
    return stats;
  }

  /**
   * Реквизиты (ИНН, КПП, ОГРН, руководитель, полное название, ОКВЭД) порциями по
   * {@link CHUNK_SIZE} компаний. ИНН в реквизитах нет - запасной из «ТЕХН - ИНН»; ОКВЭД
   * компании нет - из реквизита.
   */
  private async attachRequisites(
    companies: CrmSupplierCompany[],
    items: ReadonlyMap<string, Record<string, unknown>>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const byCompany = new Map<string, CompanyRequisites>();
    // Первый реквизит компании (порядок по id): из него руководитель, название и ОКВЭД, если
    // реквизита с ИНН нет.
    const firstOf = new Map<string, CompanyRequisites>();
    // Все ИНН реквизитов компании: у компании с несколькими юрлицами их несколько.
    const allInns = new Map<string, Set<string>>();
    for (const chunk of chunksOf(companies)) {
      const rows = await listAllPages(
        this.portal.client,
        'crm.requisite.list',
        {
          filter: {
            ENTITY_TYPE_ID: COMPANY_ENTITY_TYPE_ID,
            ENTITY_ID: chunk.map((company) => Number(company.id)),
          },
          order: { ID: 'ASC' },
          select: REQUISITE_SELECT,
        },
        {
          maxPages: MAX_AUX_PAGES,
          what: 'Реквизиты поставщиков CRM Bitrix24',
          signal,
        },
      );
      for (const raw of rows) {
        const parsed = requisiteRowSchema.safeParse(raw);
        if (!parsed.success) {
          // Чья это строка, иногда видно и без остального; не видно - неизвестны реквизиты
          // любой компании порции: ИНН мог быть именно в этой строке.
          const owner = requisiteOwnerSchema.safeParse(raw);
          const suspects = owner.success
            ? chunk.filter((company) => company.id === String(owner.data.ENTITY_ID))
            : chunk;
          for (const company of suspects) markUnread(company, 'requisites');
          continue;
        }
        const entityId = String(parsed.data.ENTITY_ID);
        const requisites = requisitesOf(parsed.data);
        if (!firstOf.has(entityId)) firstOf.set(entityId, requisites);
        if (requisites.inn !== undefined) {
          const known = allInns.get(entityId) ?? new Set<string>();
          known.add(requisites.inn);
          allInns.set(entityId, known);
        }
        // Первый реквизит с ИНН: у компании их бывает несколько (разные юрлица).
        if (requisites.inn === undefined || byCompany.has(entityId)) continue;
        byCompany.set(entityId, requisites);
      }
    }
    for (const company of companies) {
      const requisites = byCompany.get(company.id) ?? firstOf.get(company.id) ?? {};
      const item = items.get(company.id) ?? {};
      // ИНН из реквизитов надёжнее: «ТЕХН - ИНН» правят руками. Реквизиты не прочитаны - и
      // запасной не берётся: ИНН мог быть в непрочитанной строке.
      const unreadRequisites = company.unread?.includes('requisites') === true;
      const inn =
        requisites.inn ??
        (unreadRequisites ? undefined : itemText(item, BITRIX24_TECH_INN_FIELD));
      if (inn !== undefined) company.inn = inn;
      // Все ИНН компании: реквизиты и поле «Все юридические лица» (по ним идёт привязка).
      const legalText = this.legalKey === null ? undefined : legalFieldText(item[this.legalKey]);
      const legalInns = new Set<string>([
        ...(inn === undefined ? [] : [inn]),
        ...(allInns.get(company.id) ?? []),
        ...parseLegalEntitiesText(legalText).map((entry) => entry.inn),
      ]);
      if (legalInns.size > 0) company.legalInns = [...legalInns];
      if (requisites.kpp !== undefined) company.kpp = requisites.kpp;
      if (requisites.ogrn !== undefined) company.ogrn = requisites.ogrn;
      if (requisites.director !== undefined) company.director = requisites.director;
      if (requisites.fullLegalName !== undefined) {
        company.fullLegalName = requisites.fullLegalName;
      }
      if (requisites.okved !== undefined && company.profile?.okved === undefined) {
        company.profile = { ...company.profile, okved: requisites.okved };
      }
    }
  }

  /**
   * Контакты: `contactIds` из строки компании, карточки - `crm.item.list` entityTypeId 3 по
   * id порциями. Уволенные не отдаются (и не занимают предел). Нет связей в строке или портал
   * не отдал карточку контакта - контакты компании помечаются непрочитанными.
   */
  private async attachContacts(
    companies: CrmSupplierCompany[],
    items: ReadonlyMap<string, Record<string, unknown>>,
    signal: AbortSignal | undefined,
  ): Promise<{ fired: number }> {
    const linked = companies.map((company) => contactIdsOf(items.get(company.id) ?? {}));
    const wanted = [...new Set(linked.flatMap((ids) => ids ?? []))];
    const cards = new Map<string, PortalContact>();
    if (wanted.length > 0) {
      const infos = await readFieldInfos(this.portal.client, 'crm.contact.fields', signal);
      for (const chunk of chunksOf(wanted)) {
        const rows = await listItemPages(
          this.portal.client,
          {
            entityTypeId: CONTACT_ENTITY_TYPE_ID,
            filter: { '@id': chunk.map(Number) },
            order: { id: 'ASC' },
            select: CONTACT_SELECT,
          },
          { maxPages: MAX_AUX_PAGES, what: 'Контакты поставщиков CRM Bitrix24', signal },
        );
        for (const raw of rows) {
          const parsed = contactItemSchema.safeParse(raw);
          if (parsed.success) cards.set(String(parsed.data.id), contactOf(parsed.data, infos));
        }
      }
    }
    let fired = 0;
    companies.forEach((company, index) => {
      const ids = linked[index] ?? null;
      if (ids === null || ids.some((id) => !cards.has(id))) markUnread(company, 'contacts');
      const active: CrmSupplierContact[] = [];
      for (const id of ids ?? []) {
        const contact = cards.get(id);
        if (contact?.fired === true) fired += 1;
        else if (contact?.card != null) active.push(contact.card);
      }
      company.contacts = active.slice(0, CRM_SUPPLIER_MAX_CONTACTS);
    });
    return { fired };
  }
}

/** Реквизиты строки `crm.requisite.list`: только непустые. */
function requisitesOf(row: z.infer<typeof requisiteRowSchema>): CompanyRequisites {
  const values: Array<[keyof CompanyRequisites, string | undefined]> = [
    ['inn', clean(row.RQ_INN)],
    ['kpp', clean(row.RQ_KPP)],
    ['ogrn', clean(row.RQ_OGRN) ?? clean(row.RQ_OGRNIP)],
    ['director', clean(row.RQ_DIRECTOR)],
    ['fullLegalName', clean(row.RQ_COMPANY_FULL_NAME)],
    ['okved', clean(row.RQ_OKVED)],
  ];
  const requisites: CompanyRequisites = {};
  for (const [key, value] of values) if (value !== undefined) requisites[key] = value;
  return requisites;
}

/**
 * Контакт портала: ФИО, должность, первая почта и телефон (`fm`), уровень ЛПР (подпись варианта
 * из `crm.contact.fields`), комментарий. «Уволен» - контакт не отдаётся. Без ФИО, почты и
 * телефона карточка пустая (null).
 */
function contactOf(
  row: z.infer<typeof contactItemSchema>,
  infos: ItemFieldInfos,
): PortalContact {
  if (isYes(itemValue(row, BITRIX24_CONTACT_FIRED_FIELD))) return { fired: true };
  const fullName = clean(
    [row.lastName, row.name, row.secondName]
      .map(clean)
      .filter((part): part is string => part !== undefined)
      .join(' '),
  );
  const position = clean(row.post);
  const email = fmValues(row['fm'], 'EMAIL', 1)[0];
  const phone = fmValues(row['fm'], 'PHONE', 1)[0];
  if (fullName === undefined && email === undefined && phone === undefined) {
    return { fired: false, card: null };
  }
  const roleValue = profileValueOf(
    itemValue(row, BITRIX24_CONTACT_ROLE_FIELD),
    infos.get(itemFieldKey(BITRIX24_CONTACT_ROLE_FIELD)),
    { unknownOptions: 0 },
  );
  const role = Array.isArray(roleValue) ? roleValue[0] : roleValue;
  const note = itemText(row, BITRIX24_CONTACT_NOTE_FIELD);
  return {
    fired: false,
    card: {
      ...(fullName === undefined ? {} : { fullName }),
      ...(position === undefined ? {} : { position }),
      ...(email === undefined ? {} : { email }),
      ...(phone === undefined ? {} : { phone }),
      ...(role === undefined ? {} : { role }),
      ...(note === undefined ? {} : { note }),
    },
  };
}
