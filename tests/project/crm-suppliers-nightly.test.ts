import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
  FixedClock,
  MemoryChatChannel,
  MemoryCrm,
  MemoryWorkflowStateStore,
  type PgClient,
} from '@business-ai/adapters';
import type { ChatMessage, JsonValue, WorkflowStateStore } from '@business-ai/core';
import { composeProduction, loadProductionConfig, removeTempDirs } from '@business-ai/testing';
import type { ProductionConfig } from '@business-ai/core/compose';
import { pragmatikaProject, type PragmatikaConfig } from '../../src';
import { buildCrmSupplierPorts } from '../../src/adapters/crm-supplier-ports';
import { MemoryRunLock, type RunLease, type RunLock } from '../../src/adapters/run-lock';
import type {
  SupplierCrmItem,
  SupplierCrmSyncOptions,
  SupplierCrmSyncResult,
} from '../../src/agents/suppliers/crm-sync';
import {
  CRM_SUPPLIERS_LOCK,
  createCrmSuppliersRunner,
  type CrmSuppliersRunOutcome,
} from '../../src/crm-suppliers-run';
import {
  CRM_SUPPLIERS_NIGHTLY_BUDGET_MS,
  runCrmSuppliersNightly,
} from '../../src/crm-suppliers-nightly';
import {
  CRM_REPORTED_NAMESPACE,
  CRM_REPORT_MAX_CHARS,
  CRM_REPORT_MAX_PARTS,
  sendCrmReport,
} from '../../src/crm-suppliers-report';
import { clearPragmatikaRuntime, pragmatikaRuntime } from '../../src/runtime';
import { PROJECT_SCHEDULES, SUPPLIER_CRM_SYNC_JOB } from '../../src/schedules';
import { FakeCrmPortal } from './crm-portal-fake';
import { nullDb, pragmatikaEnv } from './support';
import { allCards, build, company, seed } from '../agents/suppliers-crm-sync-support';
import { INN_ALPHA, INN_BETA } from '../agents/suppliers-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** Запуск прохода с блокировкой, ночной тик, отчёт и пробный проход без единой записи. */

const TIMEZONE = 'Europe/Moscow';
const HOUR = 3;
const THREAD = 'prices/15';
const MAX_PERCENT = 10;
const FAST_RENEW_MS = 5;
const LONG_MS = 60_000;
const REPORTED_LIMIT = 500;

type Log = Array<{ event: string; fields: Record<string, unknown> }>;

function logTo(log: Log) {
  return (event: string, fields: Record<string, unknown> = {}): void => {
    log.push({ event, fields });
  };
}

const eventsOf = (log: Log): string[] => log.map(({ event }) => event);

function resultOf(overrides: Partial<SupplierCrmSyncResult> = {}): SupplierCrmSyncResult {
  return {
    dryRun: false,
    stoppedBy: 'none',
    needsReview: [],
    passes: 'companyType-SUPPLIER',
    scanned: 1,
    replayed: 0,
    markerMismatch: 0,
    created: 0,
    enriched: 0,
    unchanged: 1,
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
    linked: 1,
    newlyMissing: 0,
    boundLegalEntity: 0,
    boundMerged: 0,
    disputed: 0,
    ...overrides,
  };
}

/** Компания, у которой сайт в CRM расходится с карточкой. */
function differing(id: string, fingerprint = 'f1', title = `Завод ${id}`): SupplierCrmItem {
  return {
    companyId: id,
    title,
    action: 'unchanged',
    supplierId: `sup-${id}`,
    supplierName: title,
    fields: [],
    differences: [
      { field: 'website', current: 'a.test', proposed: 'b.test', fingerprint },
    ],
    candidates: [],
  };
}

describe('блокировка в памяти', () => {
  test('занята - отказ; чужую не снимает и не продлевает', async () => {
    let now = 0;
    const lock = new MemoryRunLock(() => now);
    const first = await lock.acquire('job', LONG_MS);
    expect(first).not.toBeNull();
    expect(await lock.acquire('job', LONG_MS)).toBeNull();
    expect(await lock.acquire('other', LONG_MS)).not.toBeNull();
    expect(await first?.renew(LONG_MS)).toBe(true);
    now += LONG_MS;
    const second = await lock.acquire('job', LONG_MS);
    expect(second).not.toBeNull();
    expect(await first?.renew(LONG_MS)).toBe(false);
    await first?.release();
    expect(await lock.acquire('job', LONG_MS)).toBeNull();
    await second?.release();
    expect(await lock.acquire('job', LONG_MS)).not.toBeNull();
  });
});

