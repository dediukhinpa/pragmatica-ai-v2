import { readFileSync } from 'node:fs';
import { PostgresWorkflowStateStore, createPgClient } from '@business-ai/adapters';
import {
  fillReportLines,
  parseFillArgs,
  parseFillTsv,
  rollbackFileSupplierFill,
  runFileSupplierFill,
} from './price-file-supplier-fill';

/**
 * Разовая команда (R18, D23): итоги разбора файлов прайсов диска К.
 * `bun run src/price-file-supplier-fill-cli.ts --tsv <файл> [--apply --backup <копия>]`;
 * `--rollback <копия>` возвращает прежние значения. Без `--apply` - пробный проход, ничего не
 * пишется. Нужна только база (`DATABASE_URL`); служба команду не запускает.
 * Коды выхода: 0 - сделано, 1 - ошибка.
 */

/** Код выхода «ошибка». */
const EXIT_ERROR = 1;
/** Одно соединение: проход последовательный. */
const POOL_SIZE = 1;

async function main(argv: readonly string[]): Promise<number> {
  const args = parseFillArgs(argv);
  if ('error' in args) {
    console.error(args.error);
    return EXIT_ERROR;
  }
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === '') {
    console.error('не задана переменная DATABASE_URL');
    return EXIT_ERROR;
  }
  const db = createPgClient({ url, maxConnections: POOL_SIZE });
  try {
    const state = new PostgresWorkflowStateStore(db);
    if (args.rollback !== undefined) {
      console.log(`возвращено записей: ${await rollbackFileSupplierFill(state, args.rollback)}`);
      return 0;
    }
    const parsed = parseFillTsv(readFileSync(args.tsv ?? '', 'utf8'));
    for (const error of parsed.errors) console.error(error);
    if (parsed.errors.length > 0) return EXIT_ERROR;
    const report = await runFileSupplierFill(state, parsed.rows, {
      apply: args.apply,
      backupPath: args.backup,
      now: () => new Date(),
      cardExists: async (cardId) =>
        (await db.query('SELECT 1 FROM suppliers WHERE id = $1', [cardId])).length > 0,
    });
    for (const line of fillReportLines(report)) console.log(line);
    return report.counts.bad_card > 0 && args.apply ? EXIT_ERROR : 0;
  } finally {
    await db.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      // Только имя ошибки: текст мог бы нести фрагмент запроса к базе.
      console.error(error instanceof Error ? error.name : 'сбой разовой команды');
      process.exit(EXIT_ERROR);
    });
}
