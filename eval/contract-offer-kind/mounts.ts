/*
 * Замер подбора контрактных предложений по виду (patch-145, docs/RUNBOOK.md 5ш) идёт на
 * образе .8 (текущий бой) с новым кодом, смонтированным `:ro` поверх образа: каталоги замеров,
 * которых в образе нет, и ВСЕ файлы приложения, изменённые после образа, от которых зависит
 * замер, - иначе в контейнере окажется смесь нового и старого кода. Полноту списка сверяет тест
 * `mounts.test.ts` по графу импортов и `git diff` от коммита образа.
 */

/**
 * Коммит боевого образа. Был b660158 (образ .8); с patch-147 - 25b3f51 (образ .9, текущий бой):
 * список ниже - файлы графа замера, изменённые после .9 (пустой шаблон patch-147).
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

/** Файлы, изменённые после образа .9 и нужные замеру (пути от корня проекта). */
export const KIND_MEASURE_FILES: readonly string[] = [
  'src/adapters/zip-parts.ts',
  'src/assembly/agents.ts',
  'src/assembly/chat-draft-streaming.ts',
  'src/assembly/supplier-template-loader.ts',
  'src/assembly/turn-runtime-wrap.ts',
  'src/blank-specification.ts',
  'src/config.ts',
  'src/documents-forms-prompt.ts',
  'src/documents-template-sender.ts',
  'src/event-severity.ts',
  'src/reply-language.ts',
  'src/template-blank-tags.ts',
  'src/template-blank.ts',
  'src/unfilled-field-marker.ts',
];

/** Корень проекта в образе app. */
export const KIND_IMAGE_ROOT = '/app/project';
