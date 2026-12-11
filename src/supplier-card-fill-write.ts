import { z } from 'zod';
import {
  DomainError,
  isDomainError,
  isEmployeeChatTurn,
  joinKey,
  toStoredJson,
} from '@business-ai/core';
import type { AuditRepository, ToolContext, WorkflowStateStore } from '@business-ai/core';
import { EXTERNAL_SUPPLIER_PREFIX } from './agents/order-calc/deps';
import type { SupplierRepository } from './kit/ports/repositories.owned';
import type { ShortlistEntry } from './kit/domain/shortlist';
import {
  MAX_CONTACTS,
  MAX_CONTACT_SOURCE_LENGTH,
  WEB_FILL_SOURCE_PREFIX,
  normalizeEmail,
  normalizePhone,
  normalizeSupplierCard,
  validateSupplierCard,
  type SupplierCard,
  type SupplierContact,
} from './kit/domain/supplier-card';
import type { FilledValue, ListFill, ListFillField } from './supplier-list-fill';
import {
  hostsOverlap,
  phoneKey,
  siteHostKey,
  underHost,
  type SupplierSiteOwners,
} from './supplier-site-owners';
import { plausibleWorkPhone } from './web-contact-lines';

/**
 * Запись найденного дозаполнением в карточки поставщиков (patch-171, решение владельца 11.12).
 *
 * - Пишутся только телефон и почта поставщика, и только если в карточке нет ни одного контакта
 *   с телефоном (почтой). Пустота проверяется ещё раз на свежей карточке в момент записи.
 * - Значение ложится отдельным контактом с `source` «Из интернета, не проверено: <адрес>,
 *   <дата>» (`WEB_FILL_SOURCE_PREFIX`). Такой контакт не становится адресом отправки, не идёт в
 *   договор и в письмо (`checkedContacts` в домене), а в показе стоит с пометкой.
 * - Только карточка того же поставщика: у карточки есть собственный сайт (не витрина на
 *   площадке и не страница портала), страница значения и почта - на его хосте или под ним
 *   (`supplier-site-owners.ts`: по хосту, а не по домену - у конструкторов сайтов под одним
 *   доменом тысячи компаний). Одного названия мало. Если этот сайт есть ещё у одной карточки
 *   (в списке или в базе - холдинг) или эту почту уже знает другая карточка - не пишется.
 * - Сайт, срок и описание не пишутся: срок и описание - про товар заявки, а у сайта и срока в
 *   карточке нет места для пометки источника. Реквизиты модуль не ищет и не пишет.
 * - Каждая запись - в журнал аудита и в состояние (`CARD_FILL_NAMESPACE`, без `done`: ретенция
 *   его не трогает): что, куда, прежнее состояние, когда, чей ход. По нему работает откат
 *   (`supplier-card-fill-cli.ts`): контакт, который после нас изменили, он не трогает.
 */

/** Пространство состояния записей: ключ - время записи, поставщик и поле. */
export const CARD_FILL_NAMESPACE = 'supplier-card-web-fill';
/**
 * Откаченные значения (patch-172): ключ - поставщик, поле и значение. Откаченное повторно не
 * пишется - ни этим ходом, ни следующим дозаполнением. Без `done`: ретенция его не трогает.
 */
export const CARD_FILL_ROLLED_NAMESPACE = 'supplier-card-web-fill-rolled';
/** Действие в журнале аудита (id и поля, без значений). */
export const CARD_FILL_AUDIT_ACTION = 'suppliers.web_fill';
/** Действие отката в журнале аудита. */
export const CARD_FILL_ROLLBACK_AUDIT_ACTION = 'suppliers.web_fill_rollback';
/** Событие журнала: итог записи - только числа. */
export const CARD_FILL_EVENT = 'supplier_card_fill_write';
/** Событие журнала: запись в карточку не удалась (показ не затронут). */
export const CARD_FILL_FAILED_EVENT = 'supplier_card_fill_write_failed';

/** Что пишется в карточку. */
export const CARD_FILL_FIELDS = ['phone', 'email'] as const;
export type CardFillField = (typeof CARD_FILL_FIELDS)[number];

