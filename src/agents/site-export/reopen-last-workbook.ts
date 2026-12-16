import { z } from 'zod';
import { DomainError, defineTool } from '@business-ai/core';
import type { SiteExportDeps } from './deps';
import { readLastSend } from './send-ledger';
import { loadWorkbook, readLastWorkbookId, requireWorkbook } from './template-store';
import { summarizeStructure, workbookSummarySchema } from './template-summary';

const inputSchema = z.object({});

const outputSchema = z.object({
  /** not_found: в этом чате рабочей книги нет (не создавалась или устарела). */
  status: z.enum(['ok', 'not_found']),
  /** Для not_found: что сказать сотруднику. */
  message: z.string().optional(),
  workbookId: z.string().optional(),
  fileName: z.string().optional(),
  /** Версия книги сейчас (растёт с каждой правкой fillTemplateRows). */
  revision: z.number().int().optional(),
  summary: workbookSummarySchema.optional(),
  /** true: эту книгу уже отправляли сотруднику (в этом или прошлом ходе). */
  alreadySent: z.boolean().optional(),
  /** Версия, ушедшая последней; нет - файл не отправлялся. */
  sentRevision: z.number().int().optional(),
  /** true: после последней отправки книгу правили, у сотрудника старая версия. */
  changedSinceSend: z.boolean().optional(),
});

/**
 * Вернуть последнюю рабочую книгу этого чата: правки к только что отправленному файлу («заполни
 * ещё 30 шт», «поправь цену») идут в неё же, а не в новый шаблон. Без этого модель не знала
 * workbookId прошлого хода и отвечала «пришлите шаблон» (бой site/1952, 16.12).
 */
export const reopenLastWorkbook = defineTool<
  z.infer<typeof inputSchema>,
  z.infer<typeof outputSchema>,
  SiteExportDeps
>({
  name: 'reopenLastWorkbook',
  description:
    'Открыть последнюю рабочую книгу этого чата (ту, что ты заполнял и, возможно, уже ' +
    'отправил сотруднику). Вызывай ПЕРВЫМ, когда сотрудник просит поправить, дополнить или ' +
    'заполнить ещё в файле, который ты только что отправил («заполни ещё 30 шт», «поменяй ' +
    'цену»), и в этом ходе он новый файл не присылал. Вернёт workbookId для ' +
    'readTemplateStructure, fillTemplateRows и sendTemplateFile (новые позиции пиши с ' +
    'первой свободной строки), сводку, alreadySent (файл уже отправлялся) и changedSinceSend. ' +
    'status=not_found - книги в этом чате нет: тогда openChatTemplate (если есть присланный ' +
    'xlsx) или prepareCleanTemplate, и только если и они не дали книги, проси файл.',
  inputSchema,
  outputSchema,
  async execute(_input, deps, context) {
    const workbook = requireWorkbook(deps);
    const notFound = {
      status: 'not_found',
      message:
        'В этом чате нет сохранённой рабочей книги (не создавалась или устарела). Открой ' +
        'присланный xlsx (openChatTemplate) либо чистый шаблон (prepareCleanTemplate).',
    } as const;
    const workbookId = await readLastWorkbookId(deps, context.threadId);
    if (workbookId === null) return notFound;
    let loaded;
    try {
      loaded = await loadWorkbook(deps, workbookId);
    } catch (error) {
      // Указатель пережил книгу (ретенция): честное «нет», а не сбой хода.
      if (error instanceof DomainError && error.code === 'not_found') return notFound;
      throw error;
    }
    const structure = await workbook.inspect({
      bytes: loaded.bytes,
      headerRow: loaded.record.headerRow,
      signal: context.signal,
    });
    const sent = await readLastSend(deps, workbookId);
    return {
      status: 'ok',
      workbookId,
      fileName: loaded.record.fileName,
      revision: loaded.record.revision,
      summary: summarizeStructure(structure),
      alreadySent: sent !== null,
      ...(sent === null
        ? {}
        : { sentRevision: sent.revision, changedSinceSend: loaded.record.revision > sent.revision }),
    };
  },
});
