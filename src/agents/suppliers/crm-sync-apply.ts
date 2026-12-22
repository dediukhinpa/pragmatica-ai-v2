import { DomainError, stableHash } from '@business-ai/core';
import type { Clock } from '@business-ai/core';
import {
  checkedContacts,
  MAX_CONTACTS,
  MAX_SUPPLY_ITEMS,
  cardStatuses,
  normalizeEmail,
  normalizePhone,
  type SupplierCard,
  type SupplierStatus,
  type SupplierTerms,
  hasUnclearName,
} from '../../kit/domain/supplier-card';
import {
  MAX_SUPPLIER_LOCATIONS,
  MAX_SUPPLIER_OFFERINGS,
} from '../../kit/domain/supplier-card-extra';
import { normalizeSupplierName } from '../../kit/domain/shortlist';
import {
  enrichOrCreateSupplier,
  prepareFields,
  type DomainIndex,
  type EnrichmentFields,
  type EnrichmentOptions,
  type EnrichmentOutcome,
  type EnrichmentSource,
  type EnrichmentSuppliers,
} from './card-enrichment';
import { findEnrichmentConflicts } from './card-enrichment-conflicts';
import { supplierTypeUnknown } from './card-follow-ups';
import { applyFieldsToCard, type SupplierCardFields } from './card-fields';
import {
  fieldsForEntity,
  holdsOtherEntity,
  legalEntityToAdd,
  type CrmDisputeReason,
  type CrmTargetLookup,
  type CrmTargetQuery,
  type CrmTargetVia,
} from './crm-sync-targets';

/**
 * Запись одной компании CRM в карточку (решение владельца 01.12, 9а): пишутся только ПУСТЫЕ
 * поля карточки, новая компания заводится сразу, заполненное не меняется и не стирается, а
 * расхождения возвращаются списком для руководителя закупок.
 *
 * Чем это строже общего обогащения: оно дописывает новые контакты в непустой список. Здесь
 * список контактов - такое же поле: есть хотя бы один контакт - CRM его не трогает, а разница
 * идёт в расхождения.
 */

/** Заметка и ключ источника: по ключу повтор узнаёт свою заметку. */
const SOURCE_KEY_PREFIX = 'crm:';
/** Подпись источника для заметки: без названия компании и её id (ИП называют по ФИО). */
const SOURCE_LABEL = 'компания поставщика';
/** Автор записей в карточках и аудите. */
export const SUPPLIER_CRM_SYNC_AUTHOR = 'supplier-crm-sync';
/** Сколько раз сопоставлять заново, если карточка появилась или пропала посреди разбора. */
const MAX_ATTEMPTS = 2;
/** Поля с одним значением, которые CRM умеет заполнять (название есть у карточки всегда). */
const FILLABLE_SCALARS = ['inn', 'kpp', 'ogrn', 'legalAddress', 'website'] as const;
/**
 * Поля анкеты CRM (patch-137, решение владельца 08.12): пишутся только в пустое поле карточки.
 * Тип существующей карточки отсюда не пишется (его ставит разовая разметка patch-136 и
 * сотрудник), вид - только пустой. НДС, оборот, «что поставляет» и условия - ниже, отдельно.
 */
const PROFILE_KEYS = [
  'directorName',
  'productionCity',
  'address',
  'strengths',
  'weaknesses',
  'supplierKinds',
  'technologies',
  'personalizationTypes',
  'paymentNotes',
  'documentFlow',
  'contractNotes',
  'freeDelivery',
  'agencyDiscountPercent',
  'minOrderAmount',
  'foundedYear',
  'customers',
  'competitiveAdvantages',
  'samplesAvailable',
  'samplesTerms',
  'claimsHandling',
  'packaging',
  'hasOwnDesigners',
  'designServices',
  'marketingSupport',
  'trainingFormats',
  'additionalServices',
  'hasQualityControl',
  'okved',
  'employeeCount',
  'analytics',
] as const satisfies ReadonlyArray<keyof SupplierCardFields & keyof SupplierCard>;
/** Списки «что поставляет», которые заполняет анкета. */
const SUPPLY_LISTS = ['categories', 'regions'] as const;
const TERM_KEYS = ['payment', 'delivery', 'minBatch', 'leadTime', 'discounts'] as const;
/**
 * Расхождения ищутся только по реквизитам, сайту, названию и контактам (как до patch-137): поля
 * анкеты - свободный текст, их расхождение с ручным значением было бы почти у каждой карточки и
 * завалило бы отчёт руководителю закупок, а заменить ручное значение всё равно нельзя.
 */
