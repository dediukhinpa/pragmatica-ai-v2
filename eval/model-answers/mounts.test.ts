import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { changedSince, runbookSection, runtimeClosure, sourceVolumes } from './mount-graph';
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
 * Разбор RUNBOOK, графа и git - общий (`mount-graph.ts`, им же пользуется замер patch-145).
 */

const ROOT = resolve(import.meta.dir, '..', '..');
const RUNBOOK = join(ROOT, 'docs', 'RUNBOOK.md');
const SECTION_START = '## 5ц.';
/** Запуск замера в команде раздела: `measure <имя> --ключи`. */
const RUN_LINE = /^measure \S+ --/;

/** Раздел 5ц RUNBOOK. */
const section = (): string => runbookSection(RUNBOOK, SECTION_START);

describe('тома замера проверки строк на образе .9 (patch-144, тома от .9 - patch-147)', () => {
  test('команда RUNBOOK 5ц монтирует ровно каталог инструмента и список файлов, :ro', () => {
    const mounted = sourceVolumes(section());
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
    const closure = runtimeClosure(ROOT, RELEVANCE_MEASURE_ENTRY);
    // Граф видит проверку строк и её слой со схемой: иначе сверка ничего бы не доказывала.
    expect(closure.has('src/agents/order-calc/price-relevance.ts')).toBe(true);
    expect(closure.has('src/kit/adapters/litellm/model-schema-call.ts')).toBe(true);
    const changed = changedSince(ROOT, RELEVANCE_IMAGE_COMMIT, ['src']);
    const needed = [...closure].filter((file) => file.startsWith('src/') && changed.has(file));
    expect([...RELEVANCE_MEASURE_FILES].sort()).toEqual(needed.sort());
  });

  test('каждый монтируемый файл существует', () => {
    for (const file of [RELEVANCE_MEASURE_ENTRY, ...RELEVANCE_MEASURE_FILES]) {
      expect(existsSync(join(ROOT, file))).toBe(true);
    }
  });
});
