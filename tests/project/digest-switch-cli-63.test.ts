import { describe, expect, test } from 'bun:test';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import {
  parseDigestSwitchArgs,
  runDigestSwitch,
  type DigestSwitchArgs,
} from '../../src/background-digest-switch';
import { BACKGROUND_COMMAND_NAMES } from '../../src/background-cli';
import { isDigestOff } from '../../src/agents/order-calc/digest-switch';

/** fix/urgent-63: команда оператора - признак «сводка выключена» по номеру треда. */

const THREAD = 'order/1952';
const NOW = new Date('2026-12-17T10:00:00Z');
const BACKUP = '/virtual/backup.json';

/** Окружение теста: состояние в памяти, «файл» копии в переменной, вывод в массив. */
function setup() {
  const state = new MemoryWorkflowStateStore();
  const files = new Map<string, string>();
  const lines: string[] = [];
  const deps = {
    state,
    now: () => NOW,
    writeBackup: (path: string, text: string) => void files.set(path, text),
    readBackup: async (path: string) => files.get(path) ?? '',
  };
  const run = (args: DigestSwitchArgs) => runDigestSwitch(args, deps, (l) => lines.push(l));
  return { state, files, lines, run };
}

const off: DigestSwitchArgs = { threadId: THREAD, mode: 'off', apply: false, backupPath: BACKUP };

describe('orders-digest-switch', () => {
  test('команда зарегистрирована', () => {
    expect(BACKGROUND_COMMAND_NAMES).toContain('orders-digest-switch');
  });

  test('разбор аргументов', () => {
    expect(parseDigestSwitchArgs([THREAD, '--off', '--apply'])).toEqual({
      threadId: THREAD,
      mode: 'off',
      apply: true,
      backupPath: undefined,
    });
    expect('error' in parseDigestSwitchArgs([THREAD])).toBe(true);
    expect('error' in parseDigestSwitchArgs([THREAD, '--off', '--on'])).toBe(true);
    expect('error' in parseDigestSwitchArgs(['--off'])).toBe(true);
    expect('error' in parseDigestSwitchArgs([THREAD, '--off', '--zzz'])).toBe(true);
    expect(parseDigestSwitchArgs([THREAD, '--rollback=/x.json'])).toMatchObject({
      mode: 'rollback',
    });
  });

  test('пробный запуск ничего не пишет', async () => {
    const { state, files, run } = setup();
    expect(await run(off)).toBe(0);
    expect(await isDigestOff({ state }, THREAD)).toBe(false);
    expect(files.size).toBe(0);
  });

  test('--apply: копия, запись, проверка; повтор не пишет', async () => {
    const { state, files, lines, run } = setup();
    expect(await run({ ...off, apply: true })).toBe(0);
    expect(await isDigestOff({ state }, THREAD)).toBe(true);
    expect(JSON.parse(files.get(BACKUP) ?? '{}')).toMatchObject({ threadId: THREAD, before: null });
    expect(lines.some((line) => line.startsWith('проверка после записи'))).toBe(true);
    files.clear();
    expect(await run({ ...off, apply: true })).toBe(0);
    expect(files.size).toBe(0);
  });

  test('откат возвращает «записи не было»', async () => {
    const { state, run } = setup();
    await run({ ...off, apply: true });
    const code = await run({ threadId: THREAD, mode: 'rollback', apply: true, backupPath: BACKUP });
    expect(code).toBe(0);
    expect(await state.get('order-calc:digest-off', THREAD)).toBeNull();
  });

  test('--on снимает; откат возвращает строку; чужая копия отвергается', async () => {
    const { state, files, run } = setup();
    await run({ ...off, apply: true });
    const row = await state.get('order-calc:digest-off', THREAD);
    await run({ ...off, mode: 'on', apply: true });
    expect(await isDigestOff({ state }, THREAD)).toBe(false);
    await run({ threadId: THREAD, mode: 'rollback', apply: true, backupPath: BACKUP });
    expect(await state.get('order-calc:digest-off', THREAD)).toEqual(row);
    files.set(BACKUP, JSON.stringify({ namespace: 'order-calc:digest-off', threadId: 'x' }));
    const bad = await run({ threadId: THREAD, mode: 'rollback', apply: true, backupPath: BACKUP });
    expect(bad).toBe(1);
  });
});
