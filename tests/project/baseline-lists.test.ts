import { describe, expect, test } from 'bun:test';
import { knownAccessActions } from '@business-ai/core';
import { PRAGMATIKA_MODELS, pragmatikaConfigSchema } from '../../src/config';
import { pragmatikaProject } from '../../src/project';

/**
 * Встроенные списки сняты с эталона прежней сборки (stage-0/baseline): имена, обязательность и
 * умолчания предметных переменных, действия доступа, переменные моделей. Значений окружения
 * заказчика здесь нет.
 */

/** Обязательная переменная без умолчания. */
const REQUIRED = Symbol('required');

/** Предметные переменные Прагматики: имя и умолчание прежней схемы окружения. */
const PROJECT_ENV_DEFAULTS: ReadonlyArray<readonly [string, unknown]> = [
  ['DOCUMENTS_ENABLED_KINDS', undefined],
  ['DOCUMENTS_CONTRACT_TIMEOUT_MS', 600000],
  ['PRICES_FILES_ROOT', REQUIRED],
  ['TEMPLATES_FILES_ROOT', REQUIRED],
  ['TEMPLATES_PREFIX', undefined],
  ['CONTRACT_REGISTRY_PATH', undefined],
  ['SITE_TEMPLATE_PATH', undefined],
  ['MANAGER_THREAD_ID', undefined],
  ['PRICE_RESPONSIBLE_THREAD_ID', undefined],
  ['PRICE_STAFF_DEPARTMENT', undefined],
  ['PRICE_STAFF_EXTRA_USER_IDS', undefined],
  ['PRICE_RECIPIENT_OPEN_THREAD', 'false'],
  ['PRICE_STALE_SCAN_PREFIXES', undefined],
  ['PRICE_STALE_EXCLUDE_PATTERN', undefined],
  ['PRICE_STALE_CONTENT_CHECK', 'false'],
  ['PRICE_RECIPIENT_EXCLUDE_IDS', undefined],
  ['OWN_COMPANY_NAMES', REQUIRED],
  ['OWN_COMPANY_REQUISITES', undefined],
  ['AGENT_HANDOFF_ORDER_CALC_TO_PRICES', 'false'],
  ['AGENT_CALL_ENABLED', 'false'],
  ['BITRIX24_DEAL_FIELD_MAP', undefined],
  ['BITRIX24_CONTRACTOR_ENTITY_TYPE_ID', 4],
  ['BITRIX24_CONTRACTOR_CATEGORY_ID', 8],
  ['ORDER_CALC_INTAKE_ENABLED', 'false'],
  ['ORDER_CALC_COMPLETENESS_ENABLED', 'false'],
  ['ORDER_REMINDER_REPLY_ENABLED', 'false'],
  ['DOCUMENTS_COUNTERPARTY_AMEND_ENABLED', 'false'],
  // П.11: спецификации и формы выключены; список «заполнено / осталось» - решение владельца.
  ['DOCUMENTS_SPECS_FORMS_ENABLED', 'false'],
  ['DOCUMENTS_FILL_REPORT_ENABLED', 'true'],
  // patch-147: режим списка - прежний отдельным сообщением; пакет Прагматики ставит reply.
  ['DOCUMENTS_FILL_REPORT_MODE', 'separate'],
  ['OWN_REQUISITES_DB_ENABLED', 'false'],
  ['PRICES_MAILBOX_OWNER_USER_ID', undefined],
  ['PRICE_FILE_DATE_MODEL_FALLBACK', 'false'],
  ['PRICE_MAIL_ASSESSOR_ENABLED', 'true'],
  ['SITE_TEXT_EDITOR_ENABLED', 'false'],
  ['PRICE_MAIL_SUPPLIER_ATTACHMENT_MAX_PER_RUN', 50],
  ['SUPPLIER_RATING_MODEL_ENABLED', 'true'],
  ['SHORTLIST_ATTACH_ENABLED', 'true'],
  ['SHORTLIST_XLSX_ENABLED', 'true'],
  ['WEB_SEARCH_MODEL_ENABLED', 'true'],
  ['YANDEX_SEARCH_GROUPS', 100],
  ['WEB_HIT_CLASSIFY_ENABLED', 'true'],
  ['SUPPLIER_SITE_MODEL_ENABLED', 'true'],
  ['PRICE_RELEVANCE_ENABLED', 'true'],
  // patch-142: пачка проверки цен - не больше 40 названий (136 одной пачкой зацикливали модель).
  ['PRICE_RELEVANCE_MAX_NAMES', 40],
  // patch-144: повтор по отсеянным строкам и температура проверки - выключены.
  ['PRICE_RELEVANCE_RECHECK_DROPPED', 'false'],
  ['PRICE_RELEVANCE_TEMPERATURE', undefined],
  // patch-144: прямой маршрут проверки строк (без псевдонимизатора) - выключен.
  ['PRICE_RELEVANCE_DIRECT_ROUTE', 'false'],
  // patch-145: подбор контрактных предложений по виду товара - выключен.
  ['CONTRACT_OFFER_KIND_MATCH', 'false'],
  // Проверка спорных карточек подбора моделью - выключена.
  ['SUPPLIER_CARD_FIT_MODEL_ENABLED', 'false'],
  ['SHORTLIST_REASON_MODEL_ENABLED', 'false'],
  // patch-145: свой тред псевдонимизатора на вызов - выключен.
  ['PSEUDONYMIZER_THREAD_PER_CALL', 'false'],
  // patch-145: прямой маршрут тредов - пусто (все треды через псевдонимизатор, как прежде).
  ['MODEL_DIRECT_ROUTE_THREADS', undefined],
  ['PRICE_SEARCH_MIN_COSINE', 0.83],
  ['WEB_ENRICH_MAX_CANDIDATES', 10],
  ['WEB_ENRICH_MAX_QUERIES', 10],
  ['WEB_ENRICH_CONCURRENCY', 3],
  ['WEB_ENRICH_SUPPLIERS_ENABLED', 'false'],
  ['TELEGRAM_CHANNEL_SOURCE_ENABLED', 'false'],
  ['TELEGRAM_READER_TOKEN', undefined],
  ['TELEGRAM_SEARCH_MAX_POSTS', 20],
  ['TELEGRAM_SEARCH_TIMEOUT_MS', 30000],
  ['TELEGRAM_READER_BASE_URL', undefined],
  ['TELEGRAM_CHANNELS', undefined],
  // patch-142: защита от цикла, а не бюджет (проверка в интернете по всем строкам).
  ['WEB_SEARCH_MAX_PER_TURN', 600],
  // 14.12: своё окно сотрудника у агентов проекта (потолок платформы - 1000).
  ['WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW', 2000],
  ['SUPPLIER_CARDS_ENABLED', 'false'],
  ['SUPPLIER_EXPORT_ENABLED', 'false'],
  ['SUPPLIER_FILES_ENABLED', 'false'],
  // .79: новая переменная кнопок файлов диска (в эталоне прежней сборки её не было).
  ['DISK_FILE_BUTTONS_ENABLED', 'false'],
  // Этап 8z: по решению владельца включены по умолчанию (false - выключатель).
  ['SHORTLIST_PAGING_ENABLED', 'true'],
  // .70: файлы без задания в боте сайта - вопрос без хода модели (false - выключатель).
  ['SITE_FILES_FIRST_ENABLED', 'true'],
  ['SUPPLIER_DISCOVERY_ENABLED', 'true'],
  // Доработки 01.12.2026, п.4 и 5: платные, по умолчанию выключены.
  ['SUPPLIER_DIGEST_ENABLED', 'false'],
  // patch-140: схема чтения сайтов для сводки; v2 включает владелец по цифрам замера.
  ['SUPPLIER_DIGEST_SCHEME', 'current'],
  // patch-147: сайт строки шорт-листа схемой v2 - выключено (включает владелец).
  ['SUPPLIER_DIGEST_SHORTLIST', 'false'],
  // patch-147: агентное чтение схемы v2 - выключено (включает владелец по цифрам замера).
  ['SUPPLIER_DIGEST_AGENTIC', 'false'],
  // Ответ 3: до согласования с юристом выключено.
  ['SUPPLIER_CONTACTS_AUTOSAVE_ENABLED', 'false'],
  // patch-143, Z4: ночное дообогащение пишет в карточки - включает владелец.
  ['SUPPLIER_AUTO_ENRICH_ENABLED', 'false'],
  ['WEB_INDUSTRY_SITES_ENABLED', 'false'],
  ['WEB_INDUSTRY_SITES', undefined],
  ['WEB_INDUSTRY_SEARCHES_PER_SUPPLIER', 2],
  ['WEB_INDUSTRY_SEARCHES_PER_CALL', 10],
  ['WEB_INDUSTRY_PAGES_PER_SUPPLIER', 2],
  // П.9 и п.4: читает сайты и может тратить платные поиски, по умолчанию выключено.
  ['SHORTLIST_WEB_DETAILS_ENABLED', 'false'],
  // Этап 9p: включены по умолчанию (false - выключатель).
  ['PRICE_EDIT_FIRST_ENABLED', 'true'],
  ['DOCX_PAGES_ENABLED', 'true'],
  // Этап 9q: правка цен в текстовых блоках слайдов; включено по умолчанию (false - выключатель).
  ['PRICE_EDIT_TEXT_BLOCKS_ENABLED', 'true'],
  ['PRICE_EDIT_DB_WRITE_ENABLED', 'true'],
  // Этап 9t: защита от пустого ответа сотруднику; включено по умолчанию.
  ['EMPTY_REPLY_GUARD_ENABLED', 'true'],
  // patch-154: страховка от итога инструмента без вызова; включено по умолчанию.
  ['TOOL_SUMMARY_GUARD_ENABLED', 'true'],
  // patch-157: прямой вызов поиска для базы кодом; включено по умолчанию.
  ['DIRECT_TOOL_CALL_ENABLED', 'true'],
  // patch-167: дозаполнение показанного списка из интернета; включено по умолчанию.
  ['SUPPLIER_LIST_FILL_ENABLED', 'true'],
  ['SUPPLIER_CARD_FILL_WRITE_ENABLED', 'true'],
  // patch-147: потоковый черновик ответа - как платформа (пакет Прагматики ставит false).
  ['CHAT_DRAFT_STREAMING', 'true'],
  // Этап 9u: один файл правки прайса за ход и разделение текста шагов; включено по умолчанию.
  ['PRICE_FILE_ONCE_PER_TURN_ENABLED', 'true'],
  ['STEP_TEXT_SEPARATE_ENABLED', 'true'],
  // patch-147: отделение текста шагов у всех агентов и на всех путях; включено по умолчанию.
  ['STEP_TEXT_ALL_AGENTS_ENABLED', 'true'],
  // patch-147: страховка итога от рассуждений модели на латинице; включено по умолчанию.
  ['REPLY_REASONING_GUARD_ENABLED', 'true'],
  ['PRICE_SHEET_MODE_ENABLED', 'true'],
  // Этап 9v: сканы читаются и обрабатываются; включено по умолчанию (false - выключатель).
  ['PRICES_SCAN_FLOW_ENABLED', 'true'],
  // Этап 9s: архив файлов чатов ботов; хранение включено по умолчанию (false - выключатель).
  ['CHAT_ATTACHMENTS_STORE_ENABLED', 'true'],
  ['CHAT_ATTACHMENTS_RETENTION_DAYS', 30],
  ['CHAT_ATTACHMENTS_MAX_BYTES', 3221225472],
  ['SUPPLIER_TEMPLATE_PATH', '/app/templates/supplier-template.xlsx'],
  ['PRICE_DISK_SYNC_ENABLED', 'false'],
  ['PRICE_DISK_INITIAL_IMPORT_ENABLED', 'false'],
  // П.5 и п.4 от 07.12: часы проверки диска по умолчанию (пусто), сверка имени файла моделью
  // включена по умолчанию (false - выключатель), предел вызовов за проход.
  ['PRICE_DISK_SYNC_AT', undefined],
  ['PRICE_DISK_SUPPLIER_MODEL_ENABLED', 'true'],
  ['PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS', 30],
  ['MINPROMTORG_REFRESH_ENABLED', 'false'],
  ['MINPROMTORG_REGISTRY_URL', undefined],
  ['MINPROMTORG_USER_AGENT', undefined],
  ['INFO_MAILBOX_ENRICH_ADDRESS', undefined],
  ['INFO_MAILBOX_ENRICH_MAX_CLASSIFY_PER_RUN', 500],
  ['INFO_MAILBOX_ENRICH_WINDOW_DAYS', 730],
  ['SUPPLIER_MAIL_PROPOSALS_ENABLED', 'false'],
  ['SUPPLIER_MAIL_PROPOSALS_AUTO_ENRICH_ENABLED', 'false'],
  // Разбор 18.12: письма info@ руководителю закупок и презентации диска К в портфолио.
  ['SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED', 'false'],
  ['PORTFOLIO_DISK_SYNC_ENABLED', 'false'],
  ['SUPPLIER_MAIL_PROPOSALS_INTERVAL_DAYS', 3],
  ['SUPPLIER_MAIL_PROPOSALS_CHECK_HOUR', 10],
  ['SUPPLIER_MAIL_PROPOSALS_WINDOW_DAYS', 7],
  ['SUPPLIER_MAIL_PROPOSALS_MAX_CLASSIFY_PER_RUN', 40],
  ['CRM_SUPPLIERS_COMPANY_TYPE', undefined],
  ['CRM_SUPPLIERS_LEGAL_FIELD', undefined],
  ['CRM_SUPPLIERS_CATEGORY_ID', undefined],
  ['CRM_SUPPLIERS_NIGHTLY_ENABLED', 'false'],
  ['CRM_SUPPLIERS_NIGHTLY_HOUR', 3],
  ['CRM_SUPPLIERS_REPORT_THREAD_ID', undefined],
  ['CRM_SUPPLIERS_MISSING_MAX_PERCENT', 10],
  ['ORDER_DIGEST_OPEN_MAX_DAYS', 14],
  ['BUSINESS_TIMEZONE', 'Europe/Moscow'],
];

