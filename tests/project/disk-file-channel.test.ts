import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FixedClock, LocalFileSource, type Bitrix24ChatChannel } from '@business-ai/adapters';
import type { ChatEvent } from '@business-ai/core';
import type { ChatHookContext } from '@business-ai/core/compose';
import { startKit, type Bitrix24Kit } from '@business-ai/testing';
import { PROJECT_BUTTONS } from '../../src/chat-hooks';
import {
  DISK_FILE_PREFIX,
  diskFileButtonId,
  issueDiskFileLinks,
  resetDiskFileRepeatMemory,
  type DiskFileDelivery,
  type DiskFileLink,
  type DiskFileLinkStore,
  type DiskFileSendDeps,
} from '../../src/disk-file-send';
import { clearPragmatikaRuntime, setPragmatikaRuntime } from '../../src/runtime';

/**
 * Кнопка файла на НАСТОЯЩЕМ канале Bitrix24 (заглушка портала вместо заглушки канала): ответ с
 * кнопкой -> нажатие (COMMANDADD) -> файл в чате, размер и sha256 равны исходным; повтор после
 * «перезапуска». Плюс сторож патча платформы `patches/@business-ai%2Fadapters@1.3.4.patch`.
 */

const BOT = 'alpha';
const USER = 1001;
const THREAD = `${BOT}/${USER}`;
const NAME = 'produkciya/Поставщик А/Прайс  2027  итог.xlsx';
const NEW_DIALOG = 'newdialog';
const PICK = 'pick:0123456789abcdef:s1';
const ADAPTERS_VERSION = '1.3.4';
const PATCH_HINT =
  'Правка платформы .79 не применена или пакет сменился: выполните `bun install` ' +
  '(patches/@business-ai%2Fadapters@1.3.4.patch, patchedDependencies в package.json) ' +
  'и обновите патч под новую версию.';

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

let kit: Bitrix24Kit;
let root = '';
const store = new MemoryStore();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'disk-chan-'));
  kit = await startKit();
  resetDiskFileRepeatMemory();
});

afterEach(async () => {
  clearPragmatikaRuntime();
  await kit.close();
  await rm(root, { recursive: true, force: true });
});

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function sendDeps(): DiskFileSendDeps {
  const files = new LocalFileSource({ root, stableSeconds: 0 });
  return {
    store,
    files,
    clock: new FixedClock(),
    timezone: 'Europe/Moscow',
    label: 'K:',
    employees: { statusOf: async () => 'active' },
  };
}

async function put(content: Uint8Array): Promise<void> {
  const full = join(root, NAME);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content);
}

function hookContext(channel: Bitrix24ChatChannel, userId: string): ChatHookContext {
  return {
    threadId: THREAD,
    userId,
    agentId: 'order-calc',
    botId: BOT,
    say: (text) => channel.reply(THREAD, { text }, `say/${Math.random()}`),
    sendFile: (file) => channel.sendFile(THREAD, file, `file/${Math.random()}`),
    allowed: async () => true,
    check: async () => ({ allowed: true }),
    runAgent: async () => undefined,
    resumeScheduledWaits: async () => undefined,
    log: () => undefined,
  };
}

type Keyboarded = { keyboard: { BUTTONS: Array<{ COMMAND_PARAMS?: string | undefined }> } | null };
const keyboardParams = (message: Keyboarded): string[] =>
  (message.keyboard?.BUTTONS ?? []).flatMap((b) =>
    b.COMMAND_PARAMS === undefined ? [] : [b.COMMAND_PARAMS],
  );

describe('сторож патча платформы', () => {
  test('версия пакета та, что в патче, и правка на месте', async () => {
    const pkg = JSON.parse(
      await readFile('node_modules/@business-ai/adapters/package.json', 'utf8'),
    ) as { version: string };
    expect(pkg.version, PATCH_HINT).toBe(ADAPTERS_VERSION);
    const source = await readFile(
      'node_modules/@business-ai/adapters/src/bitrix24/outbound.ts',
      'utf8',
    );
    expect(source.includes('dfile:'), PATCH_HINT).toBe(true);
    const manifest = JSON.parse(await readFile('package.json', 'utf8')) as {
      patchedDependencies?: Record<string, string>;
    };
    expect(manifest.patchedDependencies?.['@business-ai/adapters@1.3.4'], PATCH_HINT).toBeDefined();
  });
});