const DIFFERENCE_FIELDS: ReadonlySet<string> = new Set<string>(FILLABLE_SCALARS);
/** Имя поля контактов в итогах. */
export const CONTACTS_FIELD = 'contacts';
/** Имена в итогах: тип записан в пустое поле и тип записан вместо «прочего» (patch-137). */
export const STATUSES_FIELD = 'statuses';
export const STATUSES_FROM_OTHER_FIELD = 'statusesFromOther';
/**
 * Набор типов, который заменяется типом из CRM (решение владельца 08.12, вечер): «прочий» на бою
 * поставила разовая разметка patch-136 карточкам, для которых тогда не нашлось компании Bitrix24.
 * Пофилдового источника или журнала типа в базе нет (`updatedBy` один на карточку и меняется
 * при любой правке), поэтому признак - сам набор: ровно «прочий».
 */
const REPLACEABLE_STATUSES: readonly SupplierStatus[] = ['other'];
const NAME_FIELD = 'name';

/** Что уточнить у карточки, которую завёл проход CRM: тип поставщика и (или) его вид. */
export type SupplierCrmClarify = 'type' | 'kind';

/** Расхождение CRM с заполненным полем карточки: в карточку не записано. */
export interface SupplierCrmDifference {
  field: string;
  /** Значение карточки; у контактов не указывается (персональные данные). */
  current?: string;
  /** Значение CRM; у контактов не указывается. */
  proposed?: string;
  /** Отпечаток значений: изменились значения - это новое расхождение. */
  fingerprint: string;
}

/** Итог разбора компании. */
export interface CompanyApplied {
  /**
   * Как у общего обогащения, плюс `over_limit`: пустые поля есть, но запись обрезала бы
   * списки карточки (контакты, виды продукции, адреса или предложения больше предела),
   * поэтому не пишем ничего.
   */
  kind: EnrichmentOutcome['kind'] | 'over_limit';
  supplierId: string | null;
  candidateIds: string[];
  /** Заполненные поля (при `over_limit` - те, что заполнить не удалось). */
  fields: string[];
  differences: SupplierCrmDifference[];
  reason?: EnrichmentOutcome['reason'];
  /** Что уточнить у прочитанной карточки (`crmCardClarify`); карточку не читали - поля нет. */
  clarify?: SupplierCrmClarify[] | undefined;
  /** Карточка найдена не сопоставлением, а по юрлицу или файлу слитых (patch-137). */
  via?: CrmTargetVia | undefined;
  /** Почему компания в «спорных» (patch-137); не спорная - поля нет. */
  dispute?: CrmDisputeReason | undefined;
}

/** Что нужно для разбора компании. */
export interface CompanyApplyDeps {
  suppliers: EnrichmentSuppliers;
  clock: Pick<Clock, 'now'>;
  domains: DomainIndex;
  /**
   * Поиск карточки, когда сопоставление её не нашло: юрлица карточек и файл слитых (patch-137).
   * Не задан - сразу заводится новая карточка, как до patch-137.
   */
  lookup?: CrmTargetLookup | undefined;
}

/**
 * Компанию CRM, которой не нашлось карточки, заводить сразу (правило 5е от 01.12; подтверждено
 * владельцем 08.12 для patch-137, вариант «а»: карточка сразу с типом, видом и всеми полями).
 */
export const SUPPLIER_CRM_CREATE_NEW = true;
/** Имя в итогах: юрлицо компании дописано в карточку (patch-137). */
export const LEGAL_ENTITIES_FIELD = 'legalEntities';
/**
 * Имена в итогах (patch-139): контакты CRM дописаны в непустой список карточки; часть контактов
 * не дописана, потому что список дошёл до предела карточки.
 */
export const CONTACTS_APPENDED_FIELD = 'contactsAppended';
export const CONTACTS_OVER_LIMIT_FIELD = 'contactsOverLimit';
const WEBSITE_FIELD = 'website';

/** Контакт на входе записи (как в полях карточки). */
type IncomingContact = NonNullable<SupplierCardFields['contacts']>[number];

