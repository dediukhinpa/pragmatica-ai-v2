import {
  cardFromParts,
  isWebFillContact,
  DEFAULT_SUPPLIER_STATUS,
  duplicateReasons,
  findDuplicateKeys,
  normalizeEmail,
  normalizeInn,
  parseSupplierNote,
  prepareCardForWrite,
  sortDuplicates,
  SUPPLIER_NOTES_READ_LIMIT,
  type DuplicateCandidate,
  type DuplicateMatch,
  type SupplierCard,
  type SupplierCardParts,
  type SupplierNote,
  hasUnclearName,
} from '../../domain/supplier-card';
import { DomainError } from '@business-ai/core';
import { normalizeSku, priceItemKey } from '../../domain/price-diff';
import { NewerPriceVersionError, PriceBaseChangedError } from '../../domain/errors.owned';
import {
  fileImportKeyPrefix,
  matchedNullRowKeys,
  planSourceReplacement,
} from '../../domain/price-file-stream';
import { latestPerLine } from '../../domain/latest-price';
import { pickFullParts } from '../../domain/supplier-card-full';
import { prepareSupplierForWrite } from '../../domain/requisites';
import { cardInCategoryGroup, categoryGroupOf } from '../../domain/category-groups';
import {
  pathMatchesTokens,
  pathTokensOf,
  spreadByFile,
  priceSourceRank,
  productMatchesTokens,
  wordStartMatches,
  productSearchTokens,
  rankedSearchTokens,
} from '../../domain/product-search';
import { type PriceItem, type PurchaseRequest, type Supplier } from '../../domain/models';
import type { IdempotencyKey } from '@business-ai/core';
import type {
  PriceRepository,
  PriceSourceInfo,
  PriceSourceStateUpdate,
  SourceFileHash,
  PurchaseRequestRepository,
  SaveCardOptions,
  SaveImportOptions,
  SemanticSupplierHit,
  SemanticSupplierOptions,
  SemanticSupplierSearch,
  SupplierCardQuery,
  SupplierProductSearchOptions,
  SupplierAddressMatch,
  SupplierRepository,
} from '../../ports/repositories.owned';
import {
  REGION_ONLY_MAX,
  SEMANTIC_LIST_MAX,
  SEMANTIC_MIN_COSINE,
  fuseRanked,
} from '../../domain/semantic-suppliers';
import { matchesPastName, withPastNameMatches } from '../../domain/supplier-card';

/** Запись поставщика в памяти: столбцы `suppliers` и части карточки рядом, как в БД. */
interface SupplierRecord {
  supplier: Supplier;
  parts: SupplierCardParts;
}
/** Источник текущего момента (ISO 8601); в тестах подменяется. */
type NowSource = () => string;
function emptyParts(now: string): SupplierCardParts {
  return {
    status: DEFAULT_SUPPLIER_STATUS,
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    createdAt: now,
    updatedAt: now,
  };
}
function cloneParts(parts: SupplierCardParts): SupplierCardParts {
  return {
    ...parts,
    contacts: parts.contacts.map((contact) => ({ ...contact })),
    supplies: {
      categories: [...parts.supplies.categories],
      brands: [...parts.supplies.brands],
      regions: [...parts.supplies.regions],
    },
    terms: { ...parts.terms },
    notes: parts.notes.map((note) => ({ ...note })),
    ...pickFullParts(parts),
  };
}
/** Подстрока без учёта регистра и «ё». */
function foldText(value: string): string {
  return value.toLowerCase().replaceAll('ё', 'е');
}
function listHas(values: readonly string[], needle: string, wordStart = false): boolean {
  return values.some((value) =>
    wordStart ? wordStartMatches(needle, value) : foldText(value).includes(needle),
  );
}
/** Параметры смыслового поиска памяти (см. `SupplierRepository.searchSuppliersSemantic`). */
export interface MemorySupplierOptions {
  /** Вектор текста (запрос и заметки карточек); нет - только слова и категории. */
  embedQuery?: ((text: string) => Promise<readonly number[]>) | undefined;
}
/** Длина основы слова для сравнения слов: «календарь» и «календари» - одна основа. */
const SEMANTIC_STEM_CHARS = 5;
/** Самое короткое слово, которое сравнивается (союзы и предлоги не считаются). */
const SEMANTIC_WORD_MIN = 3;
/** Основы слов текста. */
function semanticStems(text: string): Set<string> {
  return new Set(
    foldText(text)
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length >= SEMANTIC_WORD_MIN)
      .map((word) => word.slice(0, SEMANTIC_STEM_CHARS)),
  );
}
/** Косинус двух векторов. */
function cosineOf(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    dot += (a[index] ?? 0) * (b[index] ?? 0);
    na += (a[index] ?? 0) ** 2;
    nb += (b[index] ?? 0) ** 2;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}