describe('запуск прохода', () => {
  test('занято: ничего не читается и не пишется, в журнале supplier_crm_sync_busy', async () => {
    const log: Log = [];
    const world = build();
    world.crm.set(company(1, 1));
    const lock = new MemoryRunLock();
    await lock.acquire(CRM_SUPPLIERS_LOCK, LONG_MS);
    const runner = createCrmSuppliersRunner({
      pass: world.deps,
      lock,
      missingMaxPercent: MAX_PERCENT,
      log: logTo(log),
    });
    let asked = false;
    const outcome = await runner.run({ pauseMs: 0 }, async () => (asked = true));
    expect(outcome).toEqual({ status: 'busy' });
    expect(asked).toBe(false);
    expect(await allCards(world)).toEqual([]);
    expect(eventsOf(log)).toEqual(['supplier_crm_sync_busy']);
  });

  test('отказ beforeRun: проход не идёт, а блокировка снята', async () => {
    const world = build();
    world.crm.set(company(1, 1));
    const lock = new MemoryRunLock();
    const runner = createCrmSuppliersRunner({
      pass: world.deps,
      lock,
      missingMaxPercent: MAX_PERCENT,
    });
    expect(await runner.run({ pauseMs: 0 }, async () => false)).toEqual({ status: 'skipped' });
    expect(await allCards(world)).toEqual([]);
    expect(await lock.acquire(CRM_SUPPLIERS_LOCK, LONG_MS)).not.toBeNull();
  });

  test('после прохода и после ошибки блокировка снята, ошибка не потеряна', async () => {
    const world = build();
    world.crm.set(company(1, 1));
    const lock = new MemoryRunLock();
    const deps = { lock, missingMaxPercent: MAX_PERCENT };
    const runner = createCrmSuppliersRunner({ ...deps, pass: world.deps });
    expect((await runner.run({ pauseMs: 0 })).status).toBe('done');
    const failing = runner.run({ pauseMs: 0 }, async () => {
      throw new Error('сбой базы');
    });
    await expect(failing).rejects.toThrow('сбой базы');
    expect(await lock.acquire(CRM_SUPPLIERS_LOCK, LONG_MS)).not.toBeNull();
  });

  /** Блокировка, у которой продление отвечает заданным образом. */
  function lockWith(renew: RunLease['renew'], release: RunLease['release']): RunLock {
    return { acquire: async () => ({ renew, release }) };
  }

  test.each([
    ['заняли', async (): Promise<boolean> => false],
    ['база недоступна', async (): Promise<boolean> => Promise.reject(new Error('нет базы'))],
  ])('посреди прохода блокировка потеряна (%s): проход остановлен, дальше нет записей', async (
    _name,
    renew,
  ) => {
    const log: Log = [];
    const world = build();
    for (let id = 1; id <= 3; id += 1) world.crm.set(company(id, id));
    const runner = createCrmSuppliersRunner({
      // Пауза между порциями заведомо дольше, чем нужно, чтобы заметить потерю блокировки.
      pass: { ...world.deps, sleep: () => Bun.sleep(FAST_RENEW_MS * 10) },
      lock: lockWith(renew, async () => undefined),
      missingMaxPercent: MAX_PERCENT,
      log: logTo(log),
      renewMs: FAST_RENEW_MS,
    });
    const outcome = await runner.run({ pageSize: 1, pauseMs: 1 });
    expect(outcome).toMatchObject({ status: 'done', result: { stoppedBy: 'cancelled' } });
    expect((await allCards(world)).length).toBeLessThan(3);
    expect(eventsOf(log).filter((event) => event === 'supplier_crm_sync_lock_lost')).toHaveLength(
      1,
    );
  });

  test('долгий проход продлевает блокировку; сбой снятия итог не теряет', async () => {
    const log: Log = [];
    const world = build();
    for (let id = 1; id <= 2; id += 1) world.crm.set(company(id, id));
    let renewed = 0;
    const runner = createCrmSuppliersRunner({
      pass: { ...world.deps, sleep: () => Bun.sleep(FAST_RENEW_MS * 10) },
      lock: lockWith(
        async () => {
          renewed += 1;
          return true;
        },
        async () => Promise.reject(new Error('нет базы')),
      ),
      missingMaxPercent: MAX_PERCENT,
      log: logTo(log),
      renewMs: FAST_RENEW_MS,
    });
    const outcome = await runner.run({ pageSize: 1, pauseMs: 1 });
    expect(outcome).toMatchObject({ status: 'done', result: { stoppedBy: 'none', created: 2 } });
    expect(renewed).toBeGreaterThan(0);
    expect(eventsOf(log)).toContain('supplier_crm_sync_unlock_failed');
    expect(eventsOf(log)).not.toContain('supplier_crm_sync_lock_lost');
  });

  test('порог пропажи берётся из настройки, даже если параметр передан пустым', async () => {
    const linked = 10;
    const missing = 6;
    for (const [missingMaxPercent, check] of [
      [MAX_PERCENT, 'suspicious'],
      [100, 'done'],
    ] as const) {
      const world = build();
      for (let id = 1; id <= linked; id += 1) {
        world.crm.set(company(id, id, { title: `Завод номер ${id}` }));
      }
      const runner = createCrmSuppliersRunner({
        pass: world.deps,
        lock: new MemoryRunLock(),
        missingMaxPercent,
      });
      await runner.run({ pauseMs: 0 });
      for (let id = 1; id <= missing; id += 1) world.crm.delete(String(id));
      const outcome = await runner.run({ pauseMs: 0, missingMaxPercent: undefined });
      expect(outcome).toMatchObject({ status: 'done', result: { missingCheck: check } });
    }
  });
});

