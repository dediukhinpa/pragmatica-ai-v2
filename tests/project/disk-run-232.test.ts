import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  MemoryAuditRepository,
  MemoryChatChannel,
  MemoryFileSource,
  MemoryScheduler,
  MemoryThreadStore,
  PostgresThreadStore,
  SequentialIdGenerator,
  createPgClient,
} from '@business-ai/adapters';
import {
  DomainError,
  SCHEDULED_WAIT_NAMESPACE,
  createToolContext,
  defineTool,
  lifecycleOf,
  readState,
  recordWorkOwner,
  scheduledWaitSchema,
  toRunSpec,
  writeState,
  type AgentDeclaration,
  type AnyToolDefinition,
  type ScheduledTask,
} from '@business-ai/core';
import {
  AGENT_RUN_JOB,
  createJobHandlerRegistry,
  registerDefaultJobs,
  type DefaultJobsOptions,
  type ProductionConfig,
} from '@business-ai/core/compose';
import { callTool, loadProductionConfig, say, scriptedRuntime } from '@business-ai/testing';
import { pragmatikaProject } from '../../src';
import { PRICES_AGENT_ID } from '../../src/agents/prices';
import {
  queueDiskSyncOutcome,
  readDiskSyncOutcome,
} from '../../src/agents/prices/disk-sync-outcome';
import { fileRefOf } from '../../src/agents/prices/file-ref';
import {
  diskSyncThreadId,
  priceDiskSyncInput,
  runPriceDiskSync,
} from '../../src/agents/prices/price-disk-sync';
import { priceRetryInput } from '../../src/agents/prices/disk-sync-retry';
import { reportToManager } from '../../src/agents/prices/report-to-manager';
import { runDataScript } from '../../src/agents/prices/run-data-script';
import { savePriceImport } from '../../src/agents/prices/save-price-import';
import { commitPriceImport } from '../../src/agents/prices/commit-price-import';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import { workSubject } from '../../src/agents/shared/work-owner.owned';
import { RepeatCallGuard } from '../../src/assembly/repeat-call-guard';
import { configureSuspendedRelease } from '../../src/assembly/suspended-thread-release';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';
import { readDiskRun, startDiskRun } from '../../src/price-disk-run';
import {
  PRICE_DISK_RUN_FAILED_EVENT,
  PRICE_DISK_RUN_MISSING_EVENT,
  PRICE_DISK_RUN_STALE_MS,
  settleBackgroundRuns,
  settleDiskRun,
} from '../../src/price-disk-settle';
import {
  clearPragmatikaRuntime,
  setPragmatikaRuntime,
  type PragmatikaRuntime,
} from '../../src/runtime';
import {
  pgThreadHealth,
  runThreadHealthDuty,
  type ThreadHealthStore,
} from '../../src/thread-health';
import { buildFullPricesDeps, type FullPricesDeps } from '../agents/prices-support';
import { MODEL_ALIAS, SUPPLIER_ID, priceCsv, putFile } from '../agents/support';
import { pragmatikaEnv } from './support';

/** Пакет 232: фоновая загрузка прайса с диска всегда заканчивается исходом. */

const PATH = 'МеталлТорг/прайс 12.2026.csv';
const THREAD = diskSyncThreadId(PATH);
const CSV = priceCsv([
  ['Болт', 10],
  ['Гайка', 5],
]);
const SCHEDULER_TURN = { context: { initiator: { kind: 'scheduler' as const } } };
const FAR_FUTURE = new Date('2100-01-01T00:00:00Z');

beforeAll(() => {
  configureSuspendedRelease({});
});
afterEach(() => {
  clearPragmatikaRuntime();
});

/** Инструмент, который всегда отказывает (сбой вызова, который модель повторяет). */
const sendPriceChangeFile = defineTool<{ q: string }, { ok: boolean }, object>({
  name: 'sendPriceChangeFile',
  description: 'Отправить файл изменений',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.object({ ok: z.boolean() }),
  async execute() {
    throw new DomainError('not_found', 'Нет изменений для файла.');
  },
});

const LOOP_CALLS = 4;
const loopSteps = (turn: number) =>
  Array.from({ length: LOOP_CALLS }, (_, i) =>
    callTool(`c${turn}-${i}`, 'sendPriceChangeFile', { q: 'a' }),
  );

async function baseDeps(): Promise<FullPricesDeps> {
  const deps = await buildFullPricesDeps();
  putFile(deps, PATH, CSV);
  return deps;
}