/** Минимум, без которого предметная схема не разбирает окружение. */
const REQUIRED_ENV = {
  PRICES_FILES_ROOT: '/files/prices',
  TEMPLATES_FILES_ROOT: '/files/templates',
  OWN_COMPANY_NAMES: 'Тестовая компания',
};

/**
 * Действия доступа прежнего реестра (11): платформенные и проектные вместе. К ним этап 8y
 * добавляет `suppliers.manage_cards` (менеджеры закупок), см. `EXTRA_ACCESS_ACTIONS`.
 */
const BASELINE_ACCESS_ACTIONS = [
  'chat.button',
  'chat.file',
  'chat.message',
  'documents.update_own_requisites',
  'mail.send_draft',
  'orders.confirm_selection',
  'orders.route_mail',
  'prices.confirm_jump',
  'site.confirm_publish',
  'suppliers.confirm_card',
  'suppliers.export',
];

/** Допустимые отличия от эталона: менеджеры закупок (этап 8y) и запись цен в базу. */
const EXTRA_ACCESS_ACTIONS = ['suppliers.manage_cards', 'prices.write_base'];

describe('эталон прежней сборки', () => {
  test('реестр действий доступа: прежние 11, менеджеры закупок и запись цен', () => {
    const known = [...knownAccessActions(pragmatikaProject.accessActions)].sort();
    expect(known).toEqual([...BASELINE_ACCESS_ACTIONS, ...EXTRA_ACCESS_ACTIONS].sort());
  });

  test('ограничения действий: выгрузка и подтверждение карточек - руководителям', () => {
    const { headOnlyActions, ruleRequiredActions } = pragmatikaProject.accessRestrictions;
    expect([...(headOnlyActions ?? [])].sort()).toEqual([
      'suppliers.confirm_card',
      'suppliers.export',
    ]);
    expect(ruleRequiredActions).toEqual([
      'documents.update_own_requisites',
      'suppliers.manage_cards',
      'prices.write_base',
    ]);
  });

  test('переменные моделей агентов', () => {
    expect(PRAGMATIKA_MODELS).toEqual({
      prices: 'PRICES_MODEL',
      documents: 'DOCUMENTS_MODEL',
      'order-calc': 'ORDER_CALC_MODEL',
      'site-export': 'SITE_EXPORT_MODEL',
    });
  });

  test('схема знает ровно предметные переменные эталона', () => {
    const names = Object.keys(pragmatikaConfigSchema.shape).sort();
    expect(names).toEqual(PROJECT_ENV_DEFAULTS.map(([name]) => name).sort());
  });

  test('умолчания и обязательность совпадают с прежней схемой', () => {
    const parsed = pragmatikaConfigSchema.parse(REQUIRED_ENV) as Record<string, unknown>;
    for (const [name, expected] of PROJECT_ENV_DEFAULTS) {
      if (expected === REQUIRED) {
        expect(Object.hasOwn(REQUIRED_ENV, name)).toBe(true);
        const { [name as keyof typeof REQUIRED_ENV]: _omitted, ...rest } = REQUIRED_ENV;
        expect(pragmatikaConfigSchema.safeParse(rest).success).toBe(false);
      } else if (Object.hasOwn(REQUIRED_ENV, name)) {
        continue;
      } else {
        expect([name, parsed[name]]).toEqual([name, expected]);
      }
    }
  });
});
