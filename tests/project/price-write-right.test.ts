import { beforeEach, describe, expect, test } from 'bun:test';
import {
  MemoryAccessPolicy,
  MemoryDirectoryService,
  RulesAccessPolicy,
} from '@business-ai/adapters';
import {
  createAccessRulesSchema,
  createToolContext,
  isDomainError,
  knownAccessActions,
  type AccessPolicy,
  type JsonValue,
  type ScriptRunOutcome,
  type ToolContext,
} from '@business-ai/core';
import { ACTION_WRITE_PRICE_BASE, PROJECT_ACCESS_RESTRICTIONS } from '../../src/access-actions';
import { commitPriceImport } from '../../src/agents/prices/commit-price-import';
import {
  PRICES_AGENT_ID,
  SCRIPT_UNCONFIRMED_NAMESPACE,
} from '../../src/agents/prices/deps';
import { employeeAccessVerdict } from '../../src/agents/prices/employee-threads';
import { DISK_SYNC_THREAD_PREFIX } from '../../src/agents/prices/price-disk-sync';
import { loadImportMeta, saveImportMeta } from '../../src/agents/prices/price-state';
import { readPriceFile } from '../../src/agents/prices/read-price-file';
import { runDataScript } from '../../src/agents/prices/run-data-script';
import { savePriceImport } from '../../src/agents/prices/save-price-import';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import { stagingImportId } from '../../src/agents/prices/staging-source';
import { tableFormFingerprint } from '../../src/agents/prices/table-form';
import {
  MemorySupplierPriceScripts,
} from '../../src/kit/adapters/memory/supplier-price-scripts';
import { writeEditedPricesToDb } from '../../src/price-edit-db-write';
import { followupExpiry, loadFollowup, saveFollowup } from '../../src/price-edit-followup';
import {
  PRICE_WRITE_DENIED_TEXT,
  PRICE_WRITE_UNAVAILABLE_TEXT,
  priceWriteVerdict,
  type PriceWriteVerdict,
} from '../../src/price-write-right';
import { pragmatikaProject } from '../../src/project';
import { SUPPLIER_ID, priceCsv, putFile } from '../agents/support';
import {
  EMPLOYEE_THREAD,
  SCHEDULER_CTX,
  buildFullPricesDeps,
  employeeContext,
  skuItem,
  type FullPricesDeps,
} from '../agents/prices-support';

/**
 * Право записи цен в базу (`prices.write_base`, решение владельца 01.12.2026): решает код в
 * момент записи. Нет правила, нет политики или сбой каталога - запись закрыта; без человека
 * пишет только плановая синхронизация диска.
 */

const WRITER = 'u-writer';
const FILE = 'Прайсы/металл.csv';
const COLUMNS = { name: 0, price: 1 };
const OLD_PRICE = 10;
const NEW_PRICE = 11;

const WRITER_CTX = employeeContext(WRITER, EMPLOYEE_THREAD);
const DISK_CTX: ToolContext = createToolContext({
  threadId: `${DISK_SYNC_THREAD_PREFIX}file`,
  agentId: PRICES_AGENT_ID,
  operationId: 'op-disk',
  initiator: { kind: 'scheduler' },
});
/** Сотрудник в треде с префиксом диска: имя треда права не даёт. */
const EMPLOYEE_IN_DISK_THREAD = employeeContext(WRITER, DISK_CTX.threadId);
/** Инициатор не передан: рантайм не знает, кто начал ход. */
const UNKNOWN_CTX: ToolContext = createToolContext({
  threadId: DISK_CTX.threadId,
  agentId: PRICES_AGENT_ID,
  operationId: 'op-unknown',
});

/** Политика в памяти с перечисленными действиями бота цен. */
function granted(...actions: string[]): MemoryAccessPolicy {
  const policy = new MemoryAccessPolicy();
  for (const action of actions) policy.allow({ userId: WRITER, botId: PRICES_AGENT_ID, action });
  return policy;
}

