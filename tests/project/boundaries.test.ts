import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const SRC_ROOT = join(REPO_ROOT, 'src');
const PROJECT_TESTS = join(REPO_ROOT, 'tests', 'project');
const MAX_LINE = 100;

/** Файлы корня src, написанные руками (остальное генерирует tools/sync-agents.sh). */
const OWNED_ROOT_FILES = [
  // Учёт расхода модели (10.12.2026): таблица цен алиаса шлюза, MODEL_PRICES_FILE.
  'model-prices.json',
  'access-actions.ts',
  // .83 (E1): оценка кандидата моделью - движок, проверка ответа и наложение на строки.
  'candidate-verdict-apply.ts',
  'candidate-verdict.ts',
  // .84 (F1): повтор полного подбора сильной моделью.
  'candidate-verdict-recheck.ts',
  // R18 (.82): итоги разбора файлов прайсов диска К, подпись раздела, заполнение из TSV.
  'file-origin-note.ts',
  'price-file-supplier-fill-cli.ts',
  'price-file-supplier-fill.ts',
  'price-file-supplier.ts',
  'background-cli.ts',
  'background-crm-sync.ts',
  'background-digest-recipients.ts',
  'background-digest-switch.ts',
  'background-mail-backfill.ts',
  'background-mail-survey.ts',
  'background-wiring.ts',
  'portfolio-folder-fill.ts',
  'portfolio-match.ts',
  'portfolio-select.ts',
  'catalog-photos-probe.ts',
  'chat-attachments-cli.ts',
  'lifecycle-disk-sync.ts',
  'documents-paged-reader.ts',
  // П.11: отдельная спецификация, формы из чата и список «заполнено / осталось».
  'chat-form-file.ts',
  'document-form-texts.ts',
  'document-forms-client.ts',
  'documents-forms-prompt.ts',
  'fill-report.ts',
  'form-scan.ts',
  'form-tools.ts',
  'specification-tools.ts',
  // patch-141: пустая спецификация («шаблон спецификации») отдельным файлом.
  'blank-specification.ts',
  'template-fill-report.ts',
  'value-sources.ts',
  'web-contact-blocks.ts',
  'web-contact-lines.ts',
  'web-hit-select.ts',
  'main-warehouses.ts',
  'web-budget.ts',
  'web-search-turn.ts',
  'wide-web-search.ts',
  'document-places.ts',
  'docx-pages-client.ts',
  'docx-pages-prompt.ts',
  'model-clients.ts',
  'crm-contractors.ts',
  'crm-merged-map.ts',
  // П.12 от 01.12: ночное обновление поставщиков из CRM и его отчёт.
  'crm-suppliers-findings.ts',
  'crm-suppliers-link-command.ts',
  'crm-suppliers-nightly.ts',
  'crm-suppliers-report.ts',
  'crm-suppliers-run.ts',
  // Задача 201: привязка к Битриксу по ИНН.
  // patch-137: файл слитых при чистке 26.11 и Word по несопоставленным компаниям.
  'crm-merged-map-read.ts',
  'crm-suppliers-unmatched.ts',
  'disk-file-send.ts',
  'disk-file-tool.ts',
  'ordinal-confirm-prompt.ts',
  'pdf-price-fallback-prompt.ts',
  'minpromtorg-client.ts',
  'minpromtorg-registry.ts',
  'minpromtorg-tools.ts',
  'docx-pages.ts',
  'egrul-client.ts',
  'price-column.ts',
  'price-disk-schedule.ts',
  // Пакет 232: итог каждого файла, взятого проходом по диску.
  'price-disk-run.ts', 'price-disk-settle.ts',
  // Пакет 225: расчёт столбца и шапка на месте, перевод старого xls.
  'price-sheet-question.ts',
  'price-sheet-task.ts',
  'price-sheet-tool.ts',
  // Пакет 230: справка боту прайсов о прошлом ходе.
  'price-turn-recap.ts',
  'price-reply-words.ts',
  'price-sheet-mode.ts',
  'price-sheet-guards.ts',
  'xls-convert-client.ts',
  'price-column-client.ts',
  'price-edit-db-write.ts',
  'price-edit-direct.ts',
  'employee-file-edits.ts',
  'employee-reason.ts',
  'turn-captions.ts',
  'price-edit-followup.ts',
  'price-edit-prompt.ts',
  'price-spots-client.ts',
  'image-warnings-prompt.ts',
  'price-spots-tool.ts',
  'price-spots.ts',
  'price-table-places.ts',
  'price-unit-evidence.ts',
  'min-order-price.ts',
  'price-write-right.ts',
  'documents-template-sender.ts',
  'outgoing-guard.ts',
  // П.8 от 07.12: таблицы до 500 МиБ - общие части проверки, потоковая проверка, вид таблицы.
  'outgoing-guard-common.ts',
  'outgoing-guard-stream.ts',
  'table-files.ts',
  'file-timeouts.ts',
  // Связка с п.5 платформы (08.12): вложения-таблицы файлом на диске.
  'attachment-files.ts',
  'reply-false-claims.ts',
  'reply-language.ts',
  'reply-path-italic.ts',
  'request-criteria.ts',
  'request-intake-grounding.ts',
  'legacy-tool-texts.ts',
  'legacy-tools.ts',
  'chat-hooks.ts',
  // patch-188: разметка сообщений чата - жирные названия, перечни, пустые строки.
  'chat-layout.ts',
  // patch-188: «Почему в списке» словами модели с проверкой по полям строки.
  'shortlist-reason-model.ts',
  'config.ts',
  'eval.ts',
  'event-severity.ts',
  'index.ts',
  'mail-sender-lookup.ts',
  'main.ts',
  'ports.ts',
  'price-edit-refusal.ts',
  'price-edit-spot-refusal.ts',
  'price-edit-turn.ts',
  'price-last-file.ts',
  'turn-file-buffer.ts',
  // Этап 9v: сканы прайсов (копия с новыми ценами, импорт, охрана итога для менеджера).
  'scan-price-copy.ts',
  'scan-price-edits.ts',
  'scan-price-flow.ts',
  'scan-price-guard.ts',
  'scan-price-lines.ts',
  'scan-price-parser.ts',
  'project.ts',
  'runtime.ts',
  'schedules.ts',
  'seal-confirmations.ts',
  'seal-request-intent.ts',
  'search-mode-intent.ts',
  'incoming-reading.ts',
  'incoming-reading-flow.ts',
  'incoming-reading-model.ts',
  'reading-directive.ts',
  'search-mode.ts',
  'secret-file-guard.ts',
  // Этап 8z: общие ключи идентичности поставщика.
  'signatory-nominative.ts',
  // patch-155: источник страницы «ещё» (интернет, канал, база).
  'shortlist-paging-source.ts',
  'shortlist-paging.ts',
  'reject-intent.ts',
  'reply-grounding.ts',
  'reply-internal-codes.ts',
  'site-files-first.ts',
  'site-open-task.ts',
  'shortlist-paging-state.ts',
  'supplier-discovery.ts',
  // fix/candidate-region: справочник мест России и город фирмы по адресу и телефону.
  'ru-places-data.ts',
  'ru-places.ts',
  'supplier-place.ts',
  // D10: закрытые для «Поиска поставщика» договоры, реестры и отчётность.
  'supplier-search-closed.ts',
  // fix/candidate-region-2: фраза товара карточки и обязательный город шорт-листа.
  'product-phrase.ts',
  // Различие двух правок одной карточки (D28): поле, было, стало.
  'card-edit-diff.ts',
  // Спорные карточки подбора проверяет модель (SUPPLIER_CARD_FIT_MODEL_ENABLED).
  'card-fit-check.ts',
  // .82, D22: подтверждение товара карточки по её сайту.
  'site-product-proof.ts',
  'card-site-proof.ts',
  'shortlist-place.ts',
  'supplier-site-contacts.ts',
  'contact-values-prompt.ts',
  'create-file-price-guard.ts',
  // patch-147: маршрут «пополнение базы или заявка» (признаки реплики хода).
  'supplier-discovery-intent.ts',
  'supplier-discovery-state.ts',
  // patch-154: просьба об анкете поставщиков в реплике хода (блок-требование выгрузки).
  'supplier-form-intent.ts',
  'supplier-letter-intent.ts',
  'supplier-contacts-show.ts',
  'shortlist-reshow.ts',
  // fix/urgent-215: смена задачи в диалоге (классификатор, доска задач, хранение).
  'task-switch.ts',
  'task-switch-state.ts',
  'task-switch-wiring.ts',
  'supplier-dossier.ts',
  'supplier-dossier-intent.ts',
  // Сведения по строке показанного шорт-листа: разбор реплики и инструмент.
  'shortlist-lookup-intent.ts',
  'shortlist-supplier-lookup.ts',
  // Доработки 01.12.2026, этап «Поиск»: адреса с сайта, сводка, отраслевые сайты и запись
  // контактов без ответа сотрудника (по умолчанию выключена).
  'page-sentences.ts',
  // П.9 и п.4 от 01.12: недостающие сведения шорт-листа с сайтов.
  'page-quotes.ts',
  'shortlist-web-details.ts',
  'registry-fill-cli.ts',
  'registry-fill.ts',
  'registry-http.ts',
  'registry-people.ts',
  'registry-robots.ts',
  'supplier-contact-autosave.ts',
  // patch-143, Z4: ночное дообогащение поставщиков (очередь, бюджет ночи, проход).
  'chat-failure-watch.ts',
  'chat-file-name.ts',
  'supplier-auto-enrich.ts',
  'supplier-bitrix-link.ts',
  'site-photo.ts',
  'supplier-disk-materials.ts',
  'thread-health.ts',
  'supplier-auto-enrich-store.ts',
  'supplier-digest.ts',
  // patch-140: схема v2 чтения сайта для сводки (за флагом SUPPLIER_DIGEST_SCHEME).
  'supplier-digest-v2.ts',
  // patch-158: срок и очередь эмбеддингов сводки v2.
  'supplier-digest-embed.ts',
  'supplier-site-map.ts',
  'site-page-text.ts',
  'supplier-industry-sites.ts',
  'supplier-site-locations.ts',
  'supplier-identity.ts',
  // П.2 от 07.12: разовое проставление вида поставщика по данным базы.
  'supplier-kinds-backfill.ts',
  // Разбор 18.12: презентации диска К в портфолио карточек (Диск Битрикс24).
  'portfolio-disk.ts',
  'portfolio-disk-sync.ts',
  'info-mail-reader.ts',
  'background-portfolio.ts',
  'supplier-kinds-backfill-cli.ts',
  // patch-143 Z6: вид карточек без вида при составлении шорт-листа.
  'shortlist-supplier-kinds.ts',
  // .84 F21: проверяющий вызов сильной модели после сохранения заявки.
  // F19: охрана вопроса «по прежней заявке или новая».
  'ask-guard.ts',
  'intake-verify-patch.ts',
  'intake-verify-run.ts',
  'intake-verify.ts',
  // patch-170: строгое повеление - запись и отправка кодом только по нему.
  'intent-strictness.ts',
  'knowledge-section.ts',
  // patch-172: файл из чата дочитывается целиком частями у всех агентов.
  'whole-file-reading.ts',
  // patch-167: дозаполнение списка поставщиков из интернета для досье и файла карточек.
  'supplier-list-fill.ts',
  // 176: общий вид выдачи списка поставщиков (база, интернет, канал, досье).
  'supplier-list-format.ts',
  // 177: срок с сайта поставщика - разбор текста и чтение разделов сайта.
  'lead-time-extract.ts',
  'order-terms-extract.ts',
  'lead-time-site.ts',
  // patch-171: запись найденного в карточки (аудит, откат) и команда отката в образе.
  'supplier-card-fill-write.ts',
  'supplier-card-fill-cli.ts',
  'supplier-site-owners.ts',
  // patch-172: имена инструментов не уходят собеседнику.
  'tool-name-scrub.ts',
  // patch-171: «вышли шорт-лист» после поиска по базе - память поиска и признак реплики.
  'shortlist-base.ts',
  // patch-147: пустые шаблоны для сотрудника - «[ЗАПОЛНИТЬ]» вместо сырых меток {{...}}.
  'template-blank.ts',
  'template-blank-tags.ts',
  // patch-147: общий маркер незаполненного поля (тот же файл в шаблонах и в реестре).
  'unfilled-field-marker.ts',
  // П.1 от 07.12: разовая разметка типов поставщиков по Bitrix24 и список «прочих» в Word.
  'supplier-types-bitrix.ts',
  'background-supplier-types.ts',
  // patch-148, раздел 7: разовый перенос прежних адреса и сведений для перевозчика в «Адреса».
  'supplier-address-transfer.ts',
  // patch-149: разовое заполнение «Оборот по годам» из открытого набора ФНС revexp.
  'revexp-zip.ts',
  'turnover-revexp.ts',
  'turnover-revexp-cli.ts',
  // Строка Telegram-канала и карточка того же поставщика.
  'channel-cards.ts',
  'site-product.ts',
  // Блок подписей под «Подписи Сторон» в договорах и NDA.
  'signature-block.ts',
];

