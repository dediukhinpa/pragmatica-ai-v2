/*
 * Замер схемы сводки patch-147 (docs/RUNBOOK.md 5щ) идёт на боевом образе .9 с новым кодом,
 * смонтированным `:ro` поверх образа: каталоги замеров (в образ `eval` не копируется) и ВСЕ
 * файлы приложения, изменённые после образа, от которых зависит замер (сборка app целиком:
 * модель сводки, выбор страниц и агентное чтение берутся из приложения), - иначе в контейнере
 * окажется смесь нового и старого кода. Полноту списка сверяет тест `mounts.test.ts` по графу
 * импортов и `git diff` от коммита образа.
 */

/** Коммит, из которого собран боевой образ .9. */
export const DIGEST_IMAGE_COMMIT = '25b3f51';

/** Каталог инструмента замера: монтируется целиком. */
export const DIGEST_MEASURE_DIR = 'eval/site-digest';

/** Каталоги замеров, нужные инструменту (учёт ответов и тарифы - общие с замером 5ц). */
export const DIGEST_EVAL_DIRS: readonly string[] = [DIGEST_MEASURE_DIR, 'eval/model-answers'];

/** Точка входа замера (команда в контейнере). */
export const DIGEST_MEASURE_ENTRY = 'eval/site-digest/measure.ts';

/** Файлы, изменённые после образа .9 и нужные замеру (пути от корня проекта). */
export const DIGEST_MEASURE_FILES: readonly string[] = [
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
export const DIGEST_IMAGE_ROOT = '/app/project';
