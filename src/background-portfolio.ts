import { readFileSync } from 'node:fs';
import { runPortfolioFolderFill, type FillLine } from './portfolio-folder-fill';
import {
  PORTFOLIO_MAX_UPLOADS_PER_TICK,
  runPortfolioSync,
  type PortfolioLine,
  type PortfolioSyncDeps,
} from './portfolio-disk-sync';

/**
 * Разовая команда `portfolio-disk-fill`: дозаполнение портфолио уже лежащими на диске К
 * презентациями и каталогами. Без `--apply` - сухой прогон: таблица по ВСЕМ файлам-кандидатам
 * (взят / карточка / причина; ничего не загружается и не пишется). `--limit=N` - предел
 * загрузок за запуск (по умолчанию без предела для сухого, 200 для записи).
 *
 * Режим папки: `--folder=<путь от корня диска> --supplier=<id карточки>` - все файлы ровно этой
 * папки в указанную карточку (единственный путь для `zakupki`, решение D6). За проход не больше
 * 20 файлов, повторный запуск продолжает; без `--apply` - сухой прогон со списком. В конце числа
 * «в папке диска / загружено / осталось».
 */
export const PORTFOLIO_COMMAND = 'portfolio-disk-fill';
export const PORTFOLIO_EXIT_ERROR = 1;
const DEFAULT_APPLY_LIMIT = 200;

export interface PortfolioArgs {
  apply: boolean;
  limit: number;
  /** Режим папки: оба значения заданы вместе. */
  folder?:
    | {
        path: string;
        supplierId: string;
        excludeFile?: string | undefined;
        /** Проверить на Диске Б24 и сделанные ранее файлы (удалённый там догружается). */
        recheck: boolean;
      }
    | undefined;
}

export function parsePortfolioArgs(argv: readonly string[]): PortfolioArgs | { error: string } {
  let apply = false;
  let limit: number | undefined;
  let folder: string | undefined;
  let supplier: string | undefined;
  let excludeFile: string | undefined;
  let recheck = false;
  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else if (arg === '--recheck') recheck = true;
    else if (arg.startsWith('--limit=')) {
      const value = Number(arg.slice('--limit='.length));
      if (!Number.isInteger(value) || value < 1) return { error: 'неверный --limit' };
      limit = value;
    } else if (arg.startsWith('--folder=')) folder = arg.slice('--folder='.length);
    else if (arg.startsWith('--supplier=')) supplier = arg.slice('--supplier='.length);
    else if (arg.startsWith('--exclude-file=')) excludeFile = arg.slice('--exclude-file='.length);
    else return { error: `неизвестный аргумент: ${arg}` };
  }
  if (recheck && (folder === undefined || supplier === undefined)) {
    return { error: '--recheck работает только в режиме папки' };
  }
  if (excludeFile !== undefined && (folder === undefined || supplier === undefined)) {
    return { error: '--exclude-file работает только в режиме папки' };
  }
  if (folder !== undefined || supplier !== undefined) {
    const blank = (value: string | undefined): boolean => (value ?? '').trim() === '';
    if (folder === undefined || supplier === undefined || blank(folder) || blank(supplier)) {
      return { error: 'режим папки: нужны оба аргумента --folder=<путь> и --supplier=<id>' };
    }
    const cap = PORTFOLIO_MAX_UPLOADS_PER_TICK;
    if (limit !== undefined && limit > cap) {
      return { error: `в режиме папки --limit не больше ${cap}` };
    }
    return {
      apply,
      limit: limit ?? cap,
      folder: { path: folder.trim(), supplierId: supplier.trim(), excludeFile, recheck },
    };
  }
  return { apply, limit: limit ?? DEFAULT_APPLY_LIMIT };
}

const REASONS: Readonly<Record<PortfolioLine['action'], string>> = {
  upload: 'подходит',
  uploaded: 'загружен',
  present: 'уже на Диске',
  too_large: 'больше 50 МБ, пропущен',
  foreign_field: 'в поле портфолио карточки чужой текст',
  read_failed: 'файл не прочитан',
  rejected: 'не прошёл отбор',
  doubtful: 'спорно: нет признаков портфолио',
  busy: 'карточку сейчас грузит другой запуск',
  no_supplier: 'нет карточки',
  ambiguous: 'спорно',
};
const TAKEN: ReadonlySet<PortfolioLine['action']> = new Set(['upload', 'uploaded', 'present']);