const FIELD_NAMES: Readonly<Record<ListFillField, string>> = {
  site: 'сайт',
  phone: 'телефон',
  email: 'почта',
  leadTime: 'срок',
  description: 'описание',
};

/** Почему значение не записано. */
export const SKIP_REASONS = {
  no_card: 'поставщика нет в базе',
  no_card_site: 'в карточке нет своего сайта: принадлежность страницы не подтвердить',
  other_domain: 'страница или почта не на сайте из карточки',
  ambiguous: 'тот же сайт или почта у другой карточки',
  filled: 'в карточке уже есть',
  unconfirmed_line: 'на странице нет явной подписи, что это контакт самой компании',
  not_work_phone: 'не похоже на рабочий номер компании (мобильный или заглушка)',
  rolled_back: 'запись отсюда уже откатывали - повторно не пишется',
  not_card_field: 'в карточку не пишется (про товар заявки или без места для пометки)',
  invalid: 'карточка не прошла проверку',
  failed: 'сбой записи',
} as const;
export type SkipReason = keyof typeof SKIP_REASONS;

/** Итог по поставщику: что записано и что нет (с причиной). */
export interface SupplierWriteResult {
  supplierId: string;
  written: CardFillField[];
  skipped: Array<{ field: ListFillField; reason: SkipReason }>;
}

/** Итог записи по списку. */
export interface CardFillReport {
  suppliers: SupplierWriteResult[];
}

/** Запись в состоянии: из неё откат и аудит. */
export const cardFillRecordSchema = z.object({
  supplierId: z.string().min(1),
  field: z.enum(CARD_FILL_FIELDS),
  value: z.string().min(1),
  /** `source` записанного контакта: по нему откат узнаёт «свой» контакт. */
  source: z.string().min(1),
  url: z.string().min(1),
  checkedAt: z.string(),
  writtenAt: z.string(),
  /** Прежнее состояние поля: в карточке не было ни одного контакта с этим полем. */
  previous: z.literal('empty'),
  actor: z.string().min(1),
  agent: z.string(),
  operationId: z.string(),
  requestId: z.string().optional(),
  rolledBackAt: z.string().optional(),
  rollback: z.enum(['removed', 'changed', 'missing']).optional(),
});
export type CardFillRecord = z.infer<typeof cardFillRecordSchema>;

/** Порты записи: карточки, состояние, часы, аудит. */
export interface CardFillWriteDeps {
  suppliers: Pick<SupplierRepository, 'getCard' | 'saveCard' | 'searchCards'>;
  /** Другие карточки с тем же сайтом (холдинг): тогда принадлежность неоднозначна. */
  siteOwners: SupplierSiteOwners;
  state: WorkflowStateStore;
  clock: { now(): Date };
  audit?: AuditRepository | undefined;
  log?: ((event: string, fields?: Record<string, string | number>) => void) | undefined;
}

/** Сколько раз повторить запись от свежей карточки, если её успели изменить. */
const CONFLICT_RETRIES = 1;
/** Сколько карточек с той же почтой или сайтом искать: эта и ещё одна. */
const EMAIL_OWNERS_LIMIT = 2;
/** Длина даты `YYYY-MM-DD`. */
const ISO_DATE_CHARS = 10;

/** Ключ записи: по времени, затем поставщик и поле (порядок просмотра в откате). */
export function cardFillKey(
  record: Pick<CardFillRecord, 'writtenAt' | 'supplierId' | 'field'>,
): string {
  return joinKey(record.writtenAt, record.supplierId, record.field);
}

/** Хост собственного сайта карточки; нет сайта или это площадка - пусто. */
function cardHost(card: SupplierCard): string {
  return siteHostKey(card.website);
}

/** Хост страницы без `www.`; не адрес - пусто. */
function pageHost(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/u, '').replace(/^www\./u, '');
  } catch {
    return '';
  }
}

/** Есть ли в карточке контакт с этим полем. */
export function cardHas(card: SupplierCard, field: CardFillField): boolean {
  return card.contacts.some((contact) => (contact[field] ?? '').trim() !== '');
}

/** Нормализованное значение поля; не годится - пусто. */
function cleanValue(field: CardFillField, value: string): string {
  return field === 'email' ? normalizeEmail(value) : normalizePhone(value);
}

