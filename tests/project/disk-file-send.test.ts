import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FixedClock, LocalFileSource } from '@business-ai/adapters';
import type { ChatFile, FileSource } from '@business-ai/core';
import {
  DISK_FILE_TEXTS,
  deliverDiskFile,
  diskFileButtonId,
  isDeliverablePath,
  issueDiskFileLinks,
  newDiskFileLinkId,
  parseDiskFileButton,
  resetDiskFileRepeatMemory,
  type DiskFileDelivery,
  type DiskFileLink,
  type DiskFileLinkStore,
  type DiskFileSendDeps,
  type EmployeeStatus,
} from '../../src/disk-file-send';

/**
 * Файл с диска К по кнопке (.79). Диск настоящий (временная папка и `LocalFileSource`), имена и
 * данные синтетические. Хранилище - в памяти: SQL проверяет отдельный тест.
 */

const THREAD = 'bot-a:100';
const OTHER_THREAD = 'bot-a:200';
const USER = '100';
const OTHER_USER = '200';
const YEAR_MS = 366 * 24 * 60 * 60 * 1000;
const GAP = 60 * 1000;

class MemoryStore implements DiskFileLinkStore {
  readonly links = new Map<string, DiskFileLink>();
  readonly deliveries: DiskFileDelivery[] = [];
  async save(link: DiskFileLink): Promise<DiskFileLink> {
    for (const old of this.links.values()) {
      if (
        old.threadId === link.threadId && old.userId === link.userId &&
        old.path === link.path && old.sha256 === link.sha256
      ) return old;
    }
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

let root = '';
let outside = '';
let clock: FixedClock;
let store: MemoryStore;
let status: EmployeeStatus;
let sent: ChatFile[];

function sha(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeDeps(files?: FileSource, extra: Partial<DiskFileSendDeps> = {}): DiskFileSendDeps {
  return {
    store,
    files: files ?? new LocalFileSource({ root, stableSeconds: 0 }),
    clock,
    timezone: 'Europe/Moscow',
    label: 'K:',
    employees: { statusOf: async () => status },
    ...extra,
  };
}

const sender = async (file: ChatFile): Promise<void> => {
  sent.push(file);
};

async function put(path: string, content: Uint8Array | string): Promise<void> {
  const full = join(root, path);
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, content);
}

async function issue(deps: DiskFileSendDeps, path: string, user = USER, thread = THREAD) {
  const [one] = await issueDiskFileLinks(deps, thread, user, [path]);
  return one;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'disk-root-'));
  outside = await mkdtemp(join(tmpdir(), 'disk-out-'));
  clock = new FixedClock(new Date('2026-12-19T09:00:00.000Z'));
  store = new MemoryStore();
  status = 'active';
  sent = [];
  resetDiskFileRepeatMemory();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

const NAME = 'produkciya/Поставщик А/Прайс  2027  итог.xlsx';

describe('файл по кнопке: основной путь', () => {
  test('имя с двумя пробелами подряд: файл пришёл, размер и sha256 равны исходным', async () => {
    const bytes = new Uint8Array(70_000).map((_, i) => (i * 31 + 7) % 256);
    await put(NAME, bytes);
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    expect(link?.id).toMatch(/^[0-9a-f]{16}$/u);
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.name).toBe('Прайс  2027  итог.xlsx');
    expect(sent[0]?.content.length).toBe(bytes.length);
    expect(sha(sent[0]?.content ?? new Uint8Array())).toBe(sha(bytes));
    expect(store.deliveries.map((d) => d.outcome)).toEqual(['sent']);
  });

  test('кнопка не несёт путь, только идентификатор', () => {
    const id = newDiskFileLinkId();
    expect(diskFileButtonId(id)).toBe(`dfile:${id}`);
    expect(diskFileButtonId(id)).not.toContain('/');
    expect(parseDiskFileButton(`dfile:${id}`)).toBe(id);
    expect(parseDiskFileButton('dfile:../../etc/passwd')).toBeNull();
    expect(parseDiskFileButton('pick:abc')).toBeNull();
  });
});

describe('нажатие через год и без срока давности', () => {
  test('через 366 дней файл приходит (часы стенда сдвинуты)', async () => {
    await put(NAME, 'данные');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    clock.advance(YEAR_MS);
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_sent');
  });

  test('«Новый диалог»: связь не в рабочем состоянии, её чистка не задевает', async () => {
    // Связь живёт в хранилище таблицы, а не в `workflow_state`: чистка состояния её не знает.
    await put(NAME, 'данные');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    const fresh = makeDeps(undefined, { store });
    const out = await deliverDiskFile(
      fresh,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.sent).toBe(true);
  });
});