async function fileHash(deps: FullPricesDeps, path = PATH): Promise<string> {
  const found = (await deps.files.list()).find((entry) => entry.path === path);
  if (found === undefined) throw new Error('нет файла');
  return found.hash;
}

/** Стенд: настоящий рантайм с обёртками, платформенный `agent.run` и хуки манифеста. */
async function stand(steps: Parameters<typeof scriptedRuntime>[2], withSave = false) {
  const deps = await baseDeps();
  const scheduler = new MemoryScheduler(new SequentialIdGenerator());
  const logged: string[] = [];
  deps.log = (event) => void logged.push(event);
  const tools = [
    sendPriceChangeFile,
    ...(withSave ? [savePriceImport] : []),
  ] as unknown as AnyToolDefinition[];
  const declaration = new RepeatCallGuard().wrapDeclaration({
    id: PRICES_AGENT_ID,
    prompt: 'Тест',
    tools,
    validators: [],
    model: MODEL_ALIAS,
  } satisfies AgentDeclaration);
  const threads = new MemoryThreadStore();
  const { runtime } = scriptedRuntime(declaration, deps, steps, { runtime: { threads } });
  const config = loadProductionConfig(pragmatikaEnv()) as unknown as ProductionConfig;
  const options = {
    app: {
      runtime,
      registry: { get: () => declaration },
      workflowState: deps.state,
      scheduler,
      audit: new MemoryAuditRepository(),
    },
    audit: new MemoryAuditRepository(),
    clock: deps.clock,
    lifecycle: lifecycleOf(pragmatikaProject, config),
    log: (event: string) => void logged.push(event),
  } as unknown as DefaultJobsOptions;
  setPragmatikaRuntime({
    clock: deps.clock,
    state: deps.state,
    prices: deps,
    scheduler,
  } as unknown as PragmatikaRuntime);
  const handlers = createJobHandlerRegistry();
  registerDefaultJobs(handlers, options);
  const handler = handlers.get(AGENT_RUN_JOB);
  if (handler === undefined) throw new Error('нет обработчика agent.run');
  const run = (task: ScheduledTask) => handler(task, deps.clock.now());
  /** Проход по диску: файл берётся в работу, задача - в очереди. */
  const pass = async (): Promise<ScheduledTask> => {
    deps.files.list = deps.files.list.bind(deps.files);
    await writeState(deps.state, 'prices:disk-sync', 'known', { entries: [] });
    await runPriceDiskSync(deps, scheduler);
    const [task] = await scheduler.claimDue(FAR_FUTURE);
    if (task === undefined) throw new Error('задача не поставлена');
    return task;
  };
  const queued = async () => scheduler.claimDue(FAR_FUTURE);
  return { deps, scheduler, run, pass, queued, logged, threads, runtime, declaration };
}

const messages = (deps: FullPricesDeps) => (deps.chat as MemoryChatChannel).outbox;

describe('R3: поручение называет поля инструментов', () => {
  test('path и fileRef, variantColumns, без файла изменений', () => {
    const input = priceDiskSyncInput(PATH, 'секрет');
    expect(input).toContain('в поле path у readPriceFile, normalizePriceTable, stagePriceRows');
    expect(input).toContain('в поле fileRef у runDataScript');
    expect(input).toContain('variantColumns');
    expect(input).toContain('sendPriceChangeFile) не готовь');
    expect(priceRetryInput(PATH, 1, 'секрет')).toContain('variantColumns');
  });
});

