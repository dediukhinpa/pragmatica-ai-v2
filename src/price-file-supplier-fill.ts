import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { WorkflowStateStore } from '@business-ai/core';
import {
  FILE_SUPPLIER_BASIS_MAX_CHARS,
  deleteFileSupplier,
  fileSupplierRecordSchema,
  loadFileSupplier,
  saveFileSupplier,
  type FileSupplierRecord,
} from './price-file-supplier';

/**
 * R18 (.82, D23): заполнение итогов разбора файлов прайсов из TSV. Колонки: source_file, name,
 * confidence (high|medium), basis, card_id (может быть пустой). По умолчанию пробный проход:
 * только числа и список, ничего не пишется. С `--apply` перед записью прежние значения уходят в
 * файл копии (по нему `--rollback` возвращает всё как было). Служба скрипт не запускает.
 */

/** Заголовок TSV: порядок колонок фиксирован. */
export const FILL_TSV_HEADER = ['source_file', 'name', 'confidence', 'basis', 'card_id'] as const;

/** Одна строка заполнения: путь файла-источника и итог разбора. */
export interface FillRow {
  sourceFile: string;
  record: FileSupplierRecord;
}

/** Строки TSV и ошибки по ним (номер строки с 1, считая заголовок). */
export interface ParsedFill {
  rows: FillRow[];
  errors: string[];
}

/** Разобрать TSV строго: лишнее и пустое - ошибка строки, а не молчаливый пропуск. */
export function parseFillTsv(text: string): ParsedFill {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  const rows: FillRow[] = [];
  const errors: string[] = [];
  const header = (lines[0] ?? '').split('\t');
  if (FILL_TSV_HEADER.some((name, at) => header[at] !== name)) {
    return { rows, errors: [`строка 1: ожидался заголовок ${FILL_TSV_HEADER.join('\\t')}`] };
  }
  const seen = new Set<string>();
  lines.slice(1).forEach((line, at) => {
    const number = at + 2;
    const cells = line.split('\t');
    if (cells.length !== FILL_TSV_HEADER.length) {
      errors.push(`строка ${number}: ${cells.length} колонок вместо ${FILL_TSV_HEADER.length}`);
      return;
    }
    const [sourceFile = '', name = '', confidence = '', basis = '', cardId = ''] = cells;
    if (sourceFile.trim() === '') {
      errors.push(`строка ${number}: нет пути файла`);
      return;
    }
    if (seen.has(sourceFile)) {
      errors.push(`строка ${number}: файл уже есть выше`);
      return;
    }
    const parsed = fileSupplierRecordSchema.safeParse({
      name,
      confidence,
      basis: basis.slice(0, FILE_SUPPLIER_BASIS_MAX_CHARS),
      ...(cardId.trim() === '' ? {} : { cardId: cardId.trim() }),
    });
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path.join('.') ?? 'запись';
      errors.push(`строка ${number}: ${field} не принята`);
      return;
    }
    seen.add(sourceFile);
    rows.push({ sourceFile, record: parsed.data });
  });
  return { rows, errors };
}

/** Что сделает заполнение с одним файлом. */
export type FillAction = 'add' | 'replace' | 'same' | 'bad_card';

/** Итог прохода: действия по файлам и число каждого. */
export interface FillReport {
  applied: boolean;
  actions: Array<{ sourceFile: string; action: FillAction; name: string }>;
  counts: Record<FillAction, number>;
}

/** Копия прежних значений: по ней откат. `previous: null` - записи не было. */
export interface FillBackup {
  createdAt: string;
  entries: Array<{ sourceFile: string; previous: FileSupplierRecord | null }>;
}

const sameRecord = (a: FileSupplierRecord, b: FileSupplierRecord): boolean =>
  a.name === b.name &&
  a.confidence === b.confidence &&
  a.basis === b.basis &&
  a.cardId === b.cardId;

/** Параметры прохода. */
export interface FillOptions {
  apply: boolean;
  /** Путь файла копии; обязателен с `apply`, существующий файл не перезаписывается. */
  backupPath?: string | undefined;
  /** Есть ли карточка с таким id; строка с несуществующей карточкой не записывается. */
  cardExists: (cardId: string) => Promise<boolean>;
  now: () => Date;
}

