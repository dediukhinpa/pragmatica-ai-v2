import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FixedClock, LocalFileSource } from '@business-ai/adapters';
import { bindingThreadId, createToolContext } from '@business-ai/core';
import type { ChatHookContext } from '@business-ai/core/compose';
import { findSupplierFiles } from '../../src/agents/order-calc/find-supplier-files';
import { searchDiskContent } from '../../src/agents/order-calc/search-disk-content';
import { createOrderCalcAgent } from '../../src/agents/order-calc/declaration';
import { PostgresDiskFileLinkStore } from '../../src/adapters/disk-file-link-store';
import { PROJECT_BUTTONS } from '../../src/chat-hooks';
import {
  DISK_FILE_PREFIX,
  diskFileButtonId,
  resetDiskFileRepeatMemory,
  type DiskFileDelivery,
  type DiskFileLink,
  type DiskFileLinkStore,
} from '../../src/disk-file-send';
import { SEND_DISK_FILE_TOOL, sendDiskFile } from '../../src/disk-file-tool';
import { closeFilesForSupplierSearch } from '../../src/supplier-search-closed';
import { diskFileLinksOf } from '../../src/assembly/agents';
import { DISK_FILE_LINK_PORTS_KEY } from '../../src/adapters/disk-file-link-store';
import { assertDiskFileButtonsSupported, diskFileButtonsPatched } from '../../src/disk-file-tool';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';
import { buildOrderDeps } from '../agents/order-support';

/** Кнопки файлов диска и инструмент «пришли этот файл» (.79): склейка с проектом. */

const THREAD = bindingThreadId({ botId: 'bot-a', userId: '100' });
const FILE = 'produkciya/Поставщик А/Презентация А.pdf';
const SECRET_AREA = 'zakupki/Презентация Б.pdf';

let root = '';

class MemoryStore implements DiskFileLinkStore {
  readonly links = new Map<string, DiskFileLink>();
  readonly deliveries: DiskFileDelivery[] = [];
  async save(link: DiskFileLink): Promise<DiskFileLink> {
    this.links.set(link.id, link);
    return link;
  }
  async find(id: string): Promise<DiskFileLink | null> {
    return this.links.get(id) ?? null;
  }
  async recordDelivery(entry: DiskFileDelivery): Promise<void> {
    this.deliveries.push(entry);
  }
}

async function put(path: string, content: string): Promise<void> {
  const full = join(root, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content);
}

async function setup(buttons = false) {
  const deps = await buildOrderDeps({ request: null });
  const store = new MemoryStore();
  const files = new LocalFileSource({ root, stableSeconds: 0 });
  deps.diskFiles = files;
  deps.diskFileLinks = {
    store,
    files,
    clock: new FixedClock(),
    timezone: 'Europe/Moscow',
    label: 'K:',
    employees: { statusOf: async () => 'active' },
    buttonsEnabled: buttons,
  };
  return { deps, store };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'disk-wire-'));
  resetDiskFileRepeatMemory();
  await put(FILE, 'презентация');
  await put(SECRET_AREA, 'закупки');
});

afterEach(async () => {
  clearPragmatikaRuntime();
  await rm(root, { recursive: true, force: true });
});

const ctx = (operationId = 'op-1') =>
  createToolContext({ threadId: THREAD, agentId: 'order-calc', operationId });