describe('пробный проход не пишет ничего', () => {
  const READS: ReadonlySet<PropertyKey> = new Set([
    'get',
    'getCard',
    'findByAddresses',
    'findDuplicates',
    'listPage',
    'list',
  ]);

  /** Хранилище: чтение работает, любой другой метод - ошибка. */
  function readOnly<T extends object>(target: T, writes: string[]): T {
    return new Proxy(target, {
      get(object, name) {
        const value: unknown = Reflect.get(object, name, object);
        if (typeof value !== 'function') return value;
        if (READS.has(name)) return value.bind(object);
        return () => {
          writes.push(String(name));
          throw new Error(`запись в пробном проходе: ${String(name)}`);
        };
      },
    });
  }

  test('карточки, заметки, связи, аудит и блокировка: любая запись бросает ошибку', async () => {
    const world = build();
    // Одна компания создаётся, другая дополняется, третья пропала, четвёртая расходится.
    const existing = await seed(world, { name: 'Вега Трейд', inn: INN_ALPHA });
    const other = await seed(world, {
      name: 'Орион Снаб',
      inn: INN_BETA,
      website: 'https://orion-old.test',
    });
    world.crm.set(company(9, 1, { title: 'Пропавшая' }));
    const writer = createCrmSuppliersRunner({
      pass: world.deps,
      lock: new MemoryRunLock(),
      missingMaxPercent: MAX_PERCENT,
    });
    await writer.run({ pauseMs: 0 });
    world.crm.delete('9');
    world.crm.set(company(1, 2, { title: 'Новый поставщик' }));
    world.crm.set(company(2, 3, { title: existing.name, inn: INN_ALPHA, kpp: '770701001' }));
    world.crm.set(
      company(3, 4, {
        title: other.name,
        inn: INN_BETA,
        websites: ['https://orion-new.test'],
      }),
    );
    const before = JSON.stringify(await allCards(world));

    const writes: string[] = [];
    const guarded = createCrmSuppliersRunner({
      pass: {
        ...world.deps,
        suppliers: readOnly(world.deps.suppliers, writes),
        state: readOnly(world.deps.state, writes),
        audit: world.deps.audit && readOnly(world.deps.audit, writes),
      },
      lock: readOnly(new MemoryRunLock(), writes),
      missingMaxPercent: MAX_PERCENT,
    });
    const outcome = await guarded.run({ dryRun: true, pauseMs: 0 });

    expect(writes).toEqual([]);
    expect(outcome).toMatchObject({
      status: 'done',
      result: { dryRun: true, stoppedBy: 'none', created: 1, enriched: 1, rejected: 0 },
    });
    const { result } = outcome as Extract<CrmSuppliersRunOutcome, { status: 'done' }>;
    expect(result.missing.map(({ companyId }) => companyId)).toEqual(['9']);
    expect(result.conflicts).toBeGreaterThan(0);
    expect(JSON.stringify(await allCards(world))).toBe(before);
    // Проверка сама по себе рабочая: настоящий проход на тех же хранилищах писать пытается.
    const locked = guarded.run({ pauseMs: 0 });
    await expect(locked).rejects.toThrow('запись в пробном проходе: acquire');
  });

  test('отчёт по пробному проходу не уходит и не помечает пункты', async () => {
    const state = new MemoryWorkflowStateStore();
    const chat = new MemoryChatChannel();
    const outcome = await sendCrmReport(
      { state, clock: new FixedClock(new Date()), timezone: TIMEZONE, chat, threadId: THREAD },
      resultOf({ dryRun: true, items: [differing('1')] }),
    );
    expect(outcome).toEqual({ status: 'nothing_new', sent: 0, pending: 0 });
    expect(chat.outbox).toEqual([]);
    expect(await state.list(CRM_REPORTED_NAMESPACE, null, REPORTED_LIMIT)).toEqual([]);
  });
});

