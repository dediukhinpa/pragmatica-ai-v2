import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { WorkflowStateStore } from '@business-ai/core';
import {
  DIGEST_SWITCH_BY_OPERATOR,
  ORDER_DIGEST_OFF_NAMESPACE,
  readDigestSwitch,
  writeDigestSwitch,
} from './agents/order-calc/digest-switch';

/**
 * Операторская команда выключателя утренней сводки по номеру треда:
 * `background-cli orders-digest-switch <тред> --off|--on [--apply] [--backup=<файл>]`, откат -
 * `orders-digest-switch <тред> --rollback=<файл копии> [--apply]`.
 *
 * Пишет ТОЛЬКО одну запись `workflow_state` (пространство `order-calc:digest-off`, ключ - тред).
 * Без `--apply` пробный запуск: показывает текущую строку и что будет записано, ничего не
 * меняет. С `--apply`: копия строки до записи в файл (права 600), запись, повторное чтение и
 * сверка; не сошлось - код выхода 1 и подсказка отката. В чат команда не пишет (заглушка).
 */

/** Имя команды. */
export const DIGEST_SWITCH_COMMAND = 'orders-digest-switch';
export const DIGEST_SWITCH_EXIT_OK = 0;
export const DIGEST_SWITCH_EXIT_ERROR = 1;
/** Права файла копии: читает только запустивший. */
const BACKUP_FILE_MODE = 0o600;
const BACKUP_FLAG = '--backup=';
const ROLLBACK_FLAG = '--rollback=';
const JSON_INDENT = 2;

/** Разобранная командная строка. */
export interface DigestSwitchArgs {
  threadId: string;
  /** `off` - выключить сводку, `on` - включить, `rollback` - вернуть запись из копии. */
  mode: 'off' | 'on' | 'rollback';
  apply: boolean;
  /** Файл копии (для `off`/`on` - куда писать; для `rollback` - откуда читать). */
  backupPath?: string | undefined;
}

const USAGE =
  'использование: orders-digest-switch <тред> --off|--on [--apply] [--backup=<файл>] | ' +
  '<тред> --rollback=<файл копии> [--apply]';

/** Разобрать аргументы; ошибка - текст для оператора. */
export function parseDigestSwitchArgs(
  argv: readonly string[],
): DigestSwitchArgs | { error: string } {
  const flags = argv.filter((arg) => arg.startsWith('--'));
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  const [threadId, ...rest] = positional;
  if (threadId === undefined || threadId === '' || rest.length > 0) return { error: USAGE };
  const apply = flags.includes('--apply');
  const off = flags.includes('--off');
  const on = flags.includes('--on');
  const rollback = flags.find((flag) => flag.startsWith(ROLLBACK_FLAG));
  const backup = flags.find((flag) => flag.startsWith(BACKUP_FLAG));
  const known = flags.filter(
    (flag) => !['--apply', '--off', '--on'].includes(flag) && flag !== rollback && flag !== backup,
  );
  const modes = [off, on, rollback !== undefined].filter(Boolean).length;
  if (known.length > 0 || modes !== 1) return { error: USAGE };
  if (rollback !== undefined) {
    const path = rollback.slice(ROLLBACK_FLAG.length);
    if (path === '' || backup !== undefined) return { error: USAGE };
    return { threadId, mode: 'rollback', apply, backupPath: path };
  }
  const backupPath = backup?.slice(BACKUP_FLAG.length);
  if (backupPath === '') return { error: USAGE };
  return { threadId, mode: off ? 'off' : 'on', apply, backupPath };
}

/** Файл копии строки до записи. */
interface BackupFile {
  namespace: string;
  threadId: string;
  /** Значение до записи; `null` - записи не было. */
  before: unknown;
}

/** Зависимости команды. */
export interface DigestSwitchDeps {
  state: WorkflowStateStore;
  now: () => Date;
  /** Запись файла копии с правами 600; по умолчанию файловая система. */
  writeBackup?: ((path: string, text: string) => void) | undefined;
  /** Чтение файла копии; по умолчанию файловая система. */
  readBackup?: ((path: string) => Promise<string>) | undefined;
}

function defaultWriteBackup(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: BACKUP_FILE_MODE });
}