describe('поиск выдаёт идентификаторы только файлам из produkciya', () => {
  test('findSupplierFiles: у файла produkciya есть fileId, у zakupki нет', async () => {
    const { deps } = await setup();
    const out = await findSupplierFiles.execute({ query: 'презентация' }, deps, ctx());
    const byPath = new Map(out.files.map((file) => [file.path, file.fileId]));
    expect(byPath.get(`K:/${FILE}`)).toMatch(/^[0-9a-f]{16}$/u);
    expect(byPath.has(`K:/${SECRET_AREA}`)).toBe(true);
    expect(byPath.get(`K:/${SECRET_AREA}`)).toBeUndefined();
  });

  test('searchDiskContent: файл по имени получает fileId, чужой путь знаний - нет', async () => {
    const { deps } = await setup();
    deps.knowledge = { search: async () => [{ documentId: 'note:1', snippet: 'x', score: 1 }] };
    const out = await searchDiskContent.execute({ query: 'презентация' }, deps, ctx());
    expect(out.files.find((f) => f.path === `K:/${FILE}`)?.fileId).toMatch(/^[0-9a-f]{16}$/u);
  });

  test('без кнопок (платформа их не показывает): сообщение с кнопками не шлётся', async () => {
    const { deps } = await setup(false);
    await findSupplierFiles.execute({ query: 'презентация' }, deps, ctx());
    expect(deps.chat.outboxOf?.(THREAD) ?? []).toHaveLength(0);
  });

  test('с включённым флагом кнопки уходят, не больше пяти, id без пути', async () => {
    const { deps } = await setup(true);
    for (let i = 0; i < 7; i += 1) await put(`produkciya/Поставщик А/Презентация ${i}.pdf`, `${i}`);
    await findSupplierFiles.execute({ query: 'презентация', limit: 20 }, deps, ctx());
    type Out = { message?: { buttons?: Array<{ id: string }> } };
    const message = (deps.chat as unknown as { outbox: Out[] })
      .outbox.find((record) => record.message?.buttons !== undefined)?.message;
    expect(message?.buttons).toHaveLength(5);
    for (const button of message?.buttons ?? []) {
      expect(button.id.startsWith(`${DISK_FILE_PREFIX}:`)).toBe(true);
      expect(button.id).not.toContain('/');
    }
  });
});

describe('«пришли этот файл» - инструмент sendDiskFile', () => {
  test('файл уходит вложением в тот же тред, содержимое то же', async () => {
    const { deps } = await setup();
    const found = await findSupplierFiles.execute({ query: 'презентация А' }, deps, ctx());
    const fileId = found.files.find((f) => f.path === `K:/${FILE}`)?.fileId ?? '';
    const out = await sendDiskFile.execute({ fileId }, deps, ctx('op-2'));
    expect(out.status).toBe('sent');
    type Out = { threadId: string; file?: { name: string; content: Uint8Array } };
    const sent = (deps.chat as unknown as { outbox: Out[] })
      .outbox.filter((record) => record.file !== undefined);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.threadId).toBe(THREAD);
    expect(Buffer.from(sent[0]?.file?.content ?? []).toString('utf8')).toBe('презентация');
    expect(JSON.stringify(out)).not.toMatch(/https?:/u);
  });

  test('подделанный fileId и чужой тред: отказ', async () => {
    const { deps } = await setup();
    const forged = await sendDiskFile.execute({ fileId: 'ffffffffffffffff' }, deps, ctx());
    expect(forged.status).toBe('refused');
    const found = await findSupplierFiles.execute({ query: 'презентация А' }, deps, ctx());
    const fileId = found.files.find((f) => f.path === `K:/${FILE}`)?.fileId ?? '';
    const other = createToolContext({
      threadId: bindingThreadId({ botId: 'bot-a', userId: '200' }),
      agentId: 'order-calc',
      operationId: 'op-x',
    });
    const refused = await sendDiskFile.execute({ fileId }, deps, other);
    expect(refused.status).toBe('refused');
  });

  test('инструмент и промпт включаются только вместе с поиском файлов', async () => {
    const deps = await buildOrderDeps({ request: null });
    const on = createOrderCalcAgent({ supplierFiles: true, diskFileSend: true } as never);
    const off = createOrderCalcAgent({} as never);
    void deps;
    expect(JSON.stringify(on.tools?.map((tool) => tool.name))).toContain(SEND_DISK_FILE_TOOL);
    expect(JSON.stringify(off.tools?.map((tool) => tool.name))).not.toContain(SEND_DISK_FILE_TOOL);
  });

  test('флаг отправки выключен (как в .78): поиск файлов есть, инструмента и абзаца нет', () => {
    const files = createOrderCalcAgent({ supplierFiles: true } as never);
    const names = JSON.stringify(files.tools?.map((tool) => tool.name));
    expect(names).toContain('findSupplierFiles');
    expect(names).not.toContain(SEND_DISK_FILE_TOOL);
    expect(files.prompt).not.toContain(SEND_DISK_FILE_TOOL);
    expect(files.prompt).not.toContain('fileId');
  });
});