/** Чат, который запоминает сообщения и умеет не доставлять. */
class RecordingChat {
  readonly sent: Array<{ threadId: string; text: string; key: string }> = [];
  failOn = new Set<number>();
  private attempts = 0;

  async reply(threadId: string, message: ChatMessage, key: string): Promise<void> {
    this.attempts += 1;
    if (this.failOn.has(this.attempts)) throw new Error('чат недоступен');
    this.sent.push({ threadId, text: message.text, key });
  }
}

describe('отчёт руководителю закупок', () => {
  function setup(threadId: string | undefined = THREAD) {
    const log: Log = [];
    const chat = new RecordingChat();
    const state = new MemoryWorkflowStateStore();
    const clock = new FixedClock(new Date('2026-10-12T01:00:00.000Z'));
    const deps = { state, clock, timezone: TIMEZONE, chat, threadId, log: logTo(log) };
    const reported = async (): Promise<string[]> =>
      (await state.list(CRM_REPORTED_NAMESPACE, null, REPORTED_LIMIT)).map(({ key }) => key);
    return { log, chat, state, deps, reported };
  }

  test('новое отправляется один раз, изменившееся - снова', async () => {
    const { chat, deps } = setup();
    const same = resultOf({ items: [differing('1')] });
    expect(await sendCrmReport(deps, same)).toMatchObject({ status: 'sent', sent: 1 });
    expect(chat.sent[0]?.threadId).toBe(THREAD);
    expect(chat.sent[0]?.text).toContain('Завод 1');
    expect(await sendCrmReport(deps, same)).toEqual({ status: 'nothing_new', sent: 0, pending: 0 });
    expect(chat.sent).toHaveLength(1);
    const changed = resultOf({ items: [differing('1', 'f2')] });
    expect(await sendCrmReport(deps, changed)).toMatchObject({ status: 'sent', sent: 1 });
    expect(chat.sent).toHaveLength(2);
  });

  test('пункт снят и вернулся - о нём сообщают снова', async () => {
    const { chat, deps, reported } = setup();
    await sendCrmReport(deps, resultOf({ items: [differing('1')] }));
    const solved = { ...differing('1'), differences: [] };
    await sendCrmReport(deps, resultOf({ items: [solved] }));
    expect(await reported()).toEqual([]);
    await sendCrmReport(deps, resultOf({ items: [differing('1')] }));
    expect(chat.sent).toHaveLength(2);
  });

  test('неполное чтение не забывает прежние пункты: сбой не повторит весь отчёт', async () => {
    const { chat, deps, reported } = setup();
    await sendCrmReport(deps, resultOf({ items: [differing('1')] }));
    const failed = resultOf({ stoppedBy: 'portal_failure', missingCheck: 'incomplete' });
    await sendCrmReport(deps, failed);
    expect(await reported()).toEqual(['difference:1:website']);
    await sendCrmReport(deps, resultOf({ items: [differing('1')] }));
    expect(chat.sent).toHaveLength(1);
  });

  test('сбой отправки оставляет пункт: в следующий раз он уходит', async () => {
    const { chat, deps, log, reported } = setup();
    chat.failOn.add(1);
    const result = resultOf({ items: [differing('1')] });
    expect(await sendCrmReport(deps, result)).toEqual({ status: 'failed', sent: 0, pending: 1 });
    expect(await reported()).toEqual([]);
    expect(eventsOf(log)).toEqual(['supplier_crm_report_failed']);
    expect(await sendCrmReport(deps, result)).toMatchObject({ status: 'sent', sent: 1 });
  });

  test('получателя нет: никому не уходит, пункты ждут', async () => {
    const { chat, deps, log, reported } = setup();
    const result = resultOf({ items: [differing('1')] });
    const orphan = { ...deps, threadId: undefined };
    expect(await sendCrmReport(orphan, result)).toEqual({
      status: 'no_recipient',
      sent: 0,
      pending: 1,
    });
    expect(chat.sent).toEqual([]);
    expect(await reported()).toEqual([]);
    expect(log).toEqual([{ event: 'supplier_crm_report_no_recipient', fields: { pending: 1 } }]);
    expect(await sendCrmReport(deps, result)).toMatchObject({ status: 'sent', sent: 1 });
  });

  test('отмена до отправки: не пишет ничего, даже снятые пункты остаются', async () => {
    const { chat, deps, reported } = setup();
    await sendCrmReport(deps, resultOf({ items: [differing('1')] }));
    const solved = resultOf({ items: [{ ...differing('1'), differences: [] }, differing('2')] });
    const outcome = await sendCrmReport(deps, solved, AbortSignal.abort());
    expect(outcome).toEqual({ status: 'failed', sent: 0, pending: 1 });
    expect(await reported()).toEqual(['difference:1:website']);
    expect(chat.sent).toHaveLength(1);
  });

  test('длинный отчёт делится на сообщения, остаток уходит следующей ночью', async () => {
    const { chat, deps } = setup();
    const total = 400;
    const items = Array.from({ length: total }, (_, index) => differing(String(index + 1)));
    const first = await sendCrmReport(deps, resultOf({ items }));
    expect(first.status).toBe('sent');
    expect(chat.sent).toHaveLength(CRM_REPORT_MAX_PARTS);
    expect(first.sent + first.pending).toBe(total);
    expect(first.pending).toBeGreaterThan(0);
    for (const { text } of chat.sent) {
      // Предел относится к пунктам, короткая шапка (два абзаца) добавляется сверх него.
      const body = text.slice(text.indexOf('\n\n', text.indexOf('\n\n') + 1));
      expect(body.length).toBeLessThanOrEqual(CRM_REPORT_MAX_CHARS);
    }
    expect(new Set(chat.sent.map(({ key }) => key)).size).toBe(CRM_REPORT_MAX_PARTS);
    const second = await sendCrmReport(deps, resultOf({ items }));
    expect(second.sent).toBeGreaterThan(0);
    expect(second.sent + second.pending).toBe(first.pending);
  });

  test('массовая пропажа - предупреждение о сбое, а не список удалённых', async () => {
    const { chat, deps } = setup();
    const suspicious = resultOf({ missingCheck: 'suspicious', linked: 100, newlyMissing: 40 });
    await sendCrmReport(deps, suspicious);
    expect(chat.sent).toHaveLength(1);
    expect(chat.sent[0]?.text).toContain('Похоже на сбой фильтра');
    expect(chat.sent[0]?.text).not.toContain('Компаний больше нет в разделе');
  });

  test('почта, телефон и разметка чата из названия в сообщение не попадают', async () => {
    const { chat, deps } = setup();
    const title = 'ИП [b]Тест[/b] a@b.test +7 900 123-45-67';
    await sendCrmReport(deps, resultOf({ items: [differing('1', 'f1', title)] }));
    const text = chat.sent[0]?.text ?? '';
    for (const secret of ['a@b.test', '123-45-67', '[b]']) expect(text).not.toContain(secret);
  });
});

