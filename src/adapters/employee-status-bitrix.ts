import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { z } from 'zod';
import type { EmployeeStatus, EmployeeStatusCheck } from '../disk-file-send';

type PortalClient = Bitrix24PortalClient['client'];

/** Приоритет `send` (выше фонового `poll`): нажатие кнопки - действие человека. */
const READ_PRIORITY = 'send' as const;

const userRows = z.array(z.object({ ID: z.union([z.string(), z.number()]), ACTIVE: z.unknown() }));

/** Явно «действует»: булево true, `Y`/`true` (любой регистр), 1 или `1`. */
const ACTIVE_VALUES: readonly unknown[] = [true, 'y', 'true', 1, '1'];
/** Явно «уволен»: булево false, `N`/`false` (любой регистр), 0 или `0`. */
const INACTIVE_VALUES: readonly unknown[] = [false, 'n', 'false', 0, '0'];

/** Разбор `ACTIVE` портала: только явные значения; нет поля или чужая форма - `undefined`. */
function parseActive(value: unknown): boolean | undefined {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : value;
  if (ACTIVE_VALUES.includes(key)) return true;
  if (INACTIVE_VALUES.includes(key)) return false;
  return undefined;
}

/**
 * Свежий статус сотрудника напрямую из Битрикс24 (`user.get`), мимо кэша каталога платформы
 * (он живёт до 5 минут и ещё до 15 минут отдаёт устаревшую запись, если портал не отвечает).
 * Любой сбой или пустой ответ - `unknown`: файл не выдаётся.
 */
export class BitrixEmployeeStatus implements EmployeeStatusCheck {
  constructor(private readonly client: PortalClient) {}

  async statusOf(userId: string): Promise<EmployeeStatus> {
    if (!/^\d+$/u.test(userId)) return 'unknown';
    try {
      const rows = await this.client.callMethod(
        'user.get',
        { FILTER: { ID: Number(userId) }, select: ['ID', 'ACTIVE'] },
        userRows,
        { priority: READ_PRIORITY, retryUnknown: true },
      );
      const row = rows.find((item) => String(item.ID) === userId);
      if (row === undefined) return 'inactive';
      const active = parseActive(row.ACTIVE);
      // Поля нет или форма непонятна: не увольнение и не «действует» - отказ с отдельным кодом.
      if (active === undefined) return 'no_active_flag';
      return active ? 'active' : 'inactive';
    } catch {
      return 'unknown';
    }
  }
}