/** Поставщики в памяти. */
export class MemorySupplierRepository implements SupplierRepository {
  private readonly items = new Map<string, SupplierRecord>();

  constructor(
    private readonly now: NowSource = () => new Date().toISOString(),
    private readonly semantic: MemorySupplierOptions = {},
  ) {}

  async searchSuppliersSemantic(
    query: string,
    limit: number,
    options: SemanticSupplierOptions = {},
  ): Promise<SemanticSupplierSearch> {
    const max = Math.min(Math.max(0, Math.trunc(limit)), SEMANTIC_LIST_MAX);
    let wanted: readonly number[] | null = null;
    if (this.semantic.embedQuery !== undefined) {
      try {
        wanted = await this.semantic.embedQuery(query);
      } catch {
        wanted = null;
      }
    }
    const words = semanticStems(query);
    const records = [...this.items.values()]
      .filter((record) => !hasUnclearName(record.supplier))
      .sort((a, b) => compareText(a.supplier.id, b.supplier.id));
    const byVector: Array<{ id: string; sim: number }> = [];
    const byWords: Array<{ id: string; hits: number }> = [];
    const byCategory: Array<{ id: string; hits: number }> = [];
    for (const { supplier, parts } of records) {
      if (wanted !== null && this.semantic.embedQuery !== undefined) {
        let best = 0;
        for (const note of parts.notes) {
          best = Math.max(best, cosineOf(wanted, await this.semantic.embedQuery(note.text)));
        }
        if (best >= SEMANTIC_MIN_COSINE) byVector.push({ id: supplier.id, sim: best });
      }
      const noteStems = semanticStems(parts.notes.map((note) => note.text).join(' '));
      const noteHits = [...words].filter((stem) => noteStems.has(stem)).length;
      if (noteHits > 0) byWords.push({ id: supplier.id, hits: noteHits });
      const categoryStems = semanticStems(parts.supplies.categories.join(' '));
      const categoryHits = [...words].filter((stem) => categoryStems.has(stem)).length;
      if (categoryHits > 0) byCategory.push({ id: supplier.id, hits: categoryHits });
    }
    const idsOf = (list: Array<{ id: string }>): string[] =>
      list.slice(0, max).map((entry) => entry.id);
    const vector = idsOf(byVector.sort((a, b) => b.sim - a.sim || compareText(a.id, b.id)));
    const fts = idsOf(byWords.sort((a, b) => b.hits - a.hits || compareText(a.id, b.id)));
    const category = idsOf(byCategory.sort((a, b) => b.hits - a.hits || compareText(a.id, b.id)));
    const fused = fuseRanked([vector, fts, category]);
    const hits = new Map<string, SemanticSupplierHit>();
    for (const [supplierId, score] of [...fused].slice(0, max)) {
      const via: SemanticSupplierHit['via'] = [
        ...(vector.includes(supplierId) ? (['vector'] as const) : []),
        ...(fts.includes(supplierId) ? (['fts'] as const) : []),
        ...(category.includes(supplierId) ? (['category'] as const) : []),
      ];
      hits.set(supplierId, { supplierId, score, via, region: false });
    }
    const terms = (options.regionTerms ?? []).map((term) => foldText(term.trim())).filter(Boolean);
    if (terms.length > 0) {
      const local = records.filter(({ parts }) =>
        [...parts.supplies.regions, parts.productionCity ?? ''].some((value) =>
          terms.some((term) => foldText(value).includes(term)),
        ),
      );
      const only = local.filter(({ supplier }) => !hits.has(supplier.id));
      const room = options.regionOnlyMax ?? REGION_ONLY_MAX;
      for (const { supplier } of local) {
        const known = hits.get(supplier.id);
        if (known !== undefined) hits.set(supplier.id, { ...known, region: true });
        else if (only.length <= room) {
          hits.set(supplier.id, { supplierId: supplier.id, score: 0, via: [], region: true });
        }
      }
    }
    return { hits: [...hits.values()], embedFailed: this.semantic.embedQuery !== undefined && wanted === null };
  }