/** Непустые значения поля контактов в сравнимом виде. */
function contactKeys(
  contacts: ReadonlyArray<{
    fullName?: string | undefined;
    email?: string | undefined;
    phone?: string | undefined;
  }>,
): Set<string> {
  const keys = new Set<string>();
  for (const { fullName, email, phone } of contacts) {
    const values: Array<[string, string]> = [
      ['email', email === undefined ? '' : normalizeEmail(email)],
      ['phone', phone === undefined ? '' : normalizePhone(phone)],
      ['name', (fullName ?? '').trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ')],
    ];
    for (const [kind, value] of values) if (value !== '') keys.add(`${kind}:${value}`);
  }
  return keys;
}

/** Расхождения компании с карточкой: простые поля, название и контакты. */
export function crmDifferences(
  card: SupplierCard,
  fields: SupplierCardFields,
): SupplierCrmDifference[] {
  const differences: SupplierCrmDifference[] = [];
  const { name } = fields;
  // Кавычки, регистр и «ООО» названия не различают: иначе расходилась бы почти каждая карточка.
  if (name !== undefined && normalizeSupplierName(name) !== normalizeSupplierName(card.name)) {
    differences.push({
      field: NAME_FIELD,
      current: card.name,
      proposed: name,
      fingerprint: stableHash([card.name, name]),
    });
  }
  for (const { field, current, proposed } of findEnrichmentConflicts(card, fields)) {
    if (!DIFFERENCE_FIELDS.has(field)) continue;
    // Тот же сайт с другой схемой, `www.`, путём или портом - не расхождение (patch-139).
    if (field === WEBSITE_FIELD && siteHost(current) === siteHost(proposed)) continue;
    differences.push({ field, current, proposed, fingerprint: stableHash([current, proposed]) });
  }
  // Контакты больше не расхождение (patch-139): новые люди из CRM дописываются в карточку
  // (`contactsToAppend`), а совпавшие по почте, телефону или ФИО уже в ней есть.
  return differences;
}

/**
 * Узел сайта для сравнения (patch-139, решение владельца 08.12): без схемы, `www.`, порта,
 * пути, хвостового `/` и регистра. Не разбирается как адрес - текст без регистра.
 */
export function siteHost(link: string): string {
  const text = link.trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(text) ? text : `https://${text}`);
    return url.hostname.toLowerCase().replace(/^www\./u, '').replace(/\.$/u, '');
  } catch {
    return text.toLowerCase();
  }
}

/**
 * Контакты CRM, которых в карточке нет (patch-139, решение владельца 08.12): ни один ключ
 * (почта, телефон, ФИО - `contactKeys`) не совпал с контактами карточки. Дописываются без
 * удаления и замены и не больше предела карточки (`MAX_CONTACTS`): лишние не пишутся, а
 * считаются в `skipped`. Повторный запуск ничего не дописывает - все ключи уже в карточке.
 */
export function contactsToAppend(
  card: Pick<SupplierCard, 'contacts'>,
  incoming: readonly IncomingContact[] | undefined,
): { append: IncomingContact[]; skipped: number } {
  // patch-172: контакт из интернета не мешает CRM: такой же из CRM ложится и подтверждает его.
  const known = contactKeys(checkedContacts(card.contacts));
  const fresh: IncomingContact[] = [];
  for (const contact of incoming ?? []) {
    const keys = [...contactKeys([contact])];
    if (keys.length === 0 || keys.some((key) => known.has(key))) continue;
    // Один человек дважды в CRM дописывается один раз.
    for (const key of keys) known.add(key);
    fresh.push(contact);
  }
  const room = Math.max(0, MAX_CONTACTS - card.contacts.length);
  return { append: fresh.slice(0, room), skipped: Math.max(0, fresh.length - room) };
}

/** Поле карточки пусто: значения нет, пустая строка или пустой список. */
function isBlank(value: unknown): boolean {
  return value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
}

/** Поля анкеты, у которых в карточке пусто (кроме НДС и оборота: они парные). */
function emptyProfileFields(card: SupplierCard, fields: SupplierCardFields): SupplierCardFields {
  const fill: SupplierCardFields = {};
  for (const key of PROFILE_KEYS) {
    const value: unknown = fields[key];
    if (value !== undefined && isBlank(Reflect.get(card, key))) Reflect.set(fill, key, value);
  }
  for (const key of SUPPLY_LISTS) {
    const value = fields[key];
    if (value !== undefined && value.length > 0 && card.supplies[key].length === 0) {
      fill[key] = value;
    }
  }
  const terms: SupplierTerms = {};
  for (const key of TERM_KEYS) {
    const value = fields.terms?.[key];
    if (value !== undefined && isBlank(card.terms[key])) terms[key] = value;
  }
  if (Object.keys(terms).length > 0) fill.terms = terms;
  return fill;
}