describe('ночной тик', () => {
  /** 12 октября по Москве: час задаёт сам тест. */
  const moscow = (hour: number, day = 12): Date => new Date(Date.UTC(2026, 9, day, hour - 3, 30));

  function setup(outcome: CrmSuppliersRunOutcome = { status: 'done', result: resultOf() }) {
    const state = new MemoryWorkflowStateStore();
    const clock = new FixedClock(moscow(HOUR));
    const chat = new RecordingChat();
    const runs: SupplierCrmSyncOptions[] = [];
    const deps = {
      state,
      clock,
      chat,
      timezone: TIMEZONE,
      threadId: THREAD,
      hour: HOUR,
      runner: {
        run: async (options: SupplierCrmSyncOptions, beforeRun?: () => Promise<boolean>) => {
          if (outcome.status === 'done' && beforeRun !== undefined && !(await beforeRun())) {
            return { status: 'skipped' as const };
          }
          runs.push(options);
          return outcome;
        },
      },
    };
    const at = (date: Date) => ({ ...deps, clock: new FixedClock(date) });
    return { state, chat, runs, deps, at };
  }

  test('до часа не идёт; в час идёт, с бюджетом и записью; второй раз за день - нет', async () => {
    const { runs, at } = setup();
    const signal = new AbortController().signal;
    expect(await runCrmSuppliersNightly(at(moscow(HOUR - 1)))).toEqual({ status: 'not_due' });
    expect((await runCrmSuppliersNightly(at(moscow(HOUR)), signal)).status).toBe('done');
    expect(runs).toEqual([{ totalBudgetMs: CRM_SUPPLIERS_NIGHTLY_BUDGET_MS, signal }]);
    expect(await runCrmSuppliersNightly(at(moscow(HOUR + 1)))).toEqual({
      status: 'already_done',
    });
    expect((await runCrmSuppliersNightly(at(moscow(HOUR, 13)))).status).toBe('done');
    expect(runs).toHaveLength(2);
  });

  test('служба в этот час не работала: проход идёт при следующем тике того же дня', async () => {
    const { at } = setup();
    expect((await runCrmSuppliersNightly(at(moscow(HOUR + 9)))).status).toBe('done');
  });

  test('занято другим проходом: день не занят, следующий тик пройдёт', async () => {
    const busy = setup({ status: 'busy' });
    expect(await runCrmSuppliersNightly(busy.deps)).toEqual({ status: 'busy' });
    const next = { ...setup().deps, state: busy.state };
    expect((await runCrmSuppliersNightly(next)).status).toBe('done');
  });

  test('день отмечен, пока ждали блокировку: второй процесс проход не повторяет', async () => {
    const { state, runs, deps } = setup();
    // Между первой проверкой и блокировкой другой процесс успел закончить проход.
    const runner = {
      run: async (options: SupplierCrmSyncOptions, beforeRun?: () => Promise<boolean>) => {
        await runCrmSuppliersNightly(deps);
        return deps.runner.run(options, beforeRun);
      },
    };
    expect(await runCrmSuppliersNightly({ ...deps, runner, state })).toEqual({
      status: 'already_done',
    });
    expect(runs).toHaveLength(1);
  });

  test('итог: числа и состояние отчёта, который ушёл руководителю', async () => {
    const result = resultOf({ scanned: 7, created: 2, items: [differing('1')], conflicts: 1 });
    const { chat, deps } = setup({ status: 'done', result });
    expect(await runCrmSuppliersNightly(deps)).toEqual({
      status: 'done',
      stoppedBy: 'none',
      scanned: 7,
      created: 2,
      enriched: 0,
      conflicts: 1,
      newlyMissing: 0,
      report: { status: 'sent', sent: 1, pending: 0 },
    });
    expect(chat.sent).toHaveLength(1);
  });
});

