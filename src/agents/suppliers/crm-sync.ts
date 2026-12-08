import { ExternalAccessDeniedError, isDomainError } from '@business-ai/core';
import type { AuditRepository, Clock, WorkflowStateStore } from '@business-ai/core';
import type {
  CrmSupplierCompany,
  CrmSuppliers,
  CrmSuppliersCursor,
  CrmSuppliersPage,
} from '../../kit/ports/crm-suppliers';
import { failureName, joinKey, type FailureLog } from '@business-ai/core';
import { DomainIndex, type EnrichmentFields, type EnrichmentSuppliers } from './card-enrichment';
import {
  SUPPLIER_CRM_SYNC_AUTHOR,
  applyCrmCompany,
  type CompanyApplied,
  type SupplierCrmClarify,
  type SupplierCrmDifference,
} from './crm-sync-apply';
import { fieldsOf, ownMailDomains } from './crm-sync-fields';
import { PreviewCrmLinks, StateCrmLinks, type CrmLink, type CrmLinks } from './crm-sync-links';
import { PreviewSuppliers } from './crm-sync-preview';
import { crmProfileFieldsOf } from './crm-sync-profile';
import {
  LegalEntityIndex,
  crmTargetLookup,
  type CrmDisputeReason,
  type CrmMergedEntry,
  type CrmTargetLookup,
  type CrmTargetVia,
} from './crm-sync-targets';
import { SUPPLIER_AUDIT_ENRICH } from './deps';
import { OwnCompanyFilter } from './own-company-filter';

/**
 * Проход по компаниям Bitrix24 CRM: компании с признаком «поставщик» (Клиенты -> Компании,
 * воронка «Поставщики» ИЛИ тип «поставщик») создают и дополняют карточки базы. Один и тот же
 * проход запускают ночная задача (`suppliers.crm-sync`) и ручная команда `crm-suppliers-sync`.
 * Каждый запуск читает список целиком: портал может не менять дату компании при правке одних
 * реквизитов, и чтение «только изменённого» такую правку пропустило бы.
 *
 * Правила записи (решение владельца 01.12, 9а) - в `crm-sync-apply.ts`: заполняются только
 * пустые поля, новые компании заводятся сразу, заполненное не меняется, карточки не удаляются,
 * расхождения возвращаются для руководителя закупок. Модель не участвует.
 *
 * CRM - внутренний источник, доверенный в части происхождения значений (проверки «значение
 * дословно есть в тексте» нет: текста нет). Остаются проверки, не зависящие от доверия: ИНН
 * с верной контрольной суммой (иначе сверка по ИНН не нужна и значение отбрасывается) и фильтр
 * реквизитов нашей компании (`OwnCompanyFilter`): компания CRM, совпавшая с нашей по названию,
 * ИНН или ОГРН, целиком пропускается - в CRM нашу фирму могли завести с типом «поставщик».
 * КПП в признак не входит: он принадлежит филиалу и бывает общим у разных юрлиц, совпавший КПП
 * только не записывается. Почта на нашем домене отбрасывается, соцсети в сайт не пишутся.
 *
 * Что такое «поставщик»: объединение признаков. Порт CRM отдаёт по проходу на признак
 * (`CrmSuppliers.passes`); проходы идут по очереди. Компания из двух множеств отдаётся первым
 * проходом, а в рамках одного запуска разбор повторно не идёт, даже если порт отдал её дважды
 * (`seen`); более свежая версия разбирается заново.
 *
 * Неполное чтение не равно полному: компания, часть данных которой портал не отдал, не
 * разбирается (без ИНН или почты её легко задвоить), а вывод «компании в CRM больше нет»
 * делается только по списку, прочитанному целиком, без сомнений в фильтре и если пропало не
 * подозрительно много (`findMissing`).
 *
 * Повторный запуск без дублей: курсор живёт только в памяти запуска (каждый запуск читает с
 * начала), а запись идемпотентна - связь «компания -> карточка», ключ источника заметки и
 * сопоставление не дают второй карточки и второй заметки. Пробный запуск (`dryRun`) идёт тем же
 * кодом, но карточки и связи пишет в память (`PreviewSuppliers`, `PreviewCrmLinks`).
 */

export { SUPPLIER_CRM_LINK_NAMESPACE } from './crm-sync-links';
export type { SupplierCrmClarify, SupplierCrmDifference } from './crm-sync-apply';
export type { CrmDisputeReason, CrmMergedEntry, CrmTargetVia } from './crm-sync-targets';
/**
 * Устаревшее пространство суточного счётчика (до этапа 243): новый код его не пишет, имя нужно
 * ретенции состояния, чтобы старые записи ушли по сроку.
 */
