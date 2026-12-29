import { describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';

/*
 * Пакет 232: кольцевой импорт виден, только когда модуль загружается первым, поэтому каждый
 * вход проверяется отдельным процессом bun.
 */

const ROOT = resolve(import.meta.dir, '..', '..');
/** Файлы `src`, изменённые пакетом, и два входа приложения. */
const ENTRIES = [
  'src/project.ts',
  'src/index.ts',
  'src/agents/prices/commit-price-import.ts',
  'src/agents/prices/price-disk-sync.ts',
  'src/agents/prices/report-to-manager.ts',
  'src/agents/prices/run-data-script.ts',
  'src/agents/prices/save-price-import.ts',
  'src/assembly/agents.ts',
  'src/assembly/suspended-thread-release.ts',
  'src/event-severity.ts',
  'src/lifecycle-disk-sync.ts',
  'src/price-disk-run.ts',
  'src/price-disk-settle.ts',
  'src/price-write-right.ts',
  'src/runtime.ts',
  'src/schedules.ts',
  'src/thread-health.ts',
];
/** Процессов одновременно. */
const PARALLEL = 4;
const TIMEOUT_MS = 60_000;

/** Загрузить модуль первым в своём процессе; пустая строка - загрузился. */
async function loadFirst(entry: string): Promise<string> {
  const code = `await import(${JSON.stringify(join(ROOT, entry))}); process.exit(0);`;
  const child = Bun.spawn([process.execPath, '-e', code], {
    cwd: ROOT,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const [status, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return status === 0 ? '' : `${entry}: ${errors.match(/^\w*Error.*$/mu)?.[0] ?? status}`;
}

describe('загрузка модулей пакета 232', () => {
  test(
    'каждый файл и вход приложения загружается первым',
    async () => {
      const queue = [...ENTRIES];
      const failed: string[] = [];
      const worker = async (): Promise<void> => {
        for (let entry = queue.shift(); entry !== undefined; entry = queue.shift()) {
          const problem = await loadFirst(entry);
          if (problem !== '') failed.push(problem);
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
      expect(failed).toEqual([]);
    },
    TIMEOUT_MS,
  );
});
