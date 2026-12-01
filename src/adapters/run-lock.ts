/**
 * Блокировка «работает только один» между процессами: ночная задача и ручная команда - разные
 * процессы, а очередь создания карточек действует внутри одного. Без неё два прохода завели бы
 * две карточки одной компании.
 *
 * Запись живёт в общей таблице `workflow_state` (миграции не нужны) и меняется одним условным
 * запросом: у `WorkflowStateStore` нет «записать, если не изменилось», а чтение с последующей
 * записью пропустило бы двоих. Срок не даёт упавшему процессу запереть задачу навсегда, время
 * берётся у базы: часы процессов могут расходиться. Аренда платформы (`DurableSteps.lease`) не
 * подходит: каждый запуск тратит номер эпохи, а их не больше тысячи на ключ.
 */

import type { PgClient } from '@business-ai/adapters';

/** Занятая блокировка. */
export interface RunLease {
  /** Продлить; `false` - блокировку уже занял другой, работать дальше нельзя. */
  renew(ttlMs: number): Promise<boolean>;
  /** Снять (чужую не трогает). */
  release(): Promise<void>;
}

/** Блокировка по имени. */
export interface RunLock {
  /** Занять на `ttlMs`; `null` - занята другим. */
  acquire(name: string, ttlMs: number): Promise<RunLease | null>;
}

/** Пространство блокировок в `workflow_state`; снятая блокировка строки не оставляет. */
export const RUN_LOCK_NAMESPACE = 'pragmatika:run-lock.v1';

const NOW_MS = '(extract(epoch FROM clock_timestamp()) * 1000)::bigint';
const LOCK_VALUE = `jsonb_build_object('owner', $3::text, 'until', ${NOW_MS} + $4::bigint)`;

const ACQUIRE_SQL = `
INSERT INTO workflow_state (namespace, key, value, done)
VALUES ($1, $2, ${LOCK_VALUE}, false)
ON CONFLICT (namespace, key) DO UPDATE
  SET value = EXCLUDED.value, done = false, updated_at = now()
  WHERE COALESCE((workflow_state.value->>'until')::bigint, 0) <= ${NOW_MS}
RETURNING 1 AS held`;

const RENEW_SQL = `
UPDATE workflow_state SET value = ${LOCK_VALUE}, updated_at = now()
WHERE namespace = $1 AND key = $2 AND value->>'owner' = $3::text
RETURNING 1 AS held`;

const RELEASE_SQL = `
DELETE FROM workflow_state
WHERE namespace = $1 AND key = $2 AND value->>'owner' = $3::text`;

/** Блокировка в PostgreSQL. */
export class PostgresRunLock implements RunLock {
  constructor(private readonly db: Pick<PgClient, 'query'>) {}

  async acquire(name: string, ttlMs: number): Promise<RunLease | null> {
    const owner = crypto.randomUUID();
    const key = [RUN_LOCK_NAMESPACE, name, owner] as const;
    const rows = await this.db.query(ACQUIRE_SQL, [...key, ttlMs]);
    if (rows.length === 0) return null;
    return {
      renew: async (nextTtlMs) =>
        (await this.db.query(RENEW_SQL, [...key, nextTtlMs])).length > 0,
      release: async () => {
        await this.db.query(RELEASE_SQL, [...key]);
      },
    };
  }
}

/** Блокировка в памяти процесса (тесты). */
export class MemoryRunLock implements RunLock {
  private readonly held = new Map<string, { owner: string; until: number }>();

  constructor(private readonly nowMs: () => number = Date.now) {}

  async acquire(name: string, ttlMs: number): Promise<RunLease | null> {
    const current = this.held.get(name);
    if (current !== undefined && current.until > this.nowMs()) return null;
    const owner = crypto.randomUUID();
    this.held.set(name, { owner, until: this.nowMs() + ttlMs });
    const isMine = (): boolean => this.held.get(name)?.owner === owner;
    return {
      renew: async (nextTtlMs) => {
        if (!isMine()) return false;
        this.held.set(name, { owner, until: this.nowMs() + nextTtlMs });
        return true;
      },
      release: async () => {
        if (isMine()) this.held.delete(name);
      },
    };
  }
}
