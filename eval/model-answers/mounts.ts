/*
 * Замер проверки строк прайсов «до выкатки .8» (patch-144, docs/RUNBOOK.md 5ц) идёт на образе
 * .7 с новым кодом, смонтированным `:ro` поверх образа. Монтируются каталог инструмента и ВСЕ
 * файлы приложения, изменённые после образа, от которых зависит замер: иначе в контейнере
 * окажется смесь нового и старого кода (новый модуль импортирует то, чего в старом нет). Полноту
 * списка сверяет тест `mounts.test.ts` по графу импортов и `git diff` от коммита образа.
 */

/** Коммит, дерево которого собрано в образ .7 (бой; то же дерево, что `origin/prod` 73833a8). */
export const RELEVANCE_IMAGE_COMMIT = 'e5fff82';

/** Каталог инструмента замера: монтируется целиком. */
export const RELEVANCE_MEASURE_DIR = 'eval/model-answers';

/** Точка входа замера (команда в контейнере). */
export const RELEVANCE_MEASURE_ENTRY = 'eval/model-answers/measure.ts';

/** Файлы приложения, изменённые после образа .7 и нужные замеру (пути от корня проекта). */
export const RELEVANCE_MEASURE_FILES: readonly string[] = [
  'src/agents/order-calc/deps.ts',
  'src/agents/order-calc/price-relevance.ts',
  'src/assembly/answer-limits.ts',
  'src/assembly/model-adapters.ts',
  'src/config.ts',
  'src/event-severity.ts',
  'src/kit/adapters/litellm/price-relevance-model.ts',
  'src/kit/domain/price-relevance-answer.ts',
  'src/kit/ports/price-relevance.ts',
];

/** Корень проекта в образе app. */
export const IMAGE_PROJECT_ROOT = '/app/project';
