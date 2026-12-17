import { readState } from '@business-ai/core';
import { z } from 'zod';
import type { SiteExportDeps } from '../agents/site-export/deps';
import { TEMPLATE_SEND_NAMESPACE } from '../agents/site-export/send-ledger';
import { loadWorkbook, WORKBOOK_MIME } from '../agents/site-export/template-store';
import { templateFileName } from '../agents/site-export/send-template-file';
import { transferTallyOf } from './site-budget-guard';
import type { SalvageCause } from './model-failure-salvage';
import { workbookOfThread, type SalvageFn, type Salvaged } from './model-failure-salvage';

/**
 * Что сказать сотруднице при сбое модели в середине работы и какой файл отправить. Тексты
 * честные: что произошло, что в файле и что делать дальше. Без кодов и имён инструментов.
 */

const sentRecordSchema = z.object({ revision: z.number().int() });

const NOTHING_TEXT =
  'Работа остановилась из-за сбоя модели, до записи в файл дело не дошло: в файле ничего ' +
  'нового нет. Повторите, пожалуйста, просьбу.';
const PRICES_TEXT =
  'Работа остановилась из-за сбоя модели. Если файл уже пришёл выше, пользуйтесь им: он ' +
  'сохранён до сбоя. Иначе повторите, пожалуйста, просьбу.';

const STEP_LIMIT_TEXT =
  'Шаги этого хода закончились раньше, чем работа: файл неполный.';

/** Что перенесено и откуда продолжить (из журнала переноса книги). */
function progressOf(workbookId: string): string {
  const tally = transferTallyOf(workbookId);
  if (tally === undefined) return '';
  const rest = tally.nextRow === undefined ? '' : ` Продолжу со строки ${tally.nextRow} источника.`;
  const total = tally.dataRows ?? tally.rowsRead;
  const left = Math.max(0, total - tally.rowsRead);
  const leftText = left === 0 ? '' : `, осталось примерно ${left}`;
  return ` Перенесено ${tally.transferred} из ${total} строк источника${leftText}.${rest}`;
}

/** Сколько строк с данными в книге (по первой строке под данными и строке шапки). */
async function filledRows(
  deps: SiteExportDeps,
  bytes: Uint8Array,
  headerRow: number,
): Promise<number | null> {
  if (deps.workbook === undefined) return null;
  try {
    const structure = await deps.workbook.inspect({ bytes, headerRow });
    return Math.max(0, structure.nextRowAfterData - headerRow - 1);
  } catch {
    return null;
  }
}

/** Спасение хода агента «Актуализация сайта»: отправить последнюю сохранённую книгу. */
async function salvageSiteBook(
  deps: SiteExportDeps,
  threadId: string,
  cause: SalvageCause = 'model',
): Promise<Salvaged> {
  const id = workbookOfThread(threadId);
  if (id === undefined) return { outcome: 'no_book', text: NOTHING_TEXT };
  const loaded = await loadWorkbook(deps, id).catch(() => null);
  if (loaded === null || loaded.record.revision === 0) {
    return { outcome: 'nothing_written', text: NOTHING_TEXT };
  }
  const sent = await readState(deps.state, TEMPLATE_SEND_NAMESPACE, id, sentRecordSchema);
  const limited = cause === 'step_limit';
  if (sent !== null && sent.revision === loaded.record.revision) {
    return {
      outcome: 'file_already_sent',
      text: limited
        ? `${STEP_LIMIT_TEXT} Последняя версия файла уже отправлена выше.${progressOf(id)} ` +
          'Напишите «продолжай», и я допишу остальное.'
        : 'Работа остановилась из-за сбоя модели. Последняя версия файла уже отправлена выше: ' +
          'всё, что успело записаться, в ней есть. Напишите «продолжи», и я допишу остальное.',
    };
  }
  const stem = loaded.record.fileName.replace(/\.xlsx$/iu, '');
  const fileName = templateFileName(`${stem} - не дописано`, 'Шаблон сайта - не дописано');
  await deps.chat.sendFile(
    threadId,
    { name: fileName, mimeType: WORKBOOK_MIME, content: loaded.bytes },
    `site-template-salvage:${id}:${loaded.record.revision}`,
  );
  const rows = await filledRows(deps, loaded.bytes, loaded.record.headerRow);
  const count = rows === null ? '' : ` (позиций в нём: ${rows})`;
  return {
    outcome: 'file_sent',
    text: limited
      ? `${STEP_LIMIT_TEXT} Отправляю файл с пометкой «не дописано»${count}.${progressOf(id)} ` +
        'Напишите «продолжай», и я допишу остальное.'
      : 'Работа остановилась из-за сбоя модели на середине, поэтому файл неполный. Отправляю то, ' +
        `что успело записаться${count}: остальное не заполнено. Напишите «продолжи», и я допишу ` +
        'с первой свободной строки.',
  };
}