  async upsert(input: Supplier): Promise<void> {
    // Те же правила записи реквизитов, что в Postgres-адаптере.
    const { unclearName: _ignored, ...prepared } = prepareSupplierForWrite(input);
    const existing = this.items.get(prepared.id);
    // Как в базе: upsert столбец пометки не пишет, прежнее значение остаётся.
    const mark = existing?.supplier.unclearName;
    if (existing === undefined) {
      this.items.set(prepared.id, { supplier: prepared, parts: emptyParts(this.now()) });
      return;
    }
    const parts = cloneParts(existing.parts);
    parts.updatedAt = this.now();
    let supplier = prepared;
    // patch-171: контакт из интернета без проверки не правится и адресом записи не становится.
    const primary = parts.contacts.find(
      (contact) => contact.isPrimary && !isWebFillContact(contact),
    );
    if (primary !== undefined) {
      // Есть сохранённые контакты: прежние email/contactName правят основной контакт.
      const email = prepared.email === undefined ? '' : normalizeEmail(prepared.email);
      const name = prepared.contactName?.trim() ?? '';
      if (email !== '') primary.email = email;
      if (name !== '') primary.fullName = name;
      supplier = {
        ...prepared,
        ...(primary.email === undefined ? {} : { email: primary.email }),
        ...(primary.fullName === undefined ? {} : { contactName: primary.fullName }),
      };
    }
    this.items.set(prepared.id, {
      supplier: { ...supplier, ...(mark === undefined ? {} : { unclearName: mark }) },
      parts,
    });
  }

  async get(id: string): Promise<Supplier | null> {
    const found = this.items.get(id);
    return found === undefined ? null : { ...found.supplier };
  }

  async search(query: string, limit: number): Promise<Supplier[]> {
    const needle = query.toLowerCase();
    return [...this.items.values()]
      .filter((record) => record.supplier.name.toLowerCase().includes(needle))
      .slice(0, limit)
      .map((record) => ({ ...record.supplier }));
  }

  async findByAddresses(addresses: readonly string[]): Promise<SupplierAddressMatch[]> {
    const wanted = new Set(addresses.map(normalizeEmail).filter((address) => address !== ''));
    const found: SupplierAddressMatch[] = [];
    for (const record of this.items.values()) {
      // Прежний email и адреса всех контактов; одна пара на (адрес, поставщик).
      const own = findDuplicateKeys({
        name: record.supplier.name,
        email: record.supplier.email,
        contacts: record.parts.contacts,
      }).emails;
      for (const address of own) {
        if (wanted.has(address)) found.push({ address, supplier: { ...record.supplier } });
      }
    }
    return found.sort(
      (a, b) =>
        compareText(a.supplier.name, b.supplier.name) ||
        compareText(a.supplier.id, b.supplier.id) ||
        compareText(a.address, b.address),
    );
  }

  async listPage(afterId: string | null, limit: number): Promise<Supplier[]> {
    return [...this.items.values()]
      .filter((record) => afterId === null || compareText(record.supplier.id, afterId) > 0)
      .sort((a, b) => compareText(a.supplier.id, b.supplier.id))
      .slice(0, Math.max(0, limit))
      .map((record) => ({ ...record.supplier }));
  }

  async getCard(id: string): Promise<SupplierCard | null> {
    const found = this.items.get(id);
    return found === undefined ? null : this.cardOf(found);
  }

