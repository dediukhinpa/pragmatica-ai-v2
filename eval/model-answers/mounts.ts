/*
 * Замер проверки строк прайсов (patch-144, docs/RUNBOOK.md 5ц) идёт на боевом образе (до
 * выкатки .8 - .7, затем .8, с patch-147 - .9) с новым кодом, смонтированным `:ro` поверх
 * образа. Монтируются каталог инструмента и ВСЕ файлы приложения, изменённые после образа, от
 * которых зависит замер: иначе в контейнере окажется смесь нового и старого кода (новый модуль
 * импортирует то, чего в старом нет). Полноту списка сверяет тест `mounts.test.ts` по графу
 * импортов и `git diff` от коммита образа.
 */

/**
 * Коммит боевого образа .9 (patch-147: тома - от него; раньше - b660158, образ .8). Список
 * ниже - файлы, изменённые после .9.
 */
export const RELEVANCE_IMAGE_COMMIT = '25b3f51';

/** Каталог инструмента замера: монтируется целиком. */
export const RELEVANCE_MEASURE_DIR = 'eval/model-answers';

/** Точка входа замера (команда в контейнере). */
export const RELEVANCE_MEASURE_ENTRY = 'eval/model-answers/measure.ts';

/** Файлы приложения, изменённые после образа и нужные замеру (пути от корня проекта). */
export const RELEVANCE_MEASURE_FILES: readonly string[] = [
  'src/adapters/digest-page-picker-model.ts',
  'src/agents/order-calc/ask-manager-to-choose.ts',
  'src/agents/order-calc/shortlist-message.ts',
  'src/agents/order-calc/shortlist-xlsx.ts',
  'src/assembly/model-adapters.ts',
  'src/assembly/supplier-digest-scheme.ts',
  'src/config.ts',
  'src/event-severity.ts',
  'src/kit/domain/shortlist-web-details.ts',
  'src/kit/domain/shortlist.ts',
  'src/shortlist-paging.ts',
  'src/shortlist-web-details.ts',
  'src/supplier-digest-v2.ts',
  'src/supplier-discovery.ts',
];

/** Корень проекта в образе app. */
export const IMAGE_PROJECT_ROOT = '/app/project';