/** Источник контакта: пометка, адрес страницы, дата проверки. */
export function webSource(value: Pick<FilledValue, 'url' | 'checkedAt'>): string {
  const text = `${WEB_FILL_SOURCE_PREFIX}${value.url}, ${value.checkedAt.slice(0, ISO_DATE_CHARS)}`;
  return text.slice(0, MAX_CONTACT_SOURCE_LENGTH);
}

/** Значение одного поля, прошедшее проверки принадлежности. */
interface Planned {
  field: CardFillField;
  value: string;
  found: FilledValue;
}

/**
 * Что из найденного можно записать этой карточке: только телефон и почта, только со страницы
 * на домене сайта карточки (почта - на нём же). Остальное - с причиной.
 */
export function planCardFill(
  card: SupplierCard,
  values: readonly FilledValue[],
  sharedSite: boolean,
  othersEmails: ReadonlySet<string> = new Set(),
  othersPhones: ReadonlySet<string> = new Set(),
  rolled: ReadonlySet<string> = new Set(),
): { planned: Planned[]; skipped: SupplierWriteResult['skipped'] } {
  const planned: Planned[] = [];
  const skipped: SupplierWriteResult['skipped'] = [];
  const host = cardHost(card);
  for (const found of values) {
    if (found.field !== 'phone' && found.field !== 'email') {
      skipped.push({ field: found.field, reason: 'not_card_field' });
      continue;
    }
    const field = found.field;
    const value = cleanValue(field, found.value);
    let reason: SkipReason | undefined;
    if (host === '') reason = 'no_card_site';
    else if (sharedSite) reason = 'ambiguous';
    else if (!underHost(pageHost(found.url), host)) reason = 'other_domain';
    else if (field === 'email' && !underHost(emailHost(value), host)) reason = 'other_domain';
    else if (value === '') reason = 'invalid';
    else if (cardHas(card, field)) reason = 'filled';
    else if (found.writable !== true) reason = 'unconfirmed_line';
    else if (field === 'phone' && !plausibleWorkPhone(value)) reason = 'not_work_phone';
    else if (field === 'email' && othersEmails.has(value)) reason = 'ambiguous';
    else if (field === 'phone' && othersPhones.has(phoneKey(value))) reason = 'ambiguous';
    else if (rolled.has(rolledKey(card.id, field, value))) reason = 'rolled_back';
    else if (planned.some((item) => item.field === field)) continue;
    if (reason === undefined) planned.push({ field, value, found });
    else skipped.push({ field, reason });
  }
  return { planned, skipped };
}

/** Домен почты; не адрес - пусто. */
function emailHost(email: string): string {
  const at = email.lastIndexOf('@');
  return at < 0 ? '' : email.slice(at + 1);
}

/** Карточка с новыми контактами: по контакту на страницу-источник. */
function withContacts(card: SupplierCard, planned: readonly Planned[]): SupplierCard {
  const added = new Map<string, SupplierContact>();
  for (const item of planned) {
    const source = webSource(item.found);
    const contact = added.get(source) ?? { source, isPrimary: false };
    added.set(source, { ...contact, [item.field]: item.value });
  }
  return normalizeSupplierCard({ ...card, contacts: [...card.contacts, ...added.values()] });
}

/** Сотрудник хода; не ход сотрудника в чате - записи нет. */
function turnActor(context: ToolContext): string | null {
  if (!isEmployeeChatTurn(context) || context.initiator.kind !== 'user') return null;
  return `user:${context.initiator.userId}`;
}

/**
 * Сайт карточки есть ещё у одной карточки - в списке или в базе (холдинг, дубль): чья
 * страница - не понять, не пишем.
 */
async function siteShared(
  deps: CardFillWriteDeps,
  card: SupplierCard,
  listed: readonly SupplierCard[],
): Promise<boolean> {
  const host = cardHost(card);
  if (host === '') return false;
  const inList = listed.some(
    (other) => other.id !== card.id && hostsOverlap(cardHost(other), host),
  );
  if (inList) return true;
  const owners = await deps.siteOwners.idsOnHost(host, EMAIL_OWNERS_LIMIT);
  return owners.some((id) => id !== card.id);
}