/** Строка состояния для вывода: JSON или «записи нет». */
function show(value: unknown): string {
  return value === null ? 'записи нет (сводка включена)' : JSON.stringify(value);
}

/** Выполнить команду. */
export async function runDigestSwitch(
  args: DigestSwitchArgs,
  deps: DigestSwitchDeps,
  print: (line: string) => void,
): Promise<number> {
  const { threadId } = args;
  const ns = ORDER_DIGEST_OFF_NAMESPACE;
  const before = await deps.state.get(ns, threadId);
  print(`режим: ${args.apply ? 'ЗАПИСЬ' : 'пробный (без --apply ничего не меняется)'}`);
  print(`сейчас: ${show(before)}`);
  if (args.mode === 'rollback') return rollback(args, deps, print);
  const off = args.mode === 'off';
  const already = ((await readDigestSwitch(deps.state, threadId))?.off ?? false) === off;
  const note = already ? ' (уже так, записи не будет)' : '';
  print(`будет: сводка ${off ? 'ВЫКЛЮЧЕНА' : 'ВКЛЮЧЕНА'}${note}`);
  if (!args.apply) return DIGEST_SWITCH_EXIT_OK;
  if (already) {
    print('ничего не записано');
    return DIGEST_SWITCH_EXIT_OK;
  }
  const backupPath = args.backupPath ?? defaultBackupPath(deps.now());
  const backup: BackupFile = { namespace: ns, threadId, before };
  (deps.writeBackup ?? defaultWriteBackup)(backupPath, JSON.stringify(backup, null, JSON_INDENT));
  print(`копия строки до записи: ${backupPath}`);
  await writeDigestSwitch(deps.state, threadId, off, {
    now: deps.now(),
    by: DIGEST_SWITCH_BY_OPERATOR,
  });
  const after = await readDigestSwitch(deps.state, threadId);
  if ((after?.off ?? false) !== off) {
    print(`ПРОВЕРКА НЕ СОШЛАСЬ: после записи ${show(after)}`);
    print(`откат: ${DIGEST_SWITCH_COMMAND} ${threadId} --rollback=${backupPath} --apply`);
    return DIGEST_SWITCH_EXIT_ERROR;
  }
  print(`проверка после записи: ${show(after)}`);
  print(`откат: ${DIGEST_SWITCH_COMMAND} ${threadId} --rollback=${backupPath} --apply`);
  return DIGEST_SWITCH_EXIT_OK;
}

/** Путь копии по умолчанию: каталог tmp рядом с запуском, время в имени. */
function defaultBackupPath(now: Date): string {
  return `tmp/digest-switch-backup-${now.toISOString().replace(/[:.]/gu, '-')}.json`;
}

/** Вернуть строку из копии (записи не было - удалить). */
async function rollback(
  args: DigestSwitchArgs,
  deps: DigestSwitchDeps,
  print: (line: string) => void,
): Promise<number> {
  const path = args.backupPath ?? '';
  const read = deps.readBackup ?? (async (file: string) => Bun.file(file).text());
  let backup: BackupFile;
  try {
    backup = JSON.parse(await read(path)) as BackupFile;
  } catch {
    print('файл копии не читается');
    return DIGEST_SWITCH_EXIT_ERROR;
  }
  if (backup.namespace !== ORDER_DIGEST_OFF_NAMESPACE || backup.threadId !== args.threadId) {
    print('копия относится к другой записи: откат не выполняется');
    return DIGEST_SWITCH_EXIT_ERROR;
  }
  print(`вернём: ${show(backup.before)}`);
  if (!args.apply) return DIGEST_SWITCH_EXIT_OK;
  const ns = ORDER_DIGEST_OFF_NAMESPACE;
  if (backup.before === null) await deps.state.delete(ns, args.threadId);
  else await deps.state.put(ns, args.threadId, backup.before as never);
  const after = await deps.state.get(ns, args.threadId);
  const ok = JSON.stringify(after) === JSON.stringify(backup.before);
  print(`проверка после отката: ${show(after)}${ok ? '' : ' - НЕ СОВПАЛО'}`);
  return ok ? DIGEST_SWITCH_EXIT_OK : DIGEST_SWITCH_EXIT_ERROR;
}
