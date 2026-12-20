import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FixedClock, LocalFileSource } from '@business-ai/adapters';
import { bindingThreadId, createToolContext } from '@business-ai/core';
import {
  DISK_FILE_PREFIX,
  resetDiskFileRepeatMemory,
  type DiskFileDelivery,
  type DiskFileLink,
  type DiskFileLinkStore,
} from '../../src/disk-file-send';
import { DISK_FILE_MORE_HINT, offerFileOriginButtons } from '../../src/disk-file-tool';
import { buildOrderDeps } from '../agents/order-support';

/** .82, кнопка файла-источника строки шорт-листа (R18): имя в строке, кнопки до пяти. */

const THREAD = bindingThreadId({ botId: 'bot-a', userId: '100' });
let root = '';

class MemoryStore implements DiskFileLinkStore {
  readonly links = new Map<string, DiskFileLink>();
  async save(link: DiskFileLink): Promise<DiskFileLink> {
    this.links.set(link.id, link);
    return link;
  }
  async find(id: string): Promise<DiskFileLink | null> {
    return this.links.get(id) ?? null;
  }
  async recordDelivery(_entry: DiskFileDelivery): Promise<void> {}
}

async function put(path: string): Promise<void> {
  const full = join(root, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, path);
}

async function setup(buttons: boolean) {
  const deps = await buildOrderDeps({ request: null });
  const files = new LocalFileSource({ root, stableSeconds: 0 });
  deps.diskFiles = files;
  deps.diskFileLinks = {
    store: new MemoryStore(),
    files,
    clock: new FixedClock(),
    timezone: 'Europe/Moscow',
    label: 'K:',
    employees: { statusOf: async () => 'active' },
    buttonsEnabled: buttons,
  };
  return deps;
}

const proposalOf = (paths: string[]) => ({
  entries: paths.map((file) => ({ fileOrigin: { file, section: 'Раздел' } })),
}) as never;

const ctx = createToolContext({ threadId: THREAD, agentId: 'order-calc', operationId: 'op-1' });

type Sent = { message?: { text?: string; buttons?: Array<{ id: string; label: string }> } };
const sentOf = (deps: unknown): Sent[] => (deps as { chat: { outbox: Sent[] } }).chat.outbox;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'origin-btn-'));
  resetDiskFileRepeatMemory();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('кнопки файлов-источников строк', () => {
  test('кнопка с именем файла, id без пути', async () => {
    await put('produkciya/Раздел_Иванов/прайс.xlsx');
    const deps = await setup(true);
    const sent = await offerFileOriginButtons(
      proposalOf(['produkciya/Раздел_Иванов/прайс.xlsx']),
      deps,
      ctx,
      'k',
    );
    expect(sent).toBe(1);
    const buttons = sentOf(deps).find((r) => r.message?.buttons)?.message?.buttons ?? [];
    expect(buttons.map((b) => b.label)).toEqual(['прайс.xlsx']);
    expect(buttons[0]?.id.startsWith(`${DISK_FILE_PREFIX}:`)).toBe(true);
    expect(JSON.stringify(buttons)).not.toContain('Иванов');
  });

  test('семь файлов: пять кнопок и подсказка про «пришли файл»', async () => {
    const paths = Array.from({ length: 7 }, (_, i) => `produkciya/Р/прайс ${i}.xlsx`);
    for (const path of paths) await put(path);
    const deps = await setup(true);
    await offerFileOriginButtons(proposalOf(paths), deps, ctx, 'k');
    const message = sentOf(deps).find((r) => r.message?.buttons)?.message;
    expect(message?.buttons).toHaveLength(5);
    expect(message?.text).toContain(DISK_FILE_MORE_HINT);
  });

  test('один файл у нескольких строк - одна кнопка; кнопки выключены - ничего', async () => {
    await put('produkciya/Р/прайс.xlsx');
    const same = ['produkciya/Р/прайс.xlsx', 'produkciya/Р/прайс.xlsx'];
    const deps = await setup(true);
    expect(await offerFileOriginButtons(proposalOf(same), deps, ctx, 'k')).toBe(1);
    const off = await setup(false);
    expect(await offerFileOriginButtons(proposalOf(same), off, ctx, 'k')).toBe(0);
    expect(sentOf(off).filter((r) => r.message?.buttons)).toHaveLength(0);
  });

  test('закрытый путь кнопки не получает', async () => {
    await put('zakupki/секрет.xlsx');
    const deps = await setup(true);
    const closed = proposalOf(['zakupki/секрет.xlsx']);
    expect(await offerFileOriginButtons(closed, deps, ctx, 'k')).toBe(0);
  });
});
