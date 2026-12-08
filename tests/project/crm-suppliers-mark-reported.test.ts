import { describe, expect, test } from 'bun:test';
import { FixedClock, MemoryWorkflowStateStore } from '@business-ai/adapters';
import type { ChatMessage } from '@business-ai/core';
import type {
  SupplierCrmItem,
  SupplierCrmSyncOptions,
  SupplierCrmSyncResult,
} from '../../src/agents/suppliers/crm-sync';
import {
  BACKGROUND_COMMAND_NAMES,
  runBackgroundCommand,
  type BackgroundCommandEnv,
} from '../../src/background-cli';
import { crmSyncReportText, runCrmMarkCommand } from '../../src/background-crm-sync';
import type { BackgroundCommands } from '../../src/background-wiring';
import { CRM_UNREPORTED_DIFFERENCE_FIELDS, crmFindingsOf } from '../../src/crm-suppliers-findings';
import {
  CRM_REPORTED_NAMESPACE,
  markCrmDifferencesReported,
  sendCrmReport,
} from '../../src/crm-suppliers-report';
import type { CrmSuppliersRunOutcome } from '../../src/crm-suppliers-run';
import { buildCrmUnmatchedReport } from '../../src/crm-suppliers-unmatched';

/**
 * patch-139: название не уходит руководителю (остаётся в JSON и Word ручной команды); отметка
 * текущих расхождений показанными перед включением ночного прохода.
 */

const TIMEZONE = 'Europe/Moscow';
const THREAD = 'prices/15';
const REPORTED_LIMIT = 500;
const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_INCOMPLETE = 2;
const NOW = new Date('2026-12-08T17:00:00Z');
const LATER = new Date('2026-12-09T17:00:00Z');

function resultOf(overrides: Partial<SupplierCrmSyncResult> = {}): SupplierCrmSyncResult {
  return {
    dryRun: false,
    stoppedBy: 'none',
    needsReview: [],
    passes: 'companyType-SUPPLIER',
    scanned: 3,
    replayed: 0,
    markerMismatch: 0,
    created: 0,
    enriched: 0,
    unchanged: 3,
    ambiguous: 0,
    skippedOwn: 0,
    noName: 0,
    rejected: 0,
    linkReset: 0,
    linkMismatch: 0,
    conflicts: 0,
    duplicates: 0,
    items: [],
    missing: [],
    missingCheck: 'done',
    filterSuspects: [],
    unreadableRows: 0,
    unread: 0,
    overLimit: 0,
    linked: 3,
    newlyMissing: 0,
    boundLegalEntity: 0,
    boundMerged: 0,
    disputed: 0,
    ...overrides,
  };
}

type Difference = SupplierCrmItem['differences'][number];

const website = (fingerprint = 'w1'): Difference => ({
  field: 'website',
  current: 'https://a.test',
  proposed: 'https://b.test',
  fingerprint,
});
const name = (fingerprint = 'n1'): Difference => ({
  field: 'name',
  current: 'Марка Альфа',
  proposed: 'ООО «Альфа Производство»',
  fingerprint,
});
const contacts = (fingerprint = 'c1'): Difference => ({ field: 'contacts', fingerprint });

function item(id: string, differences: Difference[], extra: Partial<SupplierCrmItem> = {}) {
  const value: SupplierCrmItem = {
    companyId: id,
    title: `Завод ${id}`,
    action: 'unchanged',
    supplierId: `sup-${id}`,
    supplierName: `Завод ${id}`,
    fields: [],
    differences,
    candidates: [],
    ...extra,
  };
  return value;
}

/** Результат на бою: расхождения по сайту, контактам и названию. */
function differencesResult(fingerprint = 'w1'): SupplierCrmSyncResult {
  return resultOf({
    items: [
      item('1', [website(fingerprint), name()]),
      item('2', [contacts(), name('n2')]),
      item('3', [name('n3')]),
    ],
  });
}

/** Чат, который запоминает сообщения. */
class RecordingChat {
  readonly sent: string[] = [];
  async reply(_threadId: string, message: ChatMessage): Promise<void> {
    this.sent.push(message.text);
  }
}

function reportDeps(state: MemoryWorkflowStateStore, chat = new RecordingChat(), now = NOW) {
  return { state, clock: new FixedClock(now), timezone: TIMEZONE, chat, threadId: THREAD };
}

async function reported(state: MemoryWorkflowStateStore): Promise<string[]> {
  const entries = await state.list(CRM_REPORTED_NAMESPACE, null, REPORTED_LIMIT);
  return entries.map(({ key }) => key).sort();
}

