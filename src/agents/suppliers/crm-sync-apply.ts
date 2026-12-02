import { stableHash } from '@business-ai/core';
import type { Clock } from '@business-ai/core';
import {
  MAX_CONTACTS,
  MAX_SUPPLY_ITEMS,
  normalizeEmail,
  normalizePhone,
  type SupplierCard,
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
import type { SupplierCardFields } from './card-fields';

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
/** Имя поля контактов в итогах. */
export const CONTACTS_FIELD = 'contacts';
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
}

/** Что нужно для разбора компании. */
export interface CompanyApplyDeps {
  suppliers: EnrichmentSuppliers;
  clock: Pick<Clock, 'now'>;
  domains: DomainIndex;
}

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
    differences.push({ field, current, proposed, fingerprint: stableHash([current, proposed]) });
  }
  if (card.contacts.length > 0) {
    const known = contactKeys(card.contacts);
    const absent = [...contactKeys(fields.contacts ?? [])].filter((key) => !known.has(key)).sort();
    // Значений контактов в расхождении нет: итог уходит в файл отчёта и сообщение сотруднику.
    if (absent.length > 0) {
      differences.push({ field: CONTACTS_FIELD, fingerprint: stableHash(absent) });
    }
  }
  return differences;
}

/** Поля компании, которых в карточке нет: только их разрешено записать. */
export function emptyFieldsOnly(
  card: SupplierCard,
  fields: SupplierCardFields,
): SupplierCardFields {
  const fill: SupplierCardFields = {};
  for (const key of FILLABLE_SCALARS) {
    const value = fields[key];
    if (value !== undefined && card[key] === undefined) fill[key] = value;
  }
  if (card.contacts.length === 0 && fields.contacts !== undefined) fill.contacts = fields.contacts;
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
 * `linked` - карточка, с которой компания уже связана.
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
    options: Pick<EnrichmentOptions, 'createIfMissing' | 'dryRun' | 'existingCards'> &
      Pick<EnrichmentOptions, 'writableFilter'>,
    supplierId?: string,
  ): Promise<EnrichmentOutcome> =>
    enrichOrCreateSupplier(
      deps,
      supplierId === undefined ? source : { ...source, supplierId },
      fields,
      { ...common, ...options },
    );
  const prepared = prepareFields(fields, {
    userId: SUPPLIER_CRM_SYNC_AUTHOR,
    nowIso: deps.clock.now().toISOString(),
  }).fields;
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= MAX_ATTEMPTS;
    // Сначала только сопоставление: что писать, решает содержимое найденной карточки.
    const found = await run({ createIfMissing: false, dryRun: true });
    if (found.supplierId === null) {
      const canCreate =
        found.kind === 'not_found' && found.reason === undefined && prepared.name !== undefined;
      if (!canCreate) return outcomeOf(found);
      // `review`: карточку, появившуюся после сопоставления, создание не дополняет.
      const created = await run({ createIfMissing: true, existingCards: 'review' });
      if (created.reason === 'untrusted_source' && !last) continue;
      const result = outcomeOf(created);
      if (created.kind !== 'created') return result;
      // Название, ИНН и сайт пишет само создание, поэтому в `addedFields` их нет.
      return {
        ...result,
        fields: Object.keys(prepared),
        ...(created.card === undefined ? {} : { clarify: crmCardClarify(created.card) }),
      };
    }
    const card = await deps.suppliers.getCard(found.supplierId);
    if (card === null) {
      if (last) return { ...outcomeOf(found), kind: 'not_found', supplierId: null, fields: [] };
      continue;
    }
    const differences = crmDifferences(card, prepared);
    const fill = emptyFieldsOnly(card, prepared);
    const fillKeys = Object.keys(fill);
    const clarify = crmCardClarify(card);
    const base = { supplierId: card.id, candidateIds: [], differences, clarify };
    if (fillKeys.length === 0) return { ...base, kind: 'unchanged', fields: [] };
    if (isOverLimit(card)) return { ...base, kind: 'over_limit', fields: fillKeys };
    // Карточка названа явно: поля отобраны для неё, в другую они попасть не должны. Пустое
    // отбирается заново по карточке, которую запись читает перед сохранением: между чтением
    // выше и записью карточку могли дополнить (сотрудник добавил контакт), и прежний отбор
    // дописал бы контакты CRM в уже непустой список.
    const written = await run(
      {
        createIfMissing: false,
        writableFilter: (safe, current) =>
          isOverLimit(current) ? {} : emptyFieldsOnly(current, safe),
      },
      card.id,
    );
    // Расхождения - с той карточкой, что в базе после записи: заполненное за это время другим
    // значением тоже идёт руководителю, а не теряется. Тип и вид - оттуда же.
    const after = written.card ?? card;
    return {
      ...outcomeOf(written),
      differences: crmDifferences(after, prepared),
      clarify: crmCardClarify(after),
    };
  }
}