  async getCards(ids: readonly string[]): Promise<SupplierCard[]> {
    const cards: SupplierCard[] = [];
    for (const id of new Set(ids)) {
      const found = this.items.get(id);
      if (found !== undefined) cards.push(this.cardOf(found));
    }
    return cards;
  }

  async saveCard(input: SupplierCard, options: SaveCardOptions = {}): Promise<SupplierCard> {
    const { card, supplier } = prepareCardForWrite(input);
    const existing = this.items.get(card.id);
    // Те же условия, что в Postgres-адаптере; запись синхронна, гонки между ними нет.
    if (options.createOnly === true && existing !== undefined) {
      throw new DomainError('conflict', 'Карточка с таким идентификатором уже существует.');
    }
    if (options.expectedUpdatedAt !== undefined && options.createOnly !== true) {
      if (existing === undefined) {
        throw new DomainError('not_found', 'Карточка для обновления не найдена.');
      }
      const stored = Date.parse(existing.parts.updatedAt ?? '');
      if (Number.isNaN(stored) || stored !== Date.parse(options.expectedUpdatedAt)) {
        throw new DomainError('conflict', 'Карточку изменили после чтения: обновите данные.');
      }
    }
    const now = this.now();
    const notes = [...(existing?.parts.notes ?? [])];
    for (const note of card.notes) {
      const same = (other: SupplierNote): boolean =>
        other.text === note.text &&
        other.authorId === note.authorId &&
        other.createdAt === note.createdAt;
      if (!notes.some(same)) notes.push({ ...note });
    }
    const parts: SupplierCardParts = {
      status: card.status,
      ...(card.statuses === undefined ? {} : { statuses: [...card.statuses] }),
      contacts: card.contacts.map((contact) => ({ ...contact })),
      supplies: card.supplies,
      terms: card.terms,
      notes,
      createdBy: existing?.parts.createdBy ?? card.createdBy,
      createdAt: existing?.parts.createdAt ?? card.createdAt ?? now,
      updatedBy: card.updatedBy ?? existing?.parts.updatedBy,
      updatedAt: card.updatedAt ?? now,
      source: card.source ?? existing?.parts.source,
      ...(card.website === undefined ? {} : { website: card.website }),
      productionCity: card.productionCity,
      address: card.address,
      strengths: card.strengths,
      weaknesses: card.weaknesses,
      defectRatePercent: card.defectRatePercent,
      ...pickFullParts(card),
      ...(card.webMarks === undefined
        ? {}
        : { webMarks: card.webMarks.map((mark) => ({ ...mark })) }),
      // Как в базе: запись карточки столбец связи не меняет, прежнее значение остаётся.
      ...((card.bitrixCompanyId ?? existing?.parts.bitrixCompanyId) === undefined
        ? {}
        : { bitrixCompanyId: card.bitrixCompanyId ?? existing?.parts.bitrixCompanyId }),
    };
    // Пометка: новая запись берёт её из карточки, обновление не трогает.
    const { unclearName: given, ...rest } = supplier;
    const mark = existing === undefined ? given : existing.supplier.unclearName;
    const stored =
      options.nameConfirmed === true || mark === undefined
        ? rest
        : { ...rest, unclearName: mark };
    const record = { supplier: stored, parts: cloneParts(parts) };
    this.items.set(card.id, record);
    return this.cardOf(record);
  }

  async unclearNameIds(ids: readonly string[]): Promise<string[]> {
    return [...new Set(ids)].filter((id) => {
      const found = this.items.get(id);
      return found !== undefined && hasUnclearName(found.supplier);
    });
  }