/** Настоящая политика платформы: бот открыт отделу, правило записи цен - по желанию. */
function realPolicy(withRule: boolean, failing = false): AccessPolicy {
  const known = knownAccessActions(pragmatikaProject.accessActions);
  const allow = { departments: ['100'] };
  const actions = withRule ? { [ACTION_WRITE_PRICE_BASE]: { allow } } : {};
  const bots = { [PRICES_AGENT_ID]: { allow, actions } };
  const rules = createAccessRulesSchema(known).parse({ version: 1, bots });
  const directory = new MemoryDirectoryService();
  directory.set(WRITER, ['department:100']);
  directory.failing = failing;
  return new RulesAccessPolicy(rules, directory, known, {
    restrictions: PROJECT_ACCESS_RESTRICTIONS,
  });
}

interface RightCase {
  name: string;
  access: AccessPolicy | undefined;
  context: ToolContext;
  verdict: PriceWriteVerdict;
}

const broken: AccessPolicy = {
  isAllowed: async () => {
    throw new Error('политика недоступна');
  },
};

const CASES: RightCase[] = [
  {
    name: 'право есть',
    access: granted('chat.message', ACTION_WRITE_PRICE_BASE),
    context: WRITER_CTX,
    verdict: 'allowed',
  },
  {
    name: 'право есть по правилу отдела',
    access: realPolicy(true),
    context: WRITER_CTX,
    verdict: 'allowed',
  },
  {
    name: 'только чат с ботом',
    access: granted('chat.message'),
    context: WRITER_CTX,
    verdict: 'denied',
  },
  {
    name: 'в файле нет правила действия',
    access: realPolicy(false),
    context: WRITER_CTX,
    verdict: 'denied',
  },
  { name: 'политики нет', access: undefined, context: WRITER_CTX, verdict: 'denied' },
  {
    name: 'сбой каталога сотрудников',
    access: realPolicy(true, true),
    context: WRITER_CTX,
    verdict: 'unavailable',
  },
  { name: 'сбой самой политики', access: broken, context: WRITER_CTX, verdict: 'unavailable' },
  {
    name: 'неизвестный инициатор в треде диска',
    access: granted(ACTION_WRITE_PRICE_BASE),
    context: UNKNOWN_CTX,
    verdict: 'denied',
  },
  {
    name: 'плановый ход вне треда диска',
    access: granted(ACTION_WRITE_PRICE_BASE),
    context: SCHEDULER_CTX,
    verdict: 'denied',
  },
  {
    name: 'сотрудник без права в треде диска',
    access: granted('chat.message'),
    context: EMPLOYEE_IN_DISK_THREAD,
    verdict: 'denied',
  },
  {
    name: 'плановая синхронизация диска',
    access: undefined,
    context: DISK_CTX,
    verdict: 'allowed',
  },
];

let deps: FullPricesDeps;

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  putFile(deps, FILE, priceCsv([['Болт', NEW_PRICE]]));
});

const basePrices = async () =>
  (await deps.prices.listBySupplier(SUPPLIER_ID)).map((item) => item.price);

/** Зависимости с политикой случая (в том числе с её отсутствием). */
const withAccess = (access: AccessPolicy | undefined): FullPricesDeps => ({
  ...deps,
  access: access as FullPricesDeps['access'],
});

const stage = (context: ToolContext, extra: Record<string, unknown> = {}) =>
  stagePriceRows.execute(
    {
      path: FILE,
      supplierId: SUPPLIER_ID,
      tableIndex: 0,
      headerRows: 1,
      columns: COLUMNS,
      reset: false,
      ...extra,
    },
    deps,
    context,
  );

const commit = (fileHash: string, context: ToolContext, over: FullPricesDeps = deps) =>
  commitPriceImport.execute({ supplierId: SUPPLIER_ID, fileHash }, over, context);

