import { createPgClient } from '@business-ai/adapters';
import {
  backfillReportLines,
  parseBackfillKindsArgs,
  runSupplierKindsBackfill,
} from './supplier-kinds-backfill';

/**
 * Разовая команда владельца (п.2 доработок 07.12.2026): вид поставщика по данным базы.
 * `docker exec pragmatika-app-1 bun run src/supplier-kinds-backfill-cli.ts [--apply]
 * [--no-sku-only]`. Без `--apply` - пробный проход: только числа, ничего не пишет. Служба её не
 * запускает; приложение не собирается - нужна только база (`DATABASE_URL` контейнера app).
 * Коды выхода: 0 - сделано, 1 - ошибка.
 */

/** Код выхода «ошибка». */
const EXIT_ERROR = 1;
/** Одно соединение: проход последовательный, лишние соединения базе не нужны. */
const POOL_SIZE = 1;

async function main(argv: readonly string[]): Promise<number> {
  const args = parseBackfillKindsArgs(argv);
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
    const report = await runSupplierKindsBackfill(db, args);
    for (const line of backfillReportLines(report)) console.log(line);
    return 0;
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
