import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatChannel, ChatFile, ChatMessage, TempDiskFile } from '@business-ai/core';
import {
  claimDiskOwnership,
  offerDiskOwnership,
} from '../../src/agents/shared/disk-ownership';
import {
  FLUSH_MAX_ATTEMPTS,
  LAST_FILE_MAX_BYTES,
  configureTurnFileBuffer,
  currentTurnFiles,
  fileSendFailedText,
  flushTurnFiles,
  lastTurnFileOf,
  resetTurnFileBufferForTests,
  runWithTurnFiles,
  turnFileChat,
  type TurnFileStore,
} from '../../src/turn-file-buffer';

/**
 * П.9 от 07.12: большая таблица хода остаётся на диске. Отправитель предлагает владение
 * временным файлом, буфер хода забирает его, держит файл до конца хода и удаляет сам после
 * отправки; без буфера файл удаляется отправителем после `sendFile`, как раньше.
 */

const THREAD = 'thread-1';
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const FAST_RETRY_MS = 1;
/** Предел отложенного в памяти, заведомо меньше файла: файл на диске его не расходует. */
const TINY_PENDING_BYTES = 4;
/** Заявленный размер «большой таблицы»: больше кэша последнего файла, на диске - пара байт. */
const BIG_DECLARED_BYTES = LAST_FILE_MAX_BYTES + 1;

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'turn-disk-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Журнал событий теста: отправки, чтения, удаления - по порядку. */
let timeline: string[] = [];
let events: string[] = [];
/** Номер временного файла в тесте: метки f1, f2... в журнале. */
let fileNumber = 0;
/** Сквозной номер файла: имена на диске не повторяются между тестами. */
let testFiles = 0;

beforeEach(() => {
  timeline = [];
  events = [];
  fileNumber = 0;
  resetTurnFileBufferForTests();
  configureTurnFileBuffer({
    enabled: true,
    log: (event) => events.push(event),
    retryDelayMs: FAST_RETRY_MS,
    pendingMaxBytes: TINY_PENDING_BYTES,
  });
});
afterEach(() => resetTurnFileBufferForTests());

/** Временный файл: чтение через `open` и удаление пишутся в журнал теста. */
function tempDisk(text: string, size = Buffer.byteLength(text)): TempDiskFile {
  fileNumber += 1;
  const label = `f${fileNumber}`;
  testFiles += 1;
  const path = join(dir, `${testFiles}-${label}`);
  writeFileSync(path, text);
  return {
    path,
    size,
    open: async () => {
      timeline.push(`open ${label}`);
      const data = readFileSync(path);
      let done = false;
      return {
        read: async (buffer: Uint8Array): Promise<number> => {
          if (done) return 0;
          done = true;
          buffer.set(data.subarray(0, buffer.length));
          return Math.min(data.length, buffer.length);
        },
        close: async () => undefined,
      };
    },
    dispose: async () => {
      timeline.push(`rm ${label}`);
      rmSync(path, { force: true });
    },
  };
}

/** Канал: читает файл с диска в момент отправки (как настоящий канал), сбои по счётчику. */
class DiskChat implements ChatChannel {
  readonly sent: Array<{ name: string; text: string; viaDisk: boolean }> = [];
  readonly replies: string[] = [];
  failTimes = 0;
  onEvent(): void {}
  async reply(_threadId: string, message: ChatMessage): Promise<void> {
    this.replies.push(message.text);
  }
  async sendFile(_threadId: string, file: ChatFile): Promise<void> {
    if (this.failTimes > 0) {
      this.failTimes -= 1;
      throw new Error('канал недоступен');
    }
    const viaDisk = file.disk !== undefined;
    const text = viaDisk
      ? readFileSync(file.disk?.path ?? '', 'utf8')
      : new TextDecoder().decode(file.content);
    timeline.push(`send ${file.name}`);
    this.sent.push({ name: file.name, text, viaDisk });
  }
}

/**
 * Отправить результат так, как это делают инструменты правки прайса: предложить владение,
 * отправить, в finally убрать (уборка ничего не делает, если владение забрали).
 */