describe('исходящие кнопки на настоящем канале', () => {
  test('клавиатура: dfile и «Новый диалог» есть, pick/rfq/scard скрыты', async () => {
    const channel = kit.channel();
    const id = '0123456789abcdef';
    await channel.reply(
      THREAD,
      {
        text: 'Файлы',
        buttons: [
          { id: diskFileButtonId(id), label: 'Прайс' },
          { id: PICK, label: 'Выбрать' },
          { id: 'rfq:x:y', label: 'Заявка' },
          { id: 'scard:abc', label: 'Карточка' },
          { id: 'dfile:../etc', label: 'Подделка' },
          { id: 'dfile:0123456789ABCDEF', label: 'Заглавные' },
          { id: 'dfile:0123456789abcdef0', label: 'Длиннее' },
        ],
        suggestedActions: ['new_dialog'],
      },
      'k1',
    );
    const message = kit.stub.sent(BOT).at(-1);
    expect(message).toBeDefined();
    const params = keyboardParams(message as never);
    expect(params).toContain(`${DISK_FILE_PREFIX}:${id}`);
    expect(params).toContain(NEW_DIALOG);
    expect(params.filter((p) => !p.startsWith('dfile:') && p !== NEW_DIALOG)).toEqual([]);
    expect(params.filter((p) => p.startsWith('dfile:'))).toEqual([`dfile:${id}`]);
  });

  test('кнопка не теряется во всех четырёх путях отправки', async () => {
    const channel = kit.channel();
    const button = { id: 'dfile:aaaaaaaaaaaaaaaa', label: 'Файл' };
    // 1: reply, обычный текст (sendOne); 2: reply с блоками (sendWithAttach);
    // 3: черновик, первая отправка; 4: правка черновика (editDraft).
    await channel.reply(THREAD, { text: 'один', buttons: [button] }, 'p1');
    await channel.reply(
      THREAD,
      {
        text: 'два',
        blocks: [{ kind: 'card', title: 'Т', fields: [] } as never],
        buttons: [button],
      },
      'p2',
    );
    await channel.updateMessage(THREAD, 'd1', { text: 'три', buttons: [button] });
    const final = { text: 'три и ещё', buttons: [button] };
    await channel.updateMessage(THREAD, 'd1', final, { final: true });
    const sent = kit.stub.sent(BOT);
    const withButton = sent.filter((m) => keyboardParams(m).includes('dfile:aaaaaaaaaaaaaaaa'));
    expect(withButton.length).toBeGreaterThanOrEqual(3);
    // Правка черновика оставила кнопку на самом черновике.
    const draft = sent.find((m) => m.text.includes('три'));
    expect(keyboardParams(draft as never)).toContain('dfile:aaaaaaaaaaaaaaaa');
  });

  test('правка черновика не снимает клавиатуру с прежнего сообщения с кнопкой', async () => {
    const channel = kit.channel();
    await channel.reply(
      THREAD,
      { text: 'Файлы', buttons: [{ id: 'dfile:bbbbbbbbbbbbbbbb', label: 'Файл' }] },
      'old',
    );
    await channel.updateMessage(THREAD, 'd2', { text: 'ответ' });
    await channel.updateMessage(THREAD, 'd2', { text: 'ответ полностью' }, { final: true });
    const old = kit.stub.sent(BOT).find((m) => m.text.includes('Файлы'));
    expect(old?.keyboard).not.toBeNull();
    expect(old?.edits.some((e) => e.keyboardRemoved)).toBe(false);
  });
});

describe('кнопка -> нажатие -> файл (настоящий канал, заглушка портала)', () => {
  const handler = () => {
    const found = PROJECT_BUTTONS.find((item) => item.prefix === DISK_FILE_PREFIX);
    if (found === undefined) throw new Error('нет обработчика dfile');
    return found;
  };

  async function press(channel: Bitrix24ChatChannel, buttonId: string, messageId: number) {
    const events: ChatEvent[] = [];
    channel.onEvent(async (event) => {
      events.push(event);
    });
    kit.stub.pressButton(BOT, { userId: USER, messageId, buttonId });
    await channel.pollOnce();
    const event = events.find((e) => e.kind === 'button');
    if (event === undefined || event.kind !== 'button') throw new Error('нет события кнопки');
    expect(event.buttonId).toBe(buttonId);
    return event;
  }

  test('файл пришёл, размер и sha256 равны исходным; повтор после перезапуска', async () => {
    const bytes = new Uint8Array(70_000).map((_, i) => (i * 17 + 3) % 256);
    await put(bytes);
    const deps = sendDeps();
    setPragmatikaRuntime({ orderCalc: { diskFileLinks: deps }, clock: new FixedClock() } as never);
    const [issued] = await issueDiskFileLinks(deps, THREAD, String(USER), [NAME]);
    const buttonId = diskFileButtonId(issued?.id ?? '');
    const channel = kit.channel();
    const buttons = [{ id: buttonId, label: 'Прайс' }];
    await channel.reply(THREAD, { text: 'Файл:', buttons }, 'k');
    const shown = kit.stub.sent(BOT).at(-1);
    const event = await press(channel, buttonId, shown?.id ?? 0);
    const code = await handler().handle(event.buttonId, hookContext(channel, event.userId));
    expect(code).toBe('dfile_sent');
    const uploaded = kit.stub.uploads.at(-1);
    expect(uploaded?.name).toBe('Прайс  2027  итог.xlsx');
    expect(uploaded?.bytes.length).toBe(bytes.length);
    expect(sha(uploaded?.bytes ?? new Uint8Array())).toBe(sha(bytes));

    // «Перезапуск»: новый экземпляр канала, пустая память защиты от повтора, те же таблицы.
    resetDiskFileRepeatMemory();
    const restarted = { orderCalc: { diskFileLinks: sendDeps() }, clock: new FixedClock() };
    setPragmatikaRuntime(restarted as never);
    const again = kit.channel();
    const second = await press(again, buttonId, shown?.id ?? 0);
    const code2 = await handler().handle(second.buttonId, hookContext(again, second.userId));
    expect(code2).toBe('dfile_sent');
    expect(kit.stub.uploads.length).toBe(2);
  });

  test('чужой сотрудник нажимает чужую кнопку: файла нет', async () => {
    await put(new Uint8Array([1, 2, 3]));
    const deps = sendDeps();
    setPragmatikaRuntime({ orderCalc: { diskFileLinks: deps }, clock: new FixedClock() } as never);
    const [issued] = await issueDiskFileLinks(deps, THREAD, String(USER), [NAME]);
    const channel = kit.channel();
    const code = await handler().handle(
      diskFileButtonId(issued?.id ?? ''),
      hookContext(channel, '2002'),
    );
    expect(code).toBe('dfile_foreign_user');
    expect(kit.stub.uploads.length).toBe(0);
  });
});