export const SUPPLIER_CRM_QUOTA_NAMESPACE = 'suppliers:crm-sync-quota.v1';
/** Размер порции чтения портала по умолчанию (одна страница запроса к CRM). */
export const SUPPLIER_CRM_PAGE_SIZE = 50;
/** Пауза между порциями по умолчанию, мс: Bitrix24 ограничивает частоту запросов. */
export const SUPPLIER_CRM_PAUSE_MS = 1_000;
const MS_PER_MINUTE = 60_000;
/** Бюджет чтения одной порции с портала. */
const READ_BUDGET_MS = 5 * MS_PER_MINUTE;
/** Бюджет обработки одной порции компаний (отсчёт - от конца чтения). */
const PROCESS_BUDGET_MS = 5 * MS_PER_MINUTE;
/** Имя обязанности в аудите. */
const DUTY = 'supplier-crm-sync';
/** Доля связанных компаний (в процентах), пропажа которой за раз ещё не подозрительна. */
export const SUPPLIER_CRM_MISSING_MAX_PERCENT = 10;
/**
 * Столько пропавших за раз не подозрительны при любой доле: в небольшой базе десять процентов -
 * это одна-две компании, и обычная уборка в CRM выглядела бы сбоем.
 */
const MISSING_ALWAYS_PLAUSIBLE = 5;
const PERCENT = 100;
/**
 * Поля, совпадение которых с нашими реквизитами означает «это наша компания». КПП нет: он
 * принадлежит филиалу и бывает общим у разных юрлиц, по нему чужого поставщика не отбрасывают.
 */
const OWN_IDENTITY_FIELDS: readonly string[] = ['name', 'inn', 'ogrn'];