async function sendLikeEditTool(chat: ChatChannel, name: string, disk: TempDiskFile) {
  const offered = offerDiskOwnership(disk);
  try {
    const file: ChatFile = { name, mimeType: MIME, content: new Uint8Array(), disk: offered };
    await chat.sendFile(THREAD, file, name);
  } finally {
    await offered.dispose();
    timeline.push(`tool done ${name}`);
  }
}

/** Выполнить ход сотрудника и вернуть его хранилище (для flush). */
async function inTurn(work: () => Promise<void>): Promise<TurnFileStore> {
  return runWithTurnFiles(async () => {
    await work();
    const store = currentTurnFiles();
    if (store === undefined) throw new Error('нет хранилища хода');
    return store;
  });
}

describe('передача владения временным файлом', () => {
  test('не забрали: уборка отправителя удаляет файл один раз', async () => {
    const disk = tempDisk('a');
    const offered = offerDiskOwnership(disk);
    expect({ path: offered.path, size: offered.size }).toEqual({ path: disk.path, size: 1 });
    expect(offered.open).toBe(disk.open);
    await offered.dispose();
    await offered.dispose();
    expect(timeline).toEqual(['rm f1']);
    expect(existsSync(disk.path)).toBe(false);
  });

  test('забрали: уборка отправителя ничего не делает, удаляет получатель', async () => {
    const disk = tempDisk('b');
    const offered = offerDiskOwnership(disk);
    const owned = claimDiskOwnership(offered);
    expect(owned).toBe(disk);
    await offered.dispose();
    expect(existsSync(disk.path)).toBe(true);
    await owned?.dispose();
    expect(existsSync(disk.path)).toBe(false);
  });

  test('забрать можно один раз, только предложенный и только до уборки отправителя', async () => {
    const disk = tempDisk('c');
    expect(claimDiskOwnership(disk)).toBeUndefined();
    expect(claimDiskOwnership(undefined)).toBeUndefined();
    const offered = offerDiskOwnership(disk);
    expect(claimDiskOwnership(offered)).toBe(disk);
    expect(claimDiskOwnership(offered)).toBeUndefined();
    const late = offerDiskOwnership(tempDisk('d'));
    await late.dispose();
    expect(claimDiskOwnership(late)).toBeUndefined();
  });
});