describe('S1, R1, R2: runDataScript без fileRef', () => {
  const SANDBOX_STATS = {
    durationMs: 1,
    queueMs: 0,
    codeBytes: 1,
    inBytes: 1,
    fileBytes: 0,
    outBytes: 1,
    exitCode: 0,
    uidSwitched: true,
  };
  const items = [
    { name: 'Болт', price: 10 },
    { name: 'Гайка', price: 5 },
  ];
  const context = (threadId: string) => ({
    ...createToolContext({ threadId, agentId: PRICES_AGENT_ID, operationId: 'op' }),
    initiator: { kind: 'scheduler' as const },
  });
  const call = (deps: FullPricesDeps, threadId: string) =>
    runDataScript.execute(
      {
        code: 'def run(t, s):\n    return []\n',
        resultKind: 'price_items',
        supplierId: SUPPLIER_ID,
      },
      deps,
      context(threadId),
    );

  async function scriptDeps() {
    const deps = await baseDeps();
    const read: string[] = [];
    deps.scriptSandbox = {
      run: async () => ({ ok: true, result: items, stats: SANDBOX_STATS }),
    };
    const original = deps.files.read.bind(deps.files);
    deps.files.read = async (path) => {
      read.push(path);
      return original(path);
    };
    return { deps, read };
  }

  test('в треде диска берётся файл задания, позиции записываются', async () => {
    const { deps, read } = await scriptDeps();
    putFile(deps, 'МеталлТорг/прайс другой.csv', priceCsv([['Шуруп', 1]]));
    const out = await call(deps, THREAD);
    expect(JSON.stringify(out)).toContain('"accepted":true');
    expect(new Set(read)).toEqual(new Set([PATH]));
    const written = await commitPriceImport.execute(
      { supplierId: SUPPLIER_ID, fileHash: await fileHash(deps) },
      deps,
      context(THREAD),
    );
    expect(written).toMatchObject({ saved: items.length });
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({ status: 'written' });
  });

  test('файла задания на диске нет - понятная ошибка', async () => {
    const { deps } = await scriptDeps();
    const out = call(deps, diskSyncThreadId('нет/такого.csv'));
    await expect(out).rejects.toMatchObject({ code: 'not_found' });
  });

  test('чат сотрудника: без вложений - прежняя ошибка', async () => {
    const { deps } = await scriptDeps();
    await expect(call(deps, 'chat-1')).rejects.toThrow('В этом диалоге нет вложений');
  });
});

describe('R4, S2, S4: ход без записи и отчёта', () => {
  async function twoTurns(steps: Parameters<typeof scriptedRuntime>[2]) {
    const s = await stand(steps);
    const first = await s.pass();
    await s.run(first);
    const thread = await s.threads.load(THREAD);
    expect(thread?.state.status).toBe('completed');
    expect(thread?.suspension).toBeUndefined();
    const wait = await readState(
      s.deps.state,
      SCHEDULED_WAIT_NAMESPACE,
      THREAD,
      scheduledWaitSchema,
    );
    expect(wait === null || wait.resolved).toBe(true);
    expect(await readDiskRun(s.deps.state, THREAD)).toMatchObject({
      attempt: 2,
      status: 'queued',
    });
    // Повторная доставка первой задачи не даёт ни второго повтора, ни сообщения.
    await settleDiskRun(s.deps, s.scheduler, THREAD, 'x', {
      attempt: 1,
      hash: await fileHash(s.deps),
    });
    const retries = await s.queued();
    expect(retries).toHaveLength(1);
    const [retry] = retries;
    if (retry === undefined) throw new Error('нет повтора');
    await s.run(retry);
    return { ...s, retry };
  }

  const expectFailed = async (s: Awaited<ReturnType<typeof twoTurns>>) => {
    expect(await readDiskRun(s.deps.state, THREAD)).toMatchObject({
      status: 'failed',
      notified: true,
    });
    expect(messages(s.deps)).toHaveLength(1);
    const text = messages(s.deps)[0]?.message?.text ?? '';
    expect(text).toContain('«прайс 12.2026.csv»');
    expect(text).not.toMatch(/sendPriceChangeFile|fileref/u);
    expect(s.logged.filter((e) => e === PRICE_DISK_RUN_FAILED_EVENT)).toHaveLength(1);
    expect(PROJECT_EVENT_SEVERITY[PRICE_DISK_RUN_FAILED_EVENT]).toBe('serious');
    // Второй конец того же хода.
    await s.run(s.retry);
    await settleDiskRun(s.deps, s.scheduler, THREAD, 'x', { attempt: 2 });
    expect(messages(s.deps)).toHaveLength(1);
    expect(await s.queued()).toHaveLength(0);
  };

  test('петля одного сбойного вызова: повтор, затем одно сообщение', async () => {
    const s = await twoTurns([...loopSteps(1), ...loopSteps(2)]);
    expect((await s.threads.load(THREAD))?.state.status).toBe('completed');
    await expectFailed(s);
  });

  test('ход закончился одним текстом: так же', async () => {
    const s = await twoTurns([say('готово'), say('готово')]);
    await expectFailed(s);
  });
});