  async searchCards(query: SupplierCardQuery): Promise<SupplierCard[]> {
    const name = query.query === undefined ? '' : foldText(query.query.trim());
    const category = query.category === undefined ? '' : foldText(query.category.trim());
    const brand = query.brand === undefined ? '' : foldText(query.brand.trim());
    const inn = query.inn === undefined ? undefined : normalizeInn(query.inn);
    const email = query.email === undefined ? '' : normalizeEmail(query.email);
    // Товарная группа (только по флагу вызова): члены группы ищутся тем же списком шаблонов,
    // что и в SQL-адаптере, в категориях, видах персонализации и технологиях карточки.
    const group =
      query.categoryGroups === true && category !== '' ? categoryGroupOf(category) : undefined;
    const cards = [...this.items.values()]
      .filter((record) => {
        const { supplier, parts } = record;
        const byWord = query.wordStart === true;
        if (query.excludeUnclear === true && hasUnclearName(supplier)) return false;
        if (name !== '') {
          const nameFits = byWord
            ? wordStartMatches(name, supplier.name)
            : foldText(supplier.name).includes(name);
          if (!nameFits) return false;
        }
        // ИНН любого юрлица карточки («Все юридические лица»), не только основного (жалоба 13)
        const ownInns = [supplier.inn, ...(parts.legalEntities ?? []).map((entity) => entity.inn)];
        if (inn !== undefined && (inn === '' || !ownInns.some((own) => own === inn))) return false;
        if (email !== '') {
          const keys = findDuplicateKeys(this.cardOf(record));
          if (!keys.emails.includes(email) && normalizeEmail(supplier.email ?? '') !== email) {
            return false;
          }
        }
        if (
          category !== '' &&
          !listHas(parts.supplies.categories, category, byWord) &&
          (group === undefined || !cardInCategoryGroup(group, parts))
        ) {
          return false;
        }
        if (brand !== '' && !listHas(parts.supplies.brands, brand, byWord)) return false;
        return true;
      })
      .map((record) => this.cardOf(record));
    cards.sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id));
    return cards.slice(0, Math.max(0, query.limit));
  }

  async findDuplicates(candidate: DuplicateCandidate): Promise<DuplicateMatch[]> {
    const wanted = findDuplicateKeys(candidate);
    const matches: DuplicateMatch[] = [];
    const past: { supplierId: string; name: string }[] = [];
    for (const [id, record] of this.items) {
      if (id === candidate.id) continue;
      const card = this.cardOf(record);
      const keys = findDuplicateKeys({ ...card, email: record.supplier.email });
      const reasons = duplicateReasons(wanted, keys);
      const [reason] = reasons;
      if (reason !== undefined) matches.push({ supplierId: id, name: card.name, reason, reasons });
      if (matchesPastName(wanted, card)) past.push({ supplierId: id, name: card.name });
    }
    return sortDuplicates(withPastNameMatches(matches, past));
  }

  async addNote(supplierId: string, input: SupplierNote): Promise<void> {
    const note = parseSupplierNote(input);
    const record = this.items.get(supplierId);
    if (record === undefined) {
      throw new DomainError('not_found', 'Поставщик не найден: заметка не добавлена.');
    }
    // Идемпотентность: та же заметка (текст, автор, момент) повторно не добавляется.
    const same = record.parts.notes.some(
      (other) =>
        other.text === note.text &&
        other.authorId === note.authorId &&
        Date.parse(other.createdAt) === Date.parse(note.createdAt),
    );
    if (!same) record.parts.notes.push(note);
  }

  private cardOf(record: SupplierRecord): SupplierCard {
    const card = cardFromParts(record.supplier, cloneParts(record.parts));
    card.notes = card.notes.slice(-SUPPLIER_NOTES_READ_LIMIT);
    return card;
  }
}
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
/** Цены в памяти. */
export class MemoryPriceRepository implements PriceRepository {
  private readonly bySupplier = new Map<string, PriceItem[]>();
  private readonly imports = new Set<IdempotencyKey>();
  /** Ключи импортов, записавших строки без файла (аналог `import_key` в Postgres). */
  private readonly nullRowKeys = new Map<string, Set<string>>();
  /** sha256 файла по (поставщик, путь): из ключа импорта, как `import_key` в Postgres. */
  private readonly fileHashes = new Map<string, string>();

