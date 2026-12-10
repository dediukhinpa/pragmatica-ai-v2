import { readFileSync } from 'node:fs';

import { createPgClient, parseRows, type PgClient } from '@business-ai/adapters';

import { z } from 'zod';

import { PostgresSupplierRepository } from './kit/adapters/postgres/supplier-repository';
import { RevexpFormatError, readRevexpFile, type RevexpYear } from './revexp-zip';
import {
  parseTurnoverRevexpArgs,
  restoreTurnoverRevexp,
  revexpRestoreReportLines,
  runTurnoverRevexp,
  turnoverRevexpReportLines,
  type RevexpCandidates,
} from './turnover-revexp';

/**
 * Разовая команда patch-149: «Оборот по годам» из открытого набора ФНС revexp. Запуск - разовый
 * контейнер из образа app этой версии (docs/RUNBOOK.md, раздел patch-149):
 * `bun run src/turnover-revexp-cli.ts --file <zip> [--file <zip>] [--apply --backup-file <файл>]
 * [--limit N] [--offset N] [--cursor-file <файл>]` или `--restore <файл бэкапа>`. Без `--apply` -
 * пробный проход: только SELECT, на экране числа и id. Коды выхода: 0 - успех, 1 - ошибка,
 * 4 - файл набора битый или не тот.
 */

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_BAD_FILE = 4;
/** Одно соединение: проход последовательный. */
const POOL_SIZE = 1;

/** Все поставщики по порядку id после курсора (ИП и карточки без ИНН считаются в отчёте). */
const CANDIDATES_SQL =
  'SELECT id FROM suppliers WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2 OFFSET $3';

const idRow = z.object({ id: z.string() });

function pgCandidates(db: PgClient): RevexpCandidates {
  return {
    async list(afterId, limit, offset) {
      const rows = await db.query(CANDIDATES_SQL, [afterId, limit, offset]);
      return parseRows(idRow, rows).map((row) => row.id);
    },
  };
}

/** Прочитать все файлы набора по нужным ИНН; на экран - только числа. */
function readFiles(files: readonly string[], inns: ReadonlySet<string>): RevexpYear[] {
  const years: RevexpYear[] = [];
  for (const file of files) {
    const read = readRevexpFile(file, inns);
    const found = read.years.map((item) => `${item.year}: ${item.incomes.size}`).join(', ');
    console.log(
      `Набор: документов ${read.documents}, битых ${read.malformed}; найдено ИНН ${found}`,
    );
    years.push(...read.years);
  }
  return years;
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseTurnoverRevexpArgs(argv);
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
    const cards = new PostgresSupplierRepository(db);
    if (args.restore !== undefined) {
      const report = await restoreTurnoverRevexp(
        cards,
        readFileSync(args.restore, 'utf8'),
        () => new Date(),
      );
      for (const line of revexpRestoreReportLines(report)) console.log(line);
      return EXIT_OK;
    }
    const report = await runTurnoverRevexp(
      {
        candidates: pgCandidates(db),
        cards,
        incomes: async (inns) => readFiles(args.files, inns),
        now: () => new Date(),
      },
      args,
    );
    for (const line of turnoverRevexpReportLines(report)) console.log(line);
    return EXIT_OK;
  } finally {
    await db.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      if (error instanceof RevexpFormatError) {
        console.error(`файл набора: ${error.message}`);
        process.exit(EXIT_BAD_FILE);
      }
      // Только имя ошибки: текст мог бы нести фрагмент запроса к базе.
      console.error(error instanceof Error ? error.name : 'сбой разовой команды');
      process.exit(EXIT_ERROR);
    });
}
