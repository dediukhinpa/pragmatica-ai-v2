import { z } from 'zod';
import { DomainError } from '@business-ai/core';
import { TEMPLATE_DEFAULT_HEADER_ROW } from '../../kit/ports/template-workbook.owned';
import { defineTool } from '@business-ai/core';
import { listChatFiles, readChatFileBytes } from '../order-calc/chat-file-bytes';
import { recordWorkOwner } from '@business-ai/core';
import { workSubject } from '../shared/work-owner.owned';
import type { SiteExportDeps } from './deps';
import {
  newWorkbookId,
  requireWorkbook,
  saveWorkbook,
  TEMPLATE_WORKBOOK_MAX_BYTES,
} from './template-store';
import { checkAgainstDisk, templateCheckSchema } from './template-source';
import { summarizeStructure, workbookSummarySchema } from './template-summary';
import {
  chatFileKindSchema,
  classifyChatWorkbook,
  readDiskStructure,
  SOURCE_HINT,
} from './template-kind';
import { XLS_EXTENSION, isXlsName, xlsAsXlsx } from './xls-template';

const XLSX_EXTENSION = '.xlsx';

const inputSchema = z.object({
  /** Имя файла из чата; можно не задавать, если в чате один файл xlsx. */
  name: z.string().min(1).optional(),
  /** Номер файла в списке чата (с 1), если по имени не выбрать. */
  index: z.number().int().min(1).optional(),
  /** Строка с заголовками колонок; по умолчанию 11, как в шаблоне сайта. */
  headerRow: z.number().int().min(1).optional(),
});

const outputSchema = z.object({
  status: z.enum(['ok', 'not_configured', 'not_found', 'ambiguous', 'failed', 'not_xlsx']),
  /** Для не-ok: что сказать сотруднику. */
  message: z.string().optional(),
  /** Файлы чата (not_found) или подходящие файлы (ambiguous). */
  files: z.array(z.string()).optional(),
  /**
   * Решение кода (этап 196): template - файл с шапкой и жёлтыми колонками шаблона, работай с
   * workbookId; source - это прайс или список позиций, workbookId нет: шаблон бери
   * prepareCleanTemplate, а файл читай readChatAttachments.
   */
  kind: chatFileKindSchema.optional(),
  /** Что делать дальше (для kind=source) и почему файл так определён. */
  hint: z.string().optional(),
  workbookId: z.string().optional(),
  fileName: z.string().optional(),
  summary: workbookSummarySchema.optional(),
  /** Сверка с шаблоном на диске: без неё о «другой версии» говорить нельзя. */
  templateCheck: templateCheckSchema.optional(),
  /** Предупреждения к результату (например, из нескольких xlsx взят последний). */
  warnings: z.array(z.string()).optional(),
});

/**
 * Открыть xlsx, присланный сотрудником в чат, как рабочую книгу: БЕЗ очистки. Агент дополняет
 * файл с первой свободной строки и не затирает чужие значения.
 */
export const openChatTemplate = defineTool<
  z.infer<typeof inputSchema>,
  z.infer<typeof outputSchema>,
  SiteExportDeps