  async hasNullRowsFromFile(supplierId: string, fileHash: string): Promise<boolean> {
    const prefix = fileImportKeyPrefix(supplierId, fileHash);
    const hasNull = (this.bySupplier.get(supplierId) ?? []).some((i) => i.sourceFile === undefined);
    if (!hasNull) return false;
    return [...(this.nullRowKeys.get(supplierId) ?? [])].some(
      (key) => key === prefix || key.startsWith(`${prefix}:base:`),
    );
  }

  async listSourceFileHashes(): Promise<SourceFileHash[]> {
    const found: SourceFileHash[] = [];
    for (const [supplierId, items] of this.bySupplier) {
      for (const sourceFile of new Set(items.map((item) => item.sourceFile))) {
        const fileHash = this.fileHashes.get(`${supplierId}\u0000${sourceFile ?? ''}`);
        if (sourceFile !== undefined && fileHash !== undefined) {
          found.push({ sourceFile, supplierId, fileHash });
        }
      }
    }
    return found;
  }

  async listPriceSources(): Promise<PriceSourceInfo[]> {
    const found: PriceSourceInfo[] = [];
    for (const [supplierId, items] of this.bySupplier) {
      const files = new Set(
        items.flatMap((item) => (item.sourceFile === undefined ? [] : [item.sourceFile])),
      );
      for (const sourceFile of files) {
        const own = items.filter((item) => item.sourceFile === sourceFile);
        const fileHash = this.fileHashes.get(`${supplierId}\u0000${sourceFile}`);
        const state = own.find((item) => item.sourceState !== undefined)?.sourceState;
        found.push({
          sourceFile,
          supplierId,
          rows: own.length,
          ...(fileHash === undefined ? {} : { fileHash }),
          ...(state === undefined ? {} : { state }),
        });
      }
    }
    return found;
  }

  async listSourceProducts(
    sourceFile: string,
  ): Promise<Array<{ productName: string; sku?: string }>> {
    return [...this.bySupplier.values()].flatMap((items) =>
      items
        .filter((item) => item.sourceFile === sourceFile)
        .map((item) => ({
          productName: item.productName,
          ...(item.sku === undefined ? {} : { sku: item.sku }),
        })),
    );
  }

  async setSourceStates(updates: readonly PriceSourceStateUpdate[]): Promise<number> {
    let changed = 0;
    for (const { supplierId, sourceFile, state } of updates) {
      const items = this.bySupplier.get(supplierId);
      if (items === undefined) continue;
      this.bySupplier.set(
        supplierId,
        items.map((item) => {
          if (item.sourceFile !== sourceFile || (item.sourceState ?? null) === state) return item;
          changed += 1;
          const { sourceState: _old, ...rest } = item;
          return state === null ? rest : { ...rest, sourceState: state };
        }),
      );
    }
    return changed;
  }

  async moveSourceFile(
    supplierId: string,
    fileHash: string,
    from: string,
    to: string,
  ): Promise<number> {
    if (from === to) return 0;
    for (const items of this.bySupplier.values()) {
      if (items.some((item) => item.sourceFile === to)) return 0;
    }
    const hashKey = `${supplierId}\u0000${from}`;
    // Как в Postgres: строки без хэша в ключе (дозаполнение путей) переносятся по хэшу вызывающего.
    const own = this.fileHashes.get(hashKey);
    if (own !== undefined && own !== fileHash) return 0;
    let moved = 0;
    this.bySupplier.set(
      supplierId,
      (this.bySupplier.get(supplierId) ?? []).map((item) => {
        if (item.sourceFile !== from) return item;
        moved += 1;
        return { ...item, sourceFile: to };
      }),
    );
    this.fileHashes.delete(hashKey);
    this.fileHashes.set(`${supplierId}\u0000${to}`, fileHash);
    return moved;
  }