/** НДС: режим - в пустой; ставка - в пустую и только у плательщика (с НДС). */
function emptyVat(card: SupplierCard, fields: SupplierCardFields, fill: SupplierCardFields): void {
  if (fields.vatMode !== undefined && card.vatMode === undefined) fill.vatMode = fields.vatMode;
  const mode = card.vatMode ?? fill.vatMode;
  const rate = fields.vatRatePercent;
  if (rate !== undefined && card.vatRatePercent === undefined && mode === 'with_vat') {
    fill.vatRatePercent = rate;
  }
}

/** Оборот одной суммой и по годам - одно поле по смыслу: пишется, только если пусты оба. */
function emptyTurnover(
  card: SupplierCard,
  fields: SupplierCardFields,
  fill: SupplierCardFields,
): void {
  if (card.turnoverRub !== undefined || !isBlank(card.turnoverByYear)) return;
  if (fields.turnoverRub !== undefined) fill.turnoverRub = fields.turnoverRub;
  if (fields.turnoverByYear !== undefined) fill.turnoverByYear = fields.turnoverByYear;
}

/**
 * Поля компании, которых в карточке нет: только их разрешено записать. Название не пишется
 * никогда, поля анкеты - только в пустые поля. Контакты: в пустой список - все, в непустой -
 * только новые люди (`contactsToAppend`, patch-139).
 */
export function emptyFieldsOnly(
  card: SupplierCard,
  fields: SupplierCardFields,
): SupplierCardFields {
  const fill: SupplierCardFields = emptyProfileFields(card, fields);
  for (const key of FILLABLE_SCALARS) {
    const value = fields[key];
    if (value !== undefined && card[key] === undefined) fill[key] = value;
  }
  emptyVat(card, fields, fill);
  emptyTurnover(card, fields, fill);
  if (card.contacts.length === 0 && fields.contacts !== undefined) {
    fill.contacts = fields.contacts;
  } else {
    const { append } = contactsToAppend(card, fields.contacts);
    if (append.length > 0) fill.contacts = append;
  }
  return fill;
}

/**
 * Запись обрезала бы списки карточки: в базе встречаются карточки с числом контактов больше
 * предела (до его появления), а общее обогащение оставляет первые `MAX_CONTACTS`. Потерять
 * чужие контакты ради ИНН из CRM нельзя.
 */
function isOverLimit(card: SupplierCard): boolean {
  return (
    card.contacts.length > MAX_CONTACTS ||
    card.supplies.categories.length > MAX_SUPPLY_ITEMS ||
    (card.locations?.length ?? 0) > MAX_SUPPLIER_LOCATIONS ||
    (card.offerings?.length ?? 0) > MAX_SUPPLIER_OFFERINGS
  );
}

/**
 * Что уточнить у карточки, которую завёл проход CRM (решение владельца 02.12): тип и вид код не
 * угадывает, а спросить ночью некого, поэтому они идут пунктом в отчёт руководителю закупок,
 * пока их не зададут. Считается по карточке в каждом проходе, а не только в ночь создания:
 * иначе пункт, который не уместился в отчёт или не был доставлен, пропал бы навсегда. Карточки,
 * заведённые не проходом, сюда не попадают: их тип и вид спрашивают там, где с карточкой работает
 * сотрудник. Тип и вид проверяются так же, как в `cardFollowUps`.
 */
export function crmCardClarify(
  card: Pick<SupplierCard, 'createdBy' | 'status' | 'statuses' | 'supplierKinds'>,
): SupplierCrmClarify[] {
  if (card.createdBy !== SUPPLIER_CRM_SYNC_AUTHOR) return [];
  const clarify: SupplierCrmClarify[] = [];
  if (supplierTypeUnknown(card)) clarify.push('type');
  if (card.supplierKinds === undefined) clarify.push('kind');
  return clarify;
}

/** Как записать тип из CRM: `fill` - в пустой, `from_other` - вместо «прочего», null - никак. */
export type CrmTypeChange = 'fill' | 'from_other';