describe('S3, R7: записал, а потом сбои', () => {
  test('прайс записан - ни повтора, ни сообщения', async () => {
    const hashHolder = await baseDeps();
    const save = callTool('s1', 'savePriceImport', {
      path: PATH,
      supplierId: SUPPLIER_ID,
      fileHash: await fileHash(hashHolder),
      headerRows: 1,
      columns: { name: 0, price: 1 },
    });
    const s = await stand([save, ...loopSteps(1)], true);
    await s.run(await s.pass());
    expect(await readDiskRun(s.deps.state, THREAD)).toMatchObject({ status: 'written' });
    expect((await s.threads.load(THREAD))?.state.status).toBe('completed');
    expect(await s.queued()).toHaveLength(0);
    expect(messages(s.deps)).toHaveLength(0);
  });

  test('строки файла уже в базе, а итог не отмечен - считается записанным', async () => {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    const ids = { threadId: 'x', agentId: PRICES_AGENT_ID, operationId: '1' };
    const context = createToolContext(ids);
    await savePriceImport.execute(
      {
        path: PATH,
        supplierId: SUPPLIER_ID,
        fileHash: await fileHash(deps),
        headerRows: 1,
        columns: { name: 0, price: 1 },
      },
      deps,
      { ...context, initiator: { kind: 'user', userId: 'u' } },
    );
    await startDiskRun(
      deps.state,
      { path: PATH, hash: await fileHash(deps) },
      deps.clock.now().toISOString(),
    );
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1 });
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({ status: 'written' });
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(0);
  });
});

describe('R5: отчёт и первичный импорт', () => {
  test('reportToManager - итог reported, повтора нет', async () => {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    await startDiskRun(
      deps.state,
      { path: PATH, hash: await fileHash(deps) },
      deps.clock.now().toISOString(),
    );
    const context = createToolContext({
      threadId: THREAD,
      agentId: PRICES_AGENT_ID,
      operationId: '1',
    });
    await reportToManager.execute(
      {
        kind: 'needs_review',
        path: fileRefOf(PATH, deps.fileRefSecret),
        fileHash: await fileHash(deps),
        updated: 0,
        needsReview: 0,
        issueCodes: ['duplicate_row'],
      },
      deps,
      context,
    );
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1 });
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({ status: 'reported' });
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(0);
  });

  test('R11: запись первичного импорта закрывается как раньше, без автоповтора', async () => {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    const now = deps.clock.now().toISOString();
    await startDiskRun(deps.state, { path: PATH, hash: await fileHash(deps) }, now);
    await queueDiskSyncOutcome(deps.state, THREAD, 'run', PATH, now);
    await settleDiskRun(deps, scheduler, THREAD, 'no_final_action', { attempt: 1 });
    await settleDiskRun(deps, scheduler, THREAD, 'no_final_action', { attempt: 1 });
    expect(await readDiskSyncOutcome(deps.state, THREAD)).toMatchObject({
      status: 'skipped',
      reason: 'no_result:no_final_action',
    });
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(0);
    expect(messages(deps)).toHaveLength(0);
  });
});

describe('import_done без записи в базу файл не закрывает', () => {
  async function report(prepare: (deps: FullPricesDeps) => Promise<void>) {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    const hash = await fileHash(deps);
    await startDiskRun(deps.state, { path: PATH, hash }, deps.clock.now().toISOString());
    await prepare(deps);
    const ids = { threadId: THREAD, agentId: PRICES_AGENT_ID, operationId: '1' };
    await reportToManager.execute(
      {
        kind: 'import_done',
        path: fileRefOf(PATH, deps.fileRefSecret),
        fileHash: hash,
        updated: 2,
        needsReview: 0,
        issueCodes: [],
      },
      deps,
      createToolContext(ids),
    );
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({ status: 'queued' });
    return { deps, scheduler };
  }

  const expectRetry = async ({ deps, scheduler }: Awaited<ReturnType<typeof report>>) => {
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1 });
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({ attempt: 2 });
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(1);
  };

  test('плановый ход без сотрудника: автоповтор', async () => {
    await expectRetry(await report(async () => undefined));
  });

  test('отчёт уходит сотруднику-владельцу: автоповтор', async () => {
    const s = await report(async (deps) => {
      const ids = { threadId: 'bot/u-1', agentId: PRICES_AGENT_ID, operationId: '0' };
      const context = {
        ...createToolContext(ids),
        initiator: { kind: 'user' as const, userId: 'u' },
      };
      await recordWorkOwner(deps.state, workSubject.import(await fileHash(deps)), context);
    });
    expect(messages(s.deps)).toHaveLength(1);
    await expectRetry(s);
  });

  test('первичный импорт: сам отчёт итог не ставит', async () => {
    await report((deps) =>
      queueDiskSyncOutcome(deps.state, THREAD, 'run', PATH, deps.clock.now().toISOString()),
    );
  });
});