  async saveImport(
    supplierId: string,
    items: PriceItem[],
    key: IdempotencyKey,
    options: SaveImportOptions = {},
  ): Promise<void> {
    if (this.imports.has(key)) return;
    // Как в Postgres: прайс изменился после сверки - отказ без записи и без занятия ключа.
    const current = this.bySupplier.get(supplierId) ?? [];
    if (options.isExpectedBase !== undefined && !options.isExpectedBase(current)) {
      throw new PriceBaseChangedError(supplierId);
    }
    const { sourceFile } = options;
    // Хэш файла - из ключа импорта `price-import:<поставщик>:<sha256>`, как у `import_key`.
    const keyHash = String(key).split(':')[2];
    if (sourceFile !== undefined && keyHash !== undefined && /^[0-9a-f]{64}$/u.test(keyHash)) {
      this.fileHashes.set(`${supplierId}\u0000${sourceFile}`, keyHash);
    }
    if (sourceFile === undefined) {
      this.imports.add(key);
      this.bySupplier.set(supplierId, items.map((item) => ({ ...item })));
      this.nullRowKeys.set(supplierId, new Set([key]));
      return;
    }
    // Как в Postgres: заменяются строки этого файла и его старых версий, чужие файлы целы.
    const existing = current.map((item) => item.sourceFile ?? null);
    let plan = planSourceReplacement(existing, sourceFile, options.fileHistory);
    // Полная замена строк без файла - при доказательстве: sha256 файла в ключе прежнего импорта.
    if (!plan.replaceNull && existing.includes(null) && options.fileHash !== undefined) {
      if (await this.hasNullRowsFromFile(supplierId, options.fileHash)) {
        plan = planSourceReplacement(existing, sourceFile, options.fileHistory, true);
      }
    }
    if (plan.newerFile !== null) throw new NewerPriceVersionError(supplierId, plan.newerFile);
    this.imports.add(key);
    const replaced = new Set(plan.replaceFiles);
    // Без доказательства строки без файла заменяются построчно: уходят только те, чья позиция
    // есть во входящем наборе; остальные целы.
    const matched = plan.replaceNull
      ? new Set<string>()
      : matchedNullRowKeys(
          current.filter((item) => item.sourceFile === undefined),
          items,
        );
    const kept = current.filter((item) =>
      item.sourceFile === undefined
        ? !plan.replaceNull && !matched.has(priceItemKey(item))
        : !replaced.has(item.sourceFile),
    );
    if (plan.replaceNull) this.nullRowKeys.delete(supplierId);
    this.bySupplier.set(supplierId, [
      ...kept,
      // Новый импорт файла: файл на месте, признак прежних строк не наследуется.
      ...items.map(({ sourceState: _state, ...item }) => ({ ...item, sourceFile })),
    ]);
  }

  async listBySupplier(supplierId: string): Promise<PriceItem[]> {
    return (this.bySupplier.get(supplierId) ?? []).map((item) => ({ ...item }));
  }

  async searchProducts(query: string, limit: number): Promise<PriceItem[]> {
    const tokens = productSearchTokens(query);
    return this.matching(tokens).slice(0, limit);
  }

  async searchSuppliersByProduct(
    query: string,
    limit: number,
    options: SupplierProductSearchOptions = {},
  ): Promise<PriceItem[]> {
    const tokens = productSearchTokens(query);
    // Лучшая цена поставщика в каждой валюте; равные цены - первая по порядку прайса.
    const best = new Map<string, PriceItem>();
    // По каждой позиции поставщика - строка самого свежего прайса (этап 161), как в Postgres.
    const matched = this.matching(tokens, options.wordStart === true);
    const latest = latestPerLine(matched, (item) => item);
    for (const item of latest) {
      const key = `${item.supplierId}\u0000${item.currency}`;
      const current = best.get(key);
      if (current === undefined || item.price < current.price) best.set(key, item);
    }
    const byCurrency = new Map<string, PriceItem[]>();
    for (const item of best.values()) {
      const list = byCurrency.get(item.currency) ?? [];
      list.push(item);
      byCurrency.set(item.currency, list);
    }
    const ranked: Array<{ rank: number; item: PriceItem }> = [];
    for (const list of byCurrency.values()) {
      list.sort((a, b) => a.price - b.price || a.supplierId.localeCompare(b.supplierId));
      list.forEach((item, rank) => ranked.push({ rank, item }));
    }
    ranked.sort(
      (a, b) =>
        a.rank - b.rank ||
        a.item.currency.localeCompare(b.item.currency) ||
        a.item.supplierId.localeCompare(b.item.supplierId),
    );
    return ranked.slice(0, limit).map(({ item }) => item);
  }