/** Спасение по агентам: сайт отправляет книгу, прайсы только объясняют (файлы шлёт обёртка). */
export function createFailureSalvage(
  siteDeps: SiteExportDeps,
  ids: { site: string; prices: string },
): SalvageFn {
  return async (agentId, threadId, cause) => {
    if (agentId === ids.site) return salvageSiteBook(siteDeps, threadId, cause);
    if (agentId === ids.prices) return { outcome: 'no_book', text: PRICES_TEXT };
    return undefined;
  };
}

/** Итог хода, в котором исчерпан бюджет результатов: файл не дописан, числа - из журнала. */
async function budgetFinalSite(deps: SiteExportDeps, threadId: string): Promise<Salvaged> {
  const id = workbookOfThread(threadId);
  if (id === undefined) return { outcome: 'no_book', text: NOTHING_TEXT };
  const loaded = await loadWorkbook(deps, id).catch(() => null);
  if (loaded === null || loaded.record.revision === 0) {
    return { outcome: 'nothing_written', text: NOTHING_TEXT };
  }
  const sent = await readState(deps.state, TEMPLATE_SEND_NAMESPACE, id, sentRecordSchema);
  const alreadySent = sent !== null && sent.revision === loaded.record.revision;
  if (!alreadySent) {
    const stem = loaded.record.fileName.replace(/\.xlsx$/iu, '');
    const fileName = templateFileName(`${stem} - не дописано`, 'Шаблон сайта - не дописано');
    await deps.chat.sendFile(
      threadId,
      { name: fileName, mimeType: WORKBOOK_MIME, content: loaded.bytes },
      `site-template-budget:${id}:${loaded.record.revision}`,
    );
  }
  const tally = transferTallyOf(id);
  const rows = await filledRows(deps, loaded.bytes, loaded.record.headerRow);
  const counts =
    tally === undefined
      ? rows === null
        ? ''
        : ` В файле позиций: ${rows}.`
      : ` Перенесено ${tally.transferred} из ${tally.rowsRead} строк источника` +
        (tally.notTransferred > 0 ? `, не перенесено ${tally.notTransferred}.` : '.');
  return {
    outcome: alreadySent ? 'file_already_sent' : 'file_sent',
    text:
      (alreadySent ? 'Файл отправлен выше.' : 'Отправляю файл с пометкой «не дописано».') +
      `${counts} Лимит объёма данных за один ход исчерпан, оставшиеся допоправки (например, ` +
      'дополнительные колонки) не сделаны. Напишите «продолжи», и я допишу остальное.',
  };
}

/** Итог по агентам при исчерпанном бюджете: только агент сайта. */
export function createBudgetFinal(siteDeps: SiteExportDeps, siteId: string): SalvageFn {
  return async (agentId, threadId) =>
    agentId === siteId ? budgetFinalSite(siteDeps, threadId) : undefined;
}
