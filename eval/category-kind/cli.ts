import { resolve } from 'node:path';

import {
  baselineCheck,
  evaluate,
  reportLine,
  thresholdFailures,
  type CategoryCheck,
} from './measure';

/*
 * Печать замера проверки по категориям (patch-216): база prod и, если задан
 * `EVAL_CATEGORY_CHECK=<модуль>`, новая проверка (экспорт `checkCategories`). Порог точности
 * здесь не проверяется - его держит `measure.test.ts`.
 */

/** Загрузить подставную проверку из модуля. */
async function loadCheck(path: string): Promise<CategoryCheck> {
  const loaded: unknown = await import(resolve(path));
  const candidate = (loaded as { checkCategories?: unknown }).checkCategories;
  if (typeof candidate !== 'function') throw new Error('модуль не экспортирует checkCategories');
  return candidate as CategoryCheck;
}

const lines = [reportLine('база prod', evaluate(baselineCheck))];
const modulePath = process.env['EVAL_CATEGORY_CHECK'];
if (modulePath !== undefined && modulePath !== '') {
  const report = evaluate(await loadCheck(modulePath));
  lines.push(reportLine('новая', report));
  const bad = report.badQueries.join('; ');
  if (bad !== '') lines.push(`запросы с ошибками: ${bad}`);
  const failures = thresholdFailures(report);
  if (failures.length > 0) {
    lines.push(`ниже порога: ${failures.join(', ')}`);
    process.exitCode = 1;
  }
}
process.stdout.write(`${lines.join('\n')}\n`);