describe('тред без записи: поставщик по неточному имени файла', () => {
  const NAMED = 'Северный прайс.csv';
  const NORTH = 's-north';

  async function retryPayload(judge: boolean) {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    await deps.suppliers.upsert({ id: NORTH, name: 'Северный Ветер' });
    putFile(deps, NAMED, priceCsv([['Болт', 3]]));
    let calls = 0;
    if (judge) {
      deps.supplierNameJudge = {
        choose: async () => {
          calls += 1;
          return '1';
        },
      };
    }
    await settleDiskRun(deps, scheduler, diskSyncThreadId(NAMED), 'x');
    const [task] = await scheduler.claimDue(FAR_FUTURE);
    if (task === undefined) throw new Error('нет повтора');
    return { payload: task.payload, calls };
  }

  test('сверка ответила match: в поручении повтора есть supplierId', async () => {
    const out = await retryPayload(true);
    expect(out.calls).toBe(1);
    expect(out.payload).toContain(`supplierId=${NORTH}`);
  });

  test('сверки нет: поручение без id', async () => {
    const out = await retryPayload(false);
    expect(out.payload).not.toContain('supplierId=');
  });
});

describe('R8: сбой в любой точке снятия тред не теряет', () => {
  const HOUR_MS = 3_600_000;

  /** Двойник таблицы тредов с одним приостановленным тредом диска и заданными сбоями. */
  function disk(fail: { release?: 'before' | 'after'; others?: boolean }) {
    let suspended = true;
    const store: ThreadHealthStore = {
      listBackgroundSuspended: async () => (suspended ? [THREAD] : []),
      releaseBackgroundSuspended: async () => {
        if (fail.release === 'before') throw new Error('UPDATE не прошёл');
        const found = suspended ? [THREAD] : [];
        suspended = false;
        if (fail.release === 'after') throw new Error('связь оборвалась после UPDATE');
        return found;
      },
      releaseSuspended: async () => {
        if (fail.others === true) throw new Error('сбой базы');
        return 0;
      },
      releaseRunning: async () => 0,
      countSuspended: async () => 0,
    };
    return { store, fail };
  }

  async function duty(table: ReturnType<typeof disk>) {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    const pass = (hours: number) =>
      runThreadHealthDuty(
        {
          store: table.store,
          state: deps.state,
          log: () => undefined,
          signal: async () => undefined,
          settleBackground: (suspended) =>
            settleBackgroundRuns(deps, scheduler, [], 'x', suspended),
        },
        new Date(deps.clock.now().getTime() + hours * HOUR_MS),
      );
    const tasks = () => scheduler.claimDue(FAR_FUTURE);
    return { pass, tasks };
  }

  test('сбой прочих запросов обязанности не отменяет итог снятого треда', async () => {
    const s = await duty(disk({ others: true }));
    await expect(s.pass(0)).rejects.toThrow('сбой базы');
    expect(await s.tasks()).toHaveLength(1);
  });

  test('обрыв сразу после UPDATE: тред уже в списке и доводится', async () => {
    const s = await duty(disk({ release: 'after' }));
    await s.pass(0);
    expect(await s.tasks()).toHaveLength(1);
  });

  test('UPDATE не прошёл: приостановленный не доводится, следующий проход снимает', async () => {
    const table = disk({ release: 'before' });
    const s = await duty(table);
    await s.pass(0);
    expect(await s.tasks()).toHaveLength(0);
    delete table.fail.release;
    await s.pass(1);
    expect(await s.tasks()).toHaveLength(1);
  });
});

describe('R5, R7: копии одного содержимого', () => {
  const COPY = 'МеталлТорг/копия прайс 12.2026.csv';

  test('за проход запись и задача только на одну копию', async () => {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    putFile(deps, COPY, CSV);
    await writeState(deps.state, 'prices:disk-sync', 'known', { entries: [] });
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 2 });
    const [task, ...rest] = await scheduler.claimDue(FAR_FUTURE);
    expect(rest).toHaveLength(0);
    const runs = [
      await readDiskRun(deps.state, THREAD),
      await readDiskRun(deps.state, diskSyncThreadId(COPY)),
    ].filter((run) => run !== null);
    expect(runs).toHaveLength(1);
    expect(task?.payload).toContain(diskSyncThreadId(runs[0]?.path ?? ''));
  });

  test('содержимое записано под другим путём: итог written, повтора нет', async () => {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    putFile(deps, COPY, CSV);
    const hash = await fileHash(deps);
    const ids = { threadId: 'x', agentId: PRICES_AGENT_ID, operationId: '1' };
    await savePriceImport.execute(
      {
        path: PATH,
        supplierId: SUPPLIER_ID,
        fileHash: hash,
        headerRows: 1,
        columns: { name: 0, price: 1 },
      },
      deps,
      { ...createToolContext(ids), initiator: { kind: 'user', userId: 'u' } },
    );
    const copyThread = diskSyncThreadId(COPY);
    await startDiskRun(deps.state, { path: COPY, hash }, deps.clock.now().toISOString());
    await settleDiskRun(deps, scheduler, copyThread, 'x', { attempt: 1 });
    expect(await readDiskRun(deps.state, copyThread)).toMatchObject({ status: 'written' });
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(0);
    expect(messages(deps)).toHaveLength(0);
  });
});