describe('подключение к службе', () => {
  const REQUISITES = 'ООО Тест, ИНН 7701234567';
  const READY = { CRM_SUPPLIERS_REPORT_THREAD_ID: THREAD, OWN_COMPANY_REQUISITES: REQUISITES };

  afterEach(() => {
    clearPragmatikaRuntime();
    removeTempDirs();
  });

  /** Сборка службы с порталом-подделкой; настройки портала нужны только проверке связей. */
  function compose(extraEnv: Record<string, string>) {
    const config = loadProductionConfig(
      pragmatikaEnv({
        ...READY,
        BITRIX24_WEBHOOK_URL: 'https://portal.test/rest/1/secret/',
        ...extraEnv,
      }),
    );
    const portal = new FakeCrmPortal();
    const queries: string[] = [];
    const base = nullDb();
    const query: PgClient['query'] = (text, params) => {
      queries.push(text);
      return base.query(text, params);
    };
    const db: PgClient = { ...base, query };
    const typed = config as unknown as ProductionConfig<PragmatikaConfig>;
    const extra = {
      ...pragmatikaProject.ports?.({ config: typed, portal: undefined, db }),
      ...buildCrmSupplierPorts({
        portal: { portal: portal.client() },
        db,
        config: { project: typed.project },
      }),
    };
    composeProduction(
      config,
      { chat: new MemoryChatChannel(), crm: new MemoryCrm(new Map()), extra },
      { db },
    );
    return { portal, queries };
  }

  const handlerWith = (log: Log) => {
    const schedule = PROJECT_SCHEDULES.find(({ name }) => name === SUPPLIER_CRM_SYNC_JOB);
    if (schedule === undefined) throw new Error('нет задачи');
    const options = { chat: new RecordingChat(), log: logTo(log) };
    return schedule.handler(options as unknown as Parameters<typeof schedule.handler>[0]);
  };
  const TASK = {} as unknown as Parameters<ReturnType<typeof handlerWith>>[0];

  test('флаг выключен: задача из очереди не трогает ни портал, ни базу', async () => {
    const { portal, queries } = compose({});
    expect(pragmatikaRuntime()?.crmNightly).toBeUndefined();
    queries.length = 0;
    const log: Log = [];
    await handlerWith(log)(TASK, new Date());
    expect(portal.calls).toEqual([]);
    expect(queries).toEqual([]);
    expect(log).toEqual([]);
    // Ручная команда при этом собрана: пробный проход доступен до включения.
    expect(pragmatikaRuntime()?.background?.crmPass).toBeDefined();
  });

  test('флаг включён: час и получатель из настройки, тот же проход, что у команды', () => {
    const { portal } = compose({
      CRM_SUPPLIERS_NIGHTLY_ENABLED: 'true',
      CRM_SUPPLIERS_NIGHTLY_HOUR: '5',
    });
    const runtime = pragmatikaRuntime();
    expect(runtime?.crmNightly).toMatchObject({ hour: 5, reportThreadId: THREAD });
    expect(runtime?.crmNightly?.runner).toBe(runtime?.background?.crmPass as never);
    expect(portal.calls).toEqual([]);
  });

  test('журнал задачи: итог числами; незаконченный проход - отдельное предупреждение', async () => {
    compose({ CRM_SUPPLIERS_NIGHTLY_ENABLED: 'true', CRM_SUPPLIERS_NIGHTLY_HOUR: '0' });
    const runtime = pragmatikaRuntime();
    if (runtime?.crmNightly === undefined) throw new Error('ночная задача не собрана');
    const result = resultOf({
      stoppedBy: 'portal_failure',
      missingCheck: 'incomplete',
      items: [differing('1', 'f1', 'ООО Секретное')],
    });
    runtime.state = new MemoryWorkflowStateStore() as WorkflowStateStore;
    runtime.crmNightly.runner = {
      run: async (_options, beforeRun) => {
        await beforeRun?.();
        return { status: 'done', result };
      },
    };
    const log: Log = [];
    await handlerWith(log)(TASK, new Date());
    expect(eventsOf(log)).toEqual(['supplier_crm_sync', 'supplier_crm_sync_incomplete']);
    expect(log[0]?.fields).toMatchObject({ scanned: 1, report: 'sent', reportSent: 1 });
    for (const value of Object.values(log[0]?.fields ?? {}) as JsonValue[]) {
      expect(['string', 'number']).toContain(typeof value);
    }
    expect(JSON.stringify(log)).not.toContain('Секретное');
    expect(log[1]?.fields).toEqual({ reason: 'portal_failure' });
  });
});