  async searchRankedProducts(query: string, limit: number): Promise<PriceItem[]> {
    // Без FTS и векторов: все слова запроса по началу слова, ближе - короче название.
    const tokens = rankedSearchTokens(query);
    return this.matching(tokens, true)
      .sort(
        (a, b) =>
          a.productName.length - b.productName.length ||
          // Равные по близости: диск выше почты (порядок, а не состав выдачи).
          priceSourceRank(a.sourceFile) - priceSourceRank(b.sourceFile) ||
          a.price - b.price,
      )
      .slice(0, limit);
  }

  async searchProductsBySourcePath(query: string, limit: number): Promise<PriceItem[]> {
    const tokens = pathTokensOf(query);
    if (tokens.length === 0) return [];
    const found: PriceItem[] = [];
    for (const items of this.bySupplier.values()) {
      for (const item of items) {
        const path = item.sourceFile;
        if (path === undefined || path === '') continue;
        if (pathMatchesTokens(tokens, path)) found.push({ ...item });
      }
    }
    return spreadByFile(found, limit);
  }

  async listBySku(sku: string, limit: number): Promise<PriceItem[]> {
    const wanted = normalizeSku(sku);
    if (wanted === '') return [];
    const found: PriceItem[] = [];
    for (const items of this.bySupplier.values()) {
      for (const item of items) {
        if (item.sku !== undefined && normalizeSku(item.sku) === wanted) found.push({ ...item });
      }
    }
    return found.slice(0, limit);
  }

  async listBySkus(
    skus: readonly string[],
    limitPerSku: number,
  ): Promise<Map<string, PriceItem[]>> {
    const wanted = new Map<string, string>();
    for (const sku of skus) wanted.set(sku, normalizeSku(sku));
    const needed = new Set([...wanted.values()].filter((sku) => sku !== ''));
    // Один проход по всем прайсам; порядок выдачи на артикул - как у listBySku.
    const byNormalized = new Map<string, PriceItem[]>();
    for (const items of this.bySupplier.values()) {
      for (const item of items) {
        if (item.sku === undefined) continue;
        const normalized = normalizeSku(item.sku);
        if (!needed.has(normalized)) continue;
        const list = byNormalized.get(normalized) ?? [];
        list.push(item);
        byNormalized.set(normalized, list);
      }
    }
    const result = new Map<string, PriceItem[]>();
    for (const [sku, normalized] of wanted) {
      const found = byNormalized.get(normalized) ?? [];
      result.set(
        sku,
        found.slice(0, limitPerSku).map((item) => ({ ...item })),
      );
    }
    return result;
  }

  private matching(tokens: readonly string[], wordStart = false): PriceItem[] {
    const found: PriceItem[] = [];
    for (const items of this.bySupplier.values()) {
      for (const item of items) {
        const fits = wordStart
          ? tokens.every((token) => wordStartMatches(token, item.productName, item.sku))
          : productMatchesTokens(tokens, item.productName, item.sku);
        if (fits) found.push({ ...item });
      }
    }
    return found.sort((a, b) => a.price - b.price);
  }
}
/** Заявки на расчёт в памяти. */
export class MemoryPurchaseRequestRepository implements PurchaseRequestRepository {
  private readonly items = new Map<string, PurchaseRequest>();

  async save(request: PurchaseRequest): Promise<void> {
    if (!this.items.has(request.id)) this.items.set(request.id, structuredClone(request));
  }

  async get(id: string): Promise<PurchaseRequest | null> {
    const found = this.items.get(id);
    return found === undefined ? null : structuredClone(found);
  }

  async listByDeal(dealRef: string): Promise<PurchaseRequest[]> {
    return [...this.items.values()]
      .filter((r) => r.dealRef === dealRef)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))
      .map((r) => structuredClone(r));
  }
}