describe('R5: переименование между попытками', () => {
  const RENAMED = 'МеталлТорг/прайс новый.csv';

  test('файл найден по содержимому: повтор под новым путём, старая запись закрыта', async () => {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    const hash = await fileHash(deps);
    await startDiskRun(deps.state, { path: PATH, hash }, deps.clock.now().toISOString());
    (deps.files as MemoryFileSource).remove(PATH);
    putFile(deps, RENAMED, CSV);
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1, hash });
    const renamed = diskSyncThreadId(RENAMED);
    expect(await readDiskRun(deps.state, renamed)).toMatchObject({
      path: RENAMED,
      attempt: 2,
      status: 'queued',
    });
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({ status: 'reported' });
    const tasks = await scheduler.claimDue(FAR_FUTURE);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.payload).toContain(renamed);
  });

  test('имя вернули (A -> B -> A): файл доводится до failed, а не теряется', async () => {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    const hash = await fileHash(deps);
    await startDiskRun(deps.state, { path: PATH, hash }, deps.clock.now().toISOString());
    (deps.files as MemoryFileSource).remove(PATH);
    putFile(deps, RENAMED, CSV);
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1, hash });
    (deps.files as MemoryFileSource).remove(RENAMED);
    putFile(deps, PATH, CSV);
    const renamed = diskSyncThreadId(RENAMED);
    await settleDiskRun(deps, scheduler, renamed, 'x', { attempt: 2, hash });
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({
      path: PATH,
      status: 'failed',
      notified: true,
    });
    expect(await readDiskRun(deps.state, renamed)).toMatchObject({ reason: 'renamed' });
    expect(messages(deps).length).toBeGreaterThan(0);
  });
});

describe('убранный в архив файл повтором не импортируется', () => {
  const ARCHIVED = 'МеталлТорг/Архив/прайс 12.2026.csv';

  async function archived() {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    const logged: string[] = [];
    deps.log = (event) => void logged.push(event);
    const hash = await fileHash(deps);
    await startDiskRun(deps.state, { path: PATH, hash }, deps.clock.now().toISOString());
    (deps.files as MemoryFileSource).remove(PATH);
    putFile(deps, ARCHIVED, CSV);
    return { deps, scheduler, logged, hash };
  }

  test('конец хода: архивная копия - как пропавший файл', async () => {
    const { deps, scheduler, logged, hash } = await archived();
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1, hash });
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(0);
    expect(logged).toEqual([PRICE_DISK_RUN_MISSING_EVENT]);
  });

  test('обход записей: ни повтора, ни ежечасного события', async () => {
    const { deps, scheduler, logged } = await archived();
    const later = new Date(deps.clock.now().getTime() + PRICE_DISK_RUN_STALE_MS + 1);
    deps.clock.now = () => later;
    await settleBackgroundRuns(deps, scheduler, [], 'x');
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(0);
    expect(logged).toEqual([]);
  });

  test('сам путь треда архивный: ни с записью, ни без неё повтора нет', async () => {
    const { deps, scheduler, hash } = await archived();
    const thread = diskSyncThreadId(ARCHIVED);
    await settleDiskRun(deps, scheduler, thread, 'x');
    await startDiskRun(deps.state, { path: ARCHIVED, hash }, deps.clock.now().toISOString());
    await settleDiskRun(deps, scheduler, thread, 'x', { attempt: 1, hash });
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(0);
  });
});

