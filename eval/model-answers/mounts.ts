/*
 * Замер проверки строк прайсов (patch-144, docs/RUNBOOK.md 5ц) идёт на боевом образе (до
 * выкатки .8 - .7, теперь - .8) с новым кодом, смонтированным `:ro` поверх образа. Монтируются
 * каталог инструмента и ВСЕ файлы приложения, изменённые после образа, от которых зависит
 * замер: иначе в контейнере
 * окажется смесь нового и старого кода (новый модуль импортирует то, чего в старом нет). Полноту
 * списка сверяет тест `mounts.test.ts` по графу импортов и `git diff` от коммита образа.
 */

/**
 * Коммит боевого образа. До выкатки .8 - e5fff82 (образ .7), до выкатки .9 - b660158 (образ .8);
 * после неё - 25b3f51 (из него собран образ .9), а список ниже - файлы, изменённые после .9
 * (patch-147).
 */
export const RELEVANCE_IMAGE_COMMIT = '25b3f51';

/** Каталог инструмента замера: монтируется целиком. */
export const RELEVANCE_MEASURE_DIR = 'eval/model-answers';

/** Точка входа замера (команда в контейнере). */
export const RELEVANCE_MEASURE_ENTRY = 'eval/model-answers/measure.ts';

/** Файлы приложения, изменённые после образа и нужные замеру (пути от корня проекта). */
export const RELEVANCE_MEASURE_FILES: readonly string[] = [
  'src/agents/order-calc/intake.ts',
  'src/chat-hooks.ts',
  'src/event-severity.ts',
  'src/supplier-discovery-intent.ts',
  'src/supplier-discovery.ts',
];

/** Корень проекта в образе app. */
export const IMAGE_PROJECT_ROOT = '/app/project';
