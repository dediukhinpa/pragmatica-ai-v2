import { createBitrix24PortalClient, type Bitrix24PortalClient } from '@business-ai/adapters';
import {
  BITRIX24_CONTACT_FIRED_FIELD,
  BITRIX24_CONTACT_NOTE_FIELD,
  BITRIX24_CONTACT_ROLE_FIELD,
  BITRIX24_PROFILE_FIELD_CODES,
  BITRIX24_TECH_INN_FIELD,
} from '../../src/adapters/bitrix24-crm-profile-fields';

/**
 * Подделка CRM портала в процессе (сети нет). Повторяет то, на чём держится адаптер:
 * - компании и контакты отдаёт только `crm.item.list` (поля в camelCase, `ufCrm_*`, `fm`,
 *   `contactIds`); старые `crm.company.list` / `crm.contact.list` компании воронки поставщиков
 *   отдают пустыми (бой, 08.12.2026), поэтому их здесь нет вовсе;
 * - списки отдают по 50 строк с `total` и `next`;
 * - мультиполя и пользовательские поля приходят только по явному `select`;
 * - списки пользовательских полей - id вариантов, подписи - в `crm.company.fields` /
 *   `crm.contact.fields` (`items`).
 *
 * Метод не из списка чтения - отказ и запись в `forbidden`: так тест замечает любую попытку
 * что-то изменить на портале или вернуться к старым методам.
 */

const WEBHOOK = 'https://portal.test/rest/1/secret/';
const PAGE_SIZE = 50;
const COMPANY_ENTITY_TYPE_ID = 4;
const CONTACT_ENTITY_TYPE_ID = 3;
const DEFAULT_CATEGORY = 0;
const REQUISITE_ID_STEP = 100;
const NO_TOTAL_START = -1;
const RANDOM = 0.5;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_SERVER_ERROR = 500;

/** Единственные методы, которые адаптеру можно вызывать: все только читают. */
export const READ_METHODS: readonly string[] = [
  'crm.item.list',
  'crm.requisite.list',
  'crm.company.fields',
  'crm.contact.fields',
];

/** Имя пользовательского поля в `crm.item.list`: `UF_CRM_123` -> `ufCrm_123`. */
export function ufKey(code: string): string {
  return code.replace(/^UF_CRM_/u, 'ufCrm_');
}

/** Варианты «уровня ЛПР» контакта: id -> подпись. */
export const FAKE_ROLE_OPTIONS = {
  manager: { ID: '21', VALUE: 'менеджер' },
  head: { ID: '22', VALUE: 'руководитель отдела' },
  owner: { ID: '23', VALUE: 'директор, собственник' },
} as const;

/** Контакт компании. */
export interface FakeContact {
  id: number;
  lastName?: string;
  name?: string;
  secondName?: string;
  post?: string;
  email?: string;
  phone?: string;
  /** Id варианта «уровня ЛПР». */
  role?: string;
  note?: string;
  /** «Уволен» как его отдаёт портал (`'Y'`, `true`, `1`). */
  fired?: unknown;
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
  web?: string[];
  emails?: string[];
  phones?: string[];
  comments?: string;
  /** Пользовательские поля как в ответе портала: код `UF_CRM_*` -> значение (id вариантов). */
  uf?: Record<string, unknown>;
  requisites?: Array<{
    inn?: string;
    kpp?: string;
    ogrn?: string;
    ogrnip?: string;
    director?: string;
    fullName?: string;
    okved?: string;
  }>;
  contacts?: FakeContact[];
}

type Row = Record<string, unknown>;
type Reply = { result: unknown; total?: number; next?: number };

/** Время изменения компании: минута от общего начала. */
export function minuteOf(minute: number): string {
  return new Date(Date.UTC(2026, 9, 1, 9, minute)).toISOString();
}

/** Мультиполе `fm` записи `crm.item.list`. */
function fm(typeId: string, values: readonly (string | undefined)[]): Row[] {
  return values.flatMap((value, index) =>
    value === undefined ? [] : [{ id: index + 1, typeId, valueType: 'WORK', value }],
  );
}

/** Описание полей компании по умолчанию: все поля анкеты - строки. */
function defaultCompanyFields(): Record<string, Row> {
  const codes = [...Object.values(BITRIX24_PROFILE_FIELD_CODES), BITRIX24_TECH_INN_FIELD];
  return Object.fromEntries(codes.map((code) => [code, { type: 'string' }]));
}

