import { normalizeInn, type SupplierCard } from '../../kit/domain/supplier-card';
import { MAX_LEGAL_ENTITIES, type SupplierLegalEntity } from '../../kit/domain/supplier-card-full';
import { normalizeSupplierName } from '../../kit/domain/shortlist';
import type { EnrichmentFields, EnrichmentSuppliers } from './card-enrichment';

/**
 * Куда привязать компанию CRM, которую не нашло сопоставление по карточкам (patch-137, решение
 * владельца 08.12): юрлица карточек (`supplier_legal_entities`: ИНН, затем точное название), затем
 * файл соответствия карточек, слитых при чистке 26.11 (`--merged-map`). Не нашлось и там -
 * карточка заводится (`SUPPLIER_CRM_CREATE_NEW`). Неоднозначно или оставшейся карточки нет -
 * «спорные», без записи.
 */

/**
 * Пометка строки файла соответствия: `ambiguous` - оставшуюся карточку не определить однозначно,
 * `no-remaining` - оставшейся карточки нет.
 */
export type CrmMergedMark = 'ambiguous' | 'no-remaining';

/** Строка файла соответствия: удалённая при чистке карточка и оставшаяся. */
export interface CrmMergedEntry {
  deletedId: string;
  /** ИНН удалённой карточки (их может быть несколько); пусто - ИНН не было. */
  inns: readonly string[];
  name: string;
  /** Оставшаяся карточка; при пометке - null. */
  remainingId: string | null;
  mark?: CrmMergedMark | undefined;
}

/** Как найдена карточка: по юрлицу карточки или по файлу слитых. */
export type CrmTargetVia = 'legal_entity' | 'merged';

/** Почему компания в «спорных»: подходят несколько карточек или оставшейся нет. */
export type CrmDisputeReason = 'legal_entity_ambiguous' | 'merged_ambiguous' | 'merged_no_card';

/** Итог поиска: карточка или спор. */
export type CrmTarget =
  | { kind: 'card'; supplierId: string; via: CrmTargetVia }
  | { kind: 'disputed'; reason: CrmDisputeReason; candidateIds: string[] };

/** Что известно о компании для поиска: ИНН (проверенный) и название. */
export interface CrmTargetQuery {
  inn?: string | undefined;
  name: string;
}

/** Поиск карточки для компании, которую не нашло сопоставление; ничего - null. */
export type CrmTargetLookup = (query: CrmTargetQuery) => Promise<CrmTarget | null>;

/** Сколько поставщиков читается за раз при построении индекса юрлиц. */
const INDEX_PAGE = 500;
/** Реквизиты юрлица: у другого юрлица той же карточки они свои, в карточку не пишутся. */
const ENTITY_REQUISITES = ['inn', 'kpp', 'ogrn', 'legalAddress', 'directorName'] as const;

function innKey(inn: string | undefined): string {
  return inn === undefined ? '' : normalizeInn(inn);
}

function push(map: Map<string, Set<string>>, key: string, id: string): void {
  if (key === '') return;
  const ids = map.get(key) ?? new Set<string>();
  ids.add(id);
  map.set(key, ids);
}

/**
 * Индекс юрлиц карточек: ИНН и название -> карточки. Строится один раз за проход и только при
 * первом промахе сопоставления: в обычную ночь все компании уже связаны с карточками, и базу
 * целиком не читают.
 */
export class LegalEntityIndex {
  private byInn: Map<string, Set<string>> | null = null;
  private readonly byName = new Map<string, Set<string>>();

  constructor(private readonly suppliers: Pick<EnrichmentSuppliers, 'listPage' | 'getCard'>) {}

  /** Карточки с юрлицом этого ИНН, а без них - с юрлицом этого названия. */
  async find(query: CrmTargetQuery): Promise<string[]> {
    const byInn = await this.built();
    const inn = innKey(query.inn);
    const innIds = inn === '' ? [] : [...(byInn.get(inn) ?? [])];
    if (innIds.length > 0) return innIds.sort();
    const name = normalizeSupplierName(query.name);
    return name === '' ? [] : [...(this.byName.get(name) ?? [])].sort();
  }

  /** Карточка, юрлица которой изменил проход: индекс построен - дополняется. */
  add(card: Pick<SupplierCard, 'id' | 'legalEntities'>): void {
    if (this.byInn !== null) this.put(this.byInn, card);
  }

  private put(
    byInn: Map<string, Set<string>>,
    card: Pick<SupplierCard, 'id' | 'legalEntities'>,
  ): void {
    for (const entity of card.legalEntities ?? []) {
      push(byInn, innKey(entity.inn), card.id);
      push(this.byName, normalizeSupplierName(entity.name), card.id);
    }
  }

