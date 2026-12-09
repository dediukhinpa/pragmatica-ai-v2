import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  changedSince,
  runbookSection,
  runtimeClosure,
  sourceVolumes,
} from '../model-answers/mount-graph';
import {
  DIGEST_EVAL_DIRS,
  DIGEST_IMAGE_COMMIT,
  DIGEST_IMAGE_ROOT,
  DIGEST_MEASURE_ENTRY,
  DIGEST_MEASURE_FILES,
} from './mounts';

/*
 * Тома замера сводки patch-147: команда в RUNBOOK 5щ монтирует ровно список `mounts.ts` -
 * каталоги замеров и все файлы `src` графа импортов замера, изменённые после образа .9.
 */

const ROOT = resolve(import.meta.dir, '..', '..');
const RUNBOOK = join(ROOT, 'docs', 'RUNBOOK.md');
const SECTION_START = '## 5щ.';

const section = (): string => runbookSection(RUNBOOK, SECTION_START);

describe('тома замера сводки на образе .9 (patch-147)', () => {
  test('команда RUNBOOK 5щ монтирует ровно каталоги замеров и список файлов, :ro', () => {
    const mounted = sourceVolumes(section());
    expect(mounted.map(([source]) => source).sort()).toEqual(
      [...DIGEST_EVAL_DIRS, ...DIGEST_MEASURE_FILES].sort(),
    );
    for (const [source, target] of mounted) expect(target).toBe(`${DIGEST_IMAGE_ROOT}/${source}`);
  });

  test('два запуска: «до» без файлов app, «после» - с файлами и агентным чтением', () => {
    const text = section();
    expect(text).toContain(DIGEST_MEASURE_ENTRY);
    expect(text).toContain('measure before-9 "${EVAL[@]}"\n');
    expect(text).toContain(
      'measure after-147 "${EVAL[@]}" "${MOUNTS[@]}" -e SUPPLIER_DIGEST_AGENTIC=true',
    );
    expect(text).toContain('--max-cost-usd 2');
  });

  test('список = изменённые после образа файлы графа импортов замера', () => {
    const closure = runtimeClosure(ROOT, DIGEST_MEASURE_ENTRY);
    // Граф видит схему v2 и сборку app: иначе сверка ничего бы не доказывала.
    expect(closure.has('src/supplier-digest-v2.ts')).toBe(true);
    expect(closure.has('src/assembly/model-adapters.ts')).toBe(true);
    const changed = changedSince(ROOT, DIGEST_IMAGE_COMMIT, ['src']);
    const needed = [...closure].filter((file) => file.startsWith('src/') && changed.has(file));
    expect([...DIGEST_MEASURE_FILES].sort()).toEqual(needed.sort());
  });

  test('каждый монтируемый файл существует', () => {
    for (const file of [DIGEST_MEASURE_ENTRY, ...DIGEST_MEASURE_FILES]) {
      expect(existsSync(join(ROOT, file))).toBe(true);
    }
  });
});
