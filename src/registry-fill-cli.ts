import { createPgClient, parseRows, type PgClient } from '@business-ai/adapters';

import { z } from 'zod';

import { EgrulClient } from './egrul-client';
import { PostgresSupplierRepository } from './kit/adapters/postgres/supplier-repository';
import {
  parseRegistryFillArgs,
  registryFillReportLines,
  runRegistryFill,
  type FillCandidates,
} from './registry-fill';

/**
 * Разовая команда patch-143 (Z3): директор из ЕГРЮЛ по всей базе. Запуск - разовый контейнер из
 * образа app этой версии (docs/RUNBOOK.md, раздел patch-143 Z3):
 * `bun run src/registry-fill-cli.ts [--apply] [--limit N] [--offset N] [--max-requests N]
 * [--cursor-file <файл>] [--people-file <файл>]`. Без `--apply` - пробный проход: только числа.
 * Коды выхода: 0 - проход дошёл до конца списка или предела, 1 - ошибка, 3 - ЕГРЮЛ на паузе,
 * отказал или закрыт robots.txt (повторить позже с тем же курсором).
 */

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_SOURCE_STOPPED = 3;
/** Одно соединение: проход последовательный. */
const POOL_SIZE = 1;

/** Поставщики с ИНН юрлица (10 цифр) по порядку id после курсора; только SELECT. */
const CANDIDATES_SQL =
  "SELECT id FROM suppliers WHERE inn ~ '^[0-9]{10}$' AND ($1::text IS NULL OR id > $1) " +
  'ORDER BY id LIMIT $2 OFFSET $3';

const idRow = z.object({ id: z.string() });

function pgCandidates(db: PgClient): FillCandidates {
  return {
    async list(afterId, limit, offset) {
      const rows = await db.query(CANDIDATES_SQL, [afterId, limit, offset]);
      return parseRows(idRow, rows).map((row) => row.id);
    },
  };
}

/** Простой предел запросов к ЕГРЮЛ. */
function budgetOf(max: number): { take(): boolean } {
  let used = 0;
  return {
    take() {
      if (used >= max) return false;
      used += 1;
      return true;
    },
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseRegistryFillArgs(argv);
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
    const report = await runRegistryFill(
      {
        candidates: pgCandidates(db),
        cards: new PostgresSupplierRepository(db),
        egrul: new EgrulClient({ budget: budgetOf(args.maxRequests) }),
        now: () => new Date(),
      },
      args,
    );
    for (const line of registryFillReportLines(report)) console.log(line);
    const sourceStopped = ['paused', 'blocked', 'robots'].includes(report.stopped);
    return sourceStopped ? EXIT_SOURCE_STOPPED : EXIT_OK;
  } finally {
    await db.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      // Только имя ошибки: текст мог бы нести фрагмент запроса к базе или ФИО.
      console.error(error instanceof Error ? error.name : 'сбой разовой команды');
      process.exit(EXIT_ERROR);
    });
}
