/*
 * Замер порчи псевдонимизатором (patch-145, docs/RUNBOOK.md 5ч) идёт на образе .8 с каталогом
 * инструмента, смонтированным `:ro` поверх образа. Замер импортирует адаптеры app (построители
 * промптов) и репозиторий карточек: неизменённые файлы берутся из образа, изменённые после него
 * (интеграция patch-145) монтируются `:ro` списком ниже, иначе в контейнере была бы смесь кода.
 * Полноту сверяет `mounts.test.ts` по графу импортов и `git diff` от коммита образа.
 */

/** Коммит, из которого собран образ .8 (бой; дерево src и eval то же, что у 237d6e8). */
export const PSEUDO_IMAGE_COMMIT = 'b660158';

/** Каталог инструмента замера: монтируется целиком. */
export const PSEUDO_MEASURE_DIR = 'eval/pseudonymizer-damage';

/** Точка входа замера (команда в контейнере). */
export const PSEUDO_MEASURE_ENTRY = 'eval/pseudonymizer-damage/measure.ts';

/** Файлы приложения, изменённые после образа .8 и нужные замеру (пути от корня проекта). */
export const PSEUDO_MEASURE_FILES: readonly string[] = [
  'src/agents/order-calc/deps.ts',
  'src/agents/order-calc/price-relevance.ts',
  'src/kit/adapters/litellm/call-thread.ts',
  'src/kit/adapters/litellm/price-file-date-model-fallback.ts',
  'src/kit/adapters/litellm/price-file-supplier-model-judge.ts',
  'src/kit/adapters/litellm/price-relevance-model.ts',
  'src/kit/adapters/litellm/supplier-model-rater.ts',
  'src/kit/domain/market-price.ts',
  'src/kit/domain/shortlist-profile.ts',
  'src/kit/domain/shortlist-web-details.ts',
  'src/kit/domain/shortlist.ts',
];

/** Корень проекта в образе app. */
export const IMAGE_PROJECT_ROOT = '/app/project';
