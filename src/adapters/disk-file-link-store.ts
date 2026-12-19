import { parseRows, type PgClient } from '@business-ai/adapters';
import { z } from 'zod';
import type {
  DiskFileDelivery,
  DiskFileLink,
  DiskFileLinkStore,
} from '../disk-file-send';

/**
 * Постоянное хранилище связей «кнопка -> файл диска К» (миграция app/031). Таблицы не чистит
 * ничто: ни «Новый диалог», ни чистка состояния платформы, ни перезапуск.
 */

/** Ключ в `ProjectContext.ports.extra`. */
export const DISK_FILE_LINK_PORTS_KEY = 'pragmatika.diskFileLinks';

const SAVE_SQL =
  'INSERT INTO disk_file_links (id, thread_id, user_id, path, sha256, mtime_ms, created_at) ' +
  'VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::timestamptz) ' +
  'ON CONFLICT (thread_id, user_id, path, sha256) DO UPDATE SET thread_id = EXCLUDED.thread_id ' +
  'RETURNING id, thread_id, user_id, path, sha256, mtime_ms::text AS mtime_ms, ' +
  "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at";
const FIND_SQL =
  'SELECT id, thread_id, user_id, path, sha256, mtime_ms::text AS mtime_ms, ' +
  "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at " +
  'FROM disk_file_links WHERE id = $1';
const DELIVERY_SQL =
  'INSERT INTO disk_file_deliveries (link_id, user_id, thread_id, path, outcome, at) ' +
  'VALUES ($1, $2, $3, $4, $5, $6::timestamptz)';

const rowSchema = z.object({
  id: z.string(),
  thread_id: z.string(),
  user_id: z.string(),
  path: z.string(),
  sha256: z.string(),
  mtime_ms: z.string(),
  created_at: z.string(),
});

function toLink(row: z.infer<typeof rowSchema>): DiskFileLink {
  return {
    id: row.id,
    threadId: row.thread_id,
    userId: row.user_id,
    path: row.path,
    sha256: row.sha256,
    mtimeMs: Number(row.mtime_ms),
    createdAt: new Date(row.created_at),
  };
}

/** Связи файлов в базе приложения. */
export class PostgresDiskFileLinkStore implements DiskFileLinkStore {
  constructor(private readonly db: Pick<PgClient, 'query'>) {}

  async save(link: DiskFileLink): Promise<DiskFileLink> {
    const rows = await this.db.query(SAVE_SQL, [
      link.id,
      link.threadId,
      link.userId,
      link.path,
      link.sha256,
      String(Math.trunc(link.mtimeMs)),
      link.createdAt.toISOString(),
    ]);
    const [saved] = parseRows(rowSchema, rows);
    if (saved === undefined) throw new Error('disk_file_links: запись не сохранена');
    return toLink(saved);
  }

  async find(id: string): Promise<DiskFileLink | null> {
    const [row] = parseRows(rowSchema, await this.db.query(FIND_SQL, [id]));
    return row === undefined ? null : toLink(row);
  }

  async recordDelivery(entry: DiskFileDelivery): Promise<void> {
    await this.db.query(DELIVERY_SQL, [
      entry.linkId,
      entry.userId,
      entry.threadId,
      entry.path,
      entry.outcome,
      entry.at.toISOString(),
    ]);
  }
}

/** Порт для `ports.extra` на общем пуле базы. */
export function buildDiskFileLinkPorts(env: {
  db: Pick<PgClient, 'query'>;
}): Record<string, unknown> {
  return { [DISK_FILE_LINK_PORTS_KEY]: new PostgresDiskFileLinkStore(env.db) };
}

/** Достать хранилище из `ports.extra`; нет - `undefined` (файлы по кнопке не выдаются). */
export function diskFileLinkStoreOf(
  extra: Readonly<Record<string, unknown>> | undefined,
): DiskFileLinkStore | undefined {
  const found = extra?.[DISK_FILE_LINK_PORTS_KEY];
  return found instanceof PostgresDiskFileLinkStore ? found : undefined;
}