/** Описание полей контакта: уровень ЛПР - список, «Уволен» - да/нет. */
function defaultContactFields(): Record<string, Row> {
  return {
    [BITRIX24_CONTACT_ROLE_FIELD]: {
      type: 'enumeration',
      items: Object.values(FAKE_ROLE_OPTIONS),
    },
    [BITRIX24_CONTACT_NOTE_FIELD]: { type: 'string' },
    [BITRIX24_CONTACT_FIRED_FIELD]: { type: 'boolean' },
  };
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
  readonly itemFilters: Row[] = [];
  /** `select` запросов списка компаний. */
  readonly itemSelects: string[][] = [];
  /** Фильтры запросов контактов. */
  readonly contactFilters: Row[] = [];
  /** Описание полей компании и контакта (код `UF_CRM_*` -> описание); тест правит. */
  readonly companyFields: Record<string, Row> = defaultCompanyFields();
  readonly contactFields: Record<string, Row> = defaultContactFields();
  /** Портал отдаёт компании без учёта признака «поставщик». */
  ignoreMarkerFilter = false;
  /** `categoryId` приходит числом (иначе строкой). */
  numericCategoryId = false;
  /** У вебхука нет права `crm`. */
  scopeMissing = false;
  /** Этот метод отвечает сбоем сервера (`*` - любой). */
  failing: string | undefined;
  /** У этих компаний в строке нет `contactIds` (связи не отданы). */
  readonly denyContactsFor = new Set<number>();
  /** У этих компаний в строке нет `fm` (мультиполя не отданы). */
  readonly hideDetailsFor = new Set<number>();
  /** Компании, у которых портал отдаёт `fm: null` (ключ есть, значений нет). */
  readonly nullDetailsFor = new Set<number>();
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
      const reply = this.call(method, Object.fromEntries(new URLSearchParams(query)));
      if (reply === null) errors[key] = { error: 'ACCESS_DENIED' };
      else result[key] = reply.result;
    }
    // PHP отдаёт пустую карту как `[]`.
    const mapOf = (map: Row): unknown => (Object.keys(map).length === 0 ? [] : map);
    return { result: mapOf(result), result_error: mapOf(errors) };
  }

  private call(method: string, body: Row): Reply | null {
    switch (method) {
      case 'crm.item.list':
        return this.itemList(body);
      case 'crm.requisite.list':
        return this.requisiteList(body);
      case 'crm.company.fields':
        return { result: this.companyFields };
      case 'crm.contact.fields':
        return { result: this.contactFields };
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

  private typeOf(company: FakeCompany): string {
    return company.type ?? 'SUPPLIER';
  }

  private itemList(body: Row): Reply {
    const filter = (body.filter ?? {}) as Row;
    const select = (body.select ?? []) as string[];
    const start = Number(body.start ?? 0);
    if (Number(body.entityTypeId) === CONTACT_ENTITY_TYPE_ID) {
      this.contactFilters.push(filter);
      return this.contactItems(filter, select, start);
    }
    if (Number(body.entityTypeId) !== COMPANY_ENTITY_TYPE_ID) return { result: { items: [] } };
    this.itemFilters.push(filter);
    this.itemSelects.push(select);
    this.pages += 1;
    this.onPage?.(this.pages);
    const items = this.ordered(filter['>=updatedTime'])
      .filter((company) => this.ignoreMarkerFilter || this.matches(company, filter))
      .map((company) => this.companyItem(company, select));
    const { result, ...rest } = pageOf(items, start);
    return { result: { items: result }, ...rest };
  }

  /** Фильтр `categoryId` и `typeId` (у компании без направления оно основное). */
  private matches(company: FakeCompany, filter: Row): boolean {
    const category = company.categoryId ?? DEFAULT_CATEGORY;
    if ('categoryId' in filter && category !== Number(filter.categoryId)) return false;
    return !('typeId' in filter) || this.typeOf(company) === filter.typeId;
  }

  /** Запись компании: только поля из `select` (мультиполя и связи без него не приходят). */
  private companyItem(company: FakeCompany, select: readonly string[]): Row {
    const category = company.categoryId ?? DEFAULT_CATEGORY;
    const row: Row = {
      id: company.id,
      title: company.title ?? `Поставщик ${company.id}`,
      typeId: this.typeOf(company),
      categoryId: this.numericCategoryId ? category : String(category),
      updatedTime: this.modifiedAt(company),
    };
    const extra: Row = {
      comments: company.comments ?? '',
      ...(this.hideDetailsFor.has(company.id)
        ? {}
        : this.nullDetailsFor.has(company.id)
          ? { fm: null }
          : {
              fm: [
                ...fm('WEB', company.web ?? []),
                ...fm('EMAIL', company.emails ?? []),
                ...fm('PHONE', company.phones ?? []),
              ],
            }),
      ...(this.denyContactsFor.has(company.id)
        ? {}
        : { contactIds: (company.contacts ?? []).map((contact) => contact.id) }),
    };
    // Пустое пользовательское поле портал отдаёт `null` (а не пропускает).
    for (const code of Object.keys(this.companyFields)) extra[ufKey(code)] = null;
    for (const [code, value] of Object.entries(company.uf ?? {})) extra[ufKey(code)] = value;
    for (const key of select) if (key in extra) row[key] = extra[key];
    return row;
  }

  private contactItems(filter: Row, select: readonly string[], start: number): Reply {
    const ids = ((filter['@id'] ?? []) as unknown[]).map(Number);
    const all = [...this.companies.values()].flatMap((company) => company.contacts ?? []);
    const rows = all
      .filter((contact) => ids.includes(contact.id) && !this.hideContacts.has(contact.id))
      .map((contact) => {
        const full: Row = {
          id: contact.id,
          name: contact.name ?? '',
          lastName: contact.lastName ?? '',
          secondName: contact.secondName ?? null,
          post: contact.post ?? '',
          fm: [...fm('EMAIL', [contact.email]), ...fm('PHONE', [contact.phone])],
          [ufKey(BITRIX24_CONTACT_ROLE_FIELD)]: contact.role ?? null,
          [ufKey(BITRIX24_CONTACT_NOTE_FIELD)]: contact.note ?? null,
          [ufKey(BITRIX24_CONTACT_FIRED_FIELD)]: contact.fired ?? 'N',
        };
        return Object.fromEntries(select.flatMap((key) => (key in full ? [[key, full[key]]] : [])));
      });
    const { result, ...rest } = pageOf(rows, start);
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
        RQ_DIRECTOR: requisite.director ?? '',
        RQ_COMPANY_FULL_NAME: requisite.fullName ?? '',
        RQ_OKVED: requisite.okved ?? '',
      })),
    );
    return pageOf([...rows, ...this.extraRequisites], Number(body.start ?? 0));
  }
}
