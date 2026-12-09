import type { ExportedFile, TableExporter } from '@business-ai/core';
import type { ServiceLog } from '@business-ai/core/compose';
import { buildSupplierTemplate, supplierTemplateFile } from '../agents/suppliers/supplier-template';
import { looksLikeZip } from '../outgoing-guard-common';
import { blankWorkbookBytes } from '../template-blank';
import { countTemplateBraces } from '../template-blank-tags';

/** Код ошибки для журнала: только имя класса или код доменной ошибки, без текста. */
function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error as { code: unknown };
    if (typeof code === 'string') return code;
  }
  return error instanceof Error ? error.name : 'unexpected';
}

/**
 * Загрузчик файла-шаблона поставщиков: готовый xlsx по пути из настройки; нет файла или он
 * пуст - шаблон собирается кодом через выгрузку таблиц. Читается при каждой просьбе: файл
 * маленький, а замена файла в образе не требует перезапуска. Путь в журнал не пишется.
 */
export function supplierTemplateLoader(
  path: string,
  tableExporter: TableExporter,
  log: ServiceLog,
): () => Promise<ExportedFile> {
  return async () => {
    try {
      const bytes = await Bun.file(path).bytes();
      // Не zip (старый .xls) - как раньше: метки ищутся только в тексте книги xlsx.
      if (bytes.length > 0 && !looksLikeZip(bytes)) return supplierTemplateFile(bytes);
      if (bytes.length > 0) {
        // patch-147: бланк уходит без сырых меток - `{{...}}` становятся «[ЗАПОЛНИТЬ]». Остались
        // `{{`/`}}` - файл с диска не отдаём, уходит шаблон, собранный кодом (в нём меток нет).
        const blank = blankWorkbookBytes(bytes);
        const left = countTemplateBraces(blank);
        if (left === 0) return supplierTemplateFile(blank);
        log('template_blank_tags_left', { origin: 'supplier_template', count: left });
      }
    } catch (error) {
      log('supplier_template_file_unavailable', { code: errorCodeOf(error) });
    }
    return buildSupplierTemplate(tableExporter);
  };
}