>({
  name: 'openChatTemplate',
  description:
    'Открыть xlsx, который сотрудник прислал в чат. Код сам решает, что это: kind=template - ' +
    'шаблон сайта или частично заполненный файл, открыт как рабочая книга (workbookId); ' +
    'kind=source - прайс или список позиций БЕЗ шапки шаблона: workbookId нет, сразу ' +
    'prepareCleanTemplate (шаблон с диска, без вопросов), а присланный файл читай ' +
    'readChatAttachments как источник позиций (см. hint). ' +
    'Для template файл НЕ очищается: пиши с первой свободной строки, чужие значения не ' +
    'затирай. Вернёт workbookId для readTemplateStructure, fillTemplateRows и ' +
    'sendTemplateFile. name или index выбирают файл, если их в чате несколько; не заданы - ' +
    'берётся последний присланный xlsx и в warnings идёт предупреждение (не спрашивай до ' +
    'выдачи, вынеси его в итог). Старый .xls тоже открывается (код переводит его в xlsx). ' +
    'templateCheck сверяет файл с шаблоном на диске: «другая версия» можно говорить только ' +
    'при diskTemplate=differs. ' +
    'Другие форматы (pdf, docx, фото) читай ' +
    'readChatAttachments: это материал по позициям, а не шаблон.',
  inputSchema,
  outputSchema,
  async execute(input, deps, context) {
    const workbook = requireWorkbook(deps);
    const selector = { name: input.name, index: input.index, extension: XLSX_EXTENSION };
    let file = await readChatFileBytes(deps, context, selector);
    // patch-172: xlsx в чате нет - шаблоном может быть старый .xls (откроется через перевод).
    if (file.status === 'not_found' && input.name === undefined && input.index === undefined) {
      file = await readChatFileBytes(deps, context, { extension: XLS_EXTENSION });
    }
    const warnings: string[] = [];
    if (file.status === 'ambiguous') {
      // Вопрос «какой файл» задерживал бы результат: берём последний присланный и предупреждаем.
      const wanted = input.name?.trim().toLowerCase();
      const suitable = listChatFiles(deps, context.threadId).filter((item) =>
        wanted !== undefined && wanted !== ''
          ? item.name.toLowerCase() === wanted
          : item.name.toLowerCase().endsWith(XLSX_EXTENSION),
      );
      const latest = suitable[suitable.length - 1];
      if (latest !== undefined) {
        file = await readChatFileBytes(deps, context, { index: latest.index });
        warnings.push(
          `В чате было несколько xlsx (${suitable.length}), взят последний: ${latest.name}.`,
        );
      }
    }
    switch (file.status) {
      case 'not_configured':
        return {
          status: 'not_configured',
          message: 'Чтение файлов чата не подключено. Скажи собеседнику: «Вставьте, пожалуйста, данные текстом».',
        };
      case 'not_found':
        return {
          status: 'not_found',
          message: 'В чате нет подходящего файла xlsx. Скажи собеседнику: «Пришлите, пожалуйста, файл xlsx».',
          files: file.available,
        };
      case 'ambiguous':
        return {
          status: 'ambiguous',
          message: 'В чате несколько файлов xlsx: спроси, какой взять.',
          files: file.candidates,
        };
      case 'failed':
        return { status: 'failed', fileName: file.name, message: file.message };
      case 'ok':
        break;
    }
    if (file.bytes.length > TEMPLATE_WORKBOOK_MAX_BYTES) {
      return {
        status: 'failed',
        fileName: file.name,
        message: 'Файл слишком велик для обработки (около 6 МБ). Попроси файл поменьше.',
      };
    }
    let bytes = file.bytes;
    let fileName = file.name;
    const convertedFromXls = isXlsName(file.name);
    if (isXlsName(file.name)) {
      const converted = await xlsAsXlsx(deps, file.name, file.bytes);
      if (!converted.ok) return { status: 'not_xlsx', fileName: file.name, message: converted.message };
      bytes = converted.bytes;
      fileName = converted.fileName;
      warnings.push(
        `Файл ${file.name} в старом формате .xls открыт как ${fileName}: значения и строки те же, ` +
          'оформление исходного файла (цвета, ширины, списки) не перенесено.',
      );
    }
    const headerRow = input.headerRow ?? TEMPLATE_DEFAULT_HEADER_ROW;
    let structure;
    try {
      structure = await workbook.inspect({ bytes, headerRow, signal: context.signal });
    } catch (error) {
      // Повреждённый или не xlsx файл - обычная ситуация, а не сбой сервиса.
      if (error instanceof DomainError && error.code === 'invalid_input') {
        return {
          status: 'not_xlsx',
          fileName: file.name,
          message: 'Файл не читается как xlsx (повреждён или другой формат).',
        };
      }
      throw error;
    }
    // Этап 196: прайс без шапки шаблона - источник данных, а не рабочая книга. Книгу не
    // создаём, чтобы модель не принимала его за шаблон и не просила «пришлите шаблон».
    const disk = convertedFromXls ? undefined : await readDiskStructure(deps, headerRow);
    const decision = classifyChatWorkbook(structure, disk);
    if (decision.kind === 'source') {
      return {
        status: 'ok',
        kind: 'source',
        fileName,
        summary: summarizeStructure(structure),
        hint: `${SOURCE_HINT} Причина: ${decision.reason}.`,
        ...(warnings.length === 0 ? {} : { warnings }),
      };
    }
    const workbookId = newWorkbookId(context.threadId, context.operationId);
    await saveWorkbook(deps, workbookId, {
      bytes,
      fileName,
      source: 'chat_file',
      headerRow,
      revision: 0,
      written: [],
    }, undefined, context.threadId);
    await recordWorkOwner(deps.state, workSubject.export(workbookId), context);
    return {
      status: 'ok',
      kind: 'template',
      workbookId,
      fileName,
      summary: summarizeStructure(structure),
      templateCheck: await checkAgainstDisk(deps, bytes, !convertedFromXls),
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  },
});