/** Почту уже знает другая карточка - запись неоднозначна. */
async function emailOfOther(
  deps: CardFillWriteDeps,
  supplierId: string,
  email: string,
): Promise<boolean> {
  // Двух найденных хватает: важно лишь, есть ли кроме этой ещё одна.
  const owners = await deps.suppliers.searchCards({ email, limit: EMAIL_OWNERS_LIMIT });
  return owners.some((card) => card.id !== supplierId);
}

/** Ключ откаченного значения: поставщик, поле, значение (телефон - по 10 цифрам). */
export function rolledKey(supplierId: string, field: CardFillField, value: string): string {
  return joinKey(supplierId, field, field === 'phone' ? phoneKey(value) : value);
}

/** Откаченные значения среди найденного для этой карточки. */
async function rolledOf(
  deps: CardFillWriteDeps,
  supplierId: string,
  values: readonly FilledValue[],
): Promise<Set<string>> {
  const rolled = new Set<string>();
  for (const found of values) {
    if (found.field !== 'phone' && found.field !== 'email') continue;
    const value = cleanValue(found.field, found.value);
    const key = rolledKey(supplierId, found.field, value);
    if ((await deps.state.get(CARD_FILL_ROLLED_NAMESPACE, key)) !== null) rolled.add(key);
  }
  return rolled;
}

/** Телефоны, которые уже есть у другой карточки (по 10 цифрам). */
async function othersPhonesOf(
  deps: CardFillWriteDeps,
  supplierId: string,
  values: readonly FilledValue[],
): Promise<Set<string>> {
  const taken = new Set<string>();
  for (const found of values) {
    if (found.field !== 'phone') continue;
    const owners = await deps.siteOwners.idsWithPhone(found.value, EMAIL_OWNERS_LIMIT);
    if (owners.some((id) => id !== supplierId)) taken.add(phoneKey(found.value));
  }
  return taken;
}

/** Кто и в каком ходе пишет: для журнала записей. */
interface WriteTurn {
  context: ToolContext;
  actor: string;
  requestId: string | undefined;
}

/**
 * Записать одну карточку; при конфликте версии - один повтор от свежей. Журнал для отката
 * пишется ДО сохранения карточки: сохранение без журнала откатить было бы нечем. Не
 * сохранилось - записи журнала убираются.
 */
async function writeCard(
  deps: CardFillWriteDeps,
  supplierId: string,
  values: readonly FilledValue[],
  listed: readonly SupplierCard[],
  turn: WriteTurn,
): Promise<{ result: SupplierWriteResult; planned: Planned[]; at: string }> {
  for (let attempt = 0; ; attempt += 1) {
    const card = await deps.suppliers.getCard(supplierId);
    if (card === null) {
      return { result: allSkipped(supplierId, values, 'no_card'), planned: [], at: '' };
    }
    // Почты, которые уже знает другая карточка: до выбора, чтобы следующая своя почта не
    // потерялась за чужой.
    const othersEmails = new Set<string>();
    for (const found of values) {
      const email = found.field === 'email' ? normalizeEmail(found.value) : '';
      if (email !== '' && (await emailOfOther(deps, supplierId, email))) othersEmails.add(email);
    }
    const othersPhones = await othersPhonesOf(deps, supplierId, values);
    const rolled = await rolledOf(deps, supplierId, values);
    const shared = await siteShared(deps, card, listed);
    const plan = planCardFill(card, values, shared, othersEmails, othersPhones, rolled);
    const planned = plan.planned;
    const done = (written: CardFillField[], at: string) => ({
      result: { supplierId, written, skipped: plan.skipped },
      planned,
      at,
    });
    if (planned.length === 0) return done([], '');
    const next = withContacts(card, planned);
    if (next.contacts.length > MAX_CONTACTS || validateSupplierCard(next).length > 0) {
      for (const item of planned) plan.skipped.push({ field: item.field, reason: 'invalid' });
      return { result: { supplierId, written: [], skipped: plan.skipped }, planned: [], at: '' };
    }
    const at = deps.clock.now().toISOString();
    const keys = await journalWrites(deps, turn, supplierId, planned, at);
    try {
      // Версия - та, на которой проверена пустота: изменили между чтением и записью - заново.
      await deps.suppliers.saveCard(
        { ...next, updatedBy: turn.actor, updatedAt: at },
        card.updatedAt === undefined ? {} : { expectedUpdatedAt: card.updatedAt },
      );
    } catch (error) {
      for (const key of keys) await deps.state.delete(CARD_FILL_NAMESPACE, key);
      const conflict = error instanceof DomainError && error.code === 'conflict';
      if (!conflict || attempt >= CONFLICT_RETRIES) throw error;
      continue;
    }
    await auditWrite(deps, turn, supplierId, planned, at);
    return done(
      planned.map((item) => item.field),
      at,
    );
  }
}

