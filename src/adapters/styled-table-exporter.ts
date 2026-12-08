import { validateTableSheets } from '@business-ai/core';
import type { ExportedFile, TableExporter, TableFormat, TableSheet } from '@business-ai/core';
import { XLSX_MIME } from './xlsx-core';
import { buildStyledXlsx } from './xlsx-table-style';

/**
 * Выгрузка таблиц проекта с оформлением (patch-142). Порт платформы `TableExporter` принимает
 * только значения ячеек, а её сервис документов делает лишь жирную шапку и ширины: xlsx
 * собирается здесь в общем виде проекта (`xlsx-table-style.ts`), csv - платформенным
 * экспортёром как раньше. Подставляется в сборке во все зависимости агентов, поэтому покрывает
 * и общий инструмент `createFile` (он берёт `deps.tableExporter`).
 */

/** Знаки, недопустимые в имени файла, - как у сервиса выгрузки платформы (`safe_file_name`). */
const FILE_NAME_FORBIDDEN = /[^\p{L}\p{N}_.\- ()]/gu;
const FILE_NAME_MAX_CHARS = 120;
const DEFAULT_BASE_NAME = 'export';

/** Имя файла xlsx без пути и служебных знаков - то же, что давал сервис платформы. */
export function xlsxFileName(name: string): string {
  const last = name.split('/').pop() ?? '';
  const base = (last.split('\\').pop() ?? '')
    .replace(FILE_NAME_FORBIDDEN, '_')
    .replace(/^[ .]+|[ .]+$/g, '')
    .replace(/\.xlsx$/i, '');
  const short = Array.from(base).slice(0, FILE_NAME_MAX_CHARS).join('');
  return `${short === '' ? DEFAULT_BASE_NAME : short}.xlsx`;
}

/** Лист без подсказок вида: платформенному экспортёру уходят только поля порта. */
function plainSheet({ name, columns, rows }: TableSheet): TableSheet {
  return { name, columns, rows };
}

export class StyledTableExporter implements TableExporter {
  /** @param csv экспортёр платформы: через него идут файлы csv. */
  constructor(private readonly csv: TableExporter) {}

  async export(
    sheets: readonly TableSheet[],
    format: TableFormat,
    fileName: string,
  ): Promise<ExportedFile> {
    if (format !== 'xlsx') return this.csv.export(sheets.map(plainSheet), format, fileName);
    // Те же пределы, что у сервиса платформы: слишком большая таблица - отказ до сборки.
    validateTableSheets(sheets, format);
    const bytes = buildStyledXlsx(sheets);
    return { fileName: xlsxFileName(fileName), mimeType: XLSX_MIME, bytes };
  }
}

/** Один экспортёр проекта на экспортёр платформы: все агенты получают один и тот же объект. */
const byPlatform = new WeakMap<TableExporter, StyledTableExporter>();

/** Экспортёр проекта поверх платформенного (повторный вызов отдаёт тот же объект). */
export function projectTableExporter(platform: TableExporter): StyledTableExporter {
  if (platform instanceof StyledTableExporter) return platform;
  const known = byPlatform.get(platform);
  if (known !== undefined) return known;
  const created = new StyledTableExporter(platform);
  byPlatform.set(platform, created);
  return created;
}