/** Зависимости задачи. */
export interface SupplierCrmSyncDeps {
  suppliers: EnrichmentSuppliers;
  state: WorkflowStateStore;
  clock: Clock;
  crm: CrmSuppliers;
  /** Названия наших юрлиц (`OWN_COMPANY_NAMES`). */
  ownCompanyNames: readonly string[];
  /** Реквизиты наших юрлиц (`OWN_COMPANY_REQUISITES`); не заданы - fail closed. */
  ownCompanyRequisites: readonly string[];
  /** Аудит записей карточек (без значений); не задан - не пишется. */
  audit?: AuditRepository | undefined;
  /** Журнал событий: только коды и числа. */
  log?: FailureLog | undefined;
  /** Пауза между порциями (подмена в тестах); не задана - настоящий таймер. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** Параметры прохода. */
export interface SupplierCrmSyncOptions {
  /** Пробный режим: тот же проход и итог, но карточки, заметки, связи и аудит не пишутся. */
  dryRun?: boolean | undefined;
  /** Сколько новых компаний разобрать за запуск; не задано - без предела (до конца списка). */
  maxCompanies?: number | undefined;
  /** Размер порции чтения портала; не задано - `SUPPLIER_CRM_PAGE_SIZE`. */
  pageSize?: number | undefined;
  /** Пауза между порциями, мс; не задано - `SUPPLIER_CRM_PAUSE_MS`. */
  pauseMs?: number | undefined;
  /** Время на весь проход, мс; не задано - только бюджеты порции. */
  totalBudgetMs?: number | undefined;
  /** Внешняя остановка (срок задачи, потеря блокировки): после неё ничего не пишется. */
  signal?: AbortSignal | undefined;
  /** Допустимая доля пропавших за раз; не задано - `SUPPLIER_CRM_MISSING_MAX_PERCENT`. */
  missingMaxPercent?: number | undefined;
  /**
   * Файл соответствия карточек, слитых при чистке 26.11 (разовый перенос patch-137,
   * `--merged-map`): несопоставленная компания ищется в нём по ИНН, затем по точному названию.
   * Ночная задача его не передаёт: привязанные карточки к тому времени уже связаны с компанией
   * и знают её юрлицо.
   */
  mergedMap?: readonly CrmMergedEntry[] | undefined;
}

/**
 * Почему проход остановился до конца списка: `limit` - разобрано `maxCompanies`, `budget` -
 * вышло время прохода или порции либо чтение не двигается вперёд, `timeout` - портал не ответил
 * за время чтения порции, `cancelled` - остановлен снаружи, `access_denied` - у вебхука нет прав
 * на CRM, `portal_failure` - портал недоступен или ответил ошибкой. Повторный запуск безопасен
 * (запись идемпотентна) и читает список с начала.
 */
export type SupplierCrmStop =
  | 'none'
  | 'limit'
  | 'budget'
  | 'timeout'
  | 'cancelled'
  | 'access_denied'
  | 'portal_failure';

/** Чем закончился разбор компании (имена совпадают со счётчиками итога). */
export type SupplierCrmAction =
  | 'created'
  | 'enriched'
  | 'unchanged'
  | 'ambiguous'
  | 'skippedOwn'
  | 'noName'
  | 'rejected'
  | 'linkMismatch'
  | 'overLimit'
  | 'unread';

/** Разобранная компания. Контактов нет: у них названо только поле. */
export interface SupplierCrmItem {
  companyId: string;
  /** Название компании в CRM. */
  title: string;
  action: SupplierCrmAction;
  /** Карточка компании; не найдена или не выбрана - null. */
  supplierId: string | null;
  supplierName: string | null;
  /** Заполненные поля (`overLimit` - незаполненные, `unread` - непрочитанные части). */
  fields: string[];
  differences: SupplierCrmDifference[];
  /** Карточки, между которыми выбирает человек. */
  candidates: Array<{ supplierId: string; supplierName: string | null }>;
  /**
   * Что уточнить у карточки, которую завёл проход (тип, вид): пусто - нечего. Поля нет - карточку
   * в этом проходе не читали, и о её типе и виде ничего не известно.
   */
  clarify?: SupplierCrmClarify[] | undefined;
  /** ИНН компании в CRM (для отчёта с правами 600). */
  inn?: string | undefined;
  /** Карточка найдена по юрлицу карточки или файлу слитых (patch-137). */
  via?: CrmTargetVia | undefined;
  /** Почему компания в «спорных» (patch-137). */
  dispute?: CrmDisputeReason | undefined;
  /** Поля анкеты, значения которых не разобраны (в карточку не пошли); пусто - поля нет. */
  unparsed?: string[] | undefined;
}

/** Связанная компания, которой в разделе CRM больше нет: карточка остаётся. */
export interface SupplierCrmMissing {
  companyId: string;
  supplierId: string;
  /** Название карточки (компании в CRM уже нет, спросить название там нельзя). */
  supplierName: string;
}

/**
 * Проверка пропавших компаний: `done` - проведена, `incomplete` - список прочитан не целиком
 * или под сомнением фильтр, `suspicious` - пропало подозрительно много, вывод не сделан.
 */
export type SupplierCrmMissingCheck = 'done' | 'incomplete' | 'suspicious';

/** Сомнение в фильтре признака «поставщик» у прохода чтения. */
export interface SupplierCrmFilterSuspect {
  pass: string;
  reason: 'marker_mismatch' | 'empty_first_pass';
}

/** Итог прохода. Счётчики можно печатать, списки - только в закрытый файл отчёта. */
export interface SupplierCrmSyncResult {
  /** Пробный запуск: ничего не записано, все счётчики и списки - «было бы». */
  dryRun: boolean;
  stoppedBy: SupplierCrmStop;
  /** Id компаний CRM, которые решает человек. */
  needsReview: string[];
  /** Все разобранные компании. */
  items: SupplierCrmItem[];
  /** Связанные компании, которых в CRM больше нет (включая найденные прежними проходами). */
  missing: SupplierCrmMissing[];
  missingCheck: SupplierCrmMissingCheck;
  filterSuspects: SupplierCrmFilterSuspect[];
  /** Проходы чтения (признаки «поставщик») через `+`: `category-8+companyType-SUPPLIER`. */
  passes: string;
  /** Компании, разобранные в этом запуске (считаются в `maxCompanies`). */
  scanned: number;
  /** Компании из запаса по времени перед курсором: разобраны повторно, в предел не входят. */
  replayed: number;
  /** Строки списка без признака «поставщик» (портал проигнорировал фильтр). */
  markerMismatch: number;
  /** Строки списка, которые не удалось разобрать: список считается неполным. */
  unreadableRows: number;
  created: number;
  enriched: number;
  unchanged: number;
  /** Несколько подходящих карточек или только общий домен: ничего не записано. */
  ambiguous: number;
  /** Компания совпала с нашей (название, ИНН, ОГРН): пропущена целиком. */
  skippedOwn: number;
  /** Нет названия: карточку не завести. */
  noName: number;
  /** Репозиторий отклонил значения компании. */
  rejected: number;
  /** Портал отдал компанию не целиком (поля, реквизиты, контакты): не разбиралась. */
  unread: number;
  /** Пустые поля есть, но у карточки слишком длинные списки: запись обрезала бы их. */
  overLimit: number;
  /** Связанная карточка пропала: связь снята, компания сопоставлена заново. */
  linkReset: number;
  /** Связанная карточка с другим ИНН: ничего не записано, решает человек. */
  linkMismatch: number;
  /** Значения CRM, расходящиеся с заполненным полем карточки: не записаны. */
  conflicts: number;
  /** Компания, уже разобранная в этом запуске по другому признаку: повторно не разбиралась. */
  duplicates: number;
  /** Связанных компаний, которые до этого прохода пропавшими не считались. */
  linked: number;
  /** Сколько из них не нашлось в этот раз (при `suspicious` пропавшими они не признаны). */
  newlyMissing: number;
  /** Компании, карточка которых найдена по юрлицу карточки (patch-137). */
  boundLegalEntity: number;
  /** Компании, привязанные к оставшейся карточке по файлу слитых (patch-137). */
  boundMerged: number;
  /** Компании в «спорных»: несколько карточек по юрлицу или файлу слитых, оставшейся нет. */
  disputed: number;
}

function emptyResult(dryRun: boolean, passes: readonly string[]): SupplierCrmSyncResult {
  return {
    dryRun,
    needsReview: [],
    stoppedBy: 'none',
    items: [],
    missing: [],
    missingCheck: 'incomplete',
    filterSuspects: [],
    passes: passes.join('+'),
    scanned: 0,
    replayed: 0,
    markerMismatch: 0,
    unreadableRows: 0,
    created: 0,
    enriched: 0,
    unchanged: 0,
    ambiguous: 0,
    skippedOwn: 0,
    noName: 0,
    rejected: 0,
    unread: 0,
    overLimit: 0,
    linkReset: 0,
    linkMismatch: 0,
    conflicts: 0,
    duplicates: 0,
    linked: 0,
    newlyMissing: 0,
    boundLegalEntity: 0,
    boundMerged: 0,
    disputed: 0,
  };
}

/** Состояние одного прохода. */
interface RunContext {
  deps: SupplierCrmSyncDeps;
  options: SupplierCrmSyncOptions;
  /** Карточки и связи: настоящие либо, в пробном режиме, с записью в память. */
  suppliers: EnrichmentSuppliers;
  links: CrmLinks;
  now: Date;
  /** Когда кончается время всего прохода (мс); нет предела - бесконечность. */
  deadline: number;
  result: SupplierCrmSyncResult;
  /** Итоги по id компании: повторный разбор уточняет прежнюю запись, а не добавляет вторую. */
  items: Map<string, SupplierCrmItem>;
  filter: OwnCompanyFilter;
  domains: DomainIndex;
  /** Юрлица карточек: строятся при первом промахе сопоставления. */
  legal: LegalEntityIndex;
  /** Поиск карточки для компании, которую не нашло сопоставление. */
  lookup: CrmTargetLookup;
  /** Корпоративные домены нашей почты: адреса на них не берутся. */
  ownDomains: ReadonlySet<string>;
  /** Проход, который читается сейчас, и его курсор (только в памяти, двигается вперёд). */
  pass: string;
  cursor: CrmSuppliersCursor | null;
  /**
   * Компании, уже разобранные в этом запуске (по любому проходу), и время изменения разобранной
   * версии: более свежую версию той же компании разбирают заново.
   */
  seen: Map<string, number>;
  /** Компании, которых нет среди разобранных, но которые в CRM есть (отданы другим проходом). */
  covered: Set<string>;
}

/** Запись аудита: кто, какая карточка, сколько полей; значений нет. Сбой аудита не роняет. */
async function auditWrite(
  ctx: RunContext,
  company: CrmSupplierCompany,
  applied: CompanyApplied,
): Promise<void> {
  const { audit, log, clock } = ctx.deps;
  if (audit === undefined || ctx.result.dryRun) return;
  const supplierId = applied.supplierId ?? '';
  try {
    await audit.append(
      {
        at: clock.now().toISOString(),
        actor: SUPPLIER_CRM_SYNC_AUTHOR,
        agent: DUTY,
        action: SUPPLIER_AUDIT_ENRICH,
        details:
          `supplier=${supplierId} fields=${applied.fields.length} ` +
          `conflicts=${applied.differences.length}`,
        result: 'ok',
      },
      joinKey('suppliers-crm-sync', company.id, supplierId),
    );
  } catch (error) {
    log?.('supplier_crm_sync_audit_failed', { code: failureName(error) });
  }
}

/** Связать компанию CRM с карточкой (если связь уже такая, запись не повторяется). */
async function linkCompany(
  ctx: RunContext,
  companyId: string,
  supplierId: string,
  known: CrmLink | null,
): Promise<void> {
  if (known?.supplierId === supplierId && known.missingSince === undefined) return;
  await ctx.links.set(companyId, { supplierId, at: ctx.now.toISOString() });
}

/** Записать компанию в карточку; повторяет сопоставление без связи, если карточка пропала. */
async function applyCompany(
  ctx: RunContext,
  company: CrmSupplierCompany,
  fields: EnrichmentFields,
  linked: string | null,
): Promise<CompanyApplied> {
  const deps = {
    suppliers: ctx.suppliers,
    clock: ctx.deps.clock,
    domains: ctx.domains,
    lookup: ctx.lookup,
  };
  const applied = await applyCrmCompany(deps, company.id, fields, linked);
  if (linked !== null && applied.kind === 'not_found' && applied.reason === 'supplier_missing') {
    // Карточку удалили: связь устарела, компания сопоставляется как новая (без дубля по ИНН).
    ctx.result.linkReset += 1;
    await ctx.links.remove(company.id);
    return applyCrmCompany(deps, company.id, fields, null);
  }
  return applied;
}

/**
 * Занести в индекс доменов карточку, созданную или дополненную в этом проходе. Индекс строится
 * один раз; без этой записи следующая компания с тем же доменом не нашла бы только что
 * созданную карточку и завела вторую, а пересборка индекса после каждой карточки читала бы
 * всю базу заново.
 */
async function refreshDomains(ctx: RunContext, supplierId: string): Promise<void> {
  const summary = await ctx.suppliers.get(supplierId);
  if (summary !== null) ctx.domains.add(summary);
}

/** Обновить индекс юрлиц по карточке, которую дополнил проход (индекс не построен - пропуск). */
async function refreshLegal(ctx: RunContext, supplierId: string): Promise<void> {
  const card = await ctx.suppliers.getCard(supplierId);
  if (card !== null) ctx.legal.add(card);
}

/** Действия, после которых в карточку что-то записано. */
const WRITTEN: ReadonlySet<SupplierCrmAction> = new Set(['created', 'enriched']);
/** Действия, после которых решает человек. */
const REVIEWED: ReadonlySet<SupplierCrmAction> = new Set([
  'ambiguous',
  'rejected',
  'linkMismatch',
  'overLimit',
  'unread',
]);

/**
 * Учесть итог компании. Повторный разбор (компанию изменили посреди прохода) сохраняет
 * сделанную раньше запись: «создана», а затем «без изменений» - это по-прежнему «создана».
 */
function record(
  ctx: RunContext,
  company: CrmSupplierCompany,
  action: SupplierCrmAction,
  applied: Partial<Omit<CompanyApplied, 'kind' | 'reason'>> = {},
): void {
  const { result } = ctx;
  result[action] += 1;
  if (REVIEWED.has(action) && !result.needsReview.includes(company.id)) {
    result.needsReview.push(company.id);
  }
  const before = ctx.items.get(company.id);
  const wrote = before !== undefined && WRITTEN.has(before.action);
  const keepAction = wrote && (action === 'unchanged' || action === 'enriched');
  ctx.items.set(company.id, {
    companyId: company.id,
    title: company.title,
    action: keepAction ? before.action : action,
    supplierId: applied.supplierId ?? null,
    supplierName: null,
    fields: [...new Set([...(keepAction ? before.fields : []), ...(applied.fields ?? [])])],
    differences: applied.differences ?? [],
    candidates: (applied.candidateIds ?? []).map((id) => ({ supplierId: id, supplierName: null })),
    // Повторный разбор читает карточку заново: тип и вид берутся из последнего чтения.
    ...(applied.clarify === undefined ? {} : { clarify: applied.clarify }),
    ...(company.inn === undefined ? {} : { inn: company.inn }),
    ...(applied.via === undefined ? {} : { via: applied.via }),
    ...(applied.dispute === undefined ? {} : { dispute: applied.dispute }),
    ...profileUnparsed(company),
  });
}

/** Поля анкеты, которые не разобраны (только имена: значения - в CRM). */
function profileUnparsed(company: CrmSupplierCompany): { unparsed?: string[] } {
  const { unparsed } = crmProfileFieldsOf(company);
  return unparsed.length === 0 ? {} : { unparsed };
}

/** Подписать карточки названиями: по id человек карточку не узнает. */
async function nameCards(ctx: RunContext): Promise<void> {
  const nameOf = async (id: string | null): Promise<string | null> =>
    id === null ? null : ((await ctx.suppliers.get(id))?.name ?? null);
  for (const item of ctx.items.values()) {
    item.supplierName = await nameOf(item.supplierId);
    for (const candidate of item.candidates) {
      candidate.supplierName = await nameOf(candidate.supplierId);
    }
  }
}

/** Каким действием закончился разбор. */
function actionOf(applied: CompanyApplied): SupplierCrmAction {
  if (applied.kind === 'over_limit') return 'overLimit';
  if (applied.kind !== 'not_found') return applied.kind;
  const { reason } = applied;
  return reason === 'supplier_inn_mismatch' || reason === 'inn_of_other_card'
    ? 'linkMismatch'
    : 'noName';
}

/** Разобрать одну компанию CRM. */
async function processCompany(ctx: RunContext, company: CrmSupplierCompany): Promise<void> {
  const { result, deps } = ctx;
  if (company.replayed === true) result.replayed += 1;
  else result.scanned += 1;
  if (company.unread !== undefined && company.unread.length > 0) {
    // Без реквизитов или почты сопоставление ошибётся и заведёт вторую карточку.
    record(ctx, company, 'unread', { fields: company.unread });
    deps.log?.('supplier_crm_sync_unread', {
      companyId: company.id,
      parts: company.unread.join(','),
    });
    return;
  }
  const cleaned = ctx.filter.clean({ ...fieldsOf(company, ctx.ownDomains), origin: 'document' });
  if (cleaned.dropped.some((field) => OWN_IDENTITY_FIELDS.includes(field))) {
    record(ctx, company, 'skippedOwn');
    return;
  }
  // Пометка происхождения нужна фильтру, а не узлу обогащения (у него свой `origin`).
  const { origin: _filterOrigin, ...fields } = cleaned.fields;
  const known = await ctx.links.get(company.id);
  let applied: CompanyApplied;
  try {
    applied = await applyCompany(ctx, company, fields, known?.supplierId ?? null);
  } catch (error) {
    // Репозиторий отклонил карточку целиком: повтор даст то же, компанию пропускаем.
    if (!(isDomainError(error) && error.code === 'invalid_input')) throw error;
    record(ctx, company, 'rejected', { supplierId: known?.supplierId ?? null });
    deps.log?.('supplier_crm_sync_rejected', { code: error.code });
    return;
  }
  const action = actionOf(applied);
  result.conflicts += applied.differences.length;
  if (action === 'linkMismatch') {
    record(ctx, company, action, { ...applied, supplierId: known?.supplierId ?? null });
    // Расхождение решает человек: в журнал идут только id карточки и компании, без значений.
    deps.log?.('supplier_crm_sync_link_mismatch', {
      supplierId: known?.supplierId ?? '',
      companyId: company.id,
    });
    return;
  }
  record(ctx, company, action, applied);
  if (applied.dispute !== undefined) result.disputed += 1;
  if (applied.via === 'legal_entity') result.boundLegalEntity += 1;
  if (applied.via === 'merged') result.boundMerged += 1;
  if (applied.supplierId === null) return;
  if (WRITTEN.has(action)) {
    // Юрлицо, дописанное в карточку, должно находиться следующей компанией того же прохода.
    if (applied.via !== undefined) await refreshLegal(ctx, applied.supplierId);
    // Дополнение тоже могло дать карточке основной адрес почты - новый домен для сопоставления.
    await refreshDomains(ctx, applied.supplierId);
    await auditWrite(ctx, company, applied);
  }
  await linkCompany(ctx, company.id, applied.supplierId, known);
}

/** Позиция `left` в порядке курсора позже `right` (время изменения, затем числовой id). */
function isLater(left: CrmSuppliersCursor, right: CrmSuppliersCursor | null): boolean {
  if (right === null) return true;
  const byTime = Date.parse(left.modifiedAt) - Date.parse(right.modifiedAt);
  return byTime > 0 || (byTime === 0 && Number(left.id) > Number(right.id));
}

/** Сдвинуть курсор вперёд (в памяти запуска): следующая порция читает то, что за ним. */
function advanceCursor(ctx: RunContext, to: CrmSuppliersCursor): void {
  if (!isLater(to, ctx.cursor)) return;
  ctx.cursor = { modifiedAt: to.modifiedAt, id: to.id };
}

/**
 * Не стал ли фильтр признака «поставщик» пустым звуком: портал, не знающий ключ фильтра,
 * отдаёт все компании (адаптер их отбрасывает и считает), а первый проход без единой компании
 * значит, что признак настроен неверно. Событие - предупреждение владельцу, только числа.
 */
function reportFilterSuspicion(
  ctx: RunContext,
  page: CrmSuppliersPage,
  firstPass: boolean,
): void {
  const { pass, result } = ctx;
  const suspect = (reason: SupplierCrmFilterSuspect['reason']): void => {
    ctx.deps.log?.('supplier_crm_sync_filter_suspect', {
      reason,
      count: page.markerMismatch,
      pass,
    });
    const known = result.filterSuspects.some((item) => item.pass === pass);
    if (!known) result.filterSuspects.push({ pass, reason });
  };
  if (page.markerMismatch > 0) {
    suspect('marker_mismatch');
  } else if (firstPass && page.companies.length === 0 && page.viewedUntil === null) {
    // Проход, чьи компании целиком отданы другим проходом, строки всё же просматривает
    // (`viewedUntil`): это не пустой признак.
    suspect('empty_first_pass');
  }
}

/**
 * Прочитать порцию. Сбой портала не роняет проход: причина ложится в `stoppedBy`, и вызывающий
 * видит и её, и то, что успели разобрать. Прочие ошибки (наши) пробрасываются.
 */
async function readPage(ctx: RunContext, limit: number): Promise<CrmSuppliersPage | null> {
  const { deps, options, result } = ctx;
  const left = ctx.deadline - deps.clock.now().getTime();
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(READ_BUDGET_MS, left)));
  const signal =
    options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]);
  try {
    return await deps.crm.listSupplierCompanies({
      pass: ctx.pass,
      after: ctx.cursor,
      limit,
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted === true) result.stoppedBy = 'cancelled';
    // Чтение прервал срок всего прохода, а не срок порции: портал тут может быть ни при чём.
    else if (timeout.aborted) result.stoppedBy = left < READ_BUDGET_MS ? 'budget' : 'timeout';
    else if (error instanceof ExternalAccessDeniedError) result.stoppedBy = 'access_denied';
    else if (isDomainError(error) && error.code === 'external_failure') {
      result.stoppedBy = 'portal_failure';
    } else throw error;
    if (result.stoppedBy === 'access_denied') deps.log?.('supplier_crm_sync_access_denied', {});
    return null;
  }
}

