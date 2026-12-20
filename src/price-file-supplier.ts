import { z } from 'zod';
import { readState, writeState, type WorkflowStateStore } from '@business-ai/core';
import type { SupplierCard } from './kit/domain/supplier-card';

/**
 * R18 (.82, D23): раздел диска К не называется поставщиком. Карточка-раздел - карточка из файла
 * без следов компании, у которой есть цены: имя в ней - название папки или файла. Кто на самом
 * деле поставщик, записано ПО ФАЙЛУ-ИСТОЧНИКУ (в одной карточке-разделе лежат файлы разных
 * поставщиков), в уже имеющемся хранилище состояния; миграции нет.
 *
 * Пространство имён не входит в `WORKFLOW_STATE_STALE_SCOPE` и записи не получают `done`: по сроку
 * они не чистятся (как `suppliers:crm-reported.v1`).
 */
export const FILE_SUPPLIER_NAMESPACE = 'prices:file-supplier.v1';

/** Длина основания в записи: короткая фраза, не пересказ файла. */
export const FILE_SUPPLIER_BASIS_MAX_CHARS = 300;

/** Уверенность в определённом поставщике файла. */
export const FILE_SUPPLIER_CONFIDENCES = ['high', 'medium'] as const;
export type FileSupplierConfidence = (typeof FILE_SUPPLIER_CONFIDENCES)[number];

/** Итог разбора одного файла-источника. */
export interface FileSupplierRecord {
  /** Имя поставщика так, как оно названо в файле или в папке. */
  name: string;
  confidence: FileSupplierConfidence;
  /** Чем подтверждено: короткая фраза без персональных данных. */
  basis: string;
  /** Карточка этого поставщика в базе, если она есть. */
  cardId?: string | undefined;
}

export const fileSupplierRecordSchema: z.ZodType<FileSupplierRecord, z.ZodTypeDef, unknown> =
  z.object({
    name: z.string().trim().min(1).max(200),
    confidence: z.enum(FILE_SUPPLIER_CONFIDENCES),
    basis: z.string().trim().min(1).max(FILE_SUPPLIER_BASIS_MAX_CHARS),
    cardId: z.string().min(1).optional(),
  });

/** Прочитать итог разбора файла; нет записи или она испорчена - `null`. */
export async function loadFileSupplier(
  state: WorkflowStateStore,
  sourceFile: string,
): Promise<FileSupplierRecord | null> {
  try {
    return await readState(state, FILE_SUPPLIER_NAMESPACE, sourceFile, fileSupplierRecordSchema);
  } catch {
    return null;
  }
}

/** Записать итог разбора файла (заменяет прежний). */
export async function saveFileSupplier(
  state: WorkflowStateStore,
  sourceFile: string,
  record: FileSupplierRecord,
): Promise<void> {
  const checked = fileSupplierRecordSchema.parse(record);
  await writeState(state, FILE_SUPPLIER_NAMESPACE, sourceFile, checked);
}

/** Убрать запись файла (откат заполнения). */
export async function deleteFileSupplier(
  state: WorkflowStateStore,
  sourceFile: string,
): Promise<void> {
  await state.delete(FILE_SUPPLIER_NAMESPACE, sourceFile);
}

const filled = (value: string | undefined): boolean => (value ?? '').trim() !== '';

/**
 * Карточка-раздел по данным самой карточки, без списков названий: заведена из файла и не имеет
 * ни одного следа компании (ИНН, ОГРН, почта, сайт, портфолио, компания в Битрикс24, контакт с
 * почтой, телефоном или именем, юрлицо, материалы). Цены у неё должны быть: это проверяет
 * вызывающий (`hasPrices`), карточка без цен разделом диска не является.
 */
export function isFolderSectionCard(
  card: Pick<
    SupplierCard,
    'source' | 'website' | 'contacts' | 'bitrixCompanyId' | 'legalEntities' | 'materials'
  > & {
    inn?: string | undefined;
    ogrn?: string | undefined;
    email?: string | undefined;
    pragmatikaPortfolio?: string | undefined;
  },
  hasPrices: boolean,
): boolean {
  if (card.source !== 'file' || !hasPrices) return false;
  // Контакты не загружены (карточка не целиком): разделом не считается, поставщика не затираем.
  if (!Array.isArray(card.contacts)) return false;
  if (filled(card.inn) || filled(card.ogrn) || filled(card.email) || filled(card.website)) {
    return false;
  }
  if (filled(card.pragmatikaPortfolio)) return false;
  if (card.bitrixCompanyId !== undefined && card.bitrixCompanyId !== '') return false;
  if ((card.legalEntities ?? []).length > 0 || (card.materials ?? []).length > 0) return false;
  return !(card.contacts ?? []).some(
    (contact) => filled(contact.email) || filled(contact.phone) || filled(contact.fullName),
  );
}