describe('название не уходит руководителю', () => {
  test('расхождения name нет в пунктах отчёта; сайт и контакты остаются', () => {
    expect(CRM_UNREPORTED_DIFFERENCE_FIELDS.has('name')).toBe(true);
    const keys = crmFindingsOf(differencesResult()).map(({ key }) => key);
    expect(keys).toEqual(['difference:1:website', 'difference:2:contacts']);
  });

  test('ночной отчёт: только название - ничего не отправляется и не помечается', async () => {
    const state = new MemoryWorkflowStateStore();
    const chat = new RecordingChat();
    const result = resultOf({ items: [item('3', [name()])] });
    const outcome = await sendCrmReport(reportDeps(state, chat), result);
    expect(outcome.status).toBe('nothing_new');
    expect(chat.sent).toEqual([]);
    expect(await reported(state)).toEqual([]);
  });

  test('ночной отчёт с сайтом: в тексте нет расхождения по названию', async () => {
    const chat = new RecordingChat();
    await sendCrmReport(reportDeps(new MemoryWorkflowStateStore(), chat), differencesResult());
    const text = chat.sent.join('\n');
    expect(text).toContain('https://b.test');
    expect(text).not.toContain('Альфа');
  });

  test('читаемый отчёт ручной команды - без названия; Word - все расхождения', () => {
    const result = differencesResult();
    expect(crmSyncReportText(result)).not.toContain('Альфа');
    const word = buildCrmUnmatchedReport(result);
    const section = word.sections.find(({ heading }) => heading.startsWith('5. '));
    expect(section?.heading).toContain('(5)');
    const rows = section?.table?.rows ?? [];
    expect(rows.map((row) => row[2])).toEqual(['1', '1', '2', '2', '3']);
    expect(rows.flat().join('\n')).toContain('ООО «Альфа Производство»');
  });
});

describe('отметка расхождений показанными', () => {
  test('пробно - только числа по полям, ничего не записано', async () => {
    const state = new MemoryWorkflowStateStore();
    const outcome = await markCrmDifferencesReported(
      reportDeps(state),
      differencesResult(),
      false,
    );
    expect(outcome.marked).toBe(2);
    expect([...outcome.byField]).toEqual([
      ['website', 1],
      ['contacts', 1],
    ]);
    expect(await reported(state)).toEqual([]);
  });

  test('после отметки ночной отчёт на том же результате: nothing_new, в чат ничего', async () => {
    const state = new MemoryWorkflowStateStore();
    const result = differencesResult();
    await markCrmDifferencesReported(reportDeps(state), result, true);
    expect(await reported(state)).toEqual(['difference:1:website', 'difference:2:contacts']);
    const chat = new RecordingChat();
    const outcome = await sendCrmReport(reportDeps(state, chat, LATER), result);
    expect(outcome).toEqual({ status: 'nothing_new', sent: 0, pending: 0 });
    expect(chat.sent).toEqual([]);
  });

  test('отметка по пробному проходу годится для ночного: ключи и отпечатки те же', async () => {
    const state = new MemoryWorkflowStateStore();
    const dry = { ...differencesResult(), dryRun: true };
    await markCrmDifferencesReported(reportDeps(state), dry, true);
    const chat = new RecordingChat();
    const outcome = await sendCrmReport(reportDeps(state, chat, LATER), differencesResult());
    expect(outcome.status).toBe('nothing_new');
  });

  test('повтор ничего не меняет: не перезаписывает и отметку времени', async () => {
    const state = new MemoryWorkflowStateStore();
    await markCrmDifferencesReported(reportDeps(state), differencesResult(), true);
    const before = await state.list(CRM_REPORTED_NAMESPACE, null, REPORTED_LIMIT);
    const again = await markCrmDifferencesReported(
      reportDeps(state, new RecordingChat(), LATER),
      differencesResult(),
      true,
    );
    expect(again).toMatchObject({ marked: 0, already: 2 });
    expect(await state.list(CRM_REPORTED_NAMESPACE, null, REPORTED_LIMIT)).toEqual(before);
  });

  test('изменившееся после отметки расхождение приходит в ночном отчёте', async () => {
    const state = new MemoryWorkflowStateStore();
    await markCrmDifferencesReported(reportDeps(state), differencesResult('w1'), true);
    const chat = new RecordingChat();
    const outcome = await sendCrmReport(reportDeps(state, chat, LATER), differencesResult('w2'));
    expect(outcome).toMatchObject({ status: 'sent', sent: 1 });
  });

  test('только «difference»: проблемы, решения, пропавшие, вопросы не трогаются', async () => {
    const state = new MemoryWorkflowStateStore();
    const result = resultOf({
      unreadableRows: 1,
      needsReview: ['4'],
      items: [
        item('1', [website()]),
        item('4', [], {
          action: 'ambiguous',
          supplierId: null,
          supplierName: null,
          candidates: [
            { supplierId: 'sup-a', supplierName: 'Карточка А' },
            { supplierId: 'sup-b', supplierName: 'Карточка Б' },
          ],
        }),
        item('5', [], { action: 'created', clarify: ['type'] }),
      ],
      missing: [{ companyId: '6', supplierId: 'sup-6', supplierName: 'Завод 6' }],
    });
    await markCrmDifferencesReported(reportDeps(state), result, true);
    expect(await reported(state)).toEqual(['difference:1:website']);
    const chat = new RecordingChat();
    const outcome = await sendCrmReport(reportDeps(state, chat, LATER), result);
    expect(outcome).toMatchObject({ status: 'sent', sent: 4 });
    expect(chat.sent.join('\n')).not.toContain('https://b.test');
  });
});