/** Отказ с текстом своего случая: «права нет» и «повторите позже» путать нельзя. */
function expectRefusal(error: unknown, verdict: PriceWriteVerdict): void {
  expect(isDomainError(error) && error.code).toBe('access_denied');
  expect((error as Error).message).toBe(
    verdict === 'denied' ? PRICE_WRITE_DENIED_TEXT : PRICE_WRITE_UNAVAILABLE_TEXT,
  );
}

describe('право записи цен: одно решение во всех точках записи', () => {
  for (const { name, access, context, verdict } of CASES) {
    test(`${name}: ${verdict}`, async () => {
      expect(await priceWriteVerdict({ access }, context)).toBe(verdict);
    });

    test(`savePriceImport, ${name}: ${verdict}`, async () => {
      const { hash } = await readPriceFile.execute({ path: FILE }, deps, context);
      const args = {
        path: FILE,
        supplierId: SUPPLIER_ID,
        fileHash: hash,
        tableIndex: 0,
        headerRows: 1,
        columns: COLUMNS,
        defaultCurrency: 'RUB',
      };
      const run = savePriceImport.execute(args, withAccess(access), context);
      if (verdict === 'allowed') {
        expect(await run).toMatchObject({ saved: 1 });
        expect(await basePrices()).toEqual([NEW_PRICE]);
        return;
      }
      expectRefusal(await run.catch((e: unknown) => e), verdict);
      expect(await basePrices()).toEqual([]);
    });

    test(`commitPriceImport, ${name}: ${verdict}`, async () => {
      const { fileHash } = await stage(context);
      const run = commit(fileHash, context, withAccess(access));
      if (verdict === 'allowed') {
        expect(await run).toMatchObject({ saved: 1 });
        expect(await basePrices()).toEqual([NEW_PRICE]);
        return;
      }
      expectRefusal(await run.catch((e: unknown) => e), verdict);
      expect(await basePrices()).toEqual([]);
    });
  }

  test('отказ не теряет набор: его фиксирует сотрудник с правом', async () => {
    const { fileHash } = await stage(WRITER_CTX);
    const refused = await commit(fileHash, WRITER_CTX, withAccess(granted('chat.message'))).catch(
      (e: unknown) => e,
    );
    expectRefusal(refused, 'denied');
    const allowed = withAccess(granted(ACTION_WRITE_PRICE_BASE));
    expect(await commit(fileHash, WRITER_CTX, allowed)).toMatchObject({ saved: 1 });
  });
});

describe('writeEditedPricesToDb: право того, кто отвечает «да»', () => {
  const answer = (over: FullPricesDeps, context: ToolContext = WRITER_CTX) =>
    writeEditedPricesToDb.execute(
      { supplierId: SUPPLIER_ID, matches: [{ change: 0, sku: 'B8', addIfMissing: false }] },
      over,
      context,
    );

  beforeEach(async () => {
    await deps.prices.saveImport(SUPPLIER_ID, [skuItem('Болт М8', OLD_PRICE, 'B8')], 'seed');
    const now = deps.clock.now();
    await saveFollowup(deps.state, EMPLOYEE_THREAD, {
      createdAt: now.toISOString(),
      expiresAt: followupExpiry(now),
      sourceName: 'прайс.xlsx',
      resultName: 'прайс_новые_цены.xlsx',
      supplier: null,
      changes: [
        {
          place: 'Лист 1',
          table: 0,
          row: 1,
          col: 1,
          rowCells: ['Болт М8', 'B8'],
          oldPrice: OLD_PRICE,
          newPrice: NEW_PRICE,
        },
      ],
    });
  });

  for (const { name, access, context, verdict } of CASES) {
    if (context !== WRITER_CTX) continue;
    test(`${name}: ${verdict}`, async () => {
      const run = answer(withAccess(access));
      if (verdict === 'allowed') {
        expect((await run).status).toBe('written');
        expect(await basePrices()).toEqual([NEW_PRICE]);
        return;
      }
      expectRefusal(await run.catch((e: unknown) => e), verdict);
      expect(await basePrices()).toEqual([OLD_PRICE]);
      // Ожидание правки цело: после выдачи права «да» можно повторить.
      expect(await loadFollowup(deps.state, EMPLOYEE_THREAD, deps.clock.now())).not.toBeNull();
    });
  }

  test('ход без человека не пишет даже в треде диска', async () => {
    for (const context of [DISK_CTX, SCHEDULER_CTX, UNKNOWN_CTX]) {
      const error = await answer(deps, context).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
    }
    expect(await basePrices()).toEqual([OLD_PRICE]);
  });
});

