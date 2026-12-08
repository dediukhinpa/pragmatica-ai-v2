import { parseRows, type PgClient } from '@business-ai/adapters';

import { z } from 'zod';

/**
 * Новые карточки поставщиков для очереди ночного дообогащения (patch-143, Z4). Новизна - по
 * `suppliers.created_at`: его ставит база при вставке строки любым путём (CRM-сверка, диск,
 * пополнение базы, сотрудник), поэтому отдельная отметка в каждом источнике не нужна и новый
 * источник не будет пропущен. Только SELECT, только id.
 */

/** Ключ в `ProjectContext.ports.extra`. */
export const SUPPLIER_NEW_CARDS_PORTS_KEY = 'pragmatika.supplierNewCards';

/** Чтение новых карточек. */
export interface NewSupplierCards {
  /** id карточек, созданных не раньше `since`, по времени создания; не больше `limit`. */
  createdSince(since: Date, limit: number): Promise<string[]>;
}

const NEW_CARDS_SQL =
  'SELECT id FROM suppliers WHERE created_at >= $1::timestamptz ORDER BY created_at, id LIMIT $2';

const idRow = z.object({ id: z.string() });

/** Новые карточки из базы приложения. */
export class PostgresNewSupplierCards implements NewSupplierCards {
  constructor(private readonly db: Pick<PgClient, 'query'>) {}

  async createdSince(since: Date, limit: number): Promise<string[]> {
    const rows = await this.db.query(NEW_CARDS_SQL, [since.toISOString(), limit]);
    return parseRows(idRow, rows).map((row) => row.id);
  }
}

/** Порт для `ports.extra` на общем пуле базы. */
export function buildNewSupplierCardsPorts(env: {
  db: Pick<PgClient, 'query'>;
}): Record<string, unknown> {
  return { [SUPPLIER_NEW_CARDS_PORTS_KEY]: new PostgresNewSupplierCards(env.db) };
}

/** Достать порт из `ports.extra`; нет - `undefined` (ночной проход тогда не собирается). */
export function newSupplierCardsOf(
  extra: Readonly<Record<string, unknown>> | undefined,
): NewSupplierCards | undefined {
  const found = extra?.[SUPPLIER_NEW_CARDS_PORTS_KEY];
  return found instanceof PostgresNewSupplierCards ? found : undefined;
}
