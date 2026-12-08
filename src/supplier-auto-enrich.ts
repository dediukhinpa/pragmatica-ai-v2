import {
  DomainError,
  createToolContext,
  externalQueryProblem,
  isDomainError,
  isWebSearchLimited,
  joinKey,
  localDateKey,
  localHour,
  runAuditedWebPageRead,
  runAuditedWebSearch,
  runAuditedWebUrlRead,
  type AuditRepository,
  type Clock,
  type ToolContext,
  type WebPageReadHost,
  type WebSearchHost,
  type WorkflowStateStore,
} from '@business-ai/core';

import type { NewSupplierCards } from './adapters/supplier-new-cards';
import type { ContactAutosaveEvidence } from './agents/order-calc/deps';
import type { EgrulSource } from './egrul-client';
import type { PriceItem } from './kit/domain/models';
import { supplierSearchName } from './kit/domain/price-draft-name';
import {
  AUTO_CONTACT_SOURCE_PREFIX,
  contactHasRole,
  normalizeSupplierCard,
  validateSupplierCard,
  type SupplierCard,
} from './kit/domain/supplier-card';
import { SUPPLIER_KIND_LABELS } from './kit/domain/supplier-card-full';
import { registryKindOfUrl } from './kit/domain/supplier-registry';
import type { PriceRepository, SupplierRepository } from './kit/ports/repositories.owned';
import type { RegistryRobotsPolicy } from './registry-robots';
import {
  confirmedSiteHosts,
  siteLocationsFor,
  withAutoEvidence,
} from './supplier-contact-autosave';
import {
  AUTO_ENRICH_NIGHT_LIMITS,
  AUTO_ENRICH_RETRY_DAYS,
  NightBudget,
  attemptDue,
  dequeueCard,
  enqueueCard,
  loadCursor,
  loadNight,
  queuedCards,
  recordAttempt,
  saveCursor,
  saveNight,
  type NightSpend,
  type SwitchableRequestBudget,
} from './supplier-auto-enrich-store';
import {
  BACKFILL_RULE_LABELS,
  supplierKindsFromFacts,
  type PriceFileFacts,
  type SupplierKindVerdict,
} from './supplier-kinds-backfill';

/*
 * Ночное дообогащение карточек поставщиков (patch-143, Z4). Тик плановой задачи идёт каждые
 * полчаса; в ночные часы он сначала ставит в очередь новые карточки (любой источник: по
 * времени создания строки), затем обогащает карточки очереди, затем - остальную базу по
 * курсору. Источники:
 * - ЕГРЮЛ ФНС по ИНН - директор (тот же клиент, что у автосохранения: темп, кэш, пауза после
 *   капчи; капча не обходится);
 * - запасные реестры - директор (если ЕГРЮЛ его не дал) и владельцы: адрес страницы - из
 *   выдачи поиска, читаются только страницы, разрешённые robots.txt;
 * - сайт поставщика (из карточки или со страницы реестра с тем же ИНН) - рабочие телефон и
 *   почта, места (офис, склад, производство);
 * - вид поставщика - эвристика 08.12 (`supplier-kinds-backfill`) по данным базы и адресу сайта.
 * Пишется только пустое, по правилам автосохранения; у каждого значения - источник
 * «Найдено автоматически: <источник>, <дата>». Моделей проход не вызывает. Расход ночи
 * ограничен бюджетом; после законченной попытки карточка ждёт повтора не меньше 7 дней.
 * Людей (директор, владельцы) проход пишет, только если включено автосохранение контактов.
 */

/** Кто изменил карточку: служебная отметка ночного прохода. */
export const AUTO_ENRICH_ACTOR = 'system:supplier-auto-enrich';
/** Действие в журнале аудита: id карточки и числа. */
export const SUPPLIER_AUDIT_AUTO_ENRICH = 'suppliers.auto_enrich';
/** Тред служебного контекста: в аудите поисков и чтений видно, что это ночной проход. */
export const AUTO_ENRICH_THREAD = 'system/supplier-auto-enrich';
/** Агент, от имени которого идут поиск и чтение (он же обогащает карточки в шорт-листе). */
const AUTO_ENRICH_AGENT = 'order-calc';
/** Ночные часы по поясу бизнеса: [начало, конец). Сотрудники не работают, сайты свободны. */
export const AUTO_ENRICH_START_HOUR = 1;
export const AUTO_ENRICH_END_HOUR = 6;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
/**
 * Время работы одного тика. Платформа прерывает задачу через 15 минут: остаток - на последнюю
 * карточку и запись расхода.
 */