describe('команда crm-suppliers-mark-reported', () => {
  /** Проход: всегда отдаёт заданный итог и запоминает параметры запуска. */
  function runner(outcome: CrmSuppliersRunOutcome) {
    const calls: SupplierCrmSyncOptions[] = [];
    return {
      calls,
      run: async (options: SupplierCrmSyncOptions): Promise<CrmSuppliersRunOutcome> => {
        calls.push(options);
        return outcome;
      },
    };
  }

  async function run(
    argv: readonly string[],
    outcome: CrmSuppliersRunOutcome,
    state = new MemoryWorkflowStateStore(),
    env: BackgroundCommandEnv = { bitrix24Configured: true, ownCompanyRequisitesConfigured: true },
  ) {
    const pass = runner(outcome);
    const commands = { crmPass: pass, crmState: state } as unknown as BackgroundCommands;
    const out: string[] = [];
    const code = await runBackgroundCommand(
      'crm-suppliers-mark-reported',
      argv,
      commands,
      env,
      (line) => out.push(line),
    );
    return { code, out, calls: pass.calls, state };
  }

  const done = (result = differencesResult()): CrmSuppliersRunOutcome => ({
    status: 'done',
    result: { ...result, dryRun: true },
  });

  test('пробно: проход без записи карточек, только числа и имена полей', async () => {
    const { code, out, calls, state } = await run([], done());
    expect(BACKGROUND_COMMAND_NAMES).toContain('crm-suppliers-mark-reported');
    expect(code).toBe(EXIT_OK);
    expect(calls).toEqual([{ dryRun: true }]);
    expect(out).toContain('  wouldMark: 2');
    expect(out).toContain('  wouldMark.website: 1');
    expect(await reported(state)).toEqual([]);
    const text = out.join('\n');
    for (const secret of ['Завод', 'Альфа', 'a.test', 'b.test']) expect(text).not.toContain(secret);
  });

  test('--apply: отмечено; проход всё равно пробный', async () => {
    const { code, out, calls, state } = await run(['--apply'], done());
    expect(code).toBe(EXIT_OK);
    expect(calls).toEqual([{ dryRun: true }]);
    expect(out).toContain('  marked: 2');
    expect(await reported(state)).toEqual(['difference:1:website', 'difference:2:contacts']);
  });

  test('занято, нет прав, список не целиком, лишний аргумент, нет настроек', async () => {
    expect((await run(['--apply'], { status: 'busy' })).code).toBe(EXIT_INCOMPLETE);
    const denied = done(resultOf({ stoppedBy: 'access_denied', items: [] }));
    const refused = await run(['--apply'], denied);
    expect(refused.code).toBe(EXIT_ERROR);
    const partial = await run(['--apply'], done({ ...differencesResult(), stoppedBy: 'budget' }));
    expect(partial.code).toBe(EXIT_INCOMPLETE);
    expect(await reported(partial.state)).toHaveLength(2);
    expect((await run(['--force'], done())).code).toBe(EXIT_ERROR);
    const noPortal = { bitrix24Configured: false, ownCompanyRequisitesConfigured: true };
    const missing = await run(['--apply'], done(), new MemoryWorkflowStateStore(), noPortal);
    expect(missing.code).toBe(EXIT_ERROR);
    expect(missing.calls).toEqual([]);
  });

  test('без прохода или состояния в сборке - отказ', async () => {
    const env = { bitrix24Configured: true, ownCompanyRequisitesConfigured: true };
    const code = await runBackgroundCommand(
      'crm-suppliers-mark-reported',
      [],
      { crmPass: runner(done()) } as unknown as BackgroundCommands,
      env,
      () => undefined,
    );
    expect(code).toBe(EXIT_ERROR);
  });

  test('функция команды напрямую: пробный проход и печать без названий', async () => {
    const out: string[] = [];
    const state = new MemoryWorkflowStateStore();
    const pass = runner(done());
    const code = await runCrmMarkCommand(
      { apply: false },
      { runner: pass, state, clock: new FixedClock(NOW) },
      (line) => out.push(line),
    );
    expect(code).toBe(EXIT_OK);
    expect(out[0]).toContain('ПРОБНО');
  });
});