describe('R5: ход по прежнему содержимому не закрывает запись нового', () => {
  const context = {
    ...createToolContext({ threadId: THREAD, agentId: PRICES_AGENT_ID, operationId: '1' }),
    initiator: { kind: 'scheduler' as const },
  };

  async function changed(deps: FullPricesDeps): Promise<void> {
    putFile(deps, PATH, priceCsv([['Болт', 99]]));
    const hash = await fileHash(deps);
    await startDiskRun(deps.state, { path: PATH, hash }, deps.clock.now().toISOString());
  }

  test('запись прежнего прайса', async () => {
    const deps = await baseDeps();
    const hash = await fileHash(deps);
    await stagePriceRows.execute(
      {
        path: PATH,
        supplierId: SUPPLIER_ID,
        headerRows: 1,
        columns: { name: 0, price: 1 },
        reset: true,
      },
      deps,
      context,
    );
    await changed(deps);
    await commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash: hash }, deps, context);
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({ status: 'queued' });
  });

  test('отчёт о прежнем прайсе', async () => {
    const deps = await baseDeps();
    const hash = await fileHash(deps);
    await changed(deps);
    await reportToManager.execute(
      {
        kind: 'needs_review',
        path: fileRefOf(PATH, deps.fileRefSecret),
        fileHash: hash,
        updated: 0,
        needsReview: 0,
        issueCodes: ['duplicate_row'],
      },
      deps,
      context,
    );
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({ status: 'queued' });
  });
});

describe('S6: запись идёт до постановки и отправки, сбой второго действия повторяется', () => {
  async function queuedRun() {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    await startDiskRun(
      deps.state,
      { path: PATH, hash: await fileHash(deps) },
      deps.clock.now().toISOString(),
    );
    return { deps, scheduler };
  }
  const broken = {
    schedule: async () => {
      throw new Error('очередь недоступна');
    },
  };

  test('постановка упала: повторная доставка ставит задачу один раз', async () => {
    const { deps, scheduler } = await queuedRun();
    await expect(settleDiskRun(deps, broken, THREAD, 'x', { attempt: 1 })).rejects.toThrow();
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({
      attempt: 2,
      scheduled: false,
    });
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1 });
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1 });
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(1);
    expect(messages(deps)).toHaveLength(0);
  });

  test('постановка упала: задачу ставит обязанность мониторинга', async () => {
    const { deps, scheduler } = await queuedRun();
    await expect(settleDiskRun(deps, broken, THREAD, 'x', { attempt: 1 })).rejects.toThrow();
    await settleBackgroundRuns(deps, scheduler, [], 'x');
    await settleBackgroundRuns(deps, scheduler, [], 'x');
    const tasks = await scheduler.claimDue(FAR_FUTURE);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.payload).toContain('"diskAttempt":2');
  });

  test('отправка упала: сообщение досылает обязанность, ровно одно', async () => {
    const { deps, scheduler } = await queuedRun();
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1 });
    const reply = deps.chat.reply.bind(deps.chat);
    deps.chat.reply = async () => {
      throw new Error('канал недоступен');
    };
    await expect(settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 2 })).rejects.toThrow();
    deps.chat.reply = reply;
    await settleBackgroundRuns(deps, scheduler, [], 'x');
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 2 });
    expect(messages(deps)).toHaveLength(1);
  });

  test('конец хода потерян: запись старше срока доводится обязанностью', async () => {
    const { deps, scheduler } = await queuedRun();
    await settleBackgroundRuns(deps, scheduler, [], 'x');
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(0);
    deps.clock.advance(PRICE_DISK_RUN_STALE_MS + 1);
    await settleBackgroundRuns(deps, scheduler, [], 'x');
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(1);
  });

  test('чужое содержимое и чужая постановка повтора не дают', async () => {
    const { deps, scheduler } = await queuedRun();
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1, hash: 'прежний' });
    putFile(deps, PATH, priceCsv([['Болт', 77]]));
    await settleDiskRun(deps, scheduler, THREAD, 'x', { attempt: 1 });
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(0);
    // Следующий проход начинает запись заново.
    await startDiskRun(
      deps.state,
      { path: PATH, hash: await fileHash(deps) },
      deps.clock.now().toISOString(),
    );
    expect(await readDiskRun(deps.state, THREAD)).toMatchObject({ attempt: 1, status: 'queued' });
  });
});

