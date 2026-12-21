import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FixedClock, LocalFileSource } from '@business-ai/adapters';
import { bindingThreadId, createToolContext } from '@business-ai/core';
import { findSupplierFiles } from '../../src/agents/order-calc/find-supplier-files';
import { searchDiskContent } from '../../src/agents/order-calc/search-disk-content';
import {
  isDeliverablePath,
  resetDiskFileRepeatMemory,
  type DiskFileDelivery,
  type DiskFileLink,
  type DiskFileLinkStore,
} from '../../src/disk-file-send';
import { DISK_FILE_MORE_HINT } from '../../src/disk-file-tool';
import { isServiceFilePath } from '../../src/secret-file-guard';
import { buildOrderDeps } from '../agents/order-support';

/**
 * R20 (.82), живые S7 и S10: служебные файлы не находятся и не уходят кнопкой; кнопки - по
 * одному файлу из каждой папки (новейший), затем остальные; подсказка «ещё файлы» везде.
 * Файлы синтетические.
 */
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

async function put(path: string, ageDays = 0): Promise<void> {
  const full = join(root, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, path);
  const when = new Date(Date.now() - ageDays * 86_400_000);
  await utimes(full, when, when);
}

async function setup() {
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
    buttonsEnabled: true,
  };
  deps.knowledge = { search: async () => [] };
  return deps;
}

type Sent = { message?: { text?: string; buttons?: Array<{ label: string }> } };
const buttonsOf = (deps: Awaited<ReturnType<typeof setup>>): Sent['message'] =>
  (deps.chat as unknown as { outbox: Sent[] }).outbox.find(
    (record) => record.message?.buttons !== undefined,
  )?.message;

const ctx = () =>
  createToolContext({ threadId: THREAD, agentId: 'order-calc', operationId: 'op-1' });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'p82-s3c-'));
  resetDiskFileRepeatMemory();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const SERVICE = [
  'debug.log',
  'Thumbs.db',
  'desktop.ini',
  'Ярлык.lnk',
  'Черновик.~tmp',
  'Копия.tmp',
  '.DS_Store',
  '~$Прайс.xlsx',
];
const USEFUL = [
  'Прайс.xlsx',
  'Каталог.pdf',
  'Презентация.pptx',
  'Договор.docx',
  'Фото.jpg',
  'Макет.cdr',
  'Архив.zip',
  'Архив.rar',
  'Фото.PNG',
];

describe('служебный файл - по виду файла, один раз', () => {
  for (const name of SERVICE) {
    test(`«${name}» служебный и не отдаётся`, () => {
      expect(isServiceFilePath(`produkciya/Папка/${name}`)).toBe(true);
      expect(isDeliverablePath(`produkciya/Папка/${name}`)).toBe(false);
    });
  }
  for (const name of USEFUL) {
    test(`«${name}» обычный файл`, () => {
      expect(isServiceFilePath(`produkciya/Папка/${name}`)).toBe(false);
    });
  }

  test('поиск файлов и поиск по диску не возвращают служебные', async () => {
    for (const name of [...SERVICE, ...USEFUL]) await put(`produkciya/Подвесы/${name}`);
    const deps = await setup();
    const found = await findSupplierFiles.execute({ query: 'подвесы', limit: 20 }, deps, ctx());
    const byName = await searchDiskContent.execute({ query: 'подвесы' }, deps, ctx());
    for (const out of [found.files.map((f) => f.name), byName.files.map((f) => f.name)]) {
      for (const name of SERVICE) expect(out).not.toContain(name);
    }
    const names = new Set(found.files.map((file) => file.name));
    for (const name of USEFUL.filter((item) => !item.endsWith('docx'))) {
      expect(names.has(name)).toBe(true);
    }
    expect(found.total).toBe(found.files.length);
  });
});

describe('кнопки: по файлу из каждой папки, новейший', () => {
  const MAKERS = [
    ['Портобелло', ['Презентация ежедневники 2026.pdf', 'Презентация блоки 2026.pdf']],
    [
      'Виллинг берд',
      [2024, 2025, 2026, 2027].map((year) => `${year}_презентация Ежедневники Виллинг берд.pdf`),
    ],
    ['Адъютант', ['Презентация Ежедневники 2027.pdf']],
    ['Смарт', ['Презентация Смарт ежедневники.pdf']],
  ] as const;

  test('четыре файла одной фирмы не отнимают кнопки у других', async () => {
    // D35: новейший - по дате файла; в папке фирмы чем новее год в имени, тем свежее файл.
    for (const [folder, names] of MAKERS) {
      for (const [at, name] of names.entries()) {
        await put(`produkciya/Ежедневники/${folder}/${name}`, names.length - at);
      }
    }
    const deps = await setup();
    await findSupplierFiles.execute({ query: 'ежедневники презентация', limit: 20 }, deps, ctx());
    const labels = buttonsOf(deps)?.buttons?.map((button) => button.label) ?? [];
    expect(labels).toHaveLength(5);
    expect(labels.some((label) => label.includes('Адъютант') || label === MAKERS[2][1][0])).toBe(
      true,
    );
    expect(labels).toContain(MAKERS[2][1][0]);
    expect(labels).toContain(MAKERS[3][1][0]);
    // Из папки с четырьмя годами первым идёт новейший год.
    expect(labels).toContain('2027_презентация Ежедневники Виллинг берд.pdf');
    expect(labels.some((label) => label.startsWith('Презентация ежедневники 2026'))).toBe(true);
  });

  test('версии одного документа: новейший по дате файла, а не по году в имени', async () => {
    await put('produkciya/Ежедневники/А/Презентация 2025.pdf', 0);
    await put('produkciya/Ежедневники/А/Презентация 2027.pdf', 30);
    const deps = await setup();
    await findSupplierFiles.execute({ query: 'ежедневники презентация', limit: 20 }, deps, ctx());
    const labels = buttonsOf(deps)?.buttons?.map((button) => button.label) ?? [];
    expect(labels[0]).toBe('Презентация 2025.pdf');
  });
});

describe('подсказка «остальные файлы» в обоих путях', () => {
  test('файлов больше пяти - под кнопками подсказка', async () => {
    for (let at = 0; at < 8; at += 1) await put(`produkciya/Папка${at}/Презентация ${at}.pdf`);
    const deps = await setup();
    await findSupplierFiles.execute({ query: 'презентация', limit: 20 }, deps, ctx());
    expect(buttonsOf(deps)?.text).toContain(DISK_FILE_MORE_HINT);
    // D35: подсказка называет файлы без кнопок.
    expect(buttonsOf(deps)?.text).toContain('Ещё 3 файлов: ');
    expect(buttonsOf(deps)?.text).toContain('.pdf');
  });

  test('файлов не больше пяти - подсказки нет', async () => {
    for (let at = 0; at < 3; at += 1) await put(`produkciya/Папка${at}/Презентация ${at}.pdf`);
    const deps = await setup();
    await findSupplierFiles.execute({ query: 'презентация', limit: 20 }, deps, ctx());
    expect(buttonsOf(deps)?.text).not.toContain(DISK_FILE_MORE_HINT);
  });
});
