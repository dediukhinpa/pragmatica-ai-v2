import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import {
  IMAGE_PROJECT_ROOT,
  PSEUDO_IMAGE_COMMIT,
  PSEUDO_MEASURE_DIR,
  PSEUDO_MEASURE_ENTRY,
  PSEUDO_MEASURE_FILES,
} from './mounts';

/*
 * Тома замера порчи псевдонимизатором (patch-145): команда в RUNBOOK 5ч монтирует ровно список
 * `mounts.ts`, а список - все файлы графа импортов замера, изменённые после образа .8.
 */

const ROOT = resolve(import.meta.dir, '..', '..');
const RUNBOOK = join(ROOT, 'docs', 'RUNBOOK.md');
const SECTION_START = '## 5ч.';
const SECTION_END = '\n## ';
/** Том из исходников: `-v "$SRC/<путь>:<путь в образе>:ro"`. */
const VOLUME = /-v "\$SRC\/([^:"]+):([^:"]+):ro"/g;
/** Любой том команды (и вне исходников): `-v "<источник>:<цель>[:режим]"`. */
const ANY_VOLUME = /-v "([^"]+)"/g;
/** Импорт значения (не `import type`) и реэкспорт с путём. */
const STATIC_IMPORT = /^(?:import|export)\s+(type\s+)?[^;]*?\sfrom\s+'([^']+)'/gm;
const BARE_IMPORT = /^import\s+'([^']+)'/gm;
const DYNAMIC_IMPORT = /import\(\s*'([^']+)'\s*\)/g;

/** Раздел 5ч RUNBOOK. */
function section(): string {
  const text = readFileSync(RUNBOOK, 'utf8');
  const start = text.indexOf(SECTION_START);
  if (start < 0) throw new Error('нет раздела 5ч');
  const end = text.indexOf(SECTION_END, start + SECTION_START.length);
  return text.slice(start, end < 0 ? undefined : end);
}

/** Тома из исходников: путь в исходниках -> путь в образе. */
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

/** Файлы `src` и `eval` вне каталога замера, отличающиеся от коммита образа (и новые). */
function changedSinceImage(): Set<string> {
  const run = (args: string[]): string[] => {
    const result = Bun.spawnSync(['git', ...args], { cwd: ROOT });
    if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
    return result.stdout.toString().split('\n').filter((line) => line !== '');
  };
  return new Set([
    ...run(['diff', '--name-only', PSEUDO_IMAGE_COMMIT, '--', 'src', 'eval']),
    ...run(['ls-files', '--others', '--exclude-standard', '--', 'src', 'eval']),
  ]);
}

describe('тома замера порчи псевдонимизатором на образе .9 (patch-145; тома от .9)', () => {
  test('команда RUNBOOK 5ч монтирует ровно каталог инструмента и список файлов, :ro', () => {
    const mounted = volumes(section());
    expect(mounted.map(([source]) => source).sort()).toEqual(
      [PSEUDO_MEASURE_DIR, ...PSEUDO_MEASURE_FILES].sort(),
    );
    for (const [source, target] of mounted) {
      expect(target).toBe(`${IMAGE_PROJECT_ROOT}/${source}`);
    }
  });

  test('кроме кода - только каталог вывода; сеть backend, вход - сам замер', () => {
    const text = section();
    const all = [...text.matchAll(ANY_VOLUME)].map((match) => match[1] ?? '');
    const other = all.filter((volume) => !volume.startsWith('$SRC/'));
    expect(other).toEqual(['$out:/out']);
    expect(text).toContain(`${PSEUDO_MEASURE_ENTRY} --out /out`);
    expect(text).toContain('--network "container:$APP"');
    // Сервис - один процесс: в часы работы сотрудников замер не запускать.
    expect(text).toContain('не в часы работы сотрудников');
    expect(text).toContain('PSEUDONYMIZER_ENABLE_DELETE_THREADS');
  });

  test('список = изменённые после образа файлы графа импортов замера (нет старой смеси)', () => {
    const closure = runtimeClosure(PSEUDO_MEASURE_ENTRY);
    // Граф видит построители промптов app и репозиторий карточек: иначе сверка пустая.
    expect(closure.has('src/kit/adapters/litellm/price-relevance-model.ts')).toBe(true);
    expect(closure.has('src/kit/adapters/litellm/shortlist-model-comparer.ts')).toBe(true);
    expect(closure.has('src/kit/adapters/postgres/supplier-repository.ts')).toBe(true);
    const changed = changedSinceImage();
    const needed = [...closure].filter(
      (file) => !file.startsWith(`${PSEUDO_MEASURE_DIR}/`) && changed.has(file),
    );
    expect([...PSEUDO_MEASURE_FILES].sort()).toEqual(needed.sort());
  });

  test('каждый монтируемый файл существует', () => {
    for (const file of [PSEUDO_MEASURE_ENTRY, ...PSEUDO_MEASURE_FILES]) {
      expect(existsSync(join(ROOT, file))).toBe(true);
    }
  });
});
