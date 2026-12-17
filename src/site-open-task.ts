import type { SiteExportDeps } from './agents/site-export/deps';
import { readLastSend } from './agents/site-export/send-ledger';
import { readLastWorkbookId } from './agents/site-export/template-store';

/**
 * У треда есть открытая задача сайта: последняя рабочая книга есть, а выдачи файла по ней не было.
 * Книга, файл по которой уже ушёл сотруднику, - завершённая задача: открытой не считается (новые
 * файлы после неё - новая работа). Сбой чтения состояния - задача считается открытой: модель
 * идёт как раньше, а не отвечает кодом.
 */
export async function hasOpenSiteTask(deps: SiteExportDeps, threadId: string): Promise<boolean> {
  try {
    const workbookId = await readLastWorkbookId(deps, threadId);
    if (workbookId === null) return false;
    return (await readLastSend(deps, workbookId)) === null;
  } catch {
    return true;
  }
}

/** Отпечаток выдач последней книги треда; книги или выдач нет - пустая строка. */
export async function sendSignature(deps: SiteExportDeps, threadId: string): Promise<string> {
  const workbookId = await readLastWorkbookId(deps, threadId);
  if (workbookId === null) return '';
  const send = await readLastSend(deps, workbookId);
  if (send === null) return workbookId;
  return `${workbookId}:${send.revision}:${send.sends}:${send.turnNumber}`;
}