function sameStatuses(left: readonly SupplierStatus[], right: readonly SupplierStatus[]): boolean {
  return left.length === right.length && left.every((status) => right.includes(status));
}

/**
 * Записывать ли тип из CRM в карточку (решение владельца 08.12, вечер): тип не назван - пишется;
 * ровно «прочий» - заменяется типом CRM; любой другой тип или набор (действующий, потенциальный,
 * не действующий) - ручной или по полю Bitrix24, не трогается.
 */
export function crmTypeChange(
  card: Pick<SupplierCard, 'status' | 'statuses'>,
  statuses: readonly SupplierStatus[] | undefined,
): CrmTypeChange | null {
  if (statuses === undefined || statuses.length === 0) return null;
  if (supplierTypeUnknown(card)) return 'fill';
  const current = cardStatuses(card);
  if (!sameStatuses(current, REPLACEABLE_STATUSES) || sameStatuses(current, statuses)) return null;
  return 'from_other';
}

/**
 * Название из CRM для связанной карточки с действующей пометкой: применяется без вопроса
 * (пакет 86). Нет пометки, нет названия или оно то же - `null`.
 */
function crmRename(card: SupplierCard, name: string | undefined): string | null {
  if (name === undefined || !hasUnclearName(card)) return null;
  return normalizeSupplierName(name) === normalizeSupplierName(card.name) ? null : name;
}

/**
 * Записать тип из CRM и юрлицо компании отдельной записью: общее обогащение тип не переносит
 * (его называет только сотрудник или файл), а список юрлиц дополняет лишь пустым. Карточка
 * перечитывается перед записью, при конфликте версий - ещё раз: тип, который за это время назвал
 * сотрудник, не затирается. Возвращает имена записанного для итогов.
 */
async function writeCrmDirect(
  deps: CompanyApplyDeps,
  supplierId: string,
  statuses: readonly SupplierStatus[] | undefined,
  entityOf?: CrmTargetQuery,
  rename?: string | undefined,
): Promise<{ fields: string[]; card: SupplierCard | null }> {
  for (let attempt = 1; ; attempt += 1) {
    const card = await deps.suppliers.getCard(supplierId);
    if (card === null) return { fields: [], card: null };
    const change = crmTypeChange(card, statuses);
    const entity = entityOf === undefined ? null : legalEntityToAdd(card, entityOf);
    const name = crmRename(card, rename);
    const update: SupplierCardFields = {
      ...(name === null ? {} : { name }),
      ...(change === null || statuses === undefined ? {} : { statuses: [...statuses] }),
      ...(entity === null ? {} : { legalEntities: [...(card.legalEntities ?? []), entity] }),
    };
    const fields = [
      ...(update.statuses === undefined
        ? []
        : [change === 'fill' ? STATUSES_FIELD : STATUSES_FROM_OTHER_FIELD]),
      ...(update.legalEntities === undefined ? [] : [LEGAL_ENTITIES_FIELD]),
      ...(update.name === undefined ? [] : [NAME_FIELD]),
    ];
    if (fields.length === 0) return { fields, card };
    const next = applyFieldsToCard(card, update, {
      userId: SUPPLIER_CRM_SYNC_AUTHOR,
      nowIso: deps.clock.now().toISOString(),
      source: card.source ?? 'chat',
    });
    const expected = card.updatedAt === undefined ? {} : { expectedUpdatedAt: card.updatedAt };
    try {
      return { fields, card: await deps.suppliers.saveCard(next, expected) };
    } catch (error) {
      const conflict = error instanceof DomainError && error.code === 'conflict';
      if (!conflict || attempt >= MAX_ATTEMPTS) throw error;
    }
  }
}

function outcomeOf(outcome: EnrichmentOutcome): CompanyApplied {
  return {
    kind: outcome.kind,
    supplierId: outcome.supplierId,
    candidateIds: outcome.candidateIds,
    fields: outcome.addedFields,
    differences: [],
    reason: outcome.reason,
  };
}

/**
 * Разобрать компанию: найти карточку и заполнить в ней пустые поля либо завести новую.
 * `linked` - карточка, с которой компания уже связана. Не нашлось сопоставлением - поиск по
 * юрлицам и файлу слитых (`deps.lookup`), затем новая карточка (`SUPPLIER_CRM_CREATE_NEW`).
 * @throws DomainError `invalid_input` - хранилище отклонило карточку; прочие ошибки записи.
 */