export const AUTO_ENRICH_TICK_BUDGET_MS = 12 * MS_PER_MINUTE;
/** За сколько дней назад созданная карточка считается новой (очередь переживает и больший срок). */
export const AUTO_ENRICH_NEW_WINDOW_DAYS = 7;
/** Сколько новых карточек ставится в очередь за тик и сколько из очереди берётся за тик. */
export const AUTO_ENRICH_QUEUE_PAGE = 200;
/** Карточек базы за одно чтение (курсор обхода). */
export const AUTO_ENRICH_BASE_PAGE = 50;
/** Наибольший расход карточки: ЕГРЮЛ (поиск, результат и два «ещё ищу»), реестры, сайт. */
export const EGRUL_REQUESTS_PER_CARD_MAX = 4;
export const REGISTRY_READS_PER_CARD = 2;
/** Главная и до четырёх адресов страницы контактов у читателя сайтов. */
export const SITE_READS_PER_CARD_MAX = 5;
/** Сколько адресов реестров из выдачи проверяется по robots.txt за карточку. */
const ROBOTS_CHECKS_PER_CARD = REGISTRY_READS_PER_CARD * 2;
/** Пауза между чтениями страниц реестров (не чаще 1 запроса в 3 с, как у проверки Z1). */
export const REGISTRY_READ_INTERVAL_MS = 3000;
/** Результатов поиска к реестрам. */
const SEARCH_HITS_LIMIT = 10;
/** Знаков названия в запросе. */
const QUERY_NAME_MAX_CHARS = 80;
/** Слово запроса, смещающее выдачу к реестрам юрлиц (как у обогащения шорт-листа). */
const QUERY_REQUISITES_WORD = 'реквизиты';
/** ИНН юрлица: у предпринимателя руководителя и учредителей в реестре нет. */
const LEGAL_INN = /^\d{10}$/u;
/** Длина даты `YYYY-MM-DD`. */
const ISO_DATE_CHARS = 10;
/** Сколько раз повторить запись от свежей карточки, если её успели изменить. */
const CONFLICT_RETRIES = 1;

/** Поиск и чтение страниц с аудитом платформы (поля агента «Поиск поставщика»). */
export type AutoEnrichWebHost = WebSearchHost & WebPageReadHost;

/** Зависимости ночного прохода. */
export interface AutoEnrichDeps {
  suppliers: Pick<SupplierRepository, 'getCard' | 'getCards' | 'saveCard' | 'listPage'>;
  /** Прайсы для эвристики вида; нет - вид по карточке и адресу сайта. */
  prices?: Pick<PriceRepository, 'listBySupplier'> | undefined;
  newCards: NewSupplierCards;
  state: WorkflowStateStore;
  clock: Clock;
  timezone: string;
  web: AutoEnrichWebHost;
  /** ЕГРЮЛ; нет - директор только со страниц запасных реестров. */
  egrul?: EgrulSource | undefined;
  /** Предел запросов клиента ЕГРЮЛ: на время тика переключается на бюджет ночи. */
  egrulBudget?: SwitchableRequestBudget | undefined;
  /** robots.txt реестров; нет - страницы реестров не читаются вовсе (решение 22). */
  robots?: RegistryRobotsPolicy | undefined;
  /** Люди из реестров - только при `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED` (согласие владельца). */
  people: boolean;
  audit?: AuditRepository | undefined;
  log?: ((event: string, fields: Record<string, string | number | boolean>) => void) | undefined;
  /** Для тестов: бюджет ночи, пауза между чтениями реестров, часы тика. */
  limits?: Readonly<NightSpend> | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  nowMs?: (() => number) | undefined;
}

/** Почему тик закончился. */
export type AutoEnrichStop = 'done' | 'budget' | 'time' | 'search_limited' | 'error';