describe('буфер хода: таблица на диске', () => {
  test('файл не читается в память и не удаляется до отправки; удаляется после', async () => {
    const inner = new DiskChat();
    const chat = turnFileChat(inner);
    const disk = tempDisk('большая таблица', BIG_DECLARED_BYTES);
    const store = await inTurn(() => sendLikeEditTool(chat, 'Прайс.xlsx', disk));
    // Инструмент закончил: файл цел, не прочитан, не отправлен; предел памяти не помешал.
    expect(timeline).toEqual(['tool done Прайс.xlsx']);
    expect(existsSync(disk.path)).toBe(true);
    expect(store.pendingBytes).toBe(0);
    expect(events).toEqual([]);
    await flushTurnFiles(store, 'ok');
    expect(inner.sent).toEqual([{ name: 'Прайс.xlsx', text: 'большая таблица', viaDisk: true }]);
    expect(timeline).toEqual(['tool done Прайс.xlsx', 'send Прайс.xlsx', 'rm f1']);
    expect(existsSync(disk.path)).toBe(false);
    // Большой файл в кэш последнего не читается.
    expect(lastTurnFileOf(THREAD)).toBeUndefined();
  });

  test('небольшой файл после отправки попадает в кэш последнего, затем удаляется', async () => {
    const inner = new DiskChat();
    const chat = turnFileChat(inner);
    const disk = tempDisk('малый');
    const store = await inTurn(() => sendLikeEditTool(chat, 'Прайс.xlsx', disk));
    await flushTurnFiles(store, 'ok');
    expect(timeline).toEqual(['tool done Прайс.xlsx', 'send Прайс.xlsx', 'open f1', 'rm f1']);
    expect(new TextDecoder().decode(lastTurnFileOf(THREAD)?.content)).toBe('малый');
  });

  test('вторая правка того же файла: первый файл удаляется сразу, уходит второй', async () => {
    const inner = new DiskChat();
    const chat = turnFileChat(inner);
    const first = tempDisk('первая правка');
    const second = tempDisk('вторая правка');
    const store = await inTurn(async () => {
      await sendLikeEditTool(chat, 'Прайс.xlsx', first);
      await sendLikeEditTool(chat, 'Прайс.xlsx', second);
    });
    expect(existsSync(first.path)).toBe(false);
    expect(existsSync(second.path)).toBe(true);
    await flushTurnFiles(store, 'ok');
    expect(inner.sent.map((item) => item.text)).toEqual(['вторая правка']);
    expect(timeline).toEqual([
      'tool done Прайс.xlsx',
      'rm f1',
      'tool done Прайс.xlsx',
      'send Прайс.xlsx',
      // Небольшой файл читается для кэша последнего файла после отправки, до удаления.
      'open f2',
      'rm f2',
    ]);
  });

  test('отправка не удалась все попытки: файл всё равно удалён, сотруднику пометка', async () => {
    const inner = new DiskChat();
    inner.failTimes = FLUSH_MAX_ATTEMPTS;
    const chat = turnFileChat(inner);
    const disk = tempDisk('таблица');
    const store = await inTurn(() => sendLikeEditTool(chat, 'Прайс.xlsx', disk));
    await flushTurnFiles(store, 'failed');
    expect(inner.sent).toEqual([]);
    expect(existsSync(disk.path)).toBe(false);
    expect(inner.replies[0]).toBe(fileSendFailedText('Прайс.xlsx'));
    expect(events).toContain('turn_file_send_failed');
  });

  test('сбой удаления после отправки: только событие журнала, ход не падает', async () => {
    const inner = new DiskChat();
    const chat = turnFileChat(inner);
    const disk = tempDisk('таблица');
    const broken: TempDiskFile = {
      ...disk,
      dispose: async () => {
        throw new Error('нет доступа');
      },
    };
    const store = await inTurn(() => sendLikeEditTool(chat, 'Прайс.xlsx', broken));
    await flushTurnFiles(store, 'ok');
    expect(inner.sent).toHaveLength(1);
    expect(events).toContain('turn_file_disk_release_failed');
  });

  test('буфер выключен: файл уходит сразу, удаляет инструмент после отправки', async () => {
    configureTurnFileBuffer({ enabled: false });
    const inner = new DiskChat();
    const chat = turnFileChat(inner);
    const disk = tempDisk('таблица', BIG_DECLARED_BYTES);
    await inTurn(() => sendLikeEditTool(chat, 'Прайс.xlsx', disk));
    expect(timeline).toEqual(['send Прайс.xlsx', 'rm f1', 'tool done Прайс.xlsx']);
  });

  test('после конца хода (хранилище закрыто): уходит сразу, удаляет инструмент', async () => {
    const inner = new DiskChat();
    const chat = turnFileChat(inner);
    const disk = tempDisk('поздний', BIG_DECLARED_BYTES);
    await runWithTurnFiles(async () => {
      const store = currentTurnFiles();
      if (store !== undefined) await flushTurnFiles(store, 'ok');
      await sendLikeEditTool(chat, 'Прайс.xlsx', disk);
    });
    expect(timeline).toEqual(['send Прайс.xlsx', 'rm f1', 'tool done Прайс.xlsx']);
  });

  test('файл на диске без предложения владения: как раньше, читается в память', async () => {
    configureTurnFileBuffer({ enabled: true, retryDelayMs: FAST_RETRY_MS });
    const inner = new DiskChat();
    const chat = turnFileChat(inner);
    const disk = tempDisk('старый путь');
    const store = await inTurn(async () => {
      const file: ChatFile = { name: 'a.xlsx', mimeType: MIME, content: new Uint8Array(), disk };
      try {
        await chat.sendFile(THREAD, file, 'k');
      } finally {
        await disk.dispose();
      }
    });
    expect(timeline).toEqual(['open f1', 'rm f1']);
    await flushTurnFiles(store, 'ok');
    expect(inner.sent).toEqual([{ name: 'a.xlsx', text: 'старый путь', viaDisk: false }]);
  });
});
