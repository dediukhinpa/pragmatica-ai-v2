import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { removeTempDirs, tempDir } from '@business-ai/testing';
import type {
  SupplierCrmItem,
  SupplierCrmSyncOptions,
  SupplierCrmSyncResult,
} from '../../src/agents/suppliers/crm-sync';
import {
  CRM_REPORT_EXAMPLES,
  EXIT_ERROR,
  EXIT_INCOMPLETE,
  EXIT_OK,
  crmSyncReportText,
  crmSyncTextPath,
  parseCrmSyncArgs,
  runCrmSyncCommand,
} from '../../src/background-crm-sync';
import type { CrmSuppliersRunOutcome } from '../../src/crm-suppliers-run';

/** Ручная команда прохода по CRM: пробный режим по умолчанию, коды выхода, вывод без данных. */

afterAll(removeTempDirs);

const REPORT_MODE = 0o600;
const PERMISSION_BITS = 0o777;
const SECRET_PHONE = '+79990001122';
const SECRET_EMAIL = 'person@supplier.test';

function item(overrides: Partial<SupplierCrmItem>): SupplierCrmItem {
  return {
    companyId: '10',
    title: 'ООО Пример',
    supplierId: 'sup-10',
    supplierName: 'ООО Пример',
    action: 'enriched',
    fields: ['website'],
    differences: [],
    candidates: [],
    ...overrides,
  };
}

const RESULT: SupplierCrmSyncResult = {
  dryRun: true,
  stoppedBy: 'none',
  needsReview: ['10'],
  passes: 'category-8+companyType-SUPPLIER',
  scanned: 3,
  replayed: 0,
  markerMismatch: 0,
  created: 1,
  enriched: 1,
  unchanged: 1,
  ambiguous: 0,
  skippedOwn: 0,
  noName: 0,
  rejected: 0,
  linkReset: 0,
  linkMismatch: 0,
  conflicts: 0,
  duplicates: 0,
  items: [
    item({ companyId: '11', title: 'ИП Иванов', action: 'created', fields: ['name', 'inn'] }),
    item({ companyId: '12', title: 'ООО Дополненная', fields: ['website', 'kpp'] }),
  ],
  missing: [],
  missingCheck: 'done',
  filterSuspects: [],
  unreadableRows: 0,
  unread: 0,
  overLimit: 0,
  linked: 0,
  newlyMissing: 0,
  boundLegalEntity: 0,
  boundMerged: 0,
  disputed: 0,
};

describe('parseCrmSyncArgs', () => {
  test('минимум: --report; проход пробный, предела по умолчанию нет', () => {
    expect(parseCrmSyncArgs(['--report', '/r/a.json'])).toEqual({
      dryRun: true,
      reportPath: '/r/a.json',
      maxCompanies: undefined,
      pageSize: undefined,
      pauseMs: undefined,
      mergedMapPath: undefined,
    });
  });

  test('запись - только явным --apply', () => {
    expect(parseCrmSyncArgs(['--report', 'a.json', '--apply'])).toMatchObject({ dryRun: false });
    expect(parseCrmSyncArgs(['--report', 'a.json', '--dry-run'])).toMatchObject({ dryRun: true });
  });

  test('--dry-run вместе с --apply - ошибка в любом порядке', () => {
    for (const pair of [
      ['--dry-run', '--apply'],
      ['--apply', '--dry-run'],
    ]) {
      const parsed = parseCrmSyncArgs(['--report', 'a.json', ...pair]);
      expect(parsed).toHaveProperty('error');
      expect('error' in parsed ? parsed.error : '').toContain('несовместимы');
    }
  });

  test('все параметры', () => {
    expect(
      parseCrmSyncArgs([
        '--dry-run',
        '--report',
        '/r/a.json',
        '--max-companies',
        '50',
        '--page-size',
        '25',
        '--pause-ms',
        '0',
      ]),
    ).toMatchObject({ dryRun: true, maxCompanies: 50, pageSize: 25, pauseMs: 0 });
  });

  test('ошибки: нет отчёта, неизвестный аргумент, не число, нет значения', () => {
    for (const argv of [
      [],
      ['--dry-run'],
      ['--apply'],
      ['--report', 'a.json', '--unknown'],
      ['--report', 'a.json', '--max-companies', '0'],
      ['--report', 'a.json', '--max-companies', 'x'],
      ['--report', 'a.json', '--page-size'],
      ['--report', 'a.json', '--pause-ms', '-1'],
    ]) {
      expect(parseCrmSyncArgs(argv)).toHaveProperty('error');
    }
  });

  test('читаемый вид рядом с JSON', () => {
    expect(crmSyncTextPath('/r/a.json')).toBe('/r/a.txt');
    expect(crmSyncTextPath('/r/a')).toBe('/r/a.txt');
  });
});

