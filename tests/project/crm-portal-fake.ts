import { createBitrix24PortalClient, type Bitrix24PortalClient } from '@business-ai/adapters';

/**
 * Подделка CRM портала в процессе (сети нет). Повторяет то, на чём держится адаптер:
 * - списки отдают по 50 строк с `total` и `next`; `start = -1` - без них;
 * - мультиполя приходят только по явному `select`;
 * - `crm.company.list` НЕ применяет фильтр `CATEGORY_ID` (так ведёт себя боевой портал), его
 *   применяет только `crm.item.list`;
 * - отказ одной команды `batch` не мешает остальным.
 *
 * Метод не из списка чтения - отказ и запись в `forbidden`, в том числе внутри `batch`: так
 * тест замечает любую попытку что-то изменить на портале.
 */

const WEBHOOK = 'https://portal.test/rest/1/secret/';
const PAGE_SIZE = 50;
const COMPANY_ENTITY_TYPE_ID = 4;
const REQUISITE_ID_STEP = 100;
const SORT_STEP = 10;
const NO_TOTAL_START = -1;
const RANDOM = 0.5;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_SERVER_ERROR = 500;

/** Единственные методы, которые адаптеру можно вызывать: все только читают. */
export const READ_METHODS: readonly string[] = [
  'crm.company.list',
  'crm.item.list',
  'crm.requisite.list',
  'crm.company.contact.items.get',
  'crm.contact.list',
];

/** Контакт компании. */
export interface FakeContact {
  id: number;
  lastName?: string;
  name?: string;
  secondName?: string;
  post?: string;
  email?: string;
  phone?: string;
  primary?: boolean;
}

/** Компания портала. */
export interface FakeCompany {
  id: number;
  title?: string;
  type?: string;
  categoryId?: number;
  /** Время изменения: минута от общего начала. */
  minute?: number;
  /** Точное значение вместо минуты (например, неразбираемое). */
  modifiedAt?: string;
  legalAddress?: string;
  web?: string[];
  emails?: string[];
  phones?: string[];
  requisites?: Array<{ inn?: string; kpp?: string; ogrn?: string; ogrnip?: string }>;
  contacts?: FakeContact[];
}

type Row = Record<string, unknown>;
type Reply = { result: unknown; total?: number; next?: number };

/** Время изменения компании: минута от общего начала. */
export function minuteOf(minute: number): string {
  return new Date(Date.UTC(2026, 9, 1, 9, minute)).toISOString();
}

function multi(values: readonly (string | undefined)[]): Row[] {
  return values.flatMap((VALUE) => (VALUE === undefined ? [] : [{ VALUE, VALUE_TYPE: 'WORK' }]));
}

function pageOf(rows: readonly unknown[], start: number): Reply & { result: unknown[] } {
  if (start === NO_TOTAL_START) return { result: rows.slice(0, PAGE_SIZE) };
  const next = start + PAGE_SIZE;
  return {
    result: rows.slice(start, next),
    total: rows.length,
    ...(next < rows.length ? { next } : {}),
  };
}

/** Подделка портала: наполнение, режимы сбоев и журнал вызовов. */
export class FakeCrmPortal {
  private readonly companies = new Map<number, FakeCompany>();
  /** Вызванные методы; команды внутри `batch` - отдельными записями после него. */
  readonly calls: string[] = [];
  /** Методы вне списка чтения. */
  readonly forbidden: string[] = [];
  readonly companyFilters: Row[] = [];
  readonly companyStarts: number[] = [];
  readonly itemFilters: Row[] = [];
  /** Портал отдаёт компании без учёта признака «поставщик». */
  ignoreMarkerFilter = false;
  /** `CATEGORY_ID` приходит числом. */
  numericCategoryId = false;
  /** У вебхука нет права `crm`. */
  scopeMissing = false;
  /** Этот метод отвечает сбоем сервера (`*` - любой). */
  failing: string | undefined;
  /** Отказ по контактам этих компаний. */
  readonly denyContactsFor = new Set<number>();
  /** Компании, полей которых `crm.company.list` по id не отдаёт. */
  readonly hideDetailsFor = new Set<number>();
  /** Контакты, карточки которых портал не отдаёт. */
  readonly hideContacts = new Set<number>();
  /** Дополнительные строки ответа `crm.requisite.list` (например, неразбираемые). */
  readonly extraRequisites: unknown[] = [];
  /** Перед каждой страницей списка компаний: правка посреди чтения. */
  onPage: ((page: number) => void) | undefined;
  private pages = 0;