/** Журнал записей для отката (до сохранения карточки); возвращает ключи записей. */
async function journalWrites(
  deps: CardFillWriteDeps,
  turn: WriteTurn,
  supplierId: string,
  planned: readonly Planned[],
  at: string,
): Promise<string[]> {
  const keys: string[] = [];
  for (const item of planned) {
    const record: CardFillRecord = {
      supplierId,
      field: item.field,
      value: item.value,
      source: webSource(item.found),
      url: item.found.url,
      checkedAt: item.found.checkedAt,
      writtenAt: at,
      previous: 'empty',
      actor: turn.actor,
      agent: turn.context.agentId,
      operationId: turn.context.operationId,
      ...(turn.requestId === undefined ? {} : { requestId: turn.requestId }),
    };
    const key = cardFillKey(record);
    // Без `done`: ретенция живое состояние не трогает, откат возможен и через месяцы.
    await deps.state.put(CARD_FILL_NAMESPACE, key, toStoredJson(record));
    keys.push(key);
  }
  return keys;
}

/** Аудит записанного; сбой журнала аудита запись не отменяет, но виден в логе. */
async function auditWrite(
  deps: CardFillWriteDeps,
  turn: WriteTurn,
  supplierId: string,
  planned: readonly Planned[],
  at: string,
): Promise<void> {
  const { context, actor } = turn;
  try {
    await deps.audit?.append(
      {
        at,
        actor,
        agent: context.agentId,
        action: CARD_FILL_AUDIT_ACTION,
        details:
          `supplier=${supplierId} fields=${planned.map((item) => item.field).join(',')} ` +
          `previous=empty operation=${context.operationId}`,
        result: 'ok',
      },
      joinKey(CARD_FILL_AUDIT_ACTION, context.operationId, supplierId),
    );
  } catch (error) {
    deps.log?.(CARD_FILL_FAILED_EVENT, {
      code: isDomainError(error) ? error.code : 'unexpected',
      stage: 'audit',
    });
  }
}

/**
 * Записать найденное в карточки. Не бросает: сбой по поставщику - причина `failed`, показ
 * списка от записи не зависит. Не ход сотрудника в чате - ничего не пишется (пустой итог).
 */
export async function writeListFillToCards(
  deps: CardFillWriteDeps,
  context: ToolContext,
  entries: readonly ShortlistEntry[],
  fill: ListFill,
  requestId?: string,
): Promise<CardFillReport> {
  const actor = turnActor(context);
  if (actor === null) return { suppliers: [] };
  const withValues = fill.suppliers.filter((item) => item.values.length > 0);
  const shownCards = entries.map((entry) => entry.supplierId).filter(isCardId);
  const known = await Promise.all(shownCards.map((id) => deps.suppliers.getCard(id)));
  const listed = known.flatMap((card) => (card === null ? [] : [card]));
  const suppliers: SupplierWriteResult[] = [];
  for (const item of withValues) {
    if (!shownCards.includes(item.supplierId)) {
      suppliers.push(allSkipped(item.supplierId, item.values, 'no_card'));
      continue;
    }
    try {
      const turn = { context, actor, requestId };
      const done = await writeCard(deps, item.supplierId, item.values, listed, turn);
      suppliers.push(done.result);
    } catch (error) {
      deps.log?.(CARD_FILL_FAILED_EVENT, {
        code: isDomainError(error) ? error.code : 'unexpected',
        stage: 'save',
      });
      suppliers.push(allSkipped(item.supplierId, item.values, 'failed'));
    }
  }
  const written = suppliers.filter((item) => item.written.length > 0).length;
  deps.log?.(CARD_FILL_EVENT, { suppliers: suppliers.length, written });
  return { suppliers };
}

