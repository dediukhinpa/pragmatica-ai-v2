/**
 * Компании-поставщики Bitrix24 CRM. Тип компании читает `crm.company.list` с фильтром, категорию
 * (воронку) - `crm.item.list`, а остальные поля её компаний - `crm.company.list` по id. Затем
 * реквизиты (`crm.requisite.list`: ИНН, КПП, ОГРН) и контакты (`crm.company.contact.items.get`
 * пакетом, затем `crm.contact.list`). Адаптер только читает. Все запросы идут через общий клиент
 * портала (один ограничитель частоты на процесс) с фоновым приоритетом.
 *
 * Чего портал не отдал, то не пустое: у такой компании названы непрочитанные части (`unread`),
 * неразобранные строки списка считаются (`unreadable`), а id компаний более раннего прохода
 * возвращаются (`coveredIds`). Иначе неполный ответ выглядел бы как «в CRM этого нет».
 */

import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { DomainError } from '@business-ai/core';
import { z } from 'zod';
import { MAX_CONTACTS } from '../kit/domain/supplier-card';
import { CRM_SUPPLIERS_CURSOR_MARGIN_MS } from '../kit/ports/crm-suppliers';
import type {
  CrmSupplierCompany,
  CrmSupplierContact,
  CrmSupplierPart,
  CrmSuppliers,
  CrmSuppliersCursor,
  CrmSuppliersPage,
  CrmSuppliersQuery,
} from '../kit/ports/crm-suppliers';
import {
  BACKGROUND_PRIORITY,
  PORTAL_PAGE_SIZE,
  callBatch,
  listAllPages,
} from './bitrix24-lists';
import { portalFailure } from './portal-errors';

/** Тип сущности «компания» в реквизитах CRM. */
const COMPANY_ENTITY_TYPE_ID = 4;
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
/** `start = -1`: страница без подсчёта всего (быстрее на больших списках). */
const NO_TOTAL_START = -1;
const pageSchema = z.array(z.unknown());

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
}

const textSchema = z.string().nullish();
const idSchema = z.union([z.string().regex(/^\d{1,15}$/), z.number().int().nonnegative()]);
/** Мультиполе: список `{ VALUE }`; неожиданный вид (например `false`) читается как пустое. */
const multiFieldSchema = z
  .array(z.object({ VALUE: textSchema }).passthrough())
  .nullish()
  .catch(undefined);
const companyRowSchema = z
  .object({
    ID: idSchema,
    TITLE: textSchema,
    COMPANY_TYPE: textSchema,
    CATEGORY_ID: z.union([z.string(), z.number()]).nullish(),
    DATE_MODIFY: textSchema,
    ADDRESS_LEGAL: textSchema,
    WEB: multiFieldSchema,
    EMAIL: multiFieldSchema,
    PHONE: multiFieldSchema,
  })
  .passthrough();
/** Ответ `crm.item.list`: записи лежат в `result.items`, поля в camelCase. */
const itemPageSchema = z.object({ items: z.array(z.unknown()) });
const itemRowSchema = z
  .object({
    id: idSchema,
    title: textSchema,
    categoryId: z.union([z.string(), z.number()]).nullish(),
    updatedTime: textSchema,
  })
  .passthrough();
const requisiteRowSchema = z
  .object({
    ID: idSchema,
    ENTITY_ID: idSchema,
    RQ_INN: textSchema,
    RQ_KPP: textSchema,
    RQ_OGRN: textSchema,
    RQ_OGRNIP: textSchema,
  })
  .passthrough();
/** Только владелец реквизита: остальное в строке не разобралось. */
const requisiteOwnerSchema = z.object({ ENTITY_ID: idSchema }).passthrough();
const contactLinkSchema = z
  .object({
    CONTACT_ID: idSchema,
    SORT: z.union([z.string(), z.number()]).nullish(),
    IS_PRIMARY: textSchema,
  })
  .passthrough();
const contactRowSchema = z
  .object({
    ID: idSchema,
    NAME: textSchema,
    LAST_NAME: textSchema,
    SECOND_NAME: textSchema,
    POST: textSchema,
    PHONE: multiFieldSchema,
    EMAIL: multiFieldSchema,
  })
  .passthrough();