/** Пробный или настоящий проход по строкам. */
export async function runFileSupplierFill(
  state: WorkflowStateStore,
  rows: readonly FillRow[],
  options: FillOptions,
): Promise<FillReport> {
  if (options.apply && (options.backupPath === undefined || options.backupPath === '')) {
    throw new Error('для --apply нужен --backup <файл копии>');
  }
  if (options.apply && options.backupPath !== undefined && existsSync(options.backupPath)) {
    throw new Error('файл копии уже существует: он не перезаписывается');
  }
  const counts: Record<FillAction, number> = { add: 0, replace: 0, same: 0, bad_card: 0 };
  const actions: FillReport['actions'] = [];
  const todo: Array<{ row: FillRow; previous: FileSupplierRecord | null }> = [];
  for (const row of rows) {
    const previous = await loadFileSupplier(state, row.sourceFile);
    let action: FillAction;
    if (row.record.cardId !== undefined && !(await options.cardExists(row.record.cardId))) {
      action = 'bad_card';
    } else if (previous === null) action = 'add';
    else action = sameRecord(previous, row.record) ? 'same' : 'replace';
    counts[action] += 1;
    actions.push({ sourceFile: row.sourceFile, action, name: row.record.name });
    if (action === 'add' || action === 'replace') todo.push({ row, previous });
  }
  if (options.apply && options.backupPath !== undefined) {
    const backup: FillBackup = {
      createdAt: options.now().toISOString(),
      entries: todo.map(({ row, previous }) => ({ sourceFile: row.sourceFile, previous })),
    };
    // Копия пишется до первой записи в базу: сбой посреди прохода откатывается по ней.
    writeFileSync(options.backupPath, `${JSON.stringify(backup, null, 2)}\n`, { flag: 'wx' });
    for (const { row } of todo) await saveFileSupplier(state, row.sourceFile, row.record);
  }
  return { applied: options.apply, actions, counts };
}

/** Вернуть значения из копии: прежней записи не было - снять, была - восстановить. */
export async function rollbackFileSupplierFill(
  state: WorkflowStateStore,
  backupPath: string,
): Promise<number> {
  const backup = JSON.parse(readFileSync(backupPath, 'utf8')) as FillBackup;
  for (const entry of backup.entries) {
    if (entry.previous === null) await deleteFileSupplier(state, entry.sourceFile);
    else await saveFileSupplier(state, entry.sourceFile, entry.previous);
  }
  return backup.entries.length;
}

/** Параметры командной строки. */
export interface FillArgs {
  tsv?: string;
  apply: boolean;
  backup?: string;
  rollback?: string;
}

/** Разобрать аргументы; неизвестное - ошибка (опечатка не должна включить запись). */
export function parseFillArgs(argv: readonly string[]): FillArgs | { error: string } {
  const args: FillArgs = { apply: false };
  for (let at = 0; at < argv.length; at += 1) {
    const flag = argv[at];
    if (flag === '--apply') args.apply = true;
    else if (flag === '--tsv' || flag === '--backup' || flag === '--rollback') {
      const value = argv[at + 1];
      if (value === undefined || value.startsWith('--')) {
        return { error: `${flag}: нужно значение` };
      }
      args[flag.slice(2) as 'tsv' | 'backup' | 'rollback'] = value;
      at += 1;
    } else return { error: `неизвестный аргумент: ${flag ?? ''}` };
  }
  if (args.rollback === undefined && args.tsv === undefined) return { error: 'нужен --tsv <файл>' };
  if (args.apply && args.backup === undefined) return { error: '--apply требует --backup <файл>' };
  return args;
}

/** Строки отчёта: числа, затем действия по файлам. */
export function fillReportLines(report: FillReport): string[] {
  const { counts } = report;
  return [
    `${report.applied ? 'ЗАПИСАНО' : 'ПРОБНЫЙ ПРОХОД, ничего не записано'}: ` +
      `добавить ${counts.add}, ` +
      `заменить ${counts.replace}, без изменений ${counts.same}, карточки нет ${counts.bad_card}`,
    ...report.actions.map((item) => `${item.action}\t${item.name}\t${item.sourceFile}`),
  ];
}
