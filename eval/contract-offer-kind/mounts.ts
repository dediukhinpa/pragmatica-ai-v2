/*
 * Замер подбора контрактных предложений по виду (patch-145, docs/RUNBOOK.md 5ш) идёт на
 * образе .9 (текущий бой) с новым кодом, смонтированным `:ro` поверх образа: каталоги замеров,
 * которых в образе нет, и ВСЕ файлы приложения, изменённые после образа, от которых зависит
 * замер, - иначе в контейнере окажется смесь нового и старого кода. Полноту списка сверяет тест
 * `mounts.test.ts` по графу импортов и `git diff` от коммита образа.
 */

/**
 * Коммит боевого образа: был b660158 (образ .8, дерево `src` и `eval` то же, что у 237d6e8); с
 * patch-147 - 25b3f51 (образ .9, текущий бой), список ниже - файлы графа замера, изменённые после
 * .9 (пустой шаблон, маршрут и анкета, сводка, реестр договоров patch-147).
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
  'src/adapters/digest-http-embedder.ts',
  'src/adapters/digest-page-picker-model.ts',
  'src/adapters/zip-parts.ts',
  'src/agents/documents/amend-counterparty-contract.ts',
  'src/agents/documents/contract-registry.ts',
  'src/agents/documents/declaration.ts',
  'src/agents/documents/deps.ts',
  'src/agents/documents/handoff-for-review.ts',
  'src/agents/documents/issue-date.ts',
  'src/agents/documents/prepare-supplier-document.ts',
  'src/agents/documents/prompt.ts',
  'src/agents/documents/registry-check.ts',
  'src/agents/documents/save-document.ts',
  'src/agents/documents/template-fields.ts',
  'src/agents/order-calc/active-request.ts',
  'src/agents/order-calc/deps.ts',
  'src/agents/order-calc/ask-manager-to-choose.ts',
  'src/agents/order-calc/build-shortlist.ts',
  'src/agents/order-calc/intake.ts',
  'src/agents/order-calc/interrupted-turn.ts',
  'src/agents/order-calc/prepare-supplier-request-text.ts',
  'src/agents/order-calc/prompt.ts',
  'src/agents/order-calc/save-intake-request.ts',
  'src/agents/order-calc/search-sources.ts',
  'src/agents/order-calc/shortlist-cards-file.ts',
  'src/agents/order-calc/shortlist-message.ts',
  'src/agents/order-calc/shortlist-xlsx.ts',
  'src/agents/order-calc/web-hits.ts',
  'src/agents/suppliers/address-columns.ts',
  'src/agents/suppliers/batch-apply.ts',
  'src/agents/suppliers/card-fields.ts',
  'src/agents/suppliers/draft-merge.ts',
  'src/agents/suppliers/export-suppliers.ts',
  'src/agents/suppliers/import-check.ts',
  'src/agents/suppliers/import-row-fields.ts',
  'src/agents/suppliers/import-row.ts',
  'src/agents/suppliers/import-suppliers-file.ts',
  'src/agents/suppliers/prompt.ts',
  'src/agents/suppliers/supplier-lookup.ts',
  'src/agents/suppliers/supplier-near-name.ts',
  'src/agents/suppliers/supplier-template.ts',
  'src/agents/suppliers/turnover-entities-notice.ts',
  'src/agents/suppliers/update-form-addresses.ts',
  'src/agents/suppliers/update-form-changes.ts',
  'src/agents/suppliers/update-form-guide.ts',
  'src/agents/suppliers/update-form-import.ts',
  'src/agents/suppliers/update-form-layout.ts',
  'src/agents/suppliers/update-form-new-rows.ts',
  'src/agents/suppliers/update-form-tool.ts',
  'src/assembly/agents.ts',
  'src/assembly/chat-draft-streaming.ts',
  'src/assembly/fill-report-guard.ts',
  'src/assembly/interrupted-turn-wrap.ts',
  'src/assembly/model-adapters.ts',
  'src/assembly/model-usage.ts',
  'src/assembly/repeat-call-guard.ts',
  'src/assembly/supplier-digest-scheme.ts',
  'src/assembly/supplier-template-loader.ts',
  'src/assembly/tool-summary-guard.ts',
  'src/assembly/direct-tool-call.ts',
  'src/assembly/direct-discovery-plan.ts',
  'src/assembly/direct-form-plan.ts',
  'src/assembly/direct-letter-plan.ts',
  'src/assembly/direct-cards-plan.ts',
  'src/assembly/direct-confirm-plan.ts',
  'src/assembly/direct-shortlist-plan.ts',
  'src/assembly/direct-dossier-plan.ts',
  'src/assembly/turn-runtime-wrap.ts',
  'src/blank-specification.ts',
  'src/chat-hooks.ts',
  'src/config.ts',
  'src/documents-forms-prompt.ts',
  'src/documents-template-sender.ts',
  'src/event-severity.ts',
  'src/fill-report.ts',
  'src/form-tools.ts',
  'src/kit/domain/article-link.ts',
  'src/kit/domain/contact-phone.ts',
  'src/kit/domain/location-carrier.ts',
  'src/kit/domain/marketplace-sites.ts',
  'src/kit/domain/product-related.ts',
  'src/kit/domain/shortlist-web-details.ts',
  'src/kit/domain/shortlist.ts',
  'src/kit/domain/supplier-card-full.ts',
  'src/kit/domain/supplier-card.ts',
  'src/kit/domain/supplier-near-name.ts',
  'src/kit/domain/supplier-registry.ts',
  'src/kit/domain/supplier-request-items.ts',
  'src/kit/domain/supplier-request-template.ts',
  'src/kit/domain/telegram-query.ts',
  'src/kit/domain/turnover-entities.ts',
  'src/page-quotes.ts',
  'src/reply-language.ts',
  'src/shortlist-paging-source.ts',
  'src/shortlist-paging.ts',
  'src/shortlist-web-details.ts',
  'src/site-page-text.ts',
  'src/specification-tools.ts',
  'src/supplier-contact-autosave.ts',
  'src/supplier-digest-embed.ts',
  'src/supplier-digest-v2.ts',
  'src/supplier-digest.ts',
  'src/supplier-discovery-intent.ts',
  'src/supplier-discovery.ts',
  'src/supplier-form-intent.ts',
  'src/supplier-industry-sites.ts',
  'src/supplier-letter-intent.ts',
  'src/supplier-contacts-show.ts',
  'src/intent-strictness.ts',
  'src/whole-file-reading.ts',
  'src/agents/order-calc/request-title.ts',
  'src/agents/site-export/prepare-clean-template.ts',
  'src/agents/site-export/template-source.ts',
  'src/agents/site-export/template-store.ts',
  'src/agents/suppliers/pair-notes.ts',
  'src/chat-form-file.ts',
  'src/documents-paged-reader.ts',
  'src/legacy-tool-texts.ts',
  'src/price-edit-direct.ts',
  'src/price-edit-prompt.ts',
  'src/tool-name-scrub.ts',
  'src/agents/site-export/open-chat-template.ts',
  'src/agents/site-export/xls-template.ts',
  'src/shortlist-reshow.ts',
  'src/supplier-dossier.ts',
  'src/supplier-dossier-intent.ts',
  'src/supplier-list-fill.ts',
  'src/template-blank-tags.ts',
  'src/template-blank.ts',
  'src/template-fill-report.ts',
  'src/unfilled-field-marker.ts',
];

/** Корень проекта в образе app. */
export const KIND_IMAGE_ROOT = '/app/project';