/** Итог тика: только числа. */
export interface AutoEnrichTickResult {
  status: 'not_due' | 'busy' | 'ran';
  stopped?: AutoEnrichStop;
  enqueued: number;
  processed: number;
  filled: number;
  nothing: number;
  conflicts: number;
  phones: number;
  emails: number;
  directors: number;
  owners: number;
  locations: number;
  kinds: number;
  /** Расход ночи после тика. */
  searches: number;
  reads: number;
  egrul: number;
  /** Карточек в очереди осталось (до предела чтения очереди). */
  queueLeft: number;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Чего не хватает карточке. */
interface Needs {
  director: boolean;
  owner: boolean;
  phone: boolean;
  email: boolean;
  locations: boolean;
  kinds: boolean;
}

function needsOf(card: SupplierCard, people: boolean): Needs {
  const legal = LEGAL_INN.test(card.inn ?? '');
  const lacks = (role: 'director' | 'owner'): boolean =>
    people && legal && !card.contacts.some((contact) => contactHasRole(contact, role));
  return {
    director: lacks('director'),
    owner: lacks('owner'),
    phone: !card.contacts.some((contact) => contact.phone !== undefined),
    email: !card.contacts.some((contact) => contact.email !== undefined),
    locations: (card.locations ?? []).length === 0,
    kinds: (card.supplierKinds ?? []).length === 0,
  };
}

/** Что нужно делать с карточкой и сколько это может стоить. */
interface Plan {
  egrul: boolean;
  registries: boolean;
  site: boolean;
  kinds: boolean;
  cost: Partial<NightSpend>;
}

function planOf(deps: AutoEnrichDeps, card: SupplierCard, needs: Needs): Plan {
  const legal = LEGAL_INN.test(card.inn ?? '');
  const siteNeeds = needs.phone || needs.email || needs.locations;
  const egrul = needs.director && deps.egrul !== undefined;
  // Реестры - ради людей и ради сайта, которого нет в карточке (его даёт страница с тем же ИНН).
  const registries =
    legal &&
    deps.robots !== undefined &&
    (needs.director || needs.owner || (siteNeeds && (card.website ?? '') === ''));
  const site = siteNeeds && ((card.website ?? '') !== '' || registries);
  return {
    egrul,
    registries,
    site,
    kinds: needs.kinds,
    cost: {
      egrul: egrul ? EGRUL_REQUESTS_PER_CARD_MAX : 0,
      searches: registries ? 1 : 0,
      reads: (registries ? REGISTRY_READS_PER_CARD : 0) + (site ? SITE_READS_PER_CARD_MAX : 0),
    },
  };
}

/**
 * Служебный контекст обращений: плановый запуск, у каждой карточки своя операция. Номер «хода» -
 * дата ночи цифрами: лимитер чтений считает ходы в памяти процесса, и счётчик прошлой ночи не
 * должен закрыть чтения следующей.
 */
function contextOf(
  night: string,
  supplierId: string,
  signal: AbortSignal | undefined,
): ToolContext {
  return createToolContext({
    threadId: AUTO_ENRICH_THREAD,
    agentId: AUTO_ENRICH_AGENT,
    operationId: joinKey('supplier-auto-enrich', night, supplierId),
    initiator: { kind: 'scheduler' },
    turnNumber: Number(night.replace(/\D/gu, '')),
    ...(signal === undefined ? {} : { signal }),
  });
}

/** Поиск остановил проход: суточный предел Яндекса или лимит. */
class SearchLimited extends Error {}

/** Тик одного прохода: бюджет, служебный контекст и счётчики. */
interface TickRun {
  deps: AutoEnrichDeps;
  budget: NightBudget;
  night: string;
  signal: AbortSignal | undefined;
  result: AutoEnrichTickResult;
}

/** Запрос к реестрам по карточке; ПДн в запросе нельзя - без ИНН и с проверкой запроса. */
function registryQuery(card: SupplierCard, piiAllowed: boolean): string | null {
  const name = supplierSearchName(card.name).slice(0, QUERY_NAME_MAX_CHARS).trim();
  if (name === '') return null;
  const parts = [name, ...(piiAllowed && card.inn !== undefined ? [card.inn] : [])];
  const query = [...parts, QUERY_REQUISITES_WORD].join(' ');
  return !piiAllowed && externalQueryProblem(query) !== null ? null : query;
}

/** Страницы запасных реестров из выдачи: только разрешённые robots.txt, с паузой между ними. */
async function registryPages(
  run: TickRun,
  context: ToolContext,
  card: SupplierCard,
): Promise<ContactAutosaveEvidence['registryPages']> {
  const { deps, budget } = run;
  const robots = deps.robots;
  const piiAllowed = deps.web.webSearchQueryPiiAllowed === true;
  const query = registryQuery(card, piiAllowed);
  if (robots === undefined || query === null) return [];
  budget.spend('searches', 1);
  let urls: string[];
  try {
    // Лимит хода не тратится: расход ограничивает бюджет ночи; аудит поиска остаётся.
    const search = await runAuditedWebSearch(deps.web, context, query, {
      limit: SEARCH_HITS_LIMIT,
      charge: false,
      ...(piiAllowed ? { piiAllowedInQuery: true } : {}),
    });
    urls = search.hits.map((hit) => hit.url).filter((url) => registryKindOfUrl(url) !== null);
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    // Суточный предел Яндекса: ночь дальше без поиска, карточка ждёт следующего тика.
    if (isWebSearchLimited(error)) throw new SearchLimited();
    deps.log?.('supplier_auto_enrich_failed', { code: 'search_failed' });
    return [];
  }
  const pages: ContactAutosaveEvidence['registryPages'] = [];
  const sleep = deps.sleep ?? realSleep;
  for (const url of urls.slice(0, ROBOTS_CHECKS_PER_CARD)) {
    if (pages.length >= REGISTRY_READS_PER_CARD) break;
    let allowed = false;
    try {
      allowed = await robots.allows(url, context.signal);
    } catch (error) {
      if (context.signal?.aborted === true) throw error;
    }
    if (!allowed) {
      deps.log?.('registry_robots_disallowed', {});
      continue;
    }
    await sleep(REGISTRY_READ_INTERVAL_MS);
    budget.spend('reads', 1);
    try {
      const outcome = await runAuditedWebUrlRead(deps.web, context, url, { charge: false });
      const page = outcome.status === 'ok' ? outcome.pages[0] : undefined;
      if (page?.html !== undefined) pages.push({ url: page.url, html: page.html });
    } catch (error) {
      if (context.signal?.aborted === true) throw error;
      // Транспорт чтения недоступен: страница не прочитана, остальные источники работают.
      deps.log?.('supplier_auto_enrich_failed', { code: 'registry_read_failed' });
    }
  }
  return pages;
}

/** Страницы сайта поставщика (главная и контакты); сбой чтения - пусто. */
async function sitePages(
  run: TickRun,
  context: ToolContext,
  site: string,
): Promise<ContactAutosaveEvidence['sitePages']> {
  try {
    const outcome = await runAuditedWebPageRead(run.deps.web, context, site, {
      findContacts: true,
    });
    run.budget.spend('reads', outcome.usage.reads);
    return outcome.status === 'ok' ? outcome.pages.map(({ url, text }) => ({ url, text })) : [];
  } catch (error) {
    if (context.signal?.aborted === true) throw error;
    // Транспорт чтения недоступен: расход неизвестен, считается наибольший.
    run.budget.spend('reads', SITE_READS_PER_CARD_MAX);
    run.deps.log?.('supplier_auto_enrich_failed', { code: 'site_read_failed' });
    return [];
  }
}

/** Файлы прайсов поставщика для эвристики вида: строки с артикулом и с артикулом и остатком. */
export function priceFileFactsOf(items: readonly PriceItem[]): PriceFileFacts[] {
  const files = new Map<string, PriceFileFacts>();
  for (const item of items) {
    const key = item.sourceFile ?? '';
    const file = files.get(key) ?? {
      sourceFile: item.sourceFile ?? null,
      skuRows: 0,
      skuStockRows: 0,
    };
    if ((item.sku ?? '').trim() !== '') {
      file.skuRows += 1;
      if (item.stockQuantity !== undefined) file.skuStockRows += 1;
    }
    files.set(key, file);
  }
  return [...files.values()];
}

/** Вид поставщика по эвристике 08.12 (правила не меняются): данные карточки и прайсы. */
async function kindVerdictOf(
  deps: AutoEnrichDeps,
  card: SupplierCard,
): Promise<SupplierKindVerdict> {
  const items = deps.prices === undefined ? [] : await deps.prices.listBySupplier(card.id);
  return supplierKindsFromFacts(
    {
      id: card.id,
      kinds: card.supplierKinds ?? [],
      categories: card.supplies.categories,
      personalizationTypes: card.personalizationTypes ?? [],
      website: card.website ?? null,
      offeringKinds: (card.offerings ?? []).map((offering) => offering.kind),
      priceFiles: priceFileFactsOf(items),
    },
    { skuOnlyStock: true },
  );
}

/** Заметка-источник вида: какие правила сработали и когда. */
function kindNote(verdict: SupplierKindVerdict, date: string): string {
  const kinds = verdict.kinds.map((kind) => SUPPLIER_KIND_LABELS[kind]).join(', ');
  const rules = verdict.rules.map((rule) => BACKFILL_RULE_LABELS[rule]).join('; ');
  const source = `${AUTO_CONTACT_SOURCE_PREFIX}правила по данным базы (${rules}), ${date}`;
  return `Вид поставщика: ${kinds}. ${source}`;
}

/** Что найдено по карточке до записи. */
interface Found {
  evidence: ContactAutosaveEvidence;
  egrulDirector?: string | undefined;
  kinds: SupplierKindVerdict;
}

/** Сколько чего записано в карточку. */
interface Written {
  phones: number;
  emails: number;
  directors: number;
  owners: number;
  locations: number;
  kinds: number;
}

const NOTHING_WRITTEN: Written = {
  phones: 0,
  emails: 0,
  directors: 0,
  owners: 0,
  locations: 0,
  kinds: 0,
};

/** Свежая карточка с найденным: только пустые поля; нечего добавить - `null`. */
function nextCard(
  deps: AutoEnrichDeps,
  current: SupplierCard,
  found: Found,
  nowIso: string,
): { card: SupplierCard; written: Written } | null {
  const date = nowIso.slice(0, ISO_DATE_CHARS);
  const contacts = withAutoEvidence(current, found.evidence, {
    egrulDirector: found.egrulDirector,
    people: deps.people,
    date,
  });
  let card = contacts?.card ?? current;
  const counts = contacts?.counts;
  const written: Written = {
    ...NOTHING_WRITTEN,
    ...(counts === undefined
      ? {}
      : {
          phones: counts.phones,
          emails: counts.emails,
          directors: counts.directors,
          owners: counts.owners,
        }),
  };
  const locations = siteLocationsFor(current, found.evidence, date);
  if (locations.length > 0) {
    card = { ...card, locations };
    written.locations = locations.length;
  }
  if ((current.supplierKinds ?? []).length === 0 && found.kinds.kinds.length > 0) {
    const note = {
      text: kindNote(found.kinds, date),
      authorId: AUTO_ENRICH_ACTOR,
      createdAt: nowIso,
    };
    card = { ...card, supplierKinds: found.kinds.kinds, notes: [...card.notes, note] };
    written.kinds = found.kinds.kinds.length;
  }
  const total = Object.values(written).reduce((sum, value) => sum + value, 0);
  return total === 0 ? null : { card: normalizeSupplierCard(card), written };
}

/** Записать найденное; если карточку успели изменить, один раз повторить от свежей. */
async function writeFound(
  deps: AutoEnrichDeps,
  supplierId: string,
  found: Found,
): Promise<Written | 'gone' | 'conflict' | 'invalid'> {
  for (let attempt = 0; ; attempt += 1) {
    const current = await deps.suppliers.getCard(supplierId);
    if (current === null) return 'gone';
    const nowIso = deps.clock.now().toISOString();
    const next = nextCard(deps, current, found, nowIso);
    if (next === null) return NOTHING_WRITTEN;
    // Старые ошибки карточки проход не исправляет: это изменило бы заполненные поля.
    if (validateSupplierCard(next.card).length > 0) return 'invalid';
    try {
      await deps.suppliers.saveCard(
        { ...next.card, updatedBy: AUTO_ENRICH_ACTOR, updatedAt: nowIso },
        current.updatedAt === undefined ? {} : { expectedUpdatedAt: current.updatedAt },
      );
      return next.written;
    } catch (error) {
      const conflict = error instanceof DomainError && error.code === 'conflict';
      if (!conflict) throw error;
      if (attempt >= CONFLICT_RETRIES) return 'conflict';
    }
  }
}

/** Аудит записи: id карточки и числа, без имён и контактов. */
async function auditWritten(run: TickRun, supplierId: string, written: Written): Promise<void> {
  const { deps } = run;
  if (deps.audit === undefined) return;
  const details = Object.entries(written)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  try {
    await deps.audit.append(
      {
        at: deps.clock.now().toISOString(),
        actor: AUTO_ENRICH_ACTOR,
        agent: AUTO_ENRICH_AGENT,
        action: SUPPLIER_AUDIT_AUTO_ENRICH,
        details: `supplier=${supplierId} ${details}`,
        result: 'ok',
      },
      joinKey(SUPPLIER_AUDIT_AUTO_ENRICH, run.night, supplierId),
    );
  } catch (error) {
    // Карточка уже записана: сбой журнала не отменяет результат, но виден в логе.
    deps.log?.('supplier_auto_enrich_audit_failed', {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
  }
}

/** Итог по карточке. */
type CardOutcome = 'attempted' | 'skipped' | 'gone' | 'conflict' | 'budget';

/**
 * Одна карточка: план по пустым полям, проверка бюджета на наибольший расход, источники,
 * запись. `budget` - карточка не тронута (не хватает бюджета ночи), ждёт следующей ночи.
 */
async function enrichCard(run: TickRun, supplierId: string): Promise<CardOutcome> {
  const { deps, budget, result } = run;
  const card = await deps.suppliers.getCard(supplierId);
  if (card === null) return 'gone';
  const needs = needsOf(card, deps.people);
  if (!Object.values(needs).some(Boolean)) return 'skipped';
  const plan = planOf(deps, card, needs);
  if (!budget.affords(plan.cost)) return 'budget';
  const context = contextOf(run.night, supplierId, run.signal);
  const evidence: ContactAutosaveEvidence = { supplierId, registryPages: [], sitePages: [] };
  let egrulDirector: string | undefined;
  if (plan.egrul && deps.egrul !== undefined) {
    const lookup = await deps.egrul.lookup(card.inn ?? '', run.signal);
    if (lookup.status === 'found' && lookup.directors.length === 1) {
      [egrulDirector] = lookup.directors;
    }
  }
  if (plan.registries) evidence.registryPages.push(...(await registryPages(run, context, card)));
  if (plan.site) {
    const [site] = confirmedSiteHosts(card, evidence.registryPages);
    if (site !== undefined) evidence.sitePages.push(...(await sitePages(run, context, site)));
  }
  const kinds = plan.kinds ? await kindVerdictOf(deps, card) : { kinds: [], rules: [] };
  const written = await writeFound(deps, supplierId, { evidence, egrulDirector, kinds });
  if (written === 'gone' || written === 'conflict') return written;
  if (written === 'invalid') {
    deps.log?.('supplier_auto_enrich_failed', { code: 'invalid_card' });
    await recordAttempt(deps.state, supplierId, deps.clock.now(), 'nothing');
    result.nothing += 1;
    return 'attempted';
  }
  const total = Object.values(written).reduce((sum, value) => sum + value, 0);
  for (const key of Object.keys(written) as Array<keyof Written>) result[key] += written[key];
  if (total > 0) {
    result.filled += 1;
    await auditWritten(run, supplierId, written);
  } else {
    result.nothing += 1;
  }
  await recordAttempt(deps.state, supplierId, deps.clock.now(), total > 0 ? 'filled' : 'nothing');
  return 'attempted';
}

/** Итог шага: остановка тика или итог карточки. */
type StepResult = { stop: AutoEnrichStop } | { outcome: CardOutcome };

/** Карточка из очереди или обхода: срок тика, карточка, учёт расхода. */
async function step(run: TickRun, supplierId: string, deadline: number): Promise<StepResult> {
  if ((run.deps.nowMs ?? Date.now)() >= deadline) return { stop: 'time' };
  let outcome: CardOutcome;
  try {
    outcome = await enrichCard(run, supplierId);
  } catch (error) {
    if (error instanceof SearchLimited) return { stop: 'search_limited' };
    throw error;
  } finally {
    // Расход - после каждой карточки: обрыв тика не обнуляет учёт ночи.
    await saveNight(run.deps.state, run.night, run.budget.spent);
  }
  if (outcome === 'budget') return { stop: 'budget' };
  if (outcome === 'conflict') run.result.conflicts += 1;
  if (outcome === 'attempted') run.result.processed += 1;
  return { outcome };
}

/** Очередь: новые карточки ставятся по времени создания, затем обогащаются. */
async function runQueue(run: TickRun, deadline: number): Promise<AutoEnrichStop | null> {
  const { deps, result } = run;
  const now = deps.clock.now();
  const since = new Date(now.getTime() - AUTO_ENRICH_NEW_WINDOW_DAYS * MS_PER_DAY);
  for (const id of await deps.newCards.createdSince(since, AUTO_ENRICH_QUEUE_PAGE)) {
    if (await enqueueCard(deps.state, id, now)) result.enqueued += 1;
  }
  for (const id of await queuedCards(deps.state, AUTO_ENRICH_QUEUE_PAGE)) {
    const done = await step(run, id, deadline);
    if ('stop' in done) return done.stop;
    // Конфликт записи - карточка остаётся в очереди до следующего тика.
    if (done.outcome !== 'conflict') await dequeueCard(deps.state, id);
  }
  return null;
}

const RETRY_MS = AUTO_ENRICH_RETRY_DAYS * MS_PER_DAY;

/** Остальная база по курсору: карточки с пустыми полями, чья попытка не моложе 7 дней. */
async function runBase(run: TickRun, deadline: number): Promise<AutoEnrichStop | null> {
  const { deps } = run;
  let cursor = await loadCursor(deps.state);
  for (;;) {
    const page = await deps.suppliers.listPage(cursor, AUTO_ENRICH_BASE_PAGE);
    if (page.length === 0) {
      // Обход дошёл до конца: следующая ночь начнёт сначала, эта - только очередь.
      await saveCursor(deps.state, null);
      run.budget.spent.baseDone = true;
      await saveNight(deps.state, run.night, run.budget.spent);
      return null;
    }
    // Одно чтение на страницу: карточки без пустых полей дальше не читаются.
    const cards = await deps.suppliers.getCards(page.map(({ id }) => id));
    const wanted = new Set(
      cards
        .filter((card) => Object.values(needsOf(card, deps.people)).some(Boolean))
        .map((card) => card.id),
    );
    for (const { id } of page) {
      if (wanted.has(id) && (await attemptDue(deps.state, id, deps.clock.now(), RETRY_MS))) {
        const done = await step(run, id, deadline);
        // Карточка не пройдена: курсор остаётся перед ней.
        if ('stop' in done) return done.stop;
      }
      cursor = id;
      await saveCursor(deps.state, cursor);
    }
  }
}

/** Идёт ли тик в этом процессе: второй рядом не запускается. */
let running = false;

/**
 * Один тик ночного прохода. Вне ночных часов ничего не делает и в базу не ходит. Ошибки базы
 * пробрасываются (повторит воркер); расход ночи к этому моменту уже сохранён.
 */
export async function runSupplierAutoEnrichTick(
  deps: AutoEnrichDeps,
  signal?: AbortSignal,
): Promise<AutoEnrichTickResult> {
  const now = deps.clock.now();
  const hour = localHour(now, deps.timezone);
  const result: AutoEnrichTickResult = {
    status: 'not_due',
    enqueued: 0,
    processed: 0,
    filled: 0,
    nothing: 0,
    conflicts: 0,
    phones: 0,
    emails: 0,
    directors: 0,
    owners: 0,
    locations: 0,
    kinds: 0,
    searches: 0,
    reads: 0,
    egrul: 0,
    queueLeft: 0,
  };
  if (hour < AUTO_ENRICH_START_HOUR || hour >= AUTO_ENRICH_END_HOUR) return result;
  if (running) return { ...result, status: 'busy' };
  running = true;
  const night = localDateKey(now, deps.timezone);
  const spent = await loadNight(deps.state, night);
  const budget = new NightBudget(spent, deps.limits ?? AUTO_ENRICH_NIGHT_LIMITS);
  const run: TickRun = { deps, budget, night, signal, result: { ...result, status: 'ran' } };
  deps.egrulBudget?.use(() => budget.take('egrul'));
  try {
    const deadline = (deps.nowMs ?? Date.now)() + AUTO_ENRICH_TICK_BUDGET_MS;
    let stopped = await runQueue(run, deadline);
    if (stopped === null && budget.spent.baseDone !== true) stopped = await runBase(run, deadline);
    run.result.stopped = stopped ?? 'done';
  } finally {
    deps.egrulBudget?.use(undefined);
    running = false;
  }
  run.result.searches = budget.spent.searches;
  run.result.reads = budget.spent.reads;
  run.result.egrul = budget.spent.egrul;
  run.result.queueLeft = (await queuedCards(deps.state, AUTO_ENRICH_QUEUE_PAGE)).length;
  return run.result;
}