describe('обработчик кнопки в насосе чата', () => {
  function hookContext(overrides: Partial<ChatHookContext> = {}) {
    const said: string[] = [];
    const files: string[] = [];
    const context: ChatHookContext = {
      threadId: THREAD,
      userId: '100',
      agentId: 'order-calc',
      botId: 'bot-a',
      say: async (text) => {
        said.push(text);
      },
      sendFile: async (file) => {
        files.push(file.name);
      },
      allowed: async () => true,
      check: async () => ({ allowed: true }),
      runAgent: async () => undefined,
      resumeScheduledWaits: async () => undefined,
      log: () => undefined,
      ...overrides,
    };
    return { context, said, files };
  }

  const handler = () => {
    const found = PROJECT_BUTTONS.find((item) => item.prefix === DISK_FILE_PREFIX);
    if (found === undefined) throw new Error('нет обработчика dfile');
    return found;
  };

  async function runtimeWith(deps: Awaited<ReturnType<typeof setup>>['deps']) {
    setPragmatikaRuntime({ orderCalc: deps, clock: new FixedClock() } as never);
  }

  test('нажатие: файл в тот же чат, кнопка повторяется только вручную', async () => {
    const { deps } = await setup();
    await runtimeWith(deps);
    const found = await findSupplierFiles.execute({ query: 'презентация А' }, deps, ctx());
    const fileId = found.files.find((f) => f.path === `K:/${FILE}`)?.fileId ?? '';
    const { context, said, files } = hookContext();
    const code = await handler().handle(diskFileButtonId(fileId), context);
    expect(code).toBe('dfile_sent');
    expect(files).toEqual(['Презентация А.pdf']);
    expect(said[0]).toContain('Презентация А.pdf');
    expect(handler().replay).toBe('manual');
  });

  test('файл со словом «договор» в produkciya: кнопка и просьба отказывают', async () => {
    const closed = 'produkciya/Поставщик А/Договор поставки А.pdf';
    await put(closed, 'договор');
    const { deps, store } = await setup(true);
    await runtimeWith(deps);
    // Как в сборке: поиск видит диск через обёртку «закрытого»; файлы отправки - сырые, так что
    // отказ ниже даёт сама проверка пути, а не обёртка.
    if (deps.diskFiles !== undefined) deps.diskFiles = closeFilesForSupplierSearch(deps.diskFiles);
    // Поиск файлов закрытое не выдаёт и идентификатор не создаёт.
    const found = await findSupplierFiles.execute({ query: 'договор поставки А' }, deps, ctx());
    expect(found.files.some((f) => f.path.includes('Договор'))).toBe(false);
    // Связь, выданная в обход поиска (старая или поддельная), всё равно отказ.
    const forged = 'forged-link-1';
    await store.save({
      id: forged,
      threadId: THREAD,
      userId: '100',
      path: closed,
      sha256: 'x',
      mtimeMs: 0,
      createdAt: new Date(0),
    });
    const out = await sendDiskFile.execute({ fileId: forged }, deps, ctx('op-closed'));
    expect(out.status).not.toBe('sent');
    const { context, files } = hookContext();
    const code = await handler().handle(diskFileButtonId(forged), context);
    expect(code).not.toBe('dfile_sent');
    expect(files).toEqual([]);
  });

  test('чужой помощник, нет права и «не наша» кнопка', async () => {
    const { deps } = await setup();
    await runtimeWith(deps);
    const found = await findSupplierFiles.execute({ query: 'презентация А' }, deps, ctx());
    const id = diskFileButtonId(found.files.find((f) => f.path === `K:/${FILE}`)?.fileId ?? '');
    const foreign = hookContext({ agentId: 'prices' });
    expect(await handler().handle(id, foreign.context)).toBe('foreign_scenario');
    expect(foreign.files).toHaveLength(0);
    const denied = hookContext({ check: async () => ({ allowed: false }) });
    expect(await handler().handle(id, denied.context)).toBe('dfile_denied');
    expect(denied.files).toHaveLength(0);
    expect(await handler().handle('dfile:не-идентификатор', hookContext().context)).toBeNull();
  });

  test('приложение не собрано: понятный текст, файл не уходит', async () => {
    const { context, said, files } = hookContext();
    expect(await handler().handle(diskFileButtonId('0123456789abcdef'), context)).toBe(
      'project_not_ready',
    );
    expect(said).toHaveLength(1);
    expect(files).toHaveLength(0);
  });
});