describe('S5, R8: тред, зависший до пакета (без записи)', () => {
  test('снятый тред: ожидание закрыто, файл перезагружается один раз с поставщиком', async () => {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    await writeState(deps.state, SCHEDULED_WAIT_NAMESPACE, THREAD, {
      agentId: PRICES_AGENT_ID,
      threadId: THREAD,
      since: deps.clock.now().toISOString(),
      taskId: '1',
      runAt: '',
      resolved: false,
    });
    await settleBackgroundRuns(deps, scheduler, [THREAD], 'background_released');
    await settleBackgroundRuns(deps, scheduler, [THREAD], 'background_released');
    const tasks = await scheduler.claimDue(FAR_FUTURE);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.payload).toContain(`supplierId=${SUPPLIER_ID}`);
    const wait = await readState(
      deps.state,
      SCHEDULED_WAIT_NAMESPACE,
      THREAD,
      scheduledWaitSchema,
    );
    expect(wait?.resolved ?? true).toBe(true);
  });

  test('диск недоступен: тред остаётся в списке и доводится позже', async () => {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    const list = deps.files.list.bind(deps.files);
    deps.files.list = async () => [];
    await settleBackgroundRuns(deps, scheduler, [THREAD], 'x');
    deps.files.list = list;
    await settleBackgroundRuns(deps, scheduler, [], 'x');
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(1);
  });

  test('файла на диске нет - только событие', async () => {
    const deps = await baseDeps();
    const scheduler = new MemoryScheduler(new SequentialIdGenerator());
    const logged: string[] = [];
    deps.log = (event) => void logged.push(event);
    await settleDiskRun(deps, scheduler, diskSyncThreadId('нет/файла.csv'), 'x');
    expect(logged).toEqual([PRICE_DISK_RUN_MISSING_EVENT]);
    expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(0);
    expect(messages(deps)).toHaveLength(0);
  });
});

describe('S8, R9: приостановки вне планового хода диска остаются', () => {
  const chat = { context: { initiator: { kind: 'user' as const, userId: 'u' } } };

  for (const [name, threadId, options] of [
    ['чат сотрудника', 'bot/u-232', chat],
    ['плановый ход не по диску', 'bot/u-233', SCHEDULER_TURN],
    ['тред диска, но ход сотрудника', THREAD, chat],
  ] as const) {
    test(`${name}: вопрос защиты остаётся`, async () => {
      const s = await stand(loopSteps(1));
      const spec = toRunSpec(s.declaration);
      const result = await s.runtime.run(spec, threadId, 'сделайте', options);
      expect(result.status).toBe('suspended');
      expect((await s.threads.load(threadId))?.suspension).toBeDefined();
    });
  }
});

const url = process.env['TEST_DATABASE_URL'];
describe.skipIf(url === undefined)('S5 на настоящем Postgres (база с миграциями)', () => {
  const CHAT = 'bot/u-232-pg';
  const HOURS_AGO = 2;

  test('тред диска старше часа снят и перезагружен, чат ждёт прежние сутки', async () => {
    const db = createPgClient({ url: url ?? '' });
    try {
      const threads = new PostgresThreadStore(db);
      const spec = toRunSpec({
        id: PRICES_AGENT_ID,
        prompt: 'Тест',
        tools: [],
        validators: [],
        model: MODEL_ALIAS,
      });
      await db.query('DELETE FROM threads WHERE id IN ($1, $2)', [THREAD, CHAT]);
      for (const threadId of [THREAD, CHAT]) {
        await threads.save({
          state: { threadId, agentId: PRICES_AGENT_ID, status: 'suspended', messages: [] },
          spec,
          suspension: { reason: 'вопрос' },
        });
      }
      const now = new Date(Date.now() + HOURS_AGO * 3_600_000);
      const deps = await baseDeps();
      const scheduler = new MemoryScheduler(new SequentialIdGenerator());
      const events: string[] = [];
      const signals: string[] = [];
      await runThreadHealthDuty(
        {
          store: pgThreadHealth(db),
          state: deps.state,
          log: (event) => void events.push(event),
          signal: async (code) => void signals.push(code),
          settleBackground: (suspended) =>
            settleBackgroundRuns(deps, scheduler, [], 'x', suspended),
        },
        now,
      );
      expect((await threads.load(THREAD))?.state.status).toBe('completed');
      expect((await threads.load(THREAD))?.suspension).toBeUndefined();
      expect((await threads.load(CHAT))?.state.status).toBe('suspended');
      expect(signals).toEqual([]);
      expect(events).not.toContain('stale_threads_pending');
      expect(await scheduler.claimDue(FAR_FUTURE)).toHaveLength(1);
      await db.query('DELETE FROM threads WHERE id IN ($1, $2)', [THREAD, CHAT]);
    } finally {
      await db.close();
    }
  });
});