  add(...companies: FakeCompany[]): void {
    for (const company of companies) this.companies.set(company.id, company);
  }

  /** Правка компании в CRM: меняется время изменения. */
  touch(id: number, minute: number): void {
    const company = this.companies.get(id);
    if (company !== undefined) this.companies.set(id, { ...company, minute });
  }

  /** Сколько раз вызван метод. */
  count(method: string): number {
    return this.calls.filter((name) => name === method).length;
  }

  client(): Bitrix24PortalClient {
    return createBitrix24PortalClient({
      webhookUrl: WEBHOOK,
      fetchFn: this.fetch,
      sleep: async () => undefined,
      random: () => RANDOM,
      minRequestIntervalMs: 0,
      maxAttempts: 1,
    });
  }

  private readonly fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const method = (input.split('/').pop() ?? '').replace(/\.json$/u, '');
    const body = JSON.parse(String(init.body ?? '{}')) as Row;
    this.calls.push(method);
    if (this.failing === '*' || this.failing === method) {
      return Response.json({ error: 'INTERNAL' }, { status: HTTP_SERVER_ERROR });
    }
    if (this.scopeMissing) {
      return Response.json({ error: 'insufficient_scope' }, { status: HTTP_FORBIDDEN });
    }
    if (method === 'batch') return Response.json({ result: this.batch(body) });
    const reply = this.call(method, body);
    if (reply === null) {
      return Response.json({ error: 'ERROR_METHOD_NOT_FOUND' }, { status: HTTP_BAD_REQUEST });
    }
    return Response.json(reply);
  };

  private batch(body: Row): Row {
    const result: Row = {};
    const errors: Row = {};
    for (const [key, command] of Object.entries(body.cmd as Record<string, string>)) {
      const [method = '', query = ''] = command.split('?');
      this.calls.push(method);
      const params = Object.fromEntries(new URLSearchParams(query));
      const reply = this.denyContactsFor.has(Number(params.id)) ? null : this.call(method, params);
      if (reply === null) errors[key] = { error: 'ACCESS_DENIED' };
      else result[key] = reply.result;
    }
    // PHP отдаёт пустую карту как `[]`.
    const mapOf = (map: Row): unknown => (Object.keys(map).length === 0 ? [] : map);
    return { result: mapOf(result), result_error: mapOf(errors) };
  }

  private call(method: string, body: Row): Reply | null {
    switch (method) {
      case 'crm.company.list':
        return this.companyList(body);
      case 'crm.item.list':
        return this.itemList(body);
      case 'crm.requisite.list':
        return this.requisiteList(body);
      case 'crm.company.contact.items.get':
        return { result: this.contactLinks(Number(body.id)) };
      case 'crm.contact.list':
        return this.contactList(body);
      default:
        this.forbidden.push(method);
        return null;
    }
  }

  private modifiedAt(company: FakeCompany): string {
    return company.modifiedAt ?? minuteOf(company.minute ?? 0);
  }

  /** Компании от нижней границы времени, в порядке «время, id». */
  private ordered(since: unknown): FakeCompany[] {
    const floor = typeof since === 'string' ? Date.parse(since) : null;
    const timeOf = (company: FakeCompany): number => Date.parse(this.modifiedAt(company)) || 0;
    return [...this.companies.values()]
      .filter((company) => floor === null || timeOf(company) >= floor)
      .sort((left, right) => timeOf(left) - timeOf(right) || left.id - right.id);
  }

  private companyList(body: Row): Reply {
    const filter = (body.filter ?? {}) as Row;
    const start = Number(body.start ?? 0);
    const select = (body.select ?? []) as string[];
    const ids = Array.isArray(filter.ID) ? filter.ID.map(Number) : null;
    if (ids === null) {
      this.pages += 1;
      this.onPage?.(this.pages);
      this.companyFilters.push(filter);
      this.companyStarts.push(start);
    }
    const rows = this.ordered(filter['>=DATE_MODIFY']).filter((company) => {
      if (ids !== null) return ids.includes(company.id) && !this.hideDetailsFor.has(company.id);
      const type = filter.COMPANY_TYPE;
      return this.ignoreMarkerFilter || type === undefined || this.typeOf(company) === type;
    });
    const wire = rows.map((company) => ({
      ID: String(company.id),
      TITLE: company.title ?? `Поставщик ${company.id}`,
      COMPANY_TYPE: this.typeOf(company),
      DATE_MODIFY: this.modifiedAt(company),
      ...(company.categoryId === undefined
        ? {}
        : {
            CATEGORY_ID: this.numericCategoryId ? company.categoryId : String(company.categoryId),
          }),
      ...(company.legalAddress === undefined ? {} : { ADDRESS_LEGAL: company.legalAddress }),
      ...(select.includes('WEB') ? { WEB: multi(company.web ?? []) } : {}),
      ...(select.includes('EMAIL') ? { EMAIL: multi(company.emails ?? []) } : {}),
      ...(select.includes('PHONE') ? { PHONE: multi(company.phones ?? []) } : {}),
    }));
    return pageOf(wire, start);
  }

  private typeOf(company: FakeCompany): string {
    return company.type ?? 'SUPPLIER';
  }

  private itemList(body: Row): Reply {
    const filter = (body.filter ?? {}) as Row;
    this.itemFilters.push(filter);
    this.pages += 1;
    this.onPage?.(this.pages);
    const isCompany = Number(body.entityTypeId) === COMPANY_ENTITY_TYPE_ID;
    const items = this.ordered(filter['>=updatedTime'])
      .filter(
        (company) =>
          isCompany &&
          (this.ignoreMarkerFilter || company.categoryId === Number(filter.categoryId)),
      )
      .map((company) => ({
        id: company.id,
        title: company.title ?? `Поставщик ${company.id}`,
        categoryId: company.categoryId ?? null,
        updatedTime: this.modifiedAt(company),
      }));
    const { result, ...rest } = pageOf(items, Number(body.start ?? 0));
    return { result: { items: result }, ...rest };
  }

  private requisiteList(body: Row): Reply {
    const ids = ((body.filter as Row).ENTITY_ID as unknown[]).map(Number);
    const rows = ids.flatMap((id) =>
      (this.companies.get(id)?.requisites ?? []).map((requisite, index) => ({
        ID: String(id * REQUISITE_ID_STEP + index),
        ENTITY_ID: String(id),
        RQ_INN: requisite.inn ?? '',
        RQ_KPP: requisite.kpp ?? '',
        RQ_OGRN: requisite.ogrn ?? '',
        RQ_OGRNIP: requisite.ogrnip ?? '',
      })),
    );
    return pageOf([...rows, ...this.extraRequisites], Number(body.start ?? 0));
  }

  private contactLinks(companyId: number): Row[] {
    return (this.companies.get(companyId)?.contacts ?? []).map((contact, index) => ({
      CONTACT_ID: String(contact.id),
      SORT: String((index + 1) * SORT_STEP),
      IS_PRIMARY: contact.primary === true ? 'Y' : 'N',
    }));
  }

  private contactList(body: Row): Reply {
    const ids = ((body.filter as Row).ID as unknown[]).map(Number);
    const all = [...this.companies.values()].flatMap((company) => company.contacts ?? []);
    const rows = all
      .filter((contact) => ids.includes(contact.id) && !this.hideContacts.has(contact.id))
      .map((contact) => ({
        ID: String(contact.id),
        NAME: contact.name ?? '',
        LAST_NAME: contact.lastName ?? '',
        SECOND_NAME: contact.secondName ?? '',
        POST: contact.post ?? '',
        EMAIL: multi([contact.email]),
        PHONE: multi([contact.phone]),
      }));
    return pageOf(rows, Number(body.start ?? 0));
  }
}