  private async built(): Promise<Map<string, Set<string>>> {
    if (this.byInn !== null) return this.byInn;
    const byInn = new Map<string, Set<string>>();
    let after: string | null = null;
    for (;;) {
      const page = await this.suppliers.listPage(after, INDEX_PAGE);
      for (const item of page) {
        const card = await this.suppliers.getCard(item.id);
        if (card !== null) this.put(byInn, card);
      }
      const last = page.at(-1)?.id;
      if (page.length < INDEX_PAGE || last === undefined) break;
      after = last;
    }
    this.byInn = byInn;
    return byInn;
  }
}

/**
 * Строки файла слитых для компании: по ИНН (любой из ИНН строки), а без совпадений по ИНН - по
 * точному названию (то же сравнение, что у сопоставления 5е).
 */
export function mergedEntriesOf(
  entries: readonly CrmMergedEntry[],
  query: CrmTargetQuery,
): CrmMergedEntry[] {
  const inn = innKey(query.inn);
  const byInn =
    inn === '' ? [] : entries.filter((entry) => entry.inns.some((item) => innKey(item) === inn));
  if (byInn.length > 0) return byInn;
  const name = normalizeSupplierName(query.name);
  return name === '' ? [] : entries.filter((entry) => normalizeSupplierName(entry.name) === name);
}

/** Поиск по юрлицам карточек, затем (если задан) по файлу слитых. */
export function crmTargetLookup(deps: {
  suppliers: Pick<EnrichmentSuppliers, 'getCard'>;
  index: LegalEntityIndex;
  merged?: readonly CrmMergedEntry[] | undefined;
}): CrmTargetLookup {
  return async (query) => {
    const legal = await deps.index.find(query);
    const [only] = legal;
    if (legal.length === 1 && only !== undefined) {
      return { kind: 'card', supplierId: only, via: 'legal_entity' };
    }
    if (legal.length > 1) {
      return { kind: 'disputed', reason: 'legal_entity_ambiguous', candidateIds: legal };
    }
    const hits = mergedEntriesOf(deps.merged ?? [], query);
    if (hits.length === 0) return null;
    const ids = [...new Set(hits.map((entry) => entry.remainingId))];
    const known = ids.filter((id): id is string => id !== null).sort();
    const [remaining] = known;
    if (hits.every((entry) => entry.mark === 'no-remaining')) {
      return { kind: 'disputed', reason: 'merged_no_card', candidateIds: [] };
    }
    if (ids.length !== 1 || remaining === undefined) {
      return { kind: 'disputed', reason: 'merged_ambiguous', candidateIds: known };
    }
    if ((await deps.suppliers.getCard(remaining)) === null) {
      return { kind: 'disputed', reason: 'merged_no_card', candidateIds: [] };
    }
    return { kind: 'card', supplierId: remaining, via: 'merged' };
  };
}

/** У карточки другой основной ИНН, а ИНН компании записан среди её юрлиц. */
export function holdsOtherEntity(
  card: Pick<SupplierCard, 'inn' | 'legalEntities'>,
  inn: string | undefined,
): boolean {
  const own = innKey(card.inn);
  const wanted = innKey(inn);
  if (own === '' || wanted === '' || own === wanted) return false;
  return (card.legalEntities ?? []).some((entity) => innKey(entity.inn) === wanted);
}

/**
 * Поля для карточки, к которой компания привязана как другое юрлицо: основной ИНН карточки
 * другой - реквизиты компании (ИНН, КПП, ОГРН, адрес, руководитель) не её и не пишутся, а сам ИНН
 * идёт в юрлица (`legalEntityToAdd`). ИНН совпал или его у карточки нет - поля как есть.
 */
export function fieldsForEntity(
  fields: EnrichmentFields,
  card: Pick<SupplierCard, 'inn'>,
): EnrichmentFields {
  const own = innKey(card.inn);
  const inn = innKey(fields.inn);
  if (own === '' || inn === '' || own === inn) return fields;
  const rest: EnrichmentFields = { ...fields };
  for (const key of ENTITY_REQUISITES) delete rest[key];
  return rest;
}

/**
 * Юрлицо компании, которого у карточки ещё нет (решение владельца 08.12 по слитым карточкам):
 * ИНН и название из CRM, чтобы дальше сверка находила карточку сама. Основное юрлицо карточки,
 * уже записанное юрлицо и переполненный список - null.
 */
export function legalEntityToAdd(
  card: Pick<SupplierCard, 'inn' | 'name' | 'legalEntities'>,
  query: CrmTargetQuery,
): SupplierLegalEntity | null {
  const name = query.name.trim();
  const inn = innKey(query.inn);
  if (name === '') return null;
  const sameName = (other: string): boolean =>
    normalizeSupplierName(other) === normalizeSupplierName(name);
  if (inn === '' ? sameName(card.name) : innKey(card.inn) === inn) return null;
  const entities = card.legalEntities ?? [];
  if (entities.length >= MAX_LEGAL_ENTITIES) return null;
  const known = entities.some((entity) =>
    inn === '' ? sameName(entity.name) : innKey(entity.inn) === inn,
  );
  return known ? null : { name, ...(inn === '' ? {} : { inn }) };
}
