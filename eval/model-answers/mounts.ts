/*
 * Замер проверки строк прайсов (patch-144, docs/RUNBOOK.md 5ц) идёт на боевом образе (до
 * выкатки .8 - .7, теперь - .8) с новым кодом, смонтированным `:ro` поверх образа. Монтируются
 * каталог инструмента и ВСЕ файлы приложения, изменённые после образа, от которых зависит
 * замер: иначе в контейнере
 * окажется смесь нового и старого кода (новый модуль импортирует то, чего в старом нет). Полноту
 * списка сверяет тест `mounts.test.ts` по графу импортов и `git diff` от коммита образа.
 */

/**
 * Коммит боевого образа. До выкатки .8 - e5fff82 (образ .7); после неё (решение 9 patch-144:
 * «после выкатки .8 сменить») - b660158 (из него собран образ .8; дерево `src` и `eval` то же,
 * что у 237d6e8), а список ниже - файлы, изменённые после .8 (интеграция patch-145).
 */
export const RELEVANCE_IMAGE_COMMIT = 'b660158';

/** Каталог инструмента замера: монтируется целиком. */
export const RELEVANCE_MEASURE_DIR = 'eval/model-answers';

/** Точка входа замера (команда в контейнере). */
export const RELEVANCE_MEASURE_ENTRY = 'eval/model-answers/measure.ts';

/** Файлы приложения, изменённые после образа и нужные замеру (пути от корня проекта). */
export const RELEVANCE_MEASURE_FILES: readonly string[] = [
  'src/agents/order-calc/build-shortlist.ts',
  'src/agents/order-calc/contract-offer-kind.ts',
  'src/agents/order-calc/deps.ts',
  'src/agents/order-calc/price-relevance.ts',
  'src/agents/order-calc/reply-matching.ts',
  'src/agents/order-calc/search-sources.ts',
  'src/agents/order-calc/shortlist-cards-file.ts',
  'src/agents/order-calc/shortlist-message.ts',
  'src/agents/order-calc/shortlist-profiles.ts',
  'src/agents/suppliers/supplier-template.ts',
  'src/agents/suppliers/update-form-guide.ts',
  'src/assembly/agents.ts',
  'src/assembly/answer-limits.ts',
  'src/assembly/direct-route-threads.ts',
  'src/assembly/model-adapters.ts',
  'src/config.ts',
  'src/event-severity.ts',
  'src/kit/adapters/litellm/call-thread.ts',
  'src/kit/adapters/litellm/contract-offer-kind-model.ts',
  'src/kit/adapters/litellm/price-file-date-model-fallback.ts',
  'src/kit/adapters/litellm/price-file-supplier-model-judge.ts',
  'src/kit/adapters/litellm/price-mail-model-assessor.ts',
  'src/kit/adapters/litellm/price-relevance-model.ts',
  'src/kit/adapters/litellm/supplier-mail-model-classifier.ts',
  'src/kit/adapters/litellm/supplier-model-rater.ts',
  'src/kit/adapters/litellm/supplier-reply-model-matcher.ts',
  'src/kit/domain/article-link.ts',
  'src/kit/domain/market-price.ts',
  'src/kit/domain/shortlist-profile.ts',
  'src/kit/ports/contract-offer-kind.ts',
  'src/shortlist-paging.ts',
  'src/shortlist-web-details.ts',
  'src/supplier-discovery.ts',
];

/** Корень проекта в образе app. */
export const IMAGE_PROJECT_ROOT = '/app/project';