/** Пора ли остановиться: внешняя отмена или кончилось время прохода. */
function isStopped(ctx: RunContext): boolean {
  if (ctx.options.signal?.aborted === true) ctx.result.stoppedBy = 'cancelled';
  else if (ctx.deps.clock.now().getTime() >= ctx.deadline) ctx.result.stoppedBy = 'budget';
  return ctx.result.stoppedBy !== 'none';
}

/**
 * Прочитать и разобрать один проход (признак «поставщик»). Курсор прохода лежит в `ctx.cursor`.
 * Возвращает, есть ли за порцией ещё компании. Остановка по бюджету времени - `ctx.result`.
 */
async function readPass(ctx: RunContext, limit: number): Promise<boolean> {
  const { deps, result } = ctx;
  const saved = ctx.cursor;
  const page = await readPage(ctx, limit);
  if (page === null) return false;
  result.markerMismatch += page.markerMismatch;
  result.unreadableRows += page.unreadable;
  for (const id of page.coveredIds) ctx.covered.add(id);
  reportFilterSuspicion(ctx, page, saved === null);
  // Бюджет обработки считается от конца чтения: долгий портал не должен его съедать.
  const processingDeadline = deps.clock.now().getTime() + PROCESS_BUDGET_MS;
  for (const company of page.companies) {
    if (isStopped(ctx)) break;
    if (deps.clock.now().getTime() >= processingDeadline) {
      result.stoppedBy = 'budget';
      break;
    }
    const seenAt = ctx.seen.get(company.id);
    const modifiedAt = Date.parse(company.modifiedAt);
    if (seenAt === undefined) {
      ctx.seen.set(company.id, modifiedAt);
      await processCompany(ctx, company);
    } else if (modifiedAt > seenAt) {
      // Пока шёл разбор, компанию изменили (например, вывели из воронки первого прохода и
      // добавили почту): прочитанная версия свежее разобранной, и если пропустить её, курсор
      // уйдёт за компанию, а правка не будет прочитана до полной перечитки. Версия уже
      // прочитана в этом запуске, поэтому предел на неё не тратится (как на повтор по запасу).
      ctx.seen.set(company.id, modifiedAt);
      await processCompany(ctx, { ...company, replayed: true });
    } else {
      // Компания подходит под несколько признаков и эта версия уже разобрана: курсор проходит
      // мимо неё.
      result.duplicates += 1;
    }
    // Повторно читаемые компании курсор не двигают: он и так за ними.
    if (company.replayed !== true) advanceCursor(ctx, company);
  }
  // Чужие строки после последней компании (портал не применил фильтр) пройдены: без этого
  // каждый проход начинал бы чтение с одного и того же места.
  if (result.stoppedBy === 'none' && page.viewedUntil !== null) {
    advanceCursor(ctx, page.viewedUntil);
  }
  return page.hasMore;
}

