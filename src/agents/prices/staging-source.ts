import { isUnattendedDiskTurn, type PriceWriteCaller } from '../../price-write-right';
import type { PricesDeps } from './deps';
import {
  loadImportMeta,
  loadMail,
  parseMailPath,
  saveImportMeta,
  saveMail,
  type ImportMeta,
} from './price-state';

/** Идентификатор импорта: один файл одного поставщика = один импорт (повторы безопасны). */
export function stagingImportId(supplierId: string, fileHash: string): string {
  return `${supplierId}:${fileHash}`;
}

/**
 * Собран ли накопленный набор кем-то другим, если сейчас идёт плановый ход. Staging общий на
 * файл поставщика, и без этой проверки сотрудник без права записи мог бы подготовить набор
 * (например, с другим столбцом цены), а записал бы его плановый ход, который человека не
 * спрашивает. Сотруднику чужой набор доступен как раньше: его право проверяет запись.
 */
export async function isForeignStaging(
  deps: PricesDeps,
  importId: string,
  caller: PriceWriteCaller,
): Promise<boolean> {
  if (!isUnattendedDiskTurn(caller)) return false;
  return (await loadImportMeta(deps, importId))?.unattended !== true;
}

/**
 * Запомнить, откуда импорт (диск, чат, письмо) и плановый ли ход его дополнил последним; для
 * вложения письма отметить, что оно разобрано в импорт: только после этого письмо можно
 * пометить обработанным.
 */
export async function recordSource(
  deps: PricesDeps,
  importId: string,
  path: string,
  meta: ImportMeta,
  caller: PriceWriteCaller,
): Promise<void> {
  const unattended = isUnattendedDiskTurn(caller) ? { unattended: true } : {};
  await saveImportMeta(deps, importId, { ...meta, ...unattended });
  const mail = parseMailPath(path);
  if (mail === null || deps.state === undefined) return;
  const record = await loadMail(deps, mail.messageId);
  const attachments = record.attachments.map((item) =>
    item.index === mail.index ? { ...item, stagedImportId: importId } : item,
  );
  await saveMail(deps, { ...record, attachments });
}