describe('постоянное хранилище и миграция', () => {
  test('SQL пишет в disk_file_links, не в состояние процессов; журнал отдельно', async () => {
    const calls: string[] = [];
    const db = {
      query: async (sql: string) => {
        calls.push(sql);
        return sql.startsWith('INSERT INTO disk_file_links') || sql.startsWith('SELECT')
          ? [{
              id: '0123456789abcdef', thread_id: THREAD, user_id: '100', path: FILE, sha256: 'h',
              mtime_ms: '5', created_at: '2026-12-19T09:00:00.000Z',
            }]
          : [];
      },
    };
    const store = new PostgresDiskFileLinkStore(db as never);
    const saved = await store.save({
      id: '0123456789abcdef', threadId: THREAD, userId: '100', path: FILE, sha256: 'h',
      mtimeMs: 5, createdAt: new Date('2026-12-19T09:00:00.000Z'),
    });
    expect(saved.mtimeMs).toBe(5);
    expect((await store.find('0123456789abcdef'))?.path).toBe(FILE);
    await store.recordDelivery({
      linkId: 'x', userId: '100', threadId: THREAD, path: FILE, outcome: 'sent', at: new Date(),
    });
    expect(calls.join('\n')).not.toContain('workflow_state');
    expect(calls.some((sql) => sql.includes('disk_file_deliveries'))).toBe(true);
  });

  test('миграция 031 только добавляет и идемпотентна (откат образа не нужен)', async () => {
    const sql = await readFile('db/app/031_disk_file_links.sql', 'utf8');
    const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
    expect(code).not.toMatch(/\b(DROP|ALTER|DELETE|TRUNCATE|UPDATE)\b/iu);
    for (const create of code.match(/CREATE (UNIQUE )?(TABLE|INDEX)[^;]*/giu) ?? []) {
      expect(create).toContain('IF NOT EXISTS');
    }
    const down = await readFile('db/app/rollback/031_down.sql', 'utf8');
    expect(down).toContain('DROP TABLE IF EXISTS disk_file_links');
  });
});

describe('один флаг DISK_FILE_BUTTONS_ENABLED на всю отправку файлов (.79)', () => {
  const store = new PostgresDiskFileLinkStore({} as never);
  const contextOf = (flag: string) =>
    ({
      project: { DISK_FILE_BUTTONS_ENABLED: flag, BUSINESS_TIMEZONE: 'Europe/Moscow' },
      ports: { extra: { [DISK_FILE_LINK_PORTS_KEY]: store } },
      config: {},
      services: { clock: new FixedClock(), log: () => undefined },
    }) as never;
  const disk = new LocalFileSource({ root: tmpdir(), stableSeconds: 0 });

  test('флаг выключен: связей нет (ни fileId, ни записей в базе)', () => {
    expect(diskFileLinksOf(contextOf('false'), disk)).toEqual({});
  });

  test('флаг включён: связи собраны', () => {
    expect(diskFileLinksOf(contextOf('true'), disk).diskFileLinks?.buttonsEnabled).toBe(true);
  });

  test('флаг включён, а патча платформы нет: ошибка старта с понятным текстом', () => {
    expect(() => assertDiskFileButtonsSupported(true, false)).toThrow('нет патча кнопки файла');
    expect(() => assertDiskFileButtonsSupported(false, false)).not.toThrow();
    expect(() => assertDiskFileButtonsSupported(true, true)).not.toThrow();
  });

  test('в разработке патч пакета на месте', () => {
    expect(diskFileButtonsPatched()).toBe(true);
  });
});