export async function applyCrmCompany(
  deps: CompanyApplyDeps,
  companyId: string,
  fields: EnrichmentFields,
  linked: string | null,
): Promise<CompanyApplied> {
  const source: EnrichmentSource = {
    key: `${SOURCE_KEY_PREFIX}${companyId}`,
    label: SOURCE_LABEL,
    ...(linked === null ? {} : { supplierId: linked }),
  };
  const common = { origin: 'crm', author: SUPPLIER_CRM_SYNC_AUTHOR } as const;
  const run = (
    using: EnrichmentFields,
    options: Pick<EnrichmentOptions, 'createIfMissing' | 'dryRun' | 'existingCards'> &
      Pick<EnrichmentOptions, 'writableFilter'>,
    supplierId?: string,
  ): Promise<EnrichmentOutcome> =>
    enrichOrCreateSupplier(
      deps,
      supplierId === undefined ? source : { ...source, supplierId },
      using,
      { ...common, ...options },
    );
  const prepared = prepareFields(fields, {
    userId: SUPPLIER_CRM_SYNC_AUTHOR,
    nowIso: deps.clock.now().toISOString(),
  }).fields;
  const query: CrmTargetQuery = { inn: prepared.inn, name: prepared.name ?? '' };
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= MAX_ATTEMPTS;
    // Связанная карточка, у которой ИНН компании - одно из юрлиц (привязана по юрлицу или файлу
    // слитых): реквизиты компании не её, иначе сопоставление сочло бы связь ошибочной.
    const linkedCard = linked === null ? null : await deps.suppliers.getCard(linked);
    const asEntity = linkedCard !== null && holdsOtherEntity(linkedCard, prepared.inn);
    const matchFields = asEntity ? fieldsForEntity(fields, linkedCard) : fields;
    // Сначала только сопоставление: что писать, решает содержимое найденной карточки.
    const found = await run(matchFields, { createIfMissing: false, dryRun: true });
    let targetId = found.supplierId;
    let via: CrmTargetVia | undefined;
    if (targetId === null) {
      const missed = found.kind === 'not_found' && found.reason === undefined;
      const target = missed && deps.lookup !== undefined ? await deps.lookup(query) : null;
      if (target?.kind === 'disputed') {
        return {
          kind: 'ambiguous',
          supplierId: null,
          candidateIds: target.candidateIds,
          fields: [],
          differences: [],
          dispute: target.reason,
        };
      }
      if (target?.kind === 'card') {
        targetId = target.supplierId;
        via = target.via;
      }
    }
    if (targetId === null) {
      const canCreate =
        SUPPLIER_CRM_CREATE_NEW &&
        found.kind === 'not_found' &&
        found.reason === undefined &&
        prepared.name !== undefined;
      if (!canCreate) return outcomeOf(found);
      // `review`: карточку, появившуюся после сопоставления, создание не дополняет.
      const created = await run(fields, { createIfMissing: true, existingCards: 'review' });
      if (created.reason === 'untrusted_source' && !last) continue;
      const result = outcomeOf(created);
      if (created.kind !== 'created' || created.supplierId === null) return result;
      // Тип новой карточки - из CRM (решение владельца 08.12): создание его не переносит.
      const typed = await writeCrmDirect(deps, created.supplierId, prepared.statuses);
      const card = typed.card ?? created.card;
      // Название, ИНН и сайт пишет само создание, поэтому в `addedFields` их нет.
      return {
        ...result,
        fields: [...Object.keys(prepared).filter((key) => key !== STATUSES_FIELD), ...typed.fields],
        ...(card === undefined ? {} : { clarify: crmCardClarify(card) }),
      };
    }
    const card = await deps.suppliers.getCard(targetId);
    if (card === null) {
      if (last) return { ...outcomeOf(found), kind: 'not_found', supplierId: null, fields: [] };
      continue;
    }
    const applied = await fillCard(deps, card, {
      run,
      fields: via !== undefined || asEntity ? fieldsForEntity(fields, card) : fields,
      prepared: via !== undefined || asEntity ? fieldsForEntity(prepared, card) : prepared,
      statuses: prepared.statuses,
      entityOf: via === undefined ? undefined : query,
      // Название меняется только у уже связанной с этой компанией карточки.
      rename: linked === card.id ? prepared.name : undefined,
    });
    return via === undefined ? applied : { ...applied, via };
  }
}

