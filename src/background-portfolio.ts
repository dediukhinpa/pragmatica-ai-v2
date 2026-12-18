import { runPortfolioSync, type PortfolioSyncDeps } from './portfolio-disk-sync';

/**
 * Разовая команда `portfolio-disk-fill`: дозаполнение портфолио уже лежащими на диске К
 * презентациями и каталогами. Без `--apply` - сухой прогон (поставщик, файл, размер; ничего не
 * загружается и не пишется). `--limit=N` - предел загрузок за запуск (по умолчанию без предела
 * для сухого, 200 для записи).
 */
export const PORTFOLIO_COMMAND = 'portfolio-disk-fill';
export const PORTFOLIO_EXIT_ERROR = 1;
const DEFAULT_APPLY_LIMIT = 200;

export interface PortfolioArgs {
  apply: boolean;
  limit: number;
}

export function parsePortfolioArgs(argv: readonly string[]): PortfolioArgs | { error: string } {
  let apply = false;
  let limit = DEFAULT_APPLY_LIMIT;
  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else if (arg.startsWith('--limit=')) {
      const value = Number(arg.slice('--limit='.length));
      if (!Number.isInteger(value) || value < 1) return { error: 'неверный --limit' };
      limit = value;
    } else return { error: `неизвестный аргумент: ${arg}` };
  }
  return { apply, limit };
}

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
  const result = await runPortfolioSync(deps, { apply: args.apply, maxUploads: args.limit });
  for (const line of result.lines) {
    const size = line.size === undefined ? '?' : `${line.size} байт`;
    print(`${line.action}\t${line.supplier}\t${line.path}\t${size}`);
  }
  print(
    `кандидатов ${result.candidates}, без поставщика ${result.noSupplier}, уже сделано ` +
      `${result.alreadyDone}, загружено ${result.uploaded}, полей записано ${result.fieldWritten}`,
  );
  return 0;
}