/** Строка таблицы: взят / карточка / причина / путь / размер. */
export function tableRow(line: PortfolioLine): string {
  const size = line.size === undefined ? '' : `${line.size} байт`;
  const taken = TAKEN.has(line.action) ? 'взят' : 'нет';
  return [taken, line.supplier, line.reason ?? REASONS[line.action], line.path, size].join('\t');
}

const fillRow = (line: FillLine): string =>
  [
    line.action,
    line.reason,
    line.path,
    line.size === undefined ? '' : `${line.size} байт`,
  ].join('\t');

/** Выполнить команду; `deps` - нет портала или папки Диска: сообщение и ошибка. */
export async function runPortfolioCommand(
  argv: readonly string[],
  deps: PortfolioSyncDeps | undefined,
  print: (line: string) => void,
): Promise<number> {
  const args = parsePortfolioArgs(argv);
  if ('error' in args) {
    print(args.error);
    return PORTFOLIO_EXIT_ERROR;
  }
  if (deps === undefined) {
    print('нужны BITRIX24_WEBHOOK_URL и BITRIX24_LARGE_UPLOAD_MODE=link с папкой Диска');
    return PORTFOLIO_EXIT_ERROR;
  }
  print(args.apply ? 'режим: запись' : 'режим: сухой прогон (ничего не загружается)');
  if (args.folder !== undefined) {
    let exclude: string[] = [];
    if (args.folder.excludeFile !== undefined) {
      try {
        // По строке на имя файла; пустые строки и пробелы по краям не в счёт.
        exclude = readFileSync(args.folder.excludeFile, 'utf8')
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter((line) => line !== '');
      } catch {
        print('файл списка исключений не прочитан');
        return PORTFOLIO_EXIT_ERROR;
      }
    }
    const filled = await runPortfolioFolderFill(deps, {
      folder: args.folder.path,
      supplierId: args.folder.supplierId,
      apply: args.apply,
      maxUploads: args.limit,
      exclude,
      recheck: args.folder.recheck,
    });
    if (filled.error !== undefined) {
      print(filled.error);
      return PORTFOLIO_EXIT_ERROR;
    }
    print(`берутся расширения: ${filled.extensions.join(', ')}`);
    const shown = filled.lines.filter((item) => item.action !== 'excluded');
    for (const line of shown) print(fillRow(line));
    const excludedLines = filled.lines.filter((item) => item.action === 'excluded');
    if (excludedLines.length > 0) {
      print(`исключено (${excludedLines.length}):`);
      for (const line of excludedLines) print(`  ${line.path}`);
    }
    print(
      `в папке диска ${filled.inFolder} / загружено ${filled.done} / осталось ${filled.remaining}` +
        ` (в этом проходе ${filled.doneNow}, исключено ${filled.excluded}, ` +
        `больше 50 МБ пропущено ${filled.tooLarge}, ` +
        `полей записано ${filled.fieldWritten}, сбоев ${filled.failed.length})`,
    );
    if (filled.failed.length > 0) {
      print(`не загружены из-за сбоя (${filled.failed.length}):`);
      for (const item of filled.failed) print(`  ${item.path}: ${item.reason}`);
      return PORTFOLIO_EXIT_ERROR;
    }
    return 0;
  }
  const result = await runPortfolioSync(deps, { apply: args.apply, maxUploads: args.limit });
  print('взят\tкарточка\tпричина\tпуть\tразмер');
  for (const line of result.lines) print(tableRow(line));
  print(
    `кандидатов ${result.candidates}, не прошло отбор ${result.rejected} ` +
      `(спорных ${result.doubtful}), без поставщика ` +
      `${result.noSupplier} (спорных ${result.ambiguous}), уже сделано ${result.alreadyDone}, ` +
      `загружено ${result.uploaded}, полей записано ${result.fieldWritten}`,
  );
  return 0;
}
