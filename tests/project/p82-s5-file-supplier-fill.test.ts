import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';

import { loadFileSupplier, saveFileSupplier } from '../../src/price-file-supplier';
import {
  fillReportLines,
  parseFillArgs,
  parseFillTsv,
  rollbackFileSupplierFill,
  runFileSupplierFill,
} from '../../src/price-file-supplier-fill';

/** R18 (.82, D23): заполнение итогов по файлам из TSV: сухой прогон, копия, откат. Синтетика. */

const dir = mkdtempSync(join(tmpdir(), 'p82-fill-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const HEADER = 'source_file\tname\tconfidence\tbasis\tcard_id';
const TSV = [
  HEADER,
  'p/a.xlsx\tОдин\thigh\tимя в папке\tsup-1',
  'p/b.xlsx\tДва\tmedium\tссылка на сайт\t',
  'p/c.xlsx\tТри\thigh\tимя в файле\tsup-missing',
].join('\n');
const now = (): Date => new Date('2026-12-20T12:00:00.000Z');
const cardExists = async (id: string): Promise<boolean> => id !== 'sup-missing';

describe('разбор TSV', () => {
  test('верные строки принимаются', () => {
    const parsed = parseFillTsv(TSV);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[1]?.record.cardId).toBeUndefined();
  });
  for (const [label, text] of [
    ['чужой заголовок', 'a\tb\n1\t2'],
    ['мало колонок', `${HEADER}\np/a.xlsx\tОдин`],
    ['уверенность не из списка', `${HEADER}\np/a.xlsx\tОдин\tlow\tоснование\t`],
    ['пустое имя', `${HEADER}\np/a.xlsx\t\thigh\tоснование\t`],
    ['пустое основание', `${HEADER}\np/a.xlsx\tОдин\thigh\t\t`],
    [
      'файл дважды',
      `${HEADER}\np/a.xlsx\tОдин\thigh\tоснование\t\np/a.xlsx\tДва\thigh\tоснование\t`,
    ],
  ] as const) {
    test(`ошибка: ${label}`, () => {
      expect(parseFillTsv(text).errors.length).toBeGreaterThan(0);
    });
  }
});

describe('аргументы', () => {
  test('без --apply запись не включается', () => {
    expect(parseFillArgs(['--tsv', 'x.tsv'])).toEqual({ apply: false, tsv: 'x.tsv' });
  });
  test('--apply без копии, опечатка и пустое значение - ошибка', () => {
    for (const argv of [['--tsv', 'x', '--apply'], ['--tsv', 'x', '--aply'], ['--tsv'], []]) {
      expect('error' in parseFillArgs(argv)).toBe(true);
    }
  });
});

describe('проход', () => {
  test('по умолчанию ничего не пишет, считает действия', async () => {
    const state = new MemoryWorkflowStateStore();
    const report = await runFileSupplierFill(state, parseFillTsv(TSV).rows, {
      apply: false,
      cardExists,
      now,
    });
    expect(report.counts).toEqual({ add: 2, replace: 0, same: 0, bad_card: 1 });
    expect(await loadFileSupplier(state, 'p/a.xlsx')).toBeNull();
    expect(fillReportLines(report)[0]).toContain('ничего не записано');
  });

  test('--apply без копии отказывает, существующая копия не перезаписывается', async () => {
    const state = new MemoryWorkflowStateStore();
    const rows = parseFillTsv(TSV).rows;
    await expect(
      runFileSupplierFill(state, rows, { apply: true, cardExists, now }),
    ).rejects.toThrow();
    const backupPath = join(dir, 'exists.json');
    await runFileSupplierFill(state, rows, { apply: true, backupPath, cardExists, now });
    await expect(
      runFileSupplierFill(state, rows, { apply: true, backupPath, cardExists, now }),
    ).rejects.toThrow();
  });

  test('запись, повтор без изменений, замена и откат до прежнего', async () => {
    const state = new MemoryWorkflowStateStore();
    await saveFileSupplier(state, 'p/b.xlsx', {
      name: 'Старое',
      confidence: 'high',
      basis: 'было',
    });
    const rows = parseFillTsv(TSV).rows;
    const backupPath = join(dir, 'one.json');
    const done = await runFileSupplierFill(state, rows, {
      apply: true,
      backupPath,
      cardExists,
      now,
    });
    expect(done.counts).toEqual({ add: 1, replace: 1, same: 0, bad_card: 1 });
    expect((await loadFileSupplier(state, 'p/a.xlsx'))?.name).toBe('Один');
    expect((await loadFileSupplier(state, 'p/b.xlsx'))?.name).toBe('Два');
    // Файл с несуществующей карточкой не записан.
    expect(await loadFileSupplier(state, 'p/c.xlsx')).toBeNull();
    expect(existsSync(backupPath)).toBe(true);
    expect(readFileSync(backupPath, 'utf8')).toContain('Старое');

    const again = await runFileSupplierFill(state, rows, { apply: false, cardExists, now });
    expect(again.counts).toEqual({ add: 0, replace: 0, same: 2, bad_card: 1 });

    expect(await rollbackFileSupplierFill(state, backupPath)).toBe(2);
    expect(await loadFileSupplier(state, 'p/a.xlsx')).toBeNull();
    expect((await loadFileSupplier(state, 'p/b.xlsx'))?.name).toBe('Старое');
  });
});