const isCardId = (id: string): boolean => !id.startsWith(EXTERNAL_SUPPLIER_PREFIX);

/** Итог «ничего не записано» с одной причиной на все значения. */
function allSkipped(
  supplierId: string,
  values: readonly FilledValue[],
  reason: SkipReason,
): SupplierWriteResult {
  const skipped = values.map((found) => ({ field: found.field, reason }));
  return { supplierId, written: [], skipped };
}

/** Строки итога по поставщику для досье и файла карточек: записано и не записано, с причиной. */
export function writeResultLines(result: SupplierWriteResult): string[] {
  const lines: string[] = [];
  if (result.written.length > 0) {
    const fields = result.written.map((field) => FIELD_NAMES[field]).join(', ');
    lines.push(`В карточку записано: ${fields} (из интернета, не проверено)`);
  }
  const reasons = new Map<SkipReason, ListFillField[]>();
  for (const item of result.skipped) {
    const fields = reasons.get(item.reason) ?? [];
    if (!fields.includes(item.field)) fields.push(item.field);
    reasons.set(item.reason, fields);
  }
  for (const [reason, fields] of reasons) {
    const names = fields.map((field) => FIELD_NAMES[field]).join(', ');
    lines.push(`В карточку не записано: ${names} - ${SKIP_REASONS[reason]}`);
  }
  return lines;
}

/** Одна строка для ответа сотруднику: у скольких записано и сколько не записано. */
export function writeSummaryText(report: CardFillReport): string | undefined {
  if (report.suppliers.length === 0) return undefined;
  const written = report.suppliers.filter((item) => item.written.length > 0).length;
  const notWritten = report.suppliers.filter((item) => item.written.length === 0).length;
  const parts = [`в карточки записано у ${written} поставщиков (из интернета, не проверено)`];
  if (notWritten > 0) parts.push(`у ${notWritten} не записано - причины в файле`);
  return `Найденное в интернете: ${parts.join('; ')}.`;
}

/** Отбор записей для отката: по операции хода, поставщику или времени записи. */
export interface RollbackFilter {
  operationId?: string | undefined;
  supplierId?: string | undefined;
  /** Записи не раньше этого времени (ISO). */
  since?: string | undefined;
}

/** Итог отката одной записи. */
export interface RollbackItem {
  key: string;
  record: CardFillRecord;
  /** removed - поле очищено; changed - человек изменил, не трогали; missing - контакта нет. */
  outcome: 'removed' | 'changed' | 'missing' | 'done_before';
}

/** Сколько записей состояния читать за раз. */
const ROLLBACK_PAGE = 200;

/** Записи журнала, подходящие под отбор, по порядку записи. */
export async function listCardFills(
  state: WorkflowStateStore,
  filter: RollbackFilter,
): Promise<Array<{ key: string; record: CardFillRecord }>> {
  const found: Array<{ key: string; record: CardFillRecord }> = [];
  for (let after: string | null = null; ; ) {
    const page = await state.list(CARD_FILL_NAMESPACE, after, ROLLBACK_PAGE);
    for (const entry of page) {
      const parsed = cardFillRecordSchema.safeParse(entry.value);
      if (!parsed.success) continue;
      const record = parsed.data;
      if (filter.operationId !== undefined && record.operationId !== filter.operationId) continue;
      if (filter.supplierId !== undefined && record.supplierId !== filter.supplierId) continue;
      if (filter.since !== undefined && record.writtenAt < filter.since) continue;
      found.push({ key: entry.key, record });
    }
    if (page.length < ROLLBACK_PAGE) return found;
    after = page[page.length - 1]?.key ?? null;
  }
}

/**
 * Убрать из карточки записанное нами значение. Контакт ищется по нашему `source`; если его
 * значение или `source` после нас изменили (человек подтвердил или поправил) - не трогается.
 * Контакт, в котором после очистки ничего не осталось, удаляется целиком.
 */
