import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { type PgClient } from '@business-ai/adapters';
import { e2eEnv, openDb } from '../lib/project-env';

/**
 * Репетиция R18 (.82): разовая команда заполнения итогов разбора файлов прайсов на настоящем
 * Postgres стенда, тем же CLI, что запустит связной на бою (`price-file-supplier-fill-cli.ts`).
 * Порядок как в плане запуска: пробный проход, запись с копией, проверка числа записей, откат,
 * проверка отката. Боевая база не затрагивается: стенд поднимает свою. Карточки с id из TSV
 * создаются в базе стенда пустыми (команда проверяет только их наличие). Данные TSV лежат
 * вне репозитория (путь `R18_TSV`, по умолчанию отчёт потока 5).
 */

const NAMESPACE = 'prices:file-supplier.v1';
const TSV_PATH =
  process.env['R18_TSV'] ??
  join(homedir(), 'reports', 'pragmatika-82', 'streams', 's5-r18-files.tsv');
const CLI = 'src/price-file-supplier-fill-cli.ts';
const ROOT = join(import.meta.dir, '..', '..');
const EXIT_ERROR = 1;
/** Колонка card_id в TSV (пятая). */
const CARD_COLUMN = 4;

let db: PgClient;
let workDir = '';
const rows = readFileSync(TSV_PATH, 'utf8').trim().split('\n').slice(1);
const cardIds = [
  ...new Set(rows.map((line) => line.split('\t')[CARD_COLUMN] ?? '').filter((id) => id !== '')),
];

async function runCli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: e2eEnv().databaseUrl },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

async function countState(): Promise<number> {
  const found = await db.query(
    'SELECT count(*)::int AS n FROM workflow_state WHERE namespace = $1',
    [NAMESPACE],
  );
  return Number((found[0] as { n: number }).n);
}

describe('R18: репетиция заполнения на Postgres стенда', () => {
  beforeAll(async () => {
    db = openDb();
    workDir = mkdtempSync(join(tmpdir(), 'r18-rehearsal-'));
    await db.query('DELETE FROM workflow_state WHERE namespace = $1', [NAMESPACE]);
    for (const id of cardIds) {
      await db.query(
        'INSERT INTO suppliers (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
        [id, 'Карточка репетиции R18'],
      );
    }
  });
  afterAll(async () => {
    await db.query('DELETE FROM workflow_state WHERE namespace = $1', [NAMESPACE]);
    await db.close();
    rmSync(workDir, { recursive: true, force: true });
  });

  const backup = (): string => join(workDir, 'backup.json');

  test('пробный проход ничего не пишет, все строки add', async () => {
    const run = await runCli(['--tsv', TSV_PATH]);
    expect(run.err).toBe('');
    expect(run.code).toBe(0);
    const line = `добавить ${rows.length}, заменить 0, без изменений 0, карточки нет 0`;
    expect(run.out).toContain(line);
    expect(await countState()).toBe(0);
  });

  test('--apply без --backup отказ, запись не началась', async () => {
    const run = await runCli(['--tsv', TSV_PATH, '--apply']);
    expect(run.code).toBe(EXIT_ERROR);
    expect(await countState()).toBe(0);
  });

  test('запись с копией: число записей равно числу строк TSV', async () => {
    const run = await runCli(['--tsv', TSV_PATH, '--apply', '--backup', backup()]);
    expect(run.err).toBe('');
    expect(run.code).toBe(0);
    expect(run.out).toContain('ЗАПИСАНО');
    expect(existsSync(backup())).toBe(true);
    expect(await countState()).toBe(rows.length);
  });

  test('повторный пробный проход: всё same, ничего не добавить', async () => {
    const run = await runCli(['--tsv', TSV_PATH]);
    expect(run.code).toBe(0);
    const line = `добавить 0, заменить 0, без изменений ${rows.length}, карточки нет 0`;
    expect(run.out).toContain(line);
  });

  test('копия не перезаписывается второй записью', async () => {
    const run = await runCli(['--tsv', TSV_PATH, '--apply', '--backup', backup()]);
    expect(run.code).toBe(EXIT_ERROR);
    expect(await countState()).toBe(rows.length);
  });

  test('откат: записей снова нет; повторный откат безопасен', async () => {
    const run = await runCli(['--rollback', backup()]);
    expect(run.err).toBe('');
    expect(run.code).toBe(0);
    expect(run.out).toContain(`возвращено записей: ${rows.length}`);
    expect(await countState()).toBe(0);
    const again = await runCli(['--rollback', backup()]);
    expect(again.code).toBe(0);
    expect(await countState()).toBe(0);
  });
});