/** Поля компании, запрашиваемые явно: мультиполя без `select` портал не отдаёт. */
const COMPANY_SELECT = [
  'ID',
  'TITLE',
  'COMPANY_TYPE',
  'CATEGORY_ID',
  'DATE_MODIFY',
  'ADDRESS_LEGAL',
  'WEB',
  'EMAIL',
  'PHONE',
];
const ITEM_SELECT = ['id', 'title', 'categoryId', 'updatedTime'];
const REQUISITE_SELECT = ['ID', 'ENTITY_ID', 'RQ_INN', 'RQ_KPP', 'RQ_OGRN', 'RQ_OGRNIP'];
const CONTACT_SELECT = ['ID', 'NAME', 'LAST_NAME', 'SECOND_NAME', 'POST', 'PHONE', 'EMAIL'];

/** Непустой текст без краёв либо undefined. */
function clean(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Значения мультиполя: непустые, без повторов, не больше {@link MAX_MULTI_FIELD_VALUES}. */
function multiValues(field: Array<{ VALUE?: string | null | undefined }> | null | undefined) {
  const values: string[] = [];
  for (const item of field ?? []) {
    const value = clean(item.VALUE);
    if (value !== undefined && !values.includes(value)) values.push(value);
  }
  return values.slice(0, MAX_MULTI_FIELD_VALUES);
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

/** Реквизиты компании: первый реквизит с ИНН (порядок по id), ОГРН либо ОГРНИП. */
interface CompanyRequisites {
  inn?: string;
  kpp?: string;
  ogrn?: string;
}

/** Идентификатор прохода: вид и значение признака (курсор не переносится на другое значение). */
export function bitrix24SupplierPassId(marker: Bitrix24SupplierMarker): string {
  return marker.kind === 'category' ? `category-${marker.id}` : `companyType-${marker.value}`;
}

/**
 * Контакты компании по порядку: основной первым, затем по сортировке; не больше предела.
 * Портал отказал или связь не разобралась - null (контакты неизвестны).
 */
function contactIdsOf(rows: readonly unknown[] | null): string[] | null {
  const parsed = z.array(contactLinkSchema).safeParse(rows);
  if (!parsed.success) return null;
  const links = [...parsed.data].sort((left, right) => {
    const primary = Number(right.IS_PRIMARY === 'Y') - Number(left.IS_PRIMARY === 'Y');
    return primary !== 0 ? primary : Number(left.SORT ?? 0) - Number(right.SORT ?? 0);
  });
  return links.slice(0, CRM_SUPPLIER_MAX_CONTACTS).map((link) => String(link.CONTACT_ID));
}

/** Строка списка; `complete: false` - поля компании портал не отдал. */
interface ListedRow {
  raw: unknown;
  complete: boolean;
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

/**
 * Компании-поставщики на методах Bitrix24 CRM. Признаков может быть несколько (объединение):
 * проход `i` читает компании своего признака и пропускает те, что подходят под признак более
 * раннего прохода (их отдаёт тот проход). Так компания из двух множеств читается один раз без
 * общего состояния между проходами и между запусками, а курсоры проходов независимы. Курсор -
 * пара «время изменения, id»: список
 * читается в порядке `DATE_MODIFY, ID` от времени курсора минус запас
 * (`CRM_SUPPLIERS_CURSOR_MARGIN_MS`). Страницы запрашиваются по ключу (нижняя граница времени =
 * время последней прочитанной строки), а не по смещению от начала: правка компании посреди
 * чтения сдвигает порядок, и смещение пропустило бы строку. Смещение остаётся только внутри
 * группы строк с одинаковым временем (массовая правка), чтобы такая группа не зацикливала чтение.
 */
export class Bitrix24CrmSuppliers implements CrmSuppliers {
  private readonly portal: Bitrix24PortalClient;
  private readonly markers: readonly Bitrix24SupplierMarker[];
  readonly passes: readonly string[];
  private readonly logger: CrmSuppliersLogger;

  constructor(options: Bitrix24CrmSuppliersOptions) {
    this.portal = options.portal;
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
    // Признаки более ранних проходов: такие компании отдаёт тот проход, здесь они пропускаются.
    const priorMarkers = this.markers.slice(0, passIndex);
    const found: CrmSupplierCompany[] = [];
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
      for (const { raw, complete } of rows) {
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
        const company = this.companyOf(parsed.data, key.id, modifiedAt);
        if (!complete) markUnread(company, 'details');
        // Правленная посреди чтения компания встречается дважды: остаётся свежая версия в конце.
        const earlier = found.findIndex((item) => item.id === key.id);
        if (earlier >= 0) found.splice(earlier, 1);
        found.push(replayed ? { ...company, replayed: true } : company);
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
    await this.attachRequisites(found, query.signal);
    await this.attachContacts(found, query.signal);
    // Только счётчики: названия, реквизиты и контакты в журнал не идут.
    this.logger('bitrix24_crm_suppliers', {
      pass: this.passes[passIndex] ?? '',
      companies: found.length,
      hasMore: hasMore ? 1 : 0,
      markerMismatch: state.mismatched,
      covered: state.covered.size,
      unreadable: state.unreadable,
      unread: found.filter((company) => company.unread !== undefined).length,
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
   * Страница строк в виде строки `crm.company.list`. Тип компании читается `crm.company.list`
   * с фильтром. Категория - `crm.item.list`: `crm.company.list` игнорирует фильтр `CATEGORY_ID`
   * (на боевом портале отдавал все компании), а `crm.item.list` его применяет.
   */
  private async readRows(
    marker: Bitrix24SupplierMarker,
    base: number | null,
    tieOffset: number,
    signal: AbortSignal | undefined,
  ): Promise<ListedRow[]> {
    if (marker.kind === 'companyType') {
      const reply = await this.portal.client.callPage(
        'crm.company.list',
        this.companyParams(marker.value, base, tieOffset),
        pageSchema,
        { priority: BACKGROUND_PRIORITY, signal, retryUnknown: true },
      );
      return reply.result.map((raw) => ({ raw, complete: true }));
    }
    const filter: Record<string, unknown> = { categoryId: marker.id };
    if (base !== null) {
      filter['>=updatedTime'] = new Date(base).toISOString().replace(ISO_UTC_TAIL, UTC_OFFSET);
    }
    const reply = await this.portal.client.callPage(
      'crm.item.list',
      {
        entityTypeId: COMPANY_ENTITY_TYPE_ID,
        filter,
        order: { updatedTime: 'ASC', id: 'ASC' },
        select: ITEM_SELECT,
        // Без `-1`: поведение «без подсчёта всего» у crm.item.list не проверено, а в категории
        // сотни записей, подсчёт дёшев.
        start: tieOffset,
      },
      itemPageSchema,
      { priority: BACKGROUND_PRIORITY, signal, retryUnknown: true },
    );
    const items = reply.result.items;
    // Строки без разбираемого id отдаются как есть: их посчитает проверка строки (unreadable).
    const ids = items.flatMap((raw) => {
      const parsed = itemRowSchema.safeParse(raw);
      return parsed.success ? [Number(parsed.data.id)] : [];
    });
    const details = await this.companyDetails(ids, signal);
    return items.map((raw) => {
      const parsed = itemRowSchema.safeParse(raw);
      if (!parsed.success) return { raw, complete: true };
      // Мультиполя и юридический адрес в crm.item.list иного вида, поэтому берутся из
      // crm.company.list по id (тот же набор данных, что у прохода по типу); признак
      // и время изменения - из crm.item.list, чтобы защита markerMismatch сверяла ответ портала.
      const detail = details.get(String(parsed.data.id));
      return {
        raw: {
          ...(detail ?? {}),
          ID: parsed.data.id,
          TITLE: parsed.data.title ?? detail?.TITLE,
          CATEGORY_ID: parsed.data.categoryId,
          DATE_MODIFY: parsed.data.updatedTime,
        },
        complete: detail !== undefined,
      };
    });
  }

  /** Поля компаний по id одним запросом `crm.company.list` (страница не больше 50 id). */
  private async companyDetails(
    ids: readonly number[],
    signal: AbortSignal | undefined,
  ): Promise<Map<string, Record<string, unknown>>> {
    const details = new Map<string, Record<string, unknown>>();
    if (ids.length === 0) return details;
    const rows = await listAllPages(
      this.portal.client,
      'crm.company.list',
      { filter: { ID: ids }, order: { ID: 'ASC' }, select: COMPANY_SELECT },
      {
        maxPages: MAX_AUX_PAGES,
        what: 'Поля поставщиков CRM Bitrix24',
        signal,
      },
    );
    for (const raw of rows) {
      const parsed = companyRowSchema.safeParse(raw);
      if (parsed.success) details.set(String(parsed.data.ID), parsed.data);
    }
    return details;
  }

  /** Параметры списка: тип компании, нижняя граница времени, порядок, поля, смещение. */
  private companyParams(
    companyType: string,
    base: number | null,
    tieOffset: number,
  ): Record<string, unknown> {
    const filter: Record<string, unknown> = { COMPANY_TYPE: companyType };
    if (base !== null) {
      filter['>=DATE_MODIFY'] = new Date(base).toISOString().replace(ISO_UTC_TAIL, UTC_OFFSET);
    }
    return {
      filter,
      order: { DATE_MODIFY: 'ASC', ID: 'ASC' },
      select: COMPANY_SELECT,
      start: tieOffset > 0 ? tieOffset : NO_TOTAL_START,
    };
  }

  private companyOf(
    row: z.infer<typeof companyRowSchema>,
    id: string,
    modifiedAt: string,
  ): CrmSupplierCompany {
    const legalAddress = clean(row.ADDRESS_LEGAL);
    return {
      id,
      title: clean(row.TITLE) ?? '',
      modifiedAt,
      ...(legalAddress === undefined ? {} : { legalAddress }),
      websites: multiValues(row.WEB),
      emails: multiValues(row.EMAIL),
      phones: multiValues(row.PHONE),
      contacts: [],
    };
  }

  /** Реквизиты (ИНН, КПП, ОГРН) порциями по {@link CHUNK_SIZE} компаний. */
  private async attachRequisites(
    companies: CrmSupplierCompany[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const byCompany = new Map<string, CompanyRequisites>();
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
        const inn = clean(parsed.data.RQ_INN);
        // Первый реквизит с ИНН: у компании их бывает несколько (разные юрлица).
        if (inn === undefined || byCompany.has(entityId)) continue;
        const kpp = clean(parsed.data.RQ_KPP);
        const ogrn = clean(parsed.data.RQ_OGRN) ?? clean(parsed.data.RQ_OGRNIP);
        byCompany.set(entityId, {
          inn,
          ...(kpp === undefined ? {} : { kpp }),
          ...(ogrn === undefined ? {} : { ogrn }),
        });
      }
    }
    for (const company of companies) {
      const requisites = byCompany.get(company.id);
      if (requisites?.inn !== undefined) company.inn = requisites.inn;
      if (requisites?.kpp !== undefined) company.kpp = requisites.kpp;
      if (requisites?.ogrn !== undefined) company.ogrn = requisites.ogrn;
    }
  }

  /**
   * Контакты: связи компаний одним пакетом, затем карточки контактов списком по id. Отказ
   * портала по одной компании (нет прав на запись), неразобранная связь или не отданная карточка
   * контакта не валят порцию: контакты такой компании помечаются непрочитанными.
   */
  private async attachContacts(
    companies: CrmSupplierCompany[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (companies.length === 0) return;
    const replies = await callBatch(
      this.portal.client,
      companies.map((company) => ({
        method: 'crm.company.contact.items.get',
        params: { id: Number(company.id) },
      })),
      { signal },
    );
    const linked = companies.map((_, index) => contactIdsOf(replies[index] ?? null));
    const wanted = [...new Set(linked.flatMap((ids) => ids ?? []))];
    // null - контакт прочитан, но пуст: это не то же самое, что не отдан.
    const cards = new Map<string, CrmSupplierContact | null>();
    for (const chunk of chunksOf(wanted)) {
      const rows = await listAllPages(
        this.portal.client,
        'crm.contact.list',
        { filter: { ID: chunk.map(Number) }, select: CONTACT_SELECT },
        { maxPages: MAX_AUX_PAGES, what: 'Контакты поставщиков CRM Bitrix24', signal },
      );
      for (const raw of rows) {
        const parsed = contactRowSchema.safeParse(raw);
        if (parsed.success) cards.set(String(parsed.data.ID), this.contactOf(parsed.data));
      }
    }
    companies.forEach((company, index) => {
      const ids = linked[index] ?? null;
      if (ids === null || ids.some((id) => !cards.has(id))) markUnread(company, 'contacts');
      company.contacts = (ids ?? []).flatMap((id) => cards.get(id) ?? []);
    });
  }

  private contactOf(row: z.infer<typeof contactRowSchema>): CrmSupplierContact | null {
    const fullName = clean(
      [row.LAST_NAME, row.NAME, row.SECOND_NAME]
        .map(clean)
        .filter((part): part is string => part !== undefined)
        .join(' '),
    );
    const position = clean(row.POST);
    const email = multiValues(row.EMAIL)[0];
    const phone = multiValues(row.PHONE)[0];
    if (fullName === undefined && email === undefined && phone === undefined) return null;
    return {
      ...(fullName === undefined ? {} : { fullName }),
      ...(position === undefined ? {} : { position }),
      ...(email === undefined ? {} : { email }),
      ...(phone === undefined ? {} : { phone }),
    };
  }
}