function withoutWritten(
  card: SupplierCard,
  record: CardFillRecord,
): { card: SupplierCard; outcome: RollbackItem['outcome'] } {
  const index = card.contacts.findIndex((contact) => contact.source === record.source);
  if (index < 0) {
    const changed = card.contacts.some(
      (contact) => cleanValue(record.field, contact[record.field] ?? '') === record.value,
    );
    return { card, outcome: changed ? 'changed' : 'missing' };
  }
  const contact = card.contacts[index];
  if (contact === undefined) return { card, outcome: 'missing' };
  const current = cleanValue(record.field, contact[record.field] ?? '');
  if (current !== record.value) return { card, outcome: 'changed' };
  const rest: SupplierContact = { ...contact };
  delete rest[record.field];
  const empty =
    (rest.phone ?? '').trim() === '' &&
    (rest.email ?? '').trim() === '' &&
    (rest.fullName ?? '').trim() === '' &&
    (rest.messenger ?? '').trim() === '';
  const contacts = card.contacts.flatMap((item, at) =>
    at !== index ? [item] : empty ? [] : [rest],
  );
  return { card: normalizeSupplierCard({ ...card, contacts }), outcome: 'removed' };
}

/**
 * Откат записей по отбору. Без `apply` - только показывает, что будет сделано. Каждая
 * отменённая запись - в аудит и помечается в состоянии (повторный откат её пропустит).
 */
export async function rollbackCardFills(
  deps: CardFillWriteDeps,
  filter: RollbackFilter,
  options: { apply: boolean; actor: string },
): Promise<RollbackItem[]> {
  const items: RollbackItem[] = [];
  for (const { key, record } of await listCardFills(deps.state, filter)) {
    if (record.rolledBackAt !== undefined) {
      items.push({ key, record, outcome: 'done_before' });
      continue;
    }
    for (let attempt = 0; ; attempt += 1) {
      const card = await deps.suppliers.getCard(record.supplierId);
      const next = card === null ? null : withoutWritten(card, record);
      const outcome = next?.outcome ?? 'missing';
      if (!options.apply) {
        items.push({ key, record, outcome });
        break;
      }
      const at = deps.clock.now().toISOString();
      const rolled: CardFillRecord = {
        ...record,
        rolledBackAt: at,
        rollback: outcome === 'done_before' ? 'missing' : outcome,
      };
      // Журнал отката - ДО сохранения карточки (patch-172), вместе с запретом повторной записи
      // этого значения. Карточка не сохранилась - журнал возвращается как был.
      await deps.state.put(CARD_FILL_NAMESPACE, key, toStoredJson(rolled));
      const forbid = rolledKey(record.supplierId, record.field, record.value);
      await deps.state.put(CARD_FILL_ROLLED_NAMESPACE, forbid, toStoredJson({ at, key }));
      try {
        if (card !== null && next !== null && outcome === 'removed') {
          await deps.suppliers.saveCard(
            { ...next.card, updatedBy: options.actor, updatedAt: at },
            card.updatedAt === undefined ? {} : { expectedUpdatedAt: card.updatedAt },
          );
        }
      } catch (error) {
        await deps.state.put(CARD_FILL_NAMESPACE, key, toStoredJson(record));
        const conflict = error instanceof DomainError && error.code === 'conflict';
        if (conflict && attempt < CONFLICT_RETRIES) continue;
        throw error;
      }
      await deps.audit?.append(
        {
          at,
          actor: options.actor,
          agent: record.agent,
          action: CARD_FILL_ROLLBACK_AUDIT_ACTION,
          details: `supplier=${record.supplierId} field=${record.field} outcome=${outcome}`,
          result: 'ok',
        },
        joinKey(CARD_FILL_ROLLBACK_AUDIT_ACTION, key),
      );
      items.push({ key, record, outcome });
      break;
    }
  }
  return items;
}

const ROLLBACK_OUTCOMES: Readonly<Record<RollbackItem['outcome'], string>> = {
  removed: 'убрано из карточки',
  changed: 'не тронуто: после записи поле изменил человек',
  missing: 'не тронуто: записанного контакта в карточке уже нет',
  done_before: 'уже откатывалось',
};

/** Строка отчёта отката: id и поле, без значений (значение - в состоянии и в карточке). */
export function rollbackLine(item: RollbackItem): string {
  const { record } = item;
  return (
    `${record.writtenAt} ${record.supplierId} ${FIELD_NAMES[record.field]} ` +
    `(ход ${record.operationId}, ${record.actor}): ${ROLLBACK_OUTCOMES[item.outcome]}`
  );
}