/** Платформенные файлы, которых в проекте быть не должно: их держит пакет платформы. */
const PLATFORM_FILES = [
  'compose-production.ts',
  'production-config.ts',
  'chat-pump.ts',
  'job-worker.ts',
  'service.ts',
];

function filesIn(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) filesIn(path, found);
    else if (path.endsWith('.ts')) found.push(path);
  }
  return found;
}

describe('границы проекта и платформы', () => {
  test('корень src содержит только файлы манифеста и каталоги проекта', () => {
    const entries = readdirSync(SRC_ROOT).sort();
    const files = entries.filter((name) => statSync(join(SRC_ROOT, name)).isFile());
    expect(files).toEqual([...OWNED_ROOT_FILES].sort());
    const dirs = entries.filter((name) => statSync(join(SRC_ROOT, name)).isDirectory());
    expect(dirs).toEqual([
      'adapters', 'agents', 'assembly', 'chat-attachments', 'kit', 'price-sheet',
    ]);
  });

  test('копий платформенных файлов в src нет', () => {
    const names = filesIn(SRC_ROOT).map((path) => path.split('/').pop() ?? '');
    for (const platformFile of PLATFORM_FILES) expect(names).not.toContain(platformFile);
  });

  test('код проекта не лезет внутрь пакетов платформы мимо их публичных входов', () => {
    const offenders: string[] = [];
    const deepImport = /from\s+'@business-ai\/[a-z-]+\/(?!compose'|setup')[^']*'/;
    for (const path of [...filesIn(SRC_ROOT), ...filesIn(PROJECT_TESTS)]) {
      if (deepImport.test(readFileSync(path, 'utf8'))) offenders.push(relative(REPO_ROOT, path));
    }
    expect(offenders).toEqual([]);
  });

  test('написанные руками файлы не длиннее 100 знаков в строке', () => {
    const owned = [
      ...OWNED_ROOT_FILES.map((name) => join(SRC_ROOT, name)),
      ...filesIn(join(SRC_ROOT, 'adapters')),
      ...filesIn(join(SRC_ROOT, 'assembly')),
      ...filesIn(PROJECT_TESTS),
    ];
    const long: string[] = [];
    for (const path of owned) {
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, index) => {
          if (line.length > MAX_LINE) long.push(`${relative(REPO_ROOT, path)}:${index + 1}`);
        });
    }
    expect(long).toEqual([]);
  });

  test('в коде проекта нет упоминаний инструментов разработки', () => {
    const banned = /claude|anthropic/i;
    const offenders = [...filesIn(join(SRC_ROOT, 'assembly')), ...filesIn(PROJECT_TESTS)]
      .filter((path) => !path.endsWith('boundaries.test.ts'))
      .filter((path) => banned.test(readFileSync(path, 'utf8')))
      .map((path) => relative(REPO_ROOT, path));
    expect(offenders).toEqual([]);
  });
});
