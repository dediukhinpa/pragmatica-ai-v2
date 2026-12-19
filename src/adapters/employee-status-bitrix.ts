import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { z } from 'zod';
import type { EmployeeStatus, EmployeeStatusCheck } from '../disk-file-send';

type PortalClient = Bitrix24PortalClient['client'];

/** Приоритет `send` (выше фонового `poll`): нажатие кнопки - действие человека. */
const READ_PRIORITY = 'send' as const;

const userRows = z.array(z.object({ ID: z.union([z.string(), z.number()]), ACTIVE: z.unknown() }));

/** `ACTIVE` портала: булево или `Y`/`N`. */
function isActive(value: unknown): boolean {
  return value === true || value === 'Y' || value === 'true';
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
        { FILTER: { ID: Number(userId) } },
        userRows,
        { priority: READ_PRIORITY, retryUnknown: true },
      );
      const row = rows.find((item) => String(item.ID) === userId);
      if (row === undefined) return 'inactive';
      return isActive(row.ACTIVE) ? 'active' : 'inactive';
    } catch {
      return 'unknown';
    }
  }
}
