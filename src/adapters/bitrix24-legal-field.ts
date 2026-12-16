import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { DomainError } from '@business-ai/core';
import { itemFieldKey } from './bitrix24-company-types';
import { readFieldInfos, type ItemFieldInfos } from './bitrix24-item-fields';

type PortalClient = Bitrix24PortalClient['client'];

/**
 * Поле компании «Все юридические лица» (задача 201). Его код зависит от портала, поэтому ищется
 * по названию в описании полей (`crm.company.fields`), а не по зашитому коду; настройка
 * `CRM_SUPPLIERS_LEGAL_FIELD` задаёт код явно. Описание полей кэшируется: проход по списку
 * иначе читал бы его на каждой порции. Не нашли - `null` («поля нет»), без падения.
 */

/** Название поля на портале. */
export const LEGAL_FIELD_TITLE = 'Все юридические лица';
/** Сколько описание полей считается свежим. */
const FIELDS_TTL_MS = 10 * 60_000;

/** Сравнимый вид названия: без регистра, пробелов по краям и двоеточия. */
function foldTitle(value: string): string {
  return value.toLowerCase().replaceAll('ё', 'е').replace(/[\s:]+/g, ' ').trim();
}

/** Доступ к полю «Все юридические лица» и к кэшу описания полей компании. */
export class LegalEntitiesField {
  private cached: { infos: ItemFieldInfos; at: number } | undefined;

  constructor(
    private readonly client: PortalClient,
    /** Код поля из настройки (`UF_CRM_...`); не задан - поиск по названию. */
    private readonly override: string | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  /** Описание полей компании (кэш на несколько минут). */
  async infos(signal: AbortSignal | undefined): Promise<ItemFieldInfos> {
    const cached = this.cached;
    if (cached !== undefined && this.now() - cached.at < FIELDS_TTL_MS) return cached.infos;
    const infos = await readFieldInfos(this.client, 'crm.company.fields', signal);
    this.cached = { infos, at: this.now() };
    return infos;
  }

  /**
   * Имя поля в ответах `crm.item.*` (`ufCrm_...`) или `null`, если поля нет. Сбой чтения
   * описания не роняет вызывающего: поле считается ненайденным, повтор - при следующем чтении.
   */
  async key(signal: AbortSignal | undefined): Promise<string | null> {
    if (this.override !== undefined) return itemFieldKey(this.override);
    let infos: ItemFieldInfos;
    try {
      infos = await this.infos(signal);
    } catch (error) {
      if (error instanceof DomainError) return null;
      throw error;
    }
    const wanted = foldTitle(LEGAL_FIELD_TITLE);
    for (const [key, info] of infos) {
      if (info.labels.some((label) => foldTitle(label) === wanted)) return key;
    }
    return null;
  }
}
