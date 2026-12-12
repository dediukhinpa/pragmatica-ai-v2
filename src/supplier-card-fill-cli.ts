import {
  createPgClient,
  PostgresAuditRepository,
  PostgresWorkflowStateStore,
} from '@business-ai/adapters';

import { PostgresSupplierRepository } from './kit/adapters/postgres/supplier-repository';
import {
  listCardFills,
  rollbackCardFills,
  rollbackLine,
  type RollbackFilter,
} from './supplier-card-fill-write';

/**
 * Просмотр и откат записей дозаполнения в карточки (patch-171). Команда в образе app:
 * `docker exec pragmatika-app-1 bun run src/supplier-card-fill-cli.ts list|rollback
 * [--operation <id хода>] [--supplier <id>] [--since <ISO-время>] [--apply]`.
 * `list` - что записано (время, поставщик, поле, ход, сотрудник). `rollback` без `--apply` -
 * пробный проход: что будет убрано; с `--apply` - убирает. Поле, которое после записи изменил
 * человек, не трогается. `rollback` без отбора не запускается (откат всего - `--since` с датой).
 * Коды выхода: 0 - готово, 1 - ошибка, 2 - неверные аргументы.
 */

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;
/** Одно соединение: проход последовательный. */
const POOL_SIZE = 1;
/** Кем записан откат в аудите и карточке. */
const ROLLBACK_ACTOR = 'system:supplier-card-fill-cli';

const USAGE =
  'использование: list|rollback [--operation <id>] [--supplier <id>] [--since <ISO>] [--apply]';

/** Разобранные аргументы. */
export interface CardFillCliArgs {
  command: 'list' | 'rollback';
  filter: RollbackFilter;
  apply: boolean;
}

/** Разбор аргументов; ошибка - `{ error }`. */
export function parseCardFillCliArgs(argv: readonly string[]): CardFillCliArgs | { error: string } {
  const [command, ...rest] = argv;
  if (command !== 'list' && command !== 'rollback') return { error: USAGE };
  const filter: RollbackFilter = {};
  let apply = false;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === '--apply') {
      apply = true;
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith('--')) return { error: USAGE };
    index += 1;
    if (flag === '--operation') filter.operationId = value;
    else if (flag === '--supplier') filter.supplierId = value;
    else if (flag === '--since') {
      if (Number.isNaN(Date.parse(value))) return { error: `--since: не время: ${value}` };
      filter.since = new Date(value).toISOString();
    } else return { error: USAGE };
  }
  const narrowed = Object.keys(filter).length > 0;
  if (command === 'rollback' && !narrowed) {
    return { error: 'rollback без отбора не запускается: --operation, --supplier или --since' };
  }
  return { command, filter, apply };
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseCardFillCliArgs(argv);
  if ('error' in args) {
    console.error(args.error);
    return EXIT_USAGE;
  }
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === '') {
    console.error('не задана переменная DATABASE_URL');
    return EXIT_ERROR;
  }
  const db = createPgClient({ url, maxConnections: POOL_SIZE });
  try {
    const state = new PostgresWorkflowStateStore(db);
    if (args.command === 'list') {
      for (const { record } of await listCardFills(state, args.filter)) {
        const rolled = record.rolledBackAt === undefined ? '' : `, откат ${record.rolledBackAt}`;
        console.log(
          `${record.writtenAt} ${record.supplierId} ${record.field} ` +
            `(ход ${record.operationId}, ${record.actor}${rolled})`,
        );
      }
      return EXIT_OK;
    }
    const items = await rollbackCardFills(
      {
        suppliers: new PostgresSupplierRepository(db),
        state,
        clock: { now: () => new Date() },
        audit: new PostgresAuditRepository(db),
      },
      args.filter,
      { apply: args.apply, actor: ROLLBACK_ACTOR },
    );
    for (const item of items) console.log(rollbackLine(item));
    if (!args.apply) console.log(`пробный проход: ${items.length} записей; --apply выполнит`);
    return EXIT_OK;
  } finally {
    await db.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      // Только имя ошибки: текст мог бы нести фрагмент запроса к базе или значение карточки.
      console.error(error instanceof Error ? error.name : 'сбой разовой команды');
      process.exit(EXIT_ERROR);
    });
}
