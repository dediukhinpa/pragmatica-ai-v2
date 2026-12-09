import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  changedSince,
  runbookSection,
  runtimeClosure,
  sourceVolumes,
} from '../model-answers/mount-graph';
import {
  KIND_EVAL_DIRS,
  KIND_IMAGE_COMMIT,
  KIND_IMAGE_ROOT,
  KIND_MEASURE_ENTRY,
  KIND_MEASURE_FILES,
} from './mounts';

/*
 * Тома замера подбора по виду (patch-145): команда в RUNBOOK 5ш монтирует ровно список
 * `mounts.ts`: каталоги замеров (в образе `eval` нет) и все файлы `src` графа импортов замера,
 * изменённые после образа .8.
 */

const ROOT = resolve(import.meta.dir, '..', '..');
const RUNBOOK = join(ROOT, 'docs', 'RUNBOOK.md');
const SECTION_START = '## 5ш.';
/** Запуск замера в команде раздела: `measure <имя> --ключи`. */
const RUN_LINE = /^measure \S+ --/;
const DOCKERFILE = join(ROOT, 'deploy', 'docker', 'project-app.Dockerfile');

const section = (): string => runbookSection(RUNBOOK, SECTION_START);

describe('тома замера подбора по виду на образе .9 (patch-145, тома от .9 - patch-147)', () => {
  test('команда RUNBOOK 5ш монтирует ровно каталог инструмента и список файлов, :ro', () => {
    const mounted = sourceVolumes(section());
    expect(mounted.map(([source]) => source).sort()).toEqual(
      [...KIND_EVAL_DIRS, ...KIND_MEASURE_FILES].sort(),
    );
    for (const [source, target] of mounted) expect(target).toBe(`${KIND_IMAGE_ROOT}/${source}`);
  });

  test('два запуска: эталон связного и запрос по базе боя, с пределом трат', () => {
    const text = section();
    expect(text).toContain(`${KIND_MEASURE_ENTRY} --out /out "$@"`);
    const runs = text.split('\n').filter((line) => RUN_LINE.test(line));
    expect(runs).toHaveLength(2);
    expect(runs.some((line) => line.includes('--expect /expect.tsv'))).toBe(true);
    expect(runs.some((line) => line.includes('--request "кружка с логотипом"'))).toBe(true);
    for (const line of runs) {
      expect(line).toContain('--max-cost-usd 1');
      expect(line).toContain('--runs ');
    }
  });

  test('список = изменённые после образа файлы графа импортов замера (нет старой смеси)', () => {
    const closure = runtimeClosure(ROOT, KIND_MEASURE_ENTRY);
    // Граф видит подбор, сборку app и слой со схемой: иначе сверка ничего бы не доказывала.
    expect(closure.has('src/agents/order-calc/contract-offer-kind.ts')).toBe(true);
    expect(closure.has('src/assembly/model-adapters.ts')).toBe(true);
    expect(closure.has('src/kit/adapters/litellm/model-schema-call.ts')).toBe(true);
    const changed = changedSince(ROOT, KIND_IMAGE_COMMIT, ['src']);
    const needed = [...closure].filter((file) => file.startsWith('src/') && changed.has(file));
    expect([...KIND_MEASURE_FILES].sort()).toEqual(needed.sort());
  });

  test('в образе только src: каждый файл замеров из графа - в смонтированном каталоге', () => {
    const copied = readFileSync(DOCKERFILE, 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('COPY '));
    expect(copied.some((line) => line.includes(' src '))).toBe(true);
    expect(copied.some((line) => line.includes('eval'))).toBe(false);
    const evalFiles = [...runtimeClosure(ROOT, KIND_MEASURE_ENTRY)].filter((file) =>
      file.startsWith('eval/'),
    );
    expect(evalFiles).toContain('eval/model-answers/app.ts');
    for (const file of evalFiles) {
      expect({ file, mounted: KIND_EVAL_DIRS.some((dir) => file.startsWith(`${dir}/`)) }).toEqual({
        file,
        mounted: true,
      });
    }
  });

  test('каждый монтируемый файл существует', () => {
    for (const file of [KIND_MEASURE_ENTRY, ...KIND_MEASURE_FILES]) {
      expect(existsSync(join(ROOT, file))).toBe(true);
    }
  });
});