describe('общий staging: плановый ход не записывает набор сотрудника', () => {
  test('набор сотрудника: фиксация отклонена, после reset плановый ход пишет свой', async () => {
    // Сотрудник без права выбрал не тот столбец: в наборе количество вместо цены.
    putFile(deps, FILE, ['Наименование,Цена,Остаток', `Болт,${NEW_PRICE},700`].join('\n'));
    const { fileHash } = await stage(WRITER_CTX, { columns: { name: 0, price: 2 } });
    const error = await commit(fileHash, DISK_CTX).catch((e: unknown) => e);
    expect(isDomainError(error) && error.code).toBe('conflict');
    expect((error as Error).message).toContain('reset=true');
    expect(await basePrices()).toEqual([]);
    // Плановый ход начинает заново и без reset: чужие строки не попадают в его набор.
    expect(await stage(DISK_CTX)).toMatchObject({ staged: 1, totalStaged: 1 });
    expect(await commit(fileHash, DISK_CTX)).toMatchObject({ saved: 1 });
    expect(await basePrices()).toEqual([NEW_PRICE]);
  });

  test('сотрудник дополнил плановый набор: плановая фиксация отклонена', async () => {
    const { fileHash } = await stage(DISK_CTX);
    await stage(WRITER_CTX);
    const error = await commit(fileHash, DISK_CTX).catch((e: unknown) => e);
    expect(isDomainError(error) && error.code).toBe('conflict');
    expect(await basePrices()).toEqual([]);
  });

  test('сбой сразу после добавления строк сотрудника: набор уже не плановый', async () => {
    const { fileHash } = await stage(DISK_CTX);
    const { staging } = deps;
    const append = staging.append.bind(staging);
    staging.append = async (...args) => {
      await append(...args);
      throw new Error('сбой после записи строк');
    };
    const columns = { name: 0, price: 1, sku: 0 };
    expect(await stage(WRITER_CTX, { columns }).catch((e: unknown) => e)).toBeInstanceOf(Error);
    staging.append = append;
    expect((await staging.load(`${SUPPLIER_ID}:${fileHash}`))?.items).toHaveLength(2);
    const error = await commit(fileHash, DISK_CTX).catch((e: unknown) => e);
    expect(isDomainError(error) && error.code).toBe('conflict');
    expect(await basePrices()).toEqual([]);
  });

  test('большой файл планового хода: куски копятся, набор не сбрасывается', async () => {
    putFile(deps, FILE, priceCsv([['Болт', NEW_PRICE], ['Гайка', OLD_PRICE]]));
    expect(await stage(DISK_CTX, { toRow: 2 })).toMatchObject({ totalStaged: 1, nextRow: 2 });
    const last = await stage(DISK_CTX, { fromRow: 2 });
    expect(last).toMatchObject({ totalStaged: 2, nextRow: null });
    expect(await commit(last.fileHash, DISK_CTX)).toMatchObject({ saved: 2 });
  });
});

