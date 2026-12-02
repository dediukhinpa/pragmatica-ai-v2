import { DomainError } from '@business-ai/core';
import type { Clock } from '@business-ai/core';
import {
  duplicateReasons,
  findDuplicateKeys,
  normalizeEmail,
  parseSupplierNote,
  prepareCardForWrite,
  sortDuplicates,
  SUPPLIER_NOTES_READ_LIMIT,
  type DuplicateCandidate,
  type DuplicateMatch,
  type SupplierCard,
  type SupplierNote,
} from '../../kit/domain/supplier-card';
import { type Supplier } from '../../kit/domain/models';
import type { SaveCardOptions, SupplierAddressMatch } from '../../kit/ports/repositories.owned';
import type { EnrichmentSuppliers } from './card-enrichment';

/**
 * Карточки поставщиков для пробного прохода по CRM: чтение идёт из настоящей базы, а записи
 * остаются в памяти и видны следующим чтениям. Так пробный проход выполняет ТОТ ЖЕ код, что и
 * настоящий, и предсказывает его точно: вторая компания с тем же ИНН находит «заведённую»
 * карточку, отклонённая проверкой карточка отклоняется так же. Отдельный подсчёт «было бы
 * создано» по ИНН и названию этого не умел (не видел почту, домен и проверку карточки).
 *
 * Правила записи (проверка карточки, `createOnly`, `expectedUpdatedAt`, заметки только
 * добавляются) повторяют настоящие хранилища на тех же функциях домена.
 */

/** Изменённая в пробном проходе карточка и её запись поставщика. */
interface PreviewRecord {
  card: SupplierCard;
  supplier: Supplier;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function sameNote(a: SupplierNote, b: SupplierNote): boolean {
  return a.text === b.text && a.authorId === b.authorId && a.createdAt === b.createdAt;
}

/** Хранилище карточек пробного прохода: поверх настоящего, настоящее только читается. */
export class PreviewSuppliers implements EnrichmentSuppliers {
  private readonly touched = new Map<string, PreviewRecord>();

  constructor(
    private readonly base: EnrichmentSuppliers,
    private readonly clock: Pick<Clock, 'now'>,
  ) {}

  async get(id: string): Promise<Supplier | null> {
    const record = this.touched.get(id);
    return record === undefined ? this.base.get(id) : { ...record.supplier };
  }

  async getCard(id: string): Promise<SupplierCard | null> {
    const record = this.touched.get(id);
    return record === undefined ? this.base.getCard(id) : structuredClone(record.card);
  }

  async findByAddresses(addresses: readonly string[]): Promise<SupplierAddressMatch[]> {
    const stored = (await this.base.findByAddresses(addresses)).filter(
      (match) => !this.touched.has(match.supplier.id),
    );
    const wanted = new Set(addresses.map(normalizeEmail).filter((address) => address !== ''));
    const own: SupplierAddressMatch[] = [];
    for (const { card, supplier } of this.touched.values()) {
      for (const address of findDuplicateKeys({ ...card, email: supplier.email }).emails) {
        if (wanted.has(address)) own.push({ address, supplier: { ...supplier } });
      }
    }
    return [...stored, ...own].sort(
      (a, b) =>
        compareText(a.supplier.name, b.supplier.name) ||
        compareText(a.supplier.id, b.supplier.id) ||
        compareText(a.address, b.address),
    );
  }

  async findDuplicates(candidate: DuplicateCandidate): Promise<DuplicateMatch[]> {
    const matches = (await this.base.findDuplicates(candidate)).filter(
      (match) => !this.touched.has(match.supplierId),
    );
    const wanted = findDuplicateKeys(candidate);
    for (const [id, { card, supplier }] of this.touched) {
      if (id === candidate.id) continue;
      const keys = findDuplicateKeys({ ...card, email: supplier.email });
      const reasons = duplicateReasons(wanted, keys);
      const [reason] = reasons;
      if (reason !== undefined) matches.push({ supplierId: id, name: card.name, reason, reasons });
    }
    return sortDuplicates(matches);
  }

  async listPage(afterId: string | null, limit: number): Promise<Supplier[]> {
    const stored = (await this.base.listPage(afterId, limit)).filter(
      (supplier) => !this.touched.has(supplier.id),
    );
    const own = [...this.touched.values()]
      .filter(({ supplier }) => afterId === null || compareText(supplier.id, afterId) > 0)
      .map(({ supplier }) => ({ ...supplier }));
    return [...stored, ...own]
      .sort((a, b) => compareText(a.id, b.id))
      .slice(0, Math.max(0, limit));
  }

  async saveCard(input: SupplierCard, options: SaveCardOptions = {}): Promise<SupplierCard> {
    const { card, supplier } = prepareCardForWrite(input);
    const stored = await this.getCard(card.id);
    if (options.createOnly === true && stored !== null) {
      throw new DomainError('conflict', 'Карточка с таким идентификатором уже существует.');
    }
    if (options.expectedUpdatedAt !== undefined && options.createOnly !== true) {
      if (stored === null) {
        throw new DomainError('not_found', 'Карточка для обновления не найдена.');
      }
      const version = Date.parse(stored.updatedAt ?? '');
      if (Number.isNaN(version) || version !== Date.parse(options.expectedUpdatedAt)) {
        throw new DomainError('conflict', 'Карточку изменили после чтения: обновите данные.');
      }
    }
    const notes = [...(stored?.notes ?? [])];
    for (const note of card.notes) {
      if (!notes.some((known) => sameNote(known, note))) notes.push(note);
    }
    const now = this.clock.now().toISOString();
    const saved: SupplierCard = {
      ...card,
      notes: notes.slice(-SUPPLIER_NOTES_READ_LIMIT),
      createdBy: stored?.createdBy ?? card.createdBy,
      createdAt: stored?.createdAt ?? card.createdAt ?? now,
      updatedBy: card.updatedBy ?? stored?.updatedBy,
      updatedAt: card.updatedAt ?? now,
      source: card.source ?? stored?.source,
    };
    this.touched.set(card.id, { card: structuredClone(saved), supplier });
    return saved;
  }

  async addNote(supplierId: string, input: SupplierNote): Promise<void> {
    const note = parseSupplierNote(input);
    const stored = await this.getCard(supplierId);
    if (stored === null) {
      throw new DomainError('not_found', 'Поставщик не найден: заметка не добавлена.');
    }
    if (stored.notes.some((known) => sameNote(known, note))) return;
    await this.saveCard({ ...stored, notes: [...stored.notes, note] });
  }
}
