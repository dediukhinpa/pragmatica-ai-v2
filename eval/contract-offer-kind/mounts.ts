/*
 * Замер подбора контрактных предложений по виду (patch-145, docs/RUNBOOK.md 5ш) идёт на
 * образе .9 (текущий бой) с новым кодом, смонтированным `:ro` поверх образа: каталоги замеров,
 * которых в образе нет, и ВСЕ файлы приложения, изменённые после образа, от которых зависит
 * замер, - иначе в контейнере окажется смесь нового и старого кода. Полноту списка сверяет тест
 * `mounts.test.ts` по графу импортов и `git diff` от коммита образа.
 */

/**
 * Коммит боевого образа .9 (patch-147: тома - от него; раньше - b660158, образ .8). Список
 * ниже - файлы, изменённые после .9.
 */
export const KIND_IMAGE_COMMIT = '25b3f51';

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
export const KIND_IMAGE_ROOT = '/app/project';
