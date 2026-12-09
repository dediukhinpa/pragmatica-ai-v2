/*
 * Замер подбора контрактных предложений по виду (patch-145, docs/RUNBOOK.md 5ш) идёт на
 * образе .8 (текущий бой) с новым кодом, смонтированным `:ro` поверх образа: каталоги замеров,
 * которых в образе нет, и ВСЕ файлы приложения, изменённые после образа, от которых зависит
 * замер, - иначе в контейнере окажется смесь нового и старого кода. Полноту списка сверяет тест
 * `mounts.test.ts` по графу импортов и `git diff` от коммита образа.
 */

/** Коммит, из которого собран боевой образ .8 (дерево `src` и `eval` то же, что у 237d6e8). */
export const KIND_IMAGE_COMMIT = 'b660158';

/** Каталог инструмента замера: монтируется целиком. */
export const KIND_MEASURE_DIR = 'eval/contract-offer-kind';

/**
 * Каталоги замеров, нужные инструменту (сборка app и учёт ответов - общие с замером patch-142 и
 * 144): в образ `eval` не копируется (Dockerfile берёт только `src`), поэтому монтируются целиком.
 */
export const KIND_EVAL_DIRS: readonly string[] = [KIND_MEASURE_DIR, 'eval/model-answers'];

/** Точка входа замера (команда в контейнере). */
export const KIND_MEASURE_ENTRY = 'eval/contract-offer-kind/measure.ts';

/** Файлы, изменённые после образа .8 и нужные замеру (пути от корня проекта). */
export const KIND_MEASURE_FILES: readonly string[] = [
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
export const KIND_IMAGE_ROOT = '/app/project';