describe('отказы по сотруднику, чату и идентификатору', () => {
  test('поддельный идентификатор', async () => {
    const out = await deliverDiskFile(
      makeDeps(),
      { linkId: '0123456789abcdef', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_unknown');
    expect(sent).toHaveLength(0);
  });

  test('чужой идентификатор: другой сотрудник не получает файл', async () => {
    await put(NAME, 'данные');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: OTHER_USER, threadId: OTHER_THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_foreign_user');
    expect(sent).toHaveLength(0);
    expect(store.deliveries.at(-1)?.outcome).toBe('refused_user');
  });

  test('другой чат того же сотрудника - отказ', async () => {
    await put(NAME, 'данные');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: OTHER_THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_foreign_chat');
    expect(sent).toHaveLength(0);
  });

  test('отключённый сотрудник: отказ, файл не уходит', async () => {
    await put(NAME, 'данные');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    status = 'inactive';
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_employee_inactive');
    expect(out.text).toBe(DISK_FILE_TEXTS.inactive);
    expect(sent).toHaveLength(0);
  });

  test('Битрикс24 не ответил: отказ с понятным текстом, не выдача', async () => {
    await put(NAME, 'данные');
    const deps = makeDeps(undefined, {
      employees: { statusOf: async () => Promise.reject(new Error('timeout')) },
    });
    const link = await issue(deps, NAME);
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_rights_unavailable');
    expect(out.text).toContain('Не удалось проверить права');
    expect(sent).toHaveLength(0);
  });

  test('нет права на действие в платформе: отказ', async () => {
    await put(NAME, 'данные');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
      async () => false,
    );
    expect(out.code).toBe('dfile_denied');
    expect(sent).toHaveLength(0);
  });
});

describe('какие файлы вообще получают идентификатор', () => {
  test('zakupki, reestr, sait, секреты и «~$» остаются путём без кнопки', async () => {
    for (const path of [
      'zakupki/Договор.docx',
      'reestr/Реестр.xlsx',
      'sait/Фото.png',
      'produkciya/А/~$Прайс.xlsx',
      'produkciya/А/Пароль от кабинета.xlsx',
    ]) await put(path, 'x');
    const deps = makeDeps();
    for (const path of [
      'zakupki/Договор.docx',
      'reestr/Реестр.xlsx',
      'sait/Фото.png',
      'produkciya/А/~$Прайс.xlsx',
      'produkciya/А/Пароль от кабинета.xlsx',
    ]) expect(await issue(deps, path)).toBeUndefined();
    expect(store.links.size).toBe(0);
  });

  test('не больше пяти кнопок, самый подходящий первым', async () => {
    const paths = Array.from({ length: 8 }, (_, i) => `produkciya/А/Файл ${i}.pdf`);
    for (const path of paths) await put(path, `d${path}`);
    const issued = await issueDiskFileLinks(makeDeps(), THREAD, USER, paths);
    expect(issued.map((item) => item.path)).toEqual(paths.slice(0, 5));
  });

  test('проверка пути: «..», обратный слэш, абсолютный и чужой корень', () => {
    expect(isDeliverablePath('produkciya/А/файл.pdf')).toBe(true);
    for (const bad of [
      'produkciya/../zakupki/a.pdf',
      'produkciya/./a.pdf',
      'produkciya\\А\\a.pdf',
      '/produkciya/a.pdf',
      'produkciya',
      'produkciya//a.pdf',
      'zakupki/a.pdf',
      '',
    ]) expect(isDeliverablePath(bad)).toBe(false);
  });

  test('подделанная запись с путём вне корня или с «..» не отдаёт файл', async () => {
    await put('zakupki/Договор.docx', 'секретный договор');
    const deps = makeDeps();
    const forged = ['zakupki/Договор.docx', 'produkciya/../zakupki/Договор.docx'];
    for (const [i, path] of forged.entries()) {
      const id = `00000000000000a${i}`;
      store.links.set(id, {
        id, threadId: THREAD, userId: USER, path, sha256: 'x', mtimeMs: 1, createdAt: clock.now(),
      });
      const press = { linkId: id, userId: USER, threadId: THREAD };
      const out = await deliverDiskFile(deps, press, sender);
      expect(out.code).toBe('dfile_path_refused');
    }
    expect(sent).toHaveLength(0);
  });
});

describe('символические ссылки наружу', () => {
  test('ссылка на файл вне корня: идентификатор не выдаётся, подделка отклоняется', async () => {
    await writeFile(join(outside, 'secret.txt'), 'вне корня');
    await mkdir(join(root, 'produkciya/А'), { recursive: true });
    await symlink(join(outside, 'secret.txt'), join(root, 'produkciya/А/Прайс.xlsx'));
    const deps = makeDeps();
    expect(await issue(deps, 'produkciya/А/Прайс.xlsx')).toBeUndefined();
    const id = '00000000000000b1';
    store.links.set(id, {
      id, threadId: THREAD, userId: USER, path: 'produkciya/А/Прайс.xlsx',
      sha256: 'x', mtimeMs: 1, createdAt: clock.now(),
    });
    const out = await deliverDiskFile(deps, { linkId: id, userId: USER, threadId: THREAD }, sender);
    expect(out.code).toBe('dfile_path_refused');
    expect(sent).toHaveLength(0);
  });

  test('папка-ссылка наружу: файл внутри не отдаётся', async () => {
    await writeFile(join(outside, 'a.pdf'), 'вне корня');
    await mkdir(join(root, 'produkciya'), { recursive: true });
    await symlink(outside, join(root, 'produkciya/Внешняя'));
    const id = '00000000000000b2';
    store.links.set(id, {
      id, threadId: THREAD, userId: USER, path: 'produkciya/Внешняя/a.pdf',
      sha256: 'x', mtimeMs: 1, createdAt: clock.now(),
    });
    const out = await deliverDiskFile(
      makeDeps(),
      { linkId: id, userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.sent).toBe(false);
    expect(sent).toHaveLength(0);
  });
});

describe('двойное нажатие и сбои', () => {
  test('второе нажатие подряд не шлёт файл дважды', async () => {
    await put(NAME, 'данные');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    const press = { linkId: link?.id ?? '', userId: USER, threadId: THREAD };
    const [a, b] = await Promise.all([
      deliverDiskFile(deps, press, sender),
      deliverDiskFile(deps, press, sender),
    ]);
    expect([a.code, b.code].sort()).toEqual(['dfile_repeat', 'dfile_sent']);
    const third = await deliverDiskFile(deps, press, sender);
    expect(third.code).toBe('dfile_repeat');
    expect(sent).toHaveLength(1);
    clock.advance(GAP);
    expect((await deliverDiskFile(deps, press, sender)).code).toBe('dfile_sent');
    expect(sent).toHaveLength(2);
  });

  test('сбой отправки: понятный ответ с путём, след очищен, повтор сразу возможен', async () => {
    await put(NAME, 'данные');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    const press = { linkId: link?.id ?? '', userId: USER, threadId: THREAD };
    const failed = await deliverDiskFile(deps, press, async () => Promise.reject(new Error('x')));
    expect(failed.code).toBe('dfile_send_failed');
    expect(failed.text).toContain('K:/produkciya/Поставщик А');
    const again = await deliverDiskFile(deps, press, sender);
    expect(again.code).toBe('dfile_sent');
  });

  test('диск недоступен: ответ с путём, файл не уходит', async () => {
    const broken = {
      stat: async () => Promise.reject(new Error('I/O')),
      list: async () => Promise.reject(new Error('I/O')),
      read: async () => Promise.reject(new Error('I/O')),
    } as unknown as FileSource;
    const id = '00000000000000c1';
    store.links.set(id, {
      id, threadId: THREAD, userId: USER, path: NAME, sha256: 'x', mtimeMs: 1,
      createdAt: clock.now(),
    });
    const out = await deliverDiskFile(
      makeDeps(broken),
      { linkId: id, userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_disk_unavailable');
    expect(out.text).toContain(`K:/${NAME}`);
  });

  test('слишком большой файл: отказ с путём', async () => {
    const huge = {
      stat: async () => ({ path: NAME, mtimeMs: 1, hash: 'h' }),
      openFile: async () => ({ path: '/x', size: 200 * 1024 * 1024 }),
    } as unknown as FileSource;
    const id = '00000000000000c2';
    store.links.set(id, {
      id, threadId: THREAD, userId: USER, path: NAME, sha256: 'h', mtimeMs: 1,
      createdAt: clock.now(),
    });
    const out = await deliverDiskFile(
      makeDeps(huge),
      { linkId: id, userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_too_large');
    expect(out.text).toContain(NAME);
    expect(sent).toHaveLength(0);
  });
});

describe('переименование и обновление', () => {
  test('переименован: ищем по хэшу, отправляем тот же файл и называем новый путь', async () => {
    await put(NAME, 'содержимое прайса');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    await mkdir(join(root, 'produkciya/Архив'), { recursive: true });
    await rename(join(root, NAME), join(root, 'produkciya/Архив/Прайс старый.xlsx'));
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_sent_moved');
    expect(out.text).toContain('K:/produkciya/Архив/Прайс старый.xlsx');
    expect(Buffer.from(sent[0]?.content ?? []).toString('utf8')).toBe('содержимое прайса');
  });

  test('удалён, рядом файл с похожим именем и другим содержимым: не отправляем', async () => {
    await put(NAME, 'исходное');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    await rm(join(root, NAME));
    await put('produkciya/Поставщик А/Прайс  2027  итог (1).xlsx', 'другое содержимое');
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_gone');
    expect(out.text).toContain('Файла больше нет');
    expect(sent).toHaveLength(0);
  });

  test('копия с тем же содержимым за пределами produkciya не подставляется', async () => {
    await put(NAME, 'одно и то же');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    await rm(join(root, NAME));
    await put('zakupki/Копия.xlsx', 'одно и то же');
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_gone');
    expect(sent).toHaveLength(0);
  });

  test('обновлён по тому же пути: уходит нынешний файл с пометкой и датой', async () => {
    await put(NAME, 'старая версия');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    await put(NAME, 'новая версия');
    const changed = new Date('2026-12-25T10:00:00.000Z');
    await utimes(join(root, NAME), changed, changed);
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_sent_modified');
    expect(out.text).toContain('изменён после моего ответа');
    expect(out.text).toContain('25.12.2026');
    expect(Buffer.from(sent[0]?.content ?? []).toString('utf8')).toBe('новая версия');
  });

  test('файл на месте: перечень всего диска не читается', async () => {
    await put(NAME, 'данные');
    let lists = 0;
    const real = new LocalFileSource({ root, stableSeconds: 0 });
    const counting = new Proxy(real, {
      get(target, property) {
        if (property === 'list') {
          return async () => {
            lists += 1;
            return target.list();
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const deps = makeDeps(counting);
    const link = await issue(deps, NAME);
    await deliverDiskFile(deps, { linkId: link?.id ?? '', userId: USER, threadId: THREAD }, sender);
    expect(lists).toBe(0);
  });

  test('поиск по хэшу ограничен по времени: диск молчит - «диск недоступен»', async () => {
    const slow = {
      stat: async () => null,
      list: () => new Promise(() => undefined),
    } as unknown as FileSource;
    const id = '00000000000000d1';
    store.links.set(id, {
      id, threadId: THREAD, userId: USER, path: NAME, sha256: 'h', mtimeMs: 1,
      createdAt: clock.now(),
    });
    const out = await deliverDiskFile(
      makeDeps(slow, { listTimeoutMs: 20 }),
      { linkId: id, userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_disk_unavailable');
  });
});

describe('содержимое читается ровно как на диске', () => {
  test('файл меняется между проверкой и чтением: не отправляем', async () => {
    await put(NAME, 'версия 1');
    const real = new LocalFileSource({ root, stableSeconds: 0 });
    const racing = {
      stat: (path: string) => real.stat(path),
      list: () => real.list(),
      read: async (path: string) => {
        await writeFile(join(root, path), 'версия 2, другая длина');
        return real.read(path);
      },
    } as unknown as FileSource;
    const deps = makeDeps(racing);
    const link = await issue(deps, NAME);
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_changing');
    expect(sent).toHaveLength(0);
    expect((await readFile(join(root, NAME))).length).toBeGreaterThan(0);
  });
});

describe('проверка сотрудника: не удалось проверить - отказ (A4)', () => {
  async function press(deps: DiskFileSendDeps) {
    await put(NAME, 'данные');
    const link = await issue(deps, NAME);
    return deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
  }

  test('проверки нет вовсе (нет вебхука): отказ, файл не уходит, запись в журнале', async () => {
    const out = await press(makeDeps(undefined, { employees: undefined }));
    expect(out.code).toBe('dfile_rights_unavailable');
    expect(sent).toHaveLength(0);
    expect(store.deliveries.map((d) => d.outcome)).toEqual(['refused_rights_unavailable']);
  });

  test('Битрикс24 молчит дольше предела: отказ', async () => {
    const hang = { statusOf: (): Promise<EmployeeStatus> => new Promise(() => undefined) };
    const out = await press(makeDeps(undefined, { employees: hang, employeeTimeoutMs: 20 }));
    expect(out.code).toBe('dfile_rights_unavailable');
    expect(sent).toHaveLength(0);
  });

  test('настоящая проверка: уволенный, пустой ответ и ошибка портала - отказ', async () => {
    const { BitrixEmployeeStatus } = await import('../../src/adapters/employee-status-bitrix');
    const portal = (answer: () => unknown) =>
      new BitrixEmployeeStatus({
        callMethod: async () => answer(),
      } as never);
    const fired = await press(
      makeDeps(undefined, { employees: portal(() => [{ ID: '100', ACTIVE: false }]) }),
    );
    expect(fired.code).toBe('dfile_employee_inactive');
    resetDiskFileRepeatMemory();
    const empty = await press(makeDeps(undefined, { employees: portal(() => []) }));
    expect(empty.code).toBe('dfile_employee_inactive');
    resetDiskFileRepeatMemory();
    const broken = await press(
      makeDeps(undefined, {
        employees: portal(() => {
          throw new Error('portal down');
        }),
      }),
    );
    expect(broken.code).toBe('dfile_rights_unavailable');
    expect(sent).toHaveLength(0);
  });
});

describe('поле ACTIVE из user.get (N2)', () => {
  async function statusFor(active: unknown, hasField = true) {
    const { BitrixEmployeeStatus } = await import('../../src/adapters/employee-status-bitrix');
    const calls: unknown[][] = [];
    const check = new BitrixEmployeeStatus({
      callMethod: async (...args: unknown[]) => {
        calls.push(args);
        return [hasField ? { ID: '100', ACTIVE: active } : { ID: '100' }];
      },
    } as never);
    return { status: await check.statusOf(USER), calls };
  }

  test('запрос просит ID и ACTIVE, как платформа', async () => {
    const { calls } = await statusFor(true);
    expect(calls[0]?.[0]).toBe('user.get');
    expect(calls[0]?.[1]).toEqual({ FILTER: { ID: 100 }, select: ['ID', 'ACTIVE'] });
  });

  test('явно «действует»: true, Y, true, y, 1, "1"', async () => {
    for (const value of [true, 'Y', 'true', 'y', 1, '1']) {
      expect((await statusFor(value)).status).toBe('active');
    }
  });

  test('явно «уволен»: false, N', async () => {
    for (const value of [false, 'N', 'n', 'false']) {
      expect((await statusFor(value)).status).toBe('inactive');
    }
  });

  test('поля нет или форма непонятна: не «действует» и не «уволен»', async () => {
    expect((await statusFor(undefined, false)).status).toBe('no_active_flag');
    expect((await statusFor('maybe')).status).toBe('no_active_flag');
    expect((await statusFor(null)).status).toBe('no_active_flag');
  });

  test('нет поля: отказ, файл не уходит, в журнале отдельный исход', async () => {
    await put(NAME, 'данные');
    const deps = makeDeps(undefined, { employees: { statusOf: async () => 'no_active_flag' } });
    const link = await issue(deps, NAME);
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.sent).toBe(false);
    expect(sent).toHaveLength(0);
    expect(store.deliveries.map((d) => d.outcome)).toEqual(['refused_active_flag_missing']);
  });
});

describe('файл только что сохранён (A3)', () => {
  const STABLE_SECONDS = 180;
  const SECOND_MS = 1000;
  const longAgo = new Date(Date.now() - 3600 * SECOND_MS);

  test('содержимое прежнее, файл ещё «свежий»: отдаётся сразу', async () => {
    await put(NAME, 'данные');
    await utimes(join(root, NAME), longAgo, longAgo);
    const files = new LocalFileSource({ root, stableSeconds: STABLE_SECONDS });
    const deps = makeDeps(files);
    const link = await issue(deps, NAME);
    // Менеджер пересохранил тот же файл: mtime свежий, содержимое то же.
    const now = new Date();
    await utimes(join(root, NAME), now, now);
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_sent');
    expect(sent).toHaveLength(1);
  });

  test('содержимое меняется: «сейчас обновляется», не «файла больше нет»', async () => {
    await put(NAME, 'данные');
    await utimes(join(root, NAME), longAgo, longAgo);
    const files = new LocalFileSource({ root, stableSeconds: STABLE_SECONDS });
    const deps = makeDeps(files);
    const link = await issue(deps, NAME);
    await writeFile(join(root, NAME), 'новые данные');
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_updating');
    expect(out.text).toBe(DISK_FILE_TEXTS.updating);
    expect(sent).toHaveLength(0);
  });

  test('файла правда нет: прежний ответ «больше нет»', async () => {
    await put(NAME, 'данные');
    const deps = makeDeps();
    const link = await issue(deps, NAME);
    await rm(join(root, NAME));
    const out = await deliverDiskFile(
      deps,
      { linkId: link?.id ?? '', userId: USER, threadId: THREAD },
      sender,
    );
    expect(out.code).toBe('dfile_gone');
  });
});
