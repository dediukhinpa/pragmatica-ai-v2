import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import {
  IMAGE_PROJECT_ROOT,
  RELEVANCE_IMAGE_COMMIT,
  RELEVANCE_MEASURE_DIR,
  RELEVANCE_MEASURE_ENTRY,
  RELEVANCE_MEASURE_FILES,
} from './mounts';

/*
 * Тома замера проверки строк (patch-144): команда в RUNBOOK 5ц монтирует ровно список
 * `mounts.ts`, а список - все файлы графа импортов замера, изменённые после образа .7.
 */

const ROOT = resolve(import.meta.dir, '..', '..');
const RUNBOOK = join(ROOT, 'docs', 'RUNBOOK.md');
const SECTION_START = '## 5ц.';
const SECTION_END = '\n## ';
/** Том из исходников: `-v "$SRC/<путь>:<путь в образе>:ro"`. */
const VOLUME = /-v "\$SRC\/([^:"]+):([^:"]+):ro"/g;
/** Импорт значения (не `import type`) и реэкспорт с путём. */
const STATIC_IMPORT = /^(?:import|export)\s+(type\s+)?[^;]*?\sfrom\s+'([^']+)'/gm;
const BARE_IMPORT = /^import\s+'([^']+)'/gm;
const DYNAMIC_IMPORT = /import\(\s*'([^']+)'\s*\)/g;
/** Запуск замера в команде раздела: `measure <имя> --ключи`. */
const RUN_LINE = /^measure \S+ --/;

/** Раздел 5ц RUNBOOK. */
function section(): string {
  const text = readFileSync(RUNBOOK, 'utf8');
  const start = text.indexOf(SECTION_START);
  if (start < 0) throw new Error('нет раздела 5ц');
  const end = text.indexOf(SECTION_END, start + SECTION_START.length);
  return text.slice(start, end < 0 ? undefined : end);
}

/** Тома команды замера: путь в исходниках -> путь в образе. */
function volumes(text: string): Array<[string, string]> {
  return [...text.matchAll(VOLUME)].map((match) => [match[1] ?? '', match[2] ?? '']);
}

/** Файл модуля по относительному пути импорта; пакет или не файл - `undefined`. */
function resolveImport(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const base = resolve(dirname(from), spec);
  for (const candidate of [`${base}.ts`, join(base, 'index.ts'), base]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

/** Модули, которые исполняются при запуске входа: импорты значений и динамические. */
function runtimeClosure(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [join(ROOT, entry)];
  while (stack.length > 0) {
    const file = stack.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    const specs = [
      ...[...text.matchAll(STATIC_IMPORT)].filter((m) => m[1] === undefined).map((m) => m[2]),
      ...[...text.matchAll(BARE_IMPORT)].map((m) => m[1]),
      ...[...text.matchAll(DYNAMIC_IMPORT)].map((m) => m[1]),
    ];
    for (const spec of specs) {
      const target = spec === undefined ? undefined : resolveImport(file, spec);
      if (target !== undefined) stack.push(target);
    }
  }
  return new Set([...seen].map((file) => relative(ROOT, file)));
}

/** Файлы `src`, отличающиеся от коммита образа (в рабочем дереве, вместе с новыми). */
function changedSinceImage(): Set<string> {
  const run = (args: string[]): string[] => {
    const result = Bun.spawnSync(['git', ...args], { cwd: ROOT });
    if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
    return result.stdout.toString().split('\n').filter((line) => line !== '');
  };
  return new Set([
    ...run(['diff', '--name-only', RELEVANCE_IMAGE_COMMIT, '--', 'src']),
    ...run(['ls-files', '--others', '--exclude-standard', '--', 'src']),
  ]);
}

describe('тома замера проверки строк на образе .7 (patch-144)', () => {
  test('команда RUNBOOK 5ц монтирует ровно каталог инструмента и список файлов, :ro', () => {
    const mounted = volumes(section());
    expect(mounted.map(([source]) => source).sort()).toEqual(
      [RELEVANCE_MEASURE_DIR, ...RELEVANCE_MEASURE_FILES].sort(),
    );
    for (const [source, target] of mounted) {
      expect(target).toBe(`${IMAGE_PROJECT_ROOT}/${source}`);
    }
  });

  test('три запуска на тех же входах: новый промпт, температура 0, повтор по отсеянным', () => {
    const text = section();
    expect(text).toContain(`${RELEVANCE_MEASURE_ENTRY} --out /out --calls relevance "$@"`);
    const runs = text.split('\n').filter((line) => RUN_LINE.test(line));
    expect(runs).toHaveLength(4);
    // Прямой маршрут (без псевдонимизатора) - отдельный запуск с пометкой о согласии владельца.
    expect(runs.some((line) => line.includes('--direct-route --save-requests'))).toBe(true);
    expect(text).toContain('Только после «да» владельца');
    for (const line of runs) {
      expect(line).toContain('--runs 10');
      expect(line).toContain('--expect /expect.tsv');
      expect(line).toContain('--max-cost-usd 1');
    }
    expect(runs.some((line) => line.includes('--temperature 0'))).toBe(true);
    expect(runs.some((line) => line.includes('--recheck'))).toBe(true);
  });

  test('список = изменённые после образа файлы графа импортов замера (нет старой смеси)', () => {
    const closure = runtimeClosure(RELEVANCE_MEASURE_ENTRY);
    // Граф видит проверку строк и её слой со схемой: иначе сверка ничего бы не доказывала.
    expect(closure.has('src/agents/order-calc/price-relevance.ts')).toBe(true);
    expect(closure.has('src/kit/adapters/litellm/model-schema-call.ts')).toBe(true);
    const changed = changedSinceImage();
    const needed = [...closure].filter((file) => file.startsWith('src/') && changed.has(file));
    expect([...RELEVANCE_MEASURE_FILES].sort()).toEqual(needed.sort());
  });

  test('каждый монтируемый файл существует', () => {
    for (const file of [RELEVANCE_MEASURE_ENTRY, ...RELEVANCE_MEASURE_FILES]) {
      expect(existsSync(join(ROOT, file))).toBe(true);
    }
  });
});