/** Пауза между порциями: подмена из зависимостей либо настоящий таймер. */
function pause(deps: SupplierCrmSyncDeps, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (deps.sleep !== undefined) return deps.sleep(ms);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Позиции курсоров совпадают (чтение не сдвинулось). */
function sameCursor(left: CrmSuppliersCursor | null, right: CrmSuppliersCursor | null): boolean {
  if (left === null || right === null) return left === right;
  return left.modifiedAt === right.modifiedAt && left.id === right.id;
}

/**
 * Список прочитан целиком и ему можно верить: проход дошёл до конца, все строки разобраны, а
 * фильтр «поставщик» сомнений не вызвал. Только по такому списку видно, кого в CRM больше нет.
 */
function isListComplete(result: SupplierCrmSyncResult): boolean {
  return (
    result.stoppedBy === 'none' &&
    result.unreadableRows === 0 &&
    result.filterSuspects.length === 0
  );
}

/**
 * Найти связанные компании, которых в разделе CRM больше нет (удалены, в архиве, выведены из
 * раздела). Карточки остаются. Слишком много пропавших за раз похоже на сбой фильтра или урезанные
 * права вебхука (портал тогда молча отдаёт меньше строк), поэтому вывод не делается.
 */
async function findMissing(ctx: RunContext): Promise<void> {
  const { result, options } = ctx;
  if (!isListComplete(result) || options.signal?.aborted === true) return;
  const known: Array<{ missing: SupplierCrmMissing; link: CrmLink }> = [];
  const fresh: typeof known = [];
  for (const [companyId, link] of await ctx.links.all()) {
    if (link.missingSince === undefined) result.linked += 1;
    if (ctx.seen.has(companyId) || ctx.covered.has(companyId)) {
      // Компания вернулась в раздел: следующая пропажа снова будет новой.
      if (link.missingSince !== undefined) {
        await ctx.links.set(companyId, { supplierId: link.supplierId, at: link.at });
      }
      continue;
    }
    const supplier = await ctx.suppliers.get(link.supplierId);
    // Карточки уже нет (например, дубль слили): сообщать не о чем.
    if (supplier === null) continue;
    const missing = { companyId, supplierId: link.supplierId, supplierName: supplier.name };
    (link.missingSince === undefined ? fresh : known).push({ missing, link });
  }
  result.newlyMissing = fresh.length;
  const percent = options.missingMaxPercent ?? SUPPLIER_CRM_MISSING_MAX_PERCENT;
  const allowed = Math.max(
    MISSING_ALWAYS_PLAUSIBLE,
    Math.floor((result.linked * percent) / PERCENT),
  );
  result.missing = known.map((item) => item.missing);
  if (fresh.length > allowed) {
    result.missingCheck = 'suspicious';
    ctx.deps.log?.('supplier_crm_sync_missing_suspect', {
      count: fresh.length,
      linked: result.linked,
    });
    return;
  }
  for (const { missing, link } of fresh) {
    await ctx.links.set(missing.companyId, { ...link, missingSince: ctx.now.toISOString() });
    result.missing.push(missing);
  }
  result.missingCheck = 'done';
}

/** Прочитать все проходы по очереди; причина ранней остановки - в `stoppedBy`. */
async function readAll(ctx: RunContext): Promise<void> {
  const { deps, options, result } = ctx;
  const pageSize = options.pageSize ?? SUPPLIER_CRM_PAGE_SIZE;
  const pauseMs = options.pauseMs ?? SUPPLIER_CRM_PAUSE_MS;
  for (const pass of deps.crm.passes) {
    ctx.pass = pass;
    ctx.cursor = null;
    for (;;) {
      const remaining =
        options.maxCompanies === undefined ? pageSize : options.maxCompanies - result.scanned;
      if (remaining <= 0) {
        result.stoppedBy = 'limit';
        return;
      }
      if (isStopped(ctx)) return;
      const before = ctx.cursor;
      const hasMore = await readPass(ctx, Math.min(pageSize, remaining));
      if (result.stoppedBy !== 'none') return;
      if (!hasMore) break;
      // Порция есть, а чтение не сдвинулось: иначе цикл не кончился бы никогда.
      if (sameCursor(before, ctx.cursor)) {
        result.stoppedBy = 'budget';
        return;
      }
      await pause(deps, pauseMs);
    }
  }
}

/**
 * Проход по компаниям CRM: все проходы чтения по очереди, порциями (`pageSize`) с паузой
 * (`pauseMs`) между запросами к порталу, до конца списка либо до `maxCompanies`,
 * `totalBudgetMs` или внешней отмены. Курсор только в памяти запуска, поэтому повторный запуск
 * читает список с начала, а запись идемпотентна (дублей карточек и заметок нет). Отказ в
 * правах, сбой и таймаут портала не роняют проход: причина в `stoppedBy`, а проверка
 * пропавших компаний тогда не проводится. Ошибки нашей базы пробрасываются.
 */
export async function runSupplierCrmPass(
  deps: SupplierCrmSyncDeps,
  options: SupplierCrmSyncOptions = {},
): Promise<SupplierCrmSyncResult> {
  const dryRun = options.dryRun === true;
  const now = deps.clock.now();
  const suppliers = dryRun ? new PreviewSuppliers(deps.suppliers, deps.clock) : deps.suppliers;
  const stored = new StateCrmLinks(deps.state);
  const legal = new LegalEntityIndex(suppliers);
  const ctx: RunContext = {
    deps,
    options,
    suppliers,
    links: dryRun ? new PreviewCrmLinks(stored) : stored,
    now,
    deadline: now.getTime() + (options.totalBudgetMs ?? Number.POSITIVE_INFINITY),
    result: emptyResult(dryRun, deps.crm.passes),
    items: new Map(),
    filter: new OwnCompanyFilter(deps.ownCompanyNames, deps.ownCompanyRequisites),
    domains: new DomainIndex(suppliers),
    legal,
    lookup: crmTargetLookup({ suppliers, index: legal, merged: options.mergedMap }),
    ownDomains: ownMailDomains(deps.ownCompanyRequisites),
    pass: '',
    cursor: null,
    seen: new Map(),
    covered: new Set(),
  };
  await readAll(ctx);
  await findMissing(ctx);
  await nameCards(ctx);
  ctx.result.items = [...ctx.items.values()];
  return ctx.result;
}
