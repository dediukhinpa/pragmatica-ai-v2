import { parseRows, type PgClient } from '@business-ai/adapters';
import { z } from 'zod';
import type { BitrixLinkStore, BitrixLinkSupplier } from '../supplier-bitrix-link';

/**
 * База для привязки поставщиков к компаниям Битрикс24 (задача 201). Чтение - id, ИНН и связь;
 * запись - ТОЛЬКО столбец `bitrix_company_id`. `updated_at` и прочие поля не трогаются: связь -
 * служебная пометка, а не правка карточки сотрудником.
 */

/** Ключ в `ProjectContext.ports.extra`. */
export const SUPPLIER_BITRIX_LINK_PORTS_KEY = 'pragmatika.supplierBitrixLink';

const PAGE_SQL =
  'SELECT id, inn, bitrix_company_id::text AS bitrix_company_id FROM suppliers ' +
  'WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2';
const SET_SQL =
  'UPDATE suppliers SET bitrix_company_id = $2::bigint ' +
  'WHERE id = $1 AND bitrix_company_id IS DISTINCT FROM $2::bigint RETURNING id';

const rowSchema = z.object({
  id: z.string(),
  inn: z.string().nullable(),
  bitrix_company_id: z.string().nullable(),
});
const idSchema = z.object({ id: z.string() });

/** Связь поставщиков с компаниями портала в базе приложения. */
export class PostgresBitrixLinkStore implements BitrixLinkStore {
  constructor(private readonly db: Pick<PgClient, 'query'>) {}

  async listPage(afterId: string | null, limit: number): Promise<BitrixLinkSupplier[]> {
    const rows = await this.db.query(PAGE_SQL, [afterId, limit]);
    return parseRows(rowSchema, rows).map((row) => ({
      id: row.id,
      inn: row.inn,
      bitrixCompanyId: row.bitrix_company_id,
    }));
  }

  async setCompanyId(supplierId: string, companyId: string): Promise<boolean> {
    const rows = await this.db.query(SET_SQL, [supplierId, companyId]);
    return parseRows(idSchema, rows).length > 0;
  }
}

/** Порт для `ports.extra` на общем пуле базы. */
export function buildBitrixLinkPorts(env: {
  db: Pick<PgClient, 'query'>;
}): Record<string, unknown> {
  return { [SUPPLIER_BITRIX_LINK_PORTS_KEY]: new PostgresBitrixLinkStore(env.db) };
}

/** Достать хранилище из `ports.extra`; нет - `undefined` (шаг привязки не собирается). */
export function bitrixLinkStoreOf(
  extra: Readonly<Record<string, unknown>> | undefined,
): BitrixLinkStore | undefined {
  const found = extra?.[SUPPLIER_BITRIX_LINK_PORTS_KEY];
  return found instanceof PostgresBitrixLinkStore ? found : undefined;
}