/** Как писать в найденную карточку: поля (сырые и подготовленные), тип и юрлицо. */
interface FillPlan {
  run: (
    using: EnrichmentFields,
    options: Pick<EnrichmentOptions, 'createIfMissing' | 'writableFilter'>,
    supplierId?: string,
  ) => Promise<EnrichmentOutcome>;
  fields: EnrichmentFields;
  prepared: SupplierCardFields;
  statuses: readonly SupplierStatus[] | undefined;
  /** Юрлицо компании дописать в карточку (привязка по юрлицу или файлу слитых). */
  entityOf: CrmTargetQuery | undefined;
  /** Название из CRM для связанной карточки (применяется, только если она помечена). */
  rename: string | undefined;
}

/** Заполнить пустые поля найденной карточки, затем тип и юрлицо (отдельной записью). */
async function fillCard(
  deps: CompanyApplyDeps,
  card: SupplierCard,
  plan: FillPlan,
): Promise<CompanyApplied> {
  const { prepared } = plan;
  const overLimit = isOverLimit(card);
  const renamed = !overLimit && crmRename(card, plan.rename) !== null;
  const differences = crmDifferences(card, prepared).filter(
    (difference) => !renamed || difference.field !== NAME_FIELD,
  );
  const fill = emptyFieldsOnly(card, prepared);
  const fillKeys = Object.keys(fill);
  const clarify = crmCardClarify(card);
  const base = { supplierId: card.id, candidateIds: [], differences, clarify };
  const direct =
    !overLimit &&
    (renamed ||
      crmTypeChange(card, plan.statuses) !== null ||
      (plan.entityOf !== undefined && legalEntityToAdd(card, plan.entityOf) !== null));
  // Новые люди из CRM, которым не хватило места в карточке, считаются (patch-139).
  const overflow =
    card.contacts.length > 0 && contactsToAppend(card, prepared.contacts).skipped > 0
      ? [CONTACTS_OVER_LIMIT_FIELD]
      : [];
  if (fillKeys.length === 0 && !direct) return { ...base, kind: 'unchanged', fields: overflow };
  if (overLimit) return { ...base, kind: 'over_limit', fields: fillKeys };
  let outcome: CompanyApplied = { ...base, kind: 'unchanged', fields: [] };
  let after = card;
  // Дописаны ли контакты в непустой список - по карточке, которую видит запись.
  let appendsContacts = card.contacts.length > 0;
  if (fillKeys.length > 0) {
    // Карточка названа явно: поля отобраны для неё, в другую они попасть не должны. Пустое
    // отбирается заново по карточке, которую запись читает перед сохранением: между чтением
    // выше и записью карточку могли дополнить (сотрудник добавил контакт), и прежний отбор
    // записал бы все контакты CRM, в том числе человека, которого сотрудник уже добавил.
    const written = await plan.run(
      plan.fields,
      {
        createIfMissing: false,
        writableFilter: (safe, current) => {
          appendsContacts = current.contacts.length > 0;
          return isOverLimit(current) ? {} : emptyFieldsOnly(current, safe);
        },
      },
      card.id,
    );
    outcome = outcomeOf(written);
    after = written.card ?? card;
    // В непустой список контакты дописываются: в итогах это отдельное число (patch-139).
    if (appendsContacts) {
      outcome.fields = outcome.fields.map((field) =>
        field === CONTACTS_FIELD ? CONTACTS_APPENDED_FIELD : field,
      );
    }
  }
  outcome.fields = [...outcome.fields, ...overflow];
  if (outcome.kind === 'enriched' || outcome.kind === 'unchanged') {
    // Тип и юрлицо - отдельной записью и по свежей карточке (решения владельца 08.12).
    const extra = await writeCrmDirect(
      deps,
      card.id,
      plan.statuses,
      plan.entityOf,
      plan.rename,
    );
    after = extra.card ?? after;
    if (extra.fields.length > 0) {
      outcome = {
        ...outcome,
        kind: 'enriched',
        supplierId: card.id,
        fields: [...outcome.fields, ...extra.fields],
      };
    }
  }
  // Расхождения - с той карточкой, что в базе после записи: заполненное за это время другим
  // значением тоже идёт руководителю, а не теряется. Тип и вид - оттуда же.
  return {
    ...outcome,
    differences: crmDifferences(after, prepared),
    clarify: crmCardClarify(after),
  };
}
