import {
  duplicateReasons,
  findDuplicateKeys,
  type DuplicateKeys,
  type DuplicateMatch,
} from '../../kit/domain/supplier-card';
import { checkSupplierNameForm } from '../../kit/domain/supplier-legal-form';
import type { SupplierRepository } from '../../kit/ports/repositories.owned';
import type { SupplierCardFields } from './card-fields';
import type { SupplierImportReport } from './import-suppliers-file';
import { SUPPLIER_TEMPLATE_EXAMPLE_NAME } from './supplier-template';

/**
 * Проверка разобранных строк поставщиков: примерная строка, строки без названия, подсказка о
 * форме собственности, дубли внутри файла и с базой. Общая для файла-шаблона и новых строк
 * анкеты (.12, п.1): правила у них не должны расходиться. Вынесена отдельно, чтобы анкета
 * не зависела от модуля загрузки шаблона (он сам вызывает анкету).
 */

/** Разобранная строка (шаблона или новой строки анкеты) с номером строки файла. */
export interface ParsedSupplierRow {
  row: number;
  fields: SupplierCardFields;
  /** Мешает записи (нет названия): строка уходит в `invalid`. */
  issues: string[];
  /** Очищенные значения: строка записывается, замечание - в `cleaned`. */
  warnings: string[];
}

function keysOf(fields: SupplierCardFields): DuplicateKeys {
  return findDuplicateKeys({
    name: fields.name ?? '',
    ...(fields.inn === undefined ? {} : { inn: fields.inn }),
    contacts: fields.contacts ?? [],
  });
}

/**
 * Разложить строки по отчёту: `valid`, `duplicates` (повтор внутри файла или совпадение с
 * базой), `invalid`. Порядок строк сохраняется: при повторе в файле первой остаётся верхняя.
 */
export async function checkSupplierRows(
  suppliers: SupplierRepository,
  rows: readonly ParsedSupplierRow[],
): Promise<SupplierImportReport> {
  const report: SupplierImportReport = {
    valid: [],
    duplicates: [],
    invalid: [],
    skippedExamples: 0,
    cleaned: [],
  };
  const seen: Array<{ row: number; keys: DuplicateKeys }> = [];
  for (const { row, fields, issues, warnings: rowWarnings } of rows) {
    if (fields.name === SUPPLIER_TEMPLATE_EXAMPLE_NAME) {
      report.skippedExamples += 1;
      continue;
    }
    if (issues.length > 0) {
      report.invalid.push({ row, issues });
      continue;
    }
    const name = fields.name ?? '';
    // Наименование в карточке не правится: только подсказка в отчёте.
    const warnings = checkSupplierNameForm(name).map((issue) => issue.message);
    if (rowWarnings.length > 0) report.cleaned.push({ row, issues: rowWarnings });
    const keys = keysOf(fields);
    const earlier = seen.find((item) => duplicateReasons(keys, item.keys).length > 0);
    if (earlier !== undefined) {
      const reasons = duplicateReasons(keys, earlier.keys);
      report.duplicates.push({
        row,
        name,
        fields,
        warnings,
        scope: 'file',
        reasons,
        firstRow: earlier.row,
      });
      continue;
    }
    seen.push({ row, keys });
    const matches = await suppliers.findDuplicates({
      name,
      ...(fields.inn === undefined ? {} : { inn: fields.inn }),
      contacts: fields.contacts ?? [],
    });
    const best: DuplicateMatch | undefined = matches[0];
    if (best === undefined) {
      report.valid.push({ row, name, fields, warnings });
    } else {
      report.duplicates.push({
        row,
        name,
        fields,
        warnings,
        scope: 'base',
        reasons: best.reasons,
        targetId: best.supplierId,
        existingName: best.name,
      });
    }
  }
  return report;
}