describe('сохранённый скрипт разбора - отложенная запись цен', () => {
  const CODE = 'def run(tables, source):\n    return []\n';
  const STATS = {
    durationMs: 1,
    queueMs: 0,
    codeBytes: 1,
    inBytes: 1,
    fileBytes: 0,
    outBytes: 1,
    exitCode: 0,
    uidSwitched: true,
  };
  const result: JsonValue = [{ name: 'Болт', price: NEW_PRICE }];
  const outcome: ScriptRunOutcome = { ok: true, result, stats: STATS };
  let scripts: MemorySupplierPriceScripts;

  beforeEach(() => {
    scripts = new MemorySupplierPriceScripts();
    deps.priceScripts = scripts;
    deps.scriptSandbox = { run: async () => outcome };
  });

  /** Скрипт сотрудника по файлу с диска; возвращает сводку и сохранённую версию формы. */
  async function runScript(access: AccessPolicy | undefined) {
    const over = withAccess(access);
    const out = await runDataScript.execute(
      { code: CODE, fileRef: FILE, resultKind: 'price_items', supplierId: SUPPLIER_ID },
      over,
      WRITER_CTX,
    );
    const parsed = await deps.parser.parse(FILE, await deps.files.read(FILE));
    const saved = await scripts.findLatest(SUPPLIER_ID, tableFormFingerprint(parsed.tables));
    return { summary: out.summary as Record<string, JsonValue>, saved };
  }

  for (const { name, access, context, verdict } of CASES) {
    if (context !== WRITER_CTX) continue;
    test(`${name}: скрипт ${verdict === 'allowed' ? 'сохранён' : 'не сохранён'}`, async () => {
      const { summary, saved } = await runScript(access);
      // Разбор для самого сотрудника работает при любом праве.
      expect(summary).toMatchObject({ accepted: true, staged: 1 });
      if (verdict === 'allowed') {
        expect(summary['scriptVersion']).toBe(1);
        expect(saved?.code).toBe(CODE);
      } else {
        expect(summary['scriptVersion']).toBeNull();
        expect(saved).toBeNull();
      }
    });
  }

  for (const [name, access, confirmed] of [
    ['с правом', granted(ACTION_WRITE_PRICE_BASE), true],
    ['без права', granted('chat.message'), false],
  ] as const) {
    test(`предложение фиксирует сотрудник ${name}: скрипт подтверждён - ${confirmed}`, async () => {
      // Скрипт сохранил сотрудник с правом, метка «не подтверждён» стоит.
      await runScript(granted(ACTION_WRITE_PRICE_BASE));
      const hash = (await deps.files.stat(FILE))?.hash ?? '';
      const importId = stagingImportId(SUPPLIER_ID, hash);
      const mark = () => deps.state.get(SCRIPT_UNCONFIRMED_NAMESPACE, `import:${importId}`);
      expect(await mark()).not.toBeNull();
      // Набор из чата в базу не пишется: предложить его может каждый, отказа здесь нет.
      const meta = await loadImportMeta(deps, importId);
      if (meta === null) throw new Error('нет сведений об импорте');
      await saveImportMeta(deps, importId, { ...meta, source: 'intake' });
      const out = await commit(hash, WRITER_CTX, withAccess(access));
      expect(out.status).toBe('proposed_not_written');
      expect((await mark()) === null).toBe(confirmed);
    });
  }
});

describe('кому бот пишет сам и чей ящик просматривает', () => {
  const chatAndWrite = ['chat.message', ACTION_WRITE_PRICE_BASE];
  test('нужны и чат, и право записи цен; без политики - прежнее поведение', async () => {
    const verdict = (access: AccessPolicy | undefined) =>
      employeeAccessVerdict(withAccess(access), WRITER);
    expect(await verdict(granted(...chatAndWrite))).toBe('allowed');
    expect(await verdict(granted('chat.message'))).toBe('denied');
    expect(await verdict(granted(ACTION_WRITE_PRICE_BASE))).toBe('denied');
    expect(await verdict(realPolicy(false))).toBe('denied');
    expect(await verdict(realPolicy(true, true))).toBe('unavailable');
    expect(await verdict(undefined)).toBe('allowed');
  });
});