describe('runCrmSyncCommand', () => {
  async function runOutcome(
    outcome: CrmSuppliersRunOutcome,
    argv: string[] = ['--report', 'a.json'],
  ) {
    const args = parseCrmSyncArgs(argv);
    if ('error' in args) throw new Error(args.error);
    const printed: string[] = [];
    const written: SupplierCrmSyncResult[] = [];
    const seen: SupplierCrmSyncOptions[] = [];
    const code = await runCrmSyncCommand(
      args,
      {
        runner: {
          run: async (options) => {
            seen.push(options);
            return outcome;
          },
        },
        write: (_path, value) => written.push(value),
      },
      (line) => printed.push(line),
    );
    return { code, printed, written, seen };
  }

  const run = (result: SupplierCrmSyncResult, argv?: string[]) =>
    runOutcome({ status: 'done', result }, argv);

  test('конец списка: код 0, отчёт записан, в stdout счётчики и имена полей', async () => {
    const { code, printed, written } = await run(RESULT);
    expect(code).toBe(EXIT_OK);
    expect(written).toEqual([RESULT]);
    const text = printed.join('\n');
    expect(text).toContain('Пробный проход: ничего не записано');
    expect(text).toContain('created: 1');
    expect(text).toContain('enriched.website: 1');
    expect(text).toContain('enriched.kpp: 1');
    expect(text).toContain('needsReview: 1');
    expect(text).not.toContain('[object Object]');
  });

  test('в stdout нет названий компаний и их id', async () => {
    const text = (await run(RESULT)).printed.join('\n');
    for (const secret of ['Иванов', 'Дополненная', 'Пример', '"10"', 'sup-10']) {
      expect(text).not.toContain(secret);
    }
  });

  test('без --apply проход пробный, предел не передаётся; заданное передаётся', async () => {
    expect((await run(RESULT)).seen[0]).toEqual({ dryRun: true });
    const limited = await run(RESULT, ['--report', 'a.json', '--apply', '--max-companies', '7']);
    expect(limited.seen[0]).toEqual({ dryRun: false, maxCompanies: 7 });
  });

  test('остановка по пределу: код 2; нет прав: код 1', async () => {
    expect((await run({ ...RESULT, stoppedBy: 'limit' })).code).toBe(EXIT_INCOMPLETE);
    expect((await run({ ...RESULT, stoppedBy: 'budget' })).code).toBe(EXIT_INCOMPLETE);
    expect((await run({ ...RESULT, stoppedBy: 'access_denied' })).code).toBe(EXIT_ERROR);
  });

  test('идёт другой проход: понятное сообщение, код 2, отчёта нет', async () => {
    const { code, printed, written } = await runOutcome({ status: 'busy' });
    expect(code).toBe(EXIT_INCOMPLETE);
    expect(printed.join('\n')).toContain('Уже идёт другой проход');
    expect(written).toEqual([]);
  });
});

describe('отчёт для владельца', () => {
  test('оба файла читает только владелец, названия есть, контактов нет', async () => {
    const path = join(tempDir(), 'отчёт', 'crm.json');
    const result: SupplierCrmSyncResult = {
      ...RESULT,
      conflicts: 1,
      items: [
        ...RESULT.items,
        item({
          companyId: '13',
          title: 'ООО Различие',
          action: 'unchanged',
          fields: [],
          differences: [
            { field: 'contacts.email', fingerprint: 'f1' },
            // Значение контакта в итоге прохода ошибочно: отчёт всё равно его не покажет.
            {
              field: 'contacts.phone',
              current: SECRET_EMAIL,
              proposed: SECRET_PHONE,
              fingerprint: 'f2',
            },
          ],
        }),
      ],
    };
    const args = parseCrmSyncArgs(['--report', path]);
    if ('error' in args) throw new Error(args.error);
    const runner = { run: async () => ({ status: 'done' as const, result }) };
    expect(await runCrmSyncCommand(args, { runner }, () => undefined)).toBe(EXIT_OK);
    const textPath = crmSyncTextPath(path);
    for (const file of [path, textPath]) {
      expect(statSync(file).mode & PERMISSION_BITS).toBe(REPORT_MODE);
    }
    const text = readFileSync(textPath, 'utf8');
    expect(text).toContain('ПРОБНЫЙ проход');
    expect(text).toContain('ООО Дополненная');
    expect(text).not.toContain(SECRET_EMAIL);
    expect(text).not.toContain(SECRET_PHONE);
  });

  test('примеров не больше предела, остаток назван числом', () => {
    const extra = 3;
    const items = Array.from({ length: CRM_REPORT_EXAMPLES + extra }, (_, index) =>
      item({ companyId: String(index), title: `Компания-${index}`, action: 'created' }),
    );
    const text = crmSyncReportText({ ...RESULT, items, created: items.length });
    expect(text).toContain(`(всего ${items.length})`);
    expect(text).toContain(`и ещё ${extra}`);
    expect(text).not.toContain(`Компания-${CRM_REPORT_EXAMPLES}:`);
  });

  test('пробный и боевой отчёт не перепутать', () => {
    expect(crmSyncReportText(RESULT)).toContain('Было бы создано карточек: 1');
    const applied = crmSyncReportText({ ...RESULT, dryRun: false });
    expect(applied).toContain('С ЗАПИСЬЮ');
    expect(applied).toContain('Создано карточек: 1');
  });
});
