/*
 * Замер порчи псевдонимизатором (patch-145, docs/RUNBOOK.md 5ч) идёт на образе .9 с каталогом
 * инструмента, смонтированным `:ro` поверх образа. Замер импортирует адаптеры app (построители
 * промптов) и репозиторий карточек: неизменённые файлы берутся из образа, изменённые после него
 * (интеграция patch-145) монтируются `:ro` списком ниже, иначе в контейнере была бы смесь кода.
 * Полноту сверяет `mounts.test.ts` по графу импортов и `git diff` от коммита образа.
 */

/**
 * Коммит боевого образа .9 (patch-147: тома - от него; раньше - b660158, образ .8). Список
 * ниже - файлы, изменённые после .9.
 */
export const PSEUDO_IMAGE_COMMIT = '25b3f51';

/** Каталог инструмента замера: монтируется целиком. */
export const PSEUDO_MEASURE_DIR = 'eval/pseudonymizer-damage';

/** Точка входа замера (команда в контейнере). */
export const PSEUDO_MEASURE_ENTRY = 'eval/pseudonymizer-damage/measure.ts';

/** Файлы приложения, изменённые после образа .8 и нужные замеру (пути от корня проекта). */
export const PSEUDO_MEASURE_FILES: readonly string[] = [
  'src/agents/order-calc/deps.ts',
  'src/agents/order-calc/price-relevance.ts',
  'src/agents/order-calc/state.ts',
  'src/kit/adapters/litellm/price-relevance-model.ts',
  'src/agents/order-calc/web-enrichment.ts',
  'src/kit/adapters/litellm/shortlist-model-comparer.ts',
  'src/kit/adapters/postgres/supplier-repository.ts',
  'src/kit/domain/lead-time.ts',
  'src/kit/domain/market-price.ts',
  'src/kit/domain/price-file-date.ts',
  'src/kit/domain/models.ts',
  'src/kit/domain/request-supply-kind.ts',
  'src/kit/domain/request-forms.ts',
  'src/kit/domain/shortlist-compare.ts',
  'src/kit/domain/shortlist-web-details.ts',
  'src/kit/domain/shortlist.ts',
  'src/kit/domain/supplier-card-full.ts',
  'src/kit/domain/supplier-card.ts',
  'src/kit/domain/marketplace-sites.ts',
  'src/kit/domain/supplier-registry.ts',
  'src/kit/adapters/litellm/web-candidate-model.ts',
  'src/kit/domain/price-stock.ts',
  'src/kit/domain/product-search.ts',
  'src/price-unit-evidence.ts',
  'src/candidate-verdict.ts',
  'src/kit/domain/candidate-verdict-answer.ts',
  'src/kit/domain/web-candidate.ts',
  'src/agents/documents/employee-messages.ts',
  'src/agents/order-calc/active-request.ts',
  'src/agents/order-calc/digest-switch.ts',
  'src/agents/order-calc/interrupted-turn.ts',
  'src/agents/order-calc/order-status.ts',
  'src/agents/order-calc/request-clarifications.ts',
  'src/agents/order-calc/request-title.ts',
  'src/candidate-verdict-apply.ts',
  'src/chat-layout.ts',
  'src/intake-verify-patch.ts',
  'src/kit/domain/employee-text.ts',
  'src/reading-directive.ts',
  'src/request-criteria.ts',
  'src/request-intake-grounding.ts',
  'src/ru-places-data.ts',
  'src/ru-places.ts',
  'src/runtime.ts',
  'src/search-mode.ts',
  'src/task-switch-state.ts',
  'src/task-switch.ts',
  'src/turn-captions.ts',
  'src/candidate-verdict-recheck.ts',
  'src/web-search-turn.ts',
  'src/wide-web-search.ts',
  'src/min-order-price.ts',
  'src/kit/adapters/postgres/supplier-semantic.ts',
  'src/kit/domain/semantic-suppliers.ts',
];

/** Корень проекта в образе app. */
export const IMAGE_PROJECT_ROOT = '/app/project';
