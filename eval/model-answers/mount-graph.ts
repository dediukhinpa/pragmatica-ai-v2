import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

/*
 * Сверка томов замеров «новый код поверх образа» (patch-144 5ц, patch-145 5ш): раздел RUNBOOK,
 * тома его команды, граф импортов входа замера и файлы, изменённые после коммита образа. Общая
 * для тестов `mounts.test.ts` замеров; без сети, только файлы и git.
 */

/** Том из исходников: `-v "$SRC/<путь>:<путь в образе>:ro"`. */
const VOLUME = /-v "\$SRC\/([^:"]+):([^:"]+):ro"/g;
/** Импорт значения (не `import type`) и реэкспорт с путём. */
const STATIC_IMPORT = /^(?:import|export)\s+(type\s+)?[^;]*?\sfrom\s+'([^']+)'/gm;
const BARE_IMPORT = /^import\s+'([^']+)'/gm;
const DYNAMIC_IMPORT = /import\(\s*'([^']+)'\s*\)/g;
const SECTION_END = '\n## ';

/** Раздел RUNBOOK от заголовка `start` (`## 5ц.`) до следующего раздела. */
export function runbookSection(runbook: string, start: string): string {
  const text = readFileSync(runbook, 'utf8');
  const at = text.indexOf(start);
  if (at < 0) throw new Error(`нет раздела ${start}`);
  const end = text.indexOf(SECTION_END, at + start.length);
  return text.slice(at, end < 0 ? undefined : end);
}

/** Тома команды замера: путь в исходниках -> путь в образе. */
export function sourceVolumes(text: string): Array<[string, string]> {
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

/** Модули, исполняемые при запуске входа (пути от корня): импорты значений и динамические. */
export function runtimeClosure(root: string, entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [join(root, entry)];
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
  return new Set([...seen].map((file) => relative(root, file)));
}

/** Файлы под `paths`, отличающиеся от коммита образа (в рабочем дереве, вместе с новыми). */
export function changedSince(root: string, commit: string, paths: readonly string[]): Set<string> {
  const run = (args: string[]): string[] => {
    const result = Bun.spawnSync(['git', ...args], { cwd: root });
    if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
    return result.stdout.toString().split('\n').filter((line) => line !== '');
  };
  return new Set([
    ...run(['diff', '--name-only', commit, '--', ...paths]),
    ...run(['ls-files', '--others', '--exclude-standard', '--', ...paths]),
  ]);
}
