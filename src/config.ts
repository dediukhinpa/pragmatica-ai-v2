import { z } from 'zod';
import { DIRECTORY_DEPARTMENT_PREFIX, parseBindingThread } from '@business-ai/core';
import { emptyAsUnset, flag, positiveInt, splitList } from '@business-ai/core/compose';
import { dealFieldMapSchema } from './adapters/deal-field-map';
import {
  CHAT_ATTACHMENTS_DEFAULT_MAX_BYTES,
  CHAT_ATTACHMENTS_DEFAULT_RETENTION_DAYS,
  CHAT_ATTACHMENTS_MAX_RETENTION_DAYS,
  CHAT_ATTACHMENTS_MIN_RETENTION_DAYS,
} from './chat-attachments';
import { CRM_SUPPLIERS_NIGHTLY_HOUR } from './crm-suppliers-nightly';
import { DEFAULT_PRICE_MIN_COSINE } from './kit/adapters/postgres/price-repository';
import {
  PRICE_STALE_PREFIX_SEPARATOR,
  validatePriceStalePattern,
} from './kit/domain/price-stale-scope';
import { DEFAULT_BUSINESS_TIMEZONE, ORDER_DIGEST_OPEN_MAX_DAYS } from './kit/domain/monitoring';
import { DOCUMENT_KINDS } from './kit/domain/models';
import { parseContractRegistryPath } from './agents/documents/contract-registry';
import { DEFAULT_CONTRACT_TIMEOUT_MS } from './kit/adapters/http/http-contract-amender';
import {
  WEB_ENRICH_CONCURRENCY,
  WEB_ENRICH_MAX_CANDIDATES,
  WEB_ENRICH_MAX_QUERIES,
  WEB_SEARCH_PER_TURN_WITH_ENRICH,
} from './agents/order-calc/web-enrichment';
import { PRICE_RELEVANCE_MAX_NAMES } from './agents/order-calc/price-relevance';
import { WEB_SEARCH_GROUPS_DEFAULT, WEB_SEARCH_GROUPS_MAX } from './wide-web-search';
import { DIRECT_ROUTE_THREADS, isDirectRouteThread } from './assembly/direct-route-threads';
import {
  TELEGRAM_SEARCH_MAX_POSTS_DEFAULT,
  TELEGRAM_SEARCH_MAX_POSTS_LIMIT,
} from './agents/order-calc/telegram-source';
import { SUPPLIER_CRM_MISSING_MAX_PERCENT } from './agents/suppliers/crm-sync';
import {
  INDUSTRY_PAGES_PER_SUPPLIER,
  INDUSTRY_PAGES_PER_SUPPLIER_LIMIT,
  INDUSTRY_SEARCHES_PER_CALL,
  INDUSTRY_SEARCHES_PER_CALL_LIMIT,
  INDUSTRY_SEARCHES_PER_SUPPLIER,
  INDUSTRY_SEARCHES_PER_SUPPLIER_LIMIT,
} from './supplier-industry-sites';
import {
  SUPPLIER_MAIL_BACKFILL_WINDOW_DAYS,
  SUPPLIER_MAIL_MAX_CLASSIFY_PER_RUN,
} from './agents/suppliers/mail-enrich';
import {
  SUPPLIER_MAIL_PROPOSALS_CHECK_HOUR,
  SUPPLIER_MAIL_PROPOSALS_INTERVAL_DAYS,
  SUPPLIER_MAIL_PROPOSALS_MAX_CLASSIFY_PER_RUN,
  SUPPLIER_MAIL_PROPOSALS_WINDOW_DAYS,
} from './agents/suppliers/mail-proposals';
import {
  DEFAULT_TELEGRAM_SEARCH_TIMEOUT_MS,
} from './kit/adapters/http/http-telegram-channel-source';
import { DEFAULT_SUPPLIER_ATTACHMENT_MAX_PER_RUN } from './agents/prices/price-mail-triggers';
import { PRICE_DISK_SUPPLIER_MODEL_DEFAULT_MAX_CALLS } from './agents/prices/price-disk-sync';
import { parsePriceDiskSyncAt } from './price-disk-schedule';

/**
 * Алиасы моделей агентов проекта: id агента -> переменная окружения (алиасы LiteLLM).
 * Значения по умолчанию намеренно нет: модель задаёт владелец.
 */
export const PRAGMATIKA_MODELS = {
  prices: 'PRICES_MODEL',
  documents: 'DOCUMENTS_MODEL',
  'order-calc': 'ORDER_CALC_MODEL',
  'site-export': 'SITE_EXPORT_MODEL',
} as const;

/** Разделитель списка отделов и id сотрудников. */
const ID_LIST_SEPARATOR = ',';
/** Разделитель названий и реквизитов наших юрлиц: в названиях бывают запятые. */
const OWN_COMPANY_SEPARATOR = ';';
/** Последний допустимый час суток для часа плановых проходов. */
const MAX_HOUR_OF_DAY = 23;
/** Наибольший процент. */
const MAX_PERCENT = 100;
/** Поисков на сотрудника за окно по умолчанию (`WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW`). */
const SEARCHES_PER_USER_WINDOW = 2000;
/** entityTypeId компаний Bitrix24 по умолчанию (стандартный тип «компания»). */
const DEFAULT_CONTRACTOR_ENTITY_TYPE_ID = 4;
/** categoryId категории «контрагенты» Bitrix24 по умолчанию (у заказчика). */
const DEFAULT_CONTRACTOR_CATEGORY_ID = 8;
/** Отдел в настройке: `department:<id>` либо числовой id отдела портала. */
const STAFF_DEPARTMENT_PATTERN = /^(?:department:)?\d{1,15}$/;
/** Числовой id сотрудника портала. */
const USER_ID_PATTERN = /^\d{1,15}$/;
/** Путь к файлу-шаблону поставщиков в образе по умолчанию. */
export const DEFAULT_SUPPLIER_TEMPLATE_PATH = '/app/templates/supplier-template.xlsx';

/** Булев флаг, включённый по умолчанию (`false` выключает). */
const flagOn = () => emptyAsUnset(z.enum(['true', 'false']).default('true'));

/** Проверка IANA-пояса; значение в текст ошибки не попадает. */
export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.length === 0) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Путь к шаблону сайта: относительный, из непустых сегментов без «.» и «..», расширение .xlsx.
 * Ранний отказ при запуске с понятным сообщением вместо отказа при первой просьбе сотрудника.
 */
export function isSiteTemplatePath(value: string): boolean {
  if (value.startsWith('/') || value.includes('\\') || !/\.xlsx$/i.test(value)) return false;
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/**
 * Личный тред сотрудника с ботом (`<бот>/<id сотрудника>`). Отчёт по CRM называет компании и
 * реквизиты, поэтому групповой чат и просто id сюда не подходят: это ранний отказ при запуске.
 */
export function isPersonalThread(value: string): boolean {
  const binding = parseBindingThread(value);
  return binding !== null && USER_ID_PATTERN.test(binding.userId);
}

/**
 * Карта полей сделки: JSON в строке, дальше строгая схема карты. Ошибка называет переменную,
 * значение в сообщение об ошибке не попадает.
 */
const dealFieldMapEnvSchema = z
  .string()
  .transform((raw, ctx): unknown => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'некорректный JSON' });
      return z.NEVER;
    }
  })
  .pipe(dealFieldMapSchema);

/** Предметные переменные окружения Прагматики (платформенные описаны в пакете платформы). */
export const pragmatikaConfigSchema = z.object({
  /** Виды документов, которые готовит агент «Подготовка документов»; не задано - все. */
  DOCUMENTS_ENABLED_KINDS: emptyAsUnset(
    splitList(',').pipe(z.array(z.enum(DOCUMENT_KINDS)).min(1)).optional(),
  ),
  /** Договорные ручки documents (classify, party-block, amend): срок включает ожидание места. */
  DOCUMENTS_CONTRACT_TIMEOUT_MS: positiveInt(DEFAULT_CONTRACT_TIMEOUT_MS),
  /** Корень прайсов (диск К): прайсы и реестр договоров, только чтение. */
  PRICES_FILES_ROOT: z.string().min(1),
  /** Корень шаблонов документов и шаблона сайта, только чтение. */
  TEMPLATES_FILES_ROOT: z.string().min(1),
  TEMPLATES_PREFIX: z.string().optional(),
  /** Папка реестров договоров: `files:<путь>` или `templates:<путь>`; пусто - только поиск. */
  CONTRACT_REGISTRY_PATH: emptyAsUnset(
    z
      .string()
      .refine(
        (value) => parseContractRegistryPath(value) !== undefined,
        'CONTRACT_REGISTRY_PATH: files:<путь> или templates:<путь>, без «..» и абсолютных путей',
      )
      .optional(),
  ),
  /** Чистый шаблон заказчика для «Актуализации сайта»: .xlsx от корня шаблонов. */
  SITE_TEMPLATE_PATH: emptyAsUnset(
    z
      .string()
      .min(1)
      .refine(isSiteTemplatePath, 'SITE_TEMPLATE_PATH: относительный путь к .xlsx под корнем')
      .optional(),
  ),
  /**
   * Прежнее имя треда оператора. Платформа читает `OWNER_THREAD_ID`; здесь необязательный
   * синоним: задан - им пользуются агенты Прагматики, иначе тредом владельца платформы.
   */
  MANAGER_THREAD_ID: emptyAsUnset(z.string().min(1).optional()),
  /** Тред ответственного за прайсы и сайт; не задан - владелец работы, иначе менеджер. */
  PRICE_RESPONSIBLE_THREAD_ID: emptyAsUnset(
    z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z.string().min(1).optional(),
    ),
  ),
  /** Отделы для адресной недельной сводки по устаревшим прайсам (через запятую). */
  PRICE_STAFF_DEPARTMENT: emptyAsUnset(
    splitList(ID_LIST_SEPARATOR)
      .pipe(
        z.array(
          z
            .string()
            .regex(STAFF_DEPARTMENT_PATTERN, 'ожидается department:<id> или числовой id отдела')
            .transform((value) =>
              value.startsWith(DIRECTORY_DEPARTMENT_PREFIX)
                ? value
                : `${DIRECTORY_DEPARTMENT_PREFIX}${value}`,
            ),
        ),
      )
      // Один отдел в двух записях (`22` и `department:22`) - одна группа.
      .transform((groups) => [...new Set(groups)])
      .optional(),
  ),
  /** Отдельные сотрудники сверх отделов для сопоставления по фамилии в пути. */
  PRICE_STAFF_EXTRA_USER_IDS: emptyAsUnset(
    splitList(ID_LIST_SEPARATOR)
      .pipe(z.array(z.string().regex(USER_ID_PATTERN, 'ожидается числовой id сотрудника')))
      .transform((ids) => [...new Set(ids)])
      .optional(),
  ),
  /** Бот пишет первым сотруднику, не открывавшему диалог (тред по id портала). */
  PRICE_RECIPIENT_OPEN_THREAD: flag(),
  /** Область еженедельной проверки устаревших прайсов: префиксы путей (пусто - весь корень). */
  PRICE_STALE_SCAN_PREFIXES: emptyAsUnset(splitList(PRICE_STALE_PREFIX_SEPARATOR).optional()),
  /** Регулярное выражение по сегментам пути: подходящие файлы из проверки исключаются. */
  PRICE_STALE_EXCLUDE_PATTERN: emptyAsUnset(
    z
      .string()
      .refine((value) => validatePriceStalePattern(value) === null, {
        message: 'некорректное регулярное выражение',
      })
      .optional(),
  ),
  /** Прайс = слово «прайс»/«price» в имени ИЛИ таблица цен в начале разобранного текста. */
  PRICE_STALE_CONTENT_CHECK: flag(),
  /** Сотрудники, которые не бывают получателями недельной сводки (системные учётки). */
  PRICE_RECIPIENT_EXCLUDE_IDS: emptyAsUnset(
    splitList(ID_LIST_SEPARATOR)
      .pipe(z.array(z.string().regex(USER_ID_PATTERN, 'ожидается числовой id сотрудника')))
      .optional(),
  ),
  /** Названия наших юрлиц через «;» (названия содержат запятые). */
  OWN_COMPANY_NAMES: splitList(OWN_COMPANY_SEPARATOR).pipe(z.array(z.string()).min(1)),
  /** Реквизиты наших юрлиц через «;»: значения, которые нельзя писать в карточку поставщика. */
  OWN_COMPANY_REQUISITES: emptyAsUnset(splitList(OWN_COMPANY_SEPARATOR).optional()),
  /** Передача задач «Поиск поставщика» -> «Актуализация прайса» через очередь. */
  AGENT_HANDOFF_ORDER_CALC_TO_PRICES: flag(),
  /** Синхронный вызов агента как инструмента (долговечные шаги, права, аудит). */
  AGENT_CALL_ENABLED: flag(),
  /**
   * Карта полей сделки (JSON по `dealFieldMapSchema`): откуда позиции заявки по сделке. Читает
   * проектный разбор заявки (`DealPurchaseRequestReader`), платформа карту не знает.
   */
  BITRIX24_DEAL_FIELD_MAP: emptyAsUnset(dealFieldMapEnvSchema.optional()),
  /** entityTypeId компаний Bitrix24 для чтения контрагентов (обычно 4; сверить на портале). */
  BITRIX24_CONTRACTOR_ENTITY_TYPE_ID: positiveInt(DEFAULT_CONTRACTOR_ENTITY_TYPE_ID),
  /** categoryId категории «контрагенты» Bitrix24 (у заказчика 8; сверить на портале). */
  BITRIX24_CONTRACTOR_CATEGORY_ID: positiveInt(DEFAULT_CONTRACTOR_CATEGORY_ID),
  /** Инструменты приёма заявки (из текста, ссылки на задачу или сделку). */
  ORDER_CALC_INTAKE_ENABLED: flag(),
  /** Проверка полноты запроса до поиска поставщиков. */
  ORDER_CALC_COMPLETENESS_ENABLED: flag(),
  /** Ответ на утреннее напоминание «План на день» (нужна утренняя сводка). */
  ORDER_REMINDER_REPLY_ENABLED: flag(),
  /** Режим «дополнить присланный договор исполнителя». */
  DOCUMENTS_COUNTERPARTY_AMEND_ENABLED: flag(),
  /** Отдельная спецификация (нужен вид contract) и заполнение присланных форм (п.11). */
  DOCUMENTS_SPECS_FORMS_ENABLED: flag(),
  /** Список «заполнено / осталось» после каждого документа: решение владельца, включён. */
  DOCUMENTS_FILL_REPORT_ENABLED: flagOn(),
  /**
   * Как список доходит до сотрудника (patch-147): `separate` - отдельным сообщением кода
   * (прежнее поведение, по умолчанию), `reply` - модель перечисляет его в своём ответе, код
   * сверяет ответ и дописывает упущенное к тому же ответу. Значения - `FILL_REPORT_MODES`
   * (src/fill-report.ts); здесь списком, чтобы конфиг не тянул модуль отправки в графы замеров.
   */
  DOCUMENTS_FILL_REPORT_MODE: emptyAsUnset(z.enum(['separate', 'reply']).default('separate')),
  /** Наши реквизиты из БД (таблица own_legal_entities). */
  OWN_REQUISITES_DB_ENABLED: flag(),
  /** Чей ящик читает плановый разбор прайс-почты (запуск не от сотрудника). */
  PRICES_MAILBOX_OWNER_USER_ID: emptyAsUnset(z.string().min(1).optional()),
  /** Запасной разбор даты из названия прайса моделью. */
  PRICE_FILE_DATE_MODEL_FALLBACK: flag(),
  /** Оценка моделью поверх кодового фильтра прайс-писем; действует только при почте. */
  PRICE_MAIL_ASSESSOR_ENABLED: flagOn(),
  /** Правка описаний выгрузочной таблицы сайта моделью. */
  SITE_TEXT_EDITOR_ENABLED: flag(),
  /** Предел писем поставщиков с таблицей без триггеров на оценку за прогон просмотра. */
  PRICE_MAIL_SUPPLIER_ATTACHMENT_MAX_PER_RUN: positiveInt(
    DEFAULT_SUPPLIER_ATTACHMENT_MAX_PER_RUN,
  ),
  /** Рейтинг поставщика в шорт-листе вместе с моделью. */
  SUPPLIER_RATING_MODEL_ENABLED: flagOn(),
  /** Шорт-лист менеджеру карточками-вложениями. */
  SHORTLIST_ATTACH_ENABLED: flagOn(),
  /** Файл Excel «Шорт-лист_<заявка>.xlsx» вслед за шорт-листом. */
  SHORTLIST_XLSX_ENABLED: flagOn(),
  /** Веб-поиск поставщиков с моделью. */
  WEB_SEARCH_MODEL_ENABLED: flagOn(),
  /** Классификация хитов веб-выдачи одним вызовом модели. */
  WEB_HIT_CLASSIFY_ENABLED: flagOn(),
  /**
   * Сколько результатов просим у Яндекса по плановому веб-запросу (F25; предел API - 100).
   * Не больше 10 - прежнее поведение без широкой выдачи. Откат без пакета: YANDEX_SEARCH_GROUPS=10.
   */
  YANDEX_SEARCH_GROUPS: emptyAsUnset(
    z.coerce.number().int().min(1).max(WEB_SEARCH_GROUPS_MAX).default(WEB_SEARCH_GROUPS_DEFAULT),
  ),
  /** Выбор сайта поставщика и страниц моделью. */
  SUPPLIER_SITE_MODEL_ENABLED: flagOn(),
  /** Проверка строк прайсов моделью. */
  PRICE_RELEVANCE_ENABLED: flagOn(),
  /** Сколько разных названий строк прайсов уходит на проверку по одной позиции. */
  PRICE_RELEVANCE_MAX_NAMES: emptyAsUnset(positiveInt(PRICE_RELEVANCE_MAX_NAMES)),
  /**
   * Повторная проверка отсеянных строк прайсов (patch-144): строки `wrong` уходят модели ещё раз
   * коротким вопросом, строка остаётся, если повтор не подтвердил отсев. По умолчанию выключена.
   */
  PRICE_RELEVANCE_RECHECK_DROPPED: emptyAsUnset(z.enum(['true', 'false']).default('false')),
  /**
   * Температура запросов проверки строк прайсов (patch-144, 0..1). Не задана - поле в тело
   * запроса не добавляется, тело прежнее байт в байт; остальные вызовы модели её не получают.
   */
  PRICE_RELEVANCE_TEMPERATURE: emptyAsUnset(z.coerce.number().min(0).max(1).optional()),
  /**
   * Прямой маршрут проверки строк прайсов (patch-144): тред `price-relevance` идёт маршрутом
   * страниц сайтов (`WEB_PAGE_MODEL_ROUTE`) без псевдонимизатора, вход очищается от ПДн, как
   * страницы (`WEB_PAGE_PII_STRIP`). Псевдонимизатор заменял в названиях вид товара токенами.
   * По умолчанию выключен: путь прежний.
   */
  PRICE_RELEVANCE_DIRECT_ROUTE: emptyAsUnset(z.enum(['true', 'false']).default('false')),
  /**
   * Подбор контрактных предложений карточек по виду товара (patch-145): предложение, не
   * подошедшее по прежнему правилу слов, решает модель («кружки керамические» для «кружка с
   * логотипом»). Только прямой маршрут страниц сайтов (`WEB_PAGE_MODEL_ROUTE`) с очисткой от ПДн
   * `enforce`; без маршрута - прежнее правило слов и предупреждение. По умолчанию выключен:
   * подбор прежний байт в байт.
   */
  CONTRACT_OFFER_KIND_MATCH: emptyAsUnset(z.enum(['true', 'false']).default('false')),
  /**
   * Спорные карточки подбора из базы (у записи есть назначение или материал, а в позиции их нет)
   * проверяет модель агента «Поиск поставщика» одним вызовом на подбор. Выключено - такие
   * карточки остаются, как прежде.
   */
  SUPPLIER_CARD_FIT_MODEL_ENABLED: emptyAsUnset(z.enum(['true', 'false']).default('false')),
  /**
   * «Почему в списке» пишет модель (patch-188): один вызов на страницу списка, каждая фраза
   * проверяется по полям строки; выключено или не прошло проверку - строка, собранная кодом.
   */
  SHORTLIST_REASON_MODEL_ENABLED: emptyAsUnset(z.enum(['true', 'false']).default('false')),
  /**
   * Свой тред псевдонимизатора на каждый вызов модели (patch-145) у тредов `supplier-rating`,
   * `price-file-suppliers`, `price-file-dates`, `supplier-mail-classification`,
   * `price-mail-assessment`, `supplier-reply-match`: id `<прежний id>:<uuid>`, запрос, его
   * восстановление и повтор того же вызова - одним id. Товарное слово, ложно принятое за ФИО,
   * не копится в таблице замен постоянного треда. По умолчанию выключен: id прежние байт в байт.
   */
  PSEUDONYMIZER_THREAD_PER_CALL: emptyAsUnset(z.enum(['true', 'false']).default('false')),
  /**
   * Треды на прямом маршруте (patch-145), через запятую: `shortlist-compare`, `web-query-plan`,
   * `web-hit-classify`, `site-text-edit`. Тред из списка идёт маршрутом страниц сайтов
   * (`WEB_PAGE_MODEL_ROUTE`) без псевдонимизатора, с очисткой от ПДн `enforce` и температурой 0.
   * Не задано - все треды как прежде; неизвестное имя - отказ при старте.
   */
  MODEL_DIRECT_ROUTE_THREADS: emptyAsUnset(
    splitList(',')
      .refine((names) => names.every(isDirectRouteThread), {
        message: `MODEL_DIRECT_ROUTE_THREADS: допустимы только ${DIRECT_ROUTE_THREADS.join(', ')}`,
      })
      .optional(),
  ),
  /** Порог косинусной близости векторной ветки поиска по прайсам (0..1). */
  PRICE_SEARCH_MIN_COSINE: emptyAsUnset(
    z.coerce.number().min(0).max(1).default(DEFAULT_PRICE_MIN_COSINE),
  ),
  /** Бюджет обогащения веб-кандидатов. */
  WEB_ENRICH_MAX_CANDIDATES: emptyAsUnset(positiveInt(WEB_ENRICH_MAX_CANDIDATES)),
  WEB_ENRICH_MAX_QUERIES: emptyAsUnset(positiveInt(WEB_ENRICH_MAX_QUERIES)),
  WEB_ENRICH_CONCURRENCY: emptyAsUnset(positiveInt(WEB_ENRICH_CONCURRENCY)),
  /** Обогащение карточек поставщиков базы через интернет. */
  WEB_ENRICH_SUPPLIERS_ENABLED: emptyAsUnset(z.enum(['true', 'false']).default('false')),
  /** Закрытый Telegram-канал как источник поиска поставщиков. */
  TELEGRAM_CHANNEL_SOURCE_ENABLED: emptyAsUnset(flag()),
  /** Bearer-токен службы чтения канала; обязателен при включённом источнике. */
  TELEGRAM_READER_TOKEN: emptyAsUnset(z.string().min(1).optional()),
  /** Сколько постов канала брать в разбор за одну сборку шорт-листа. */
  TELEGRAM_SEARCH_MAX_POSTS: emptyAsUnset(
    positiveInt(TELEGRAM_SEARCH_MAX_POSTS_DEFAULT).pipe(
      z.number().max(TELEGRAM_SEARCH_MAX_POSTS_LIMIT),
    ),
  ),
  /** Предел ожидания ответа сервиса чтения канала, мс. */
  TELEGRAM_SEARCH_TIMEOUT_MS: emptyAsUnset(positiveInt(DEFAULT_TELEGRAM_SEARCH_TIMEOUT_MS)),
  /** Адрес сервиса чтения канала; не задан - шлюз моделей. */
  TELEGRAM_READER_BASE_URL: emptyAsUnset(z.string().url().optional()),
  /** Каналы, которыми ограничен поиск (через запятую); не заданы - всеми. */
  TELEGRAM_CHANNELS: emptyAsUnset(splitList(',').optional()),
  /** Поисков за один ход агента (общий лимитер; защита от цикла, не бюджет). */
  WEB_SEARCH_MAX_PER_TURN: emptyAsUnset(positiveInt(WEB_SEARCH_PER_TURN_WITH_ENRICH)),
  /**
   * Поисков на сотрудника за окно `WEB_SEARCH_USER_WINDOW_MINUTES` у агентов проекта (решение
   * владельца 14.12: x10 от боевых 200). Переменная платформы выше 1000 не принимается, поэтому
   * своя; `WEB_SEARCH_USER_MAX_PER_WINDOW` на лимитер агентов проекта больше не влияет.
   */
  WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW: emptyAsUnset(positiveInt(SEARCHES_PER_USER_WINDOW)),
  /** Карточки поставщиков: инструменты, кнопки, загрузка файлом, личные заметки. */
  SUPPLIER_CARDS_ENABLED: flag(),
  /** Выгрузка базы поставщиков файлом xlsx (требует SUPPLIER_CARDS_ENABLED). */
  SUPPLIER_EXPORT_ENABLED: flag(),
  /** Поиск файлов поставщика на диске по имени и пути (задача 206), только чтение. */
  SUPPLIER_FILES_ENABLED: flag(),
  /**
   * Кнопки с именами файлов под ответом поиска (.79). Платформа 1.3.4 показывает только «Новый
   * диалог»: кнопки `dfile:` пропускает патч `patches/` (в образе - `deploy/docker/apply-adapters-
   * patch.ts`). Выключено по умолчанию; включать пакетом после выкатки образа с патчем. Без флага
   * файл отправляется по просьбе «пришли этот файл» (`sendDiskFile`).
   */
  DISK_FILE_BUTTONS_ENABLED: flag(),
  /** «Ещё 10»: следующая выдача без повторов (этап 8z); включено, false - выключатель. */
  SHORTLIST_PAGING_ENABLED: flagOn(),
  /**
   * Пополнение базы: поиск новых поставщиков и заведение карточек (этап 8z); включено, false -
   * выключатель. Работает, только когда включены карточки (`SUPPLIER_CARDS_ENABLED`): без них
   * инструментов нет, а запуск не падает (флаг включён по умолчанию).
   */
  SUPPLIER_DISCOVERY_ENABLED: flagOn(),
  /**
   * Запись контактов в карточку без ответа сотрудника (доработки 01.12.2026, ответ 3). До
   * согласования с юристом выключено: тогда люди на страницах реестров не разбираются вовсе.
   */
  SUPPLIER_CONTACTS_AUTOSAVE_ENABLED: emptyAsUnset(flag()),
  /**
   * Ночное дообогащение карточек поставщиков (patch-143, Z4): очередь новых карточек и проход
   * по пустым полям с бюджетом ночи. Пишет в карточки без сотрудника - включает владелец, тем же
   * согласием, что автосохранение контактов; людей пишет только при включённом автосохранении.
   */
  SUPPLIER_AUTO_ENRICH_ENABLED: emptyAsUnset(flag()),
  /**
   * Презентации и каталоги с диска К -> Диск Битрикс24 (папка поставщика) -> ссылка в поле
   * «портфолио» карточки (требование владельца 18.12). Пишет в карточки и на портал без
   * сотрудника, поэтому по умолчанию выключено; нужны `BITRIX24_WEBHOOK_URL` и
   * `BITRIX24_LARGE_UPLOAD_MODE=link` с `BITRIX24_LARGE_UPLOAD_FOLDER_ID`.
   */
  PORTFOLIO_DISK_SYNC_ENABLED: emptyAsUnset(flag()),
  /**
   * Сводка по каждому новому кандидату пополнения базы (доработки 01.12.2026, п.5): один вызов
   * модели на кандидата, не больше десяти за вызов инструмента. Платных поисков не добавляет.
   */
  SUPPLIER_DIGEST_ENABLED: emptyAsUnset(flag()),
  /**
   * Схема чтения сайта поставщика для сводки (patch-140): `current` - главная и контакты, как
   * раньше; `v2` - карта сайта (ссылки главной, sitemap.xml, страница выдачи), выбор страниц
   * под разделы, вырезка шаблонного текста и куски по разделам. Включает владелец по цифрам.
   */
  SUPPLIER_DIGEST_SCHEME: emptyAsUnset(z.enum(['current', 'v2']).default('current')),
  /**
   * Сайт строки шорт-листа читается схемой v2 сводки (patch-147): карта сайта и sitemap.xml,
   * выбор страниц моделью, заглушки защиты от роботов, свой предел времени на поставщика, общий
   * со сводкой кэш сайта. Нужны `SHORTLIST_WEB_DETAILS_ENABLED`, `SUPPLIER_DIGEST_ENABLED` и
   * `SUPPLIER_DIGEST_SCHEME=v2`; без них - прежнее чтение (главная и каталог). Выключено.
   */
  SUPPLIER_DIGEST_SHORTLIST: emptyAsUnset(flag()),
  /**
   * Агентное чтение схемы v2 (patch-147): после первых страниц модель по ссылкам прочитанных
   * страниц (адрес и подпись, только тот же сайт), запросу и пустым разделам сводки выбирает,
   * что читать дальше: до 2 шагов по 3 страницы. Нужна `SUPPLIER_DIGEST_SCHEME=v2`; выключено -
   * прежний второй проход по словам.
   */
  SUPPLIER_DIGEST_AGENTIC: emptyAsUnset(flag()),
  /**
   * Отраслевые сайты как второй источник сводки и дополнения шорт-листа (п.4): платные поиски
   * по названию поставщика и по сайтам списка. Работает только вместе со сводкой или с
   * `SHORTLIST_WEB_DETAILS_ENABLED`; выключено - поисков нет.
   */
  WEB_INDUSTRY_SITES_ENABLED: emptyAsUnset(flag()),
  /** Сайты списка Прагматики (через запятую). Пусто - только сайты из выдачи. */
  WEB_INDUSTRY_SITES: emptyAsUnset(splitList(',').optional()),
  /** Платных поисков на одного поставщика и на один вызов инструмента, страниц на поставщика. */
  WEB_INDUSTRY_SEARCHES_PER_SUPPLIER: emptyAsUnset(
    positiveInt(INDUSTRY_SEARCHES_PER_SUPPLIER).pipe(
      z.number().max(INDUSTRY_SEARCHES_PER_SUPPLIER_LIMIT),
    ),
  ),
  WEB_INDUSTRY_SEARCHES_PER_CALL: emptyAsUnset(
    positiveInt(INDUSTRY_SEARCHES_PER_CALL).pipe(
      z.number().max(INDUSTRY_SEARCHES_PER_CALL_LIMIT),
    ),
  ),
  WEB_INDUSTRY_PAGES_PER_SUPPLIER: emptyAsUnset(
    positiveInt(INDUSTRY_PAGES_PER_SUPPLIER).pipe(
      z.number().max(INDUSTRY_PAGES_PER_SUPPLIER_LIMIT),
    ),
  ),
  /**
   * Дополнение шорт-листа с сайтов (п.9 и п.4): чего нет в базе, ищется на сайте
   * поставщика, а при `WEB_INDUSTRY_SITES_ENABLED` ещё и на других сайтах (платные поиски).
   * Вызовов модели нет, в карточку ничего не пишется.
   */
  // Пределов за показ (`SHORTLIST_WEB_DETAILS_SUPPLIERS`/`_SEARCHES`) больше нет (владелец
  // 08.12, patch-142: «убрать лимит»): проверяются все строки, у кода только защита от цикла.
  SHORTLIST_WEB_DETAILS_ENABLED: emptyAsUnset(flag()),
  /**
   * Правка цены в файле сотрудника сразу, без вопроса о поставщике (этап 9p): файл уходит в тот
   * же чат, а в ответе - список изменений и вопрос «обновить цены в базе?»; в базу пишется только
   * после явного «да». Включено, false - выключатель (прежний порядок правки).
   */
  PRICE_EDIT_FIRST_ENABLED: flagOn(),
  /**
   * Правка цен в текстовых блоках и группах слайдов pptx, не только в таблицах (этап 9q): ядро
   * просит у сервиса документов карту чисел вне таблиц (`POST /parse` с `locations=true`) и
   * правит их по локатору слайд/фигура/абзац/смещение. Нужна правка pptx в сервисе
   * (`DOCUMENTS_EDIT_PPTX`): без неё карты нет, и цены правятся только в таблицах. Включено,
   * false - выключатель (поведение 9p).
   */
  PRICE_EDIT_TEXT_BLOCKS_ENABLED: flagOn(),
  /**
   * «Да» на вопрос «обновить цены этих позиций в базе?» после правки файла сразу пишет изменённые
   * цены в базу (этап 9q, `writeEditedPricesToDb`; источник «сотрудник, правка файла»). Включено,
   * false - выключатель: «да» ведёт прежним путём, цены принимаются предложением (как в 9p).
   * Действует вместе с `PRICE_EDIT_FIRST_ENABLED`.
   */
  PRICE_EDIT_DB_WRITE_ENABLED: flagOn(),
  /**
   * Номера страниц docx/doc для агентов «Прайсы» и «Документы» по фактической раскладке (этап
   * 9p, `POST /docx/pages` сервиса документов). Включено, false - выключатель; сбой сервиса
   * не ломает чтение файла: страница «не определена».
   */
  DOCX_PAGES_ENABLED: flagOn(),
  /**
   * Защита от пустого ответа сотруднику (этап 9t): ход, закончившийся без текста даже после
   * автоповтора платформы, получает понятное сообщение об ошибке вместо пустого сообщения
   * («Готово.» в чате) и событие `empty_reply_guarded` в журнале. Для всех агентов. Включено,
   * false - выключатель (прежнее поведение платформы).
   */
  EMPTY_REPLY_GUARD_ENABLED: flagOn(),
  /**
   * Страховка от итога инструмента без вызова (patch-154): итог хода сотрудника, похожий на итог
   * поиска для базы или шорт-листа («показала 4 новых кандидата»), когда инструмент в ходе не
   * звался, не отдаётся - один повтор хода с принуждением, затем честное «не получилось».
   * Событие `tool_summary_without_call`. Включено, false - выключатель.
   */
  TOOL_SUMMARY_GUARD_ENABLED: flagOn(),
  /**
   * Прямой вызов инструмента кодом (patch-157): реплика «… для базы» или «повторно» по списку
   * базы - `findSuppliersForBase` вызывает код, итог хода пишет код, модель только извлекает
   * товар JSON-ответом. Событие `direct_tool_call`. Включено, false - выключатель.
   */
  DIRECT_TOOL_CALL_ENABLED: flagOn(),
  /**
   * Дозаполнение показанного списка из интернета (patch-167): файл карточек шорт-листа и досье
   * получают недостающие сайт, телефон, почту, срок и описание цитатой с адресом страницы и
   * пометкой «из интернета, не проверено». В карточки ничего не пишется. Общий срок на список -
   * до 90 с, итог переиспользуется 10 мин. Включено, false - выключатель.
   */
  SUPPLIER_LIST_FILL_ENABLED: flagOn(),
  /**
   * Запись найденного дозаполнением в карточки (patch-171/172): только в пустые поля. Телефон
   * и почта - контактом «Из интернета, не проверено: адрес, дата», адресом отправки и в договор
   * не идут; сайт (по ИНН на его страницах) и срок - с пометкой в `web_marks`. Аудит и откат -
   * `src/supplier-card-fill-cli.ts`. Включено, false - только показ (как patch-167).
   */
  SUPPLIER_CARD_FILL_WRITE_ENABLED: flagOn(),
  /**
   * Потоковый черновик ответа в чате (patch-147). `true` - как платформа: первое сообщение
   * появляется с первыми буквами ответа и правится до итога. `false` - у канала насоса нет
   * `updateMessage`, ответ уходит одним сообщением после хода, «печатает» остаётся; текст шагов
   * агента прайсов отделяется и без черновика. Событие `chat_draft_streaming_off` при старте.
   * Умолчание схемы `true` (прежнее поведение байт в байт), пакет Прагматики ставит `false`.
   */
  CHAT_DRAFT_STREAMING: flagOn(),
  /**
   * Файл правки прайса уходит сотруднику ОДИН раз в конце хода (этап 9u): отправки файлов
   * агента прайсов в ходе сотрудника откладываются (файл с тем же именем заменяет прежний), а
   * итоговый файл со всеми правками хода отправляется после последнего шага модели; ход упал -
   * уходит собранное с пометкой. Заодно включает округление цены по знакам исходной ячейки,
   * повторную отправку последнего файла («вышли файл», `resendLastPriceFile`) и правило
   * «новое вложение - новая задача» в промпте. Включено, false - выключатель (поведение 9t).
   */
  PRICE_FILE_ONCE_PER_TURN_ENABLED: flagOn(),
  /**
   * Промежуточный текст модели между вызовами инструментов в ходе агента прайсов не уходит
   * сотруднику и не склеивается с итоговым (этап 9u): в ответ идёт текст после последнего
   * инструмента, в черновике шаги разделены пустой строкой. Включено, false - выключатель.
   */
  STEP_TEXT_SEPARATE_ENABLED: flagOn(),
  /**
   * Отделение текста шагов у ВСЕХ агентов (patch-147; действует при
   * `STEP_TEXT_SEPARATE_ENABLED=true`): в ходе сотрудника в итог идёт только текст после
   * последнего инструмента на всех путях (`stream`, `run`, `resume`, `streamResume`); `run` и
   * `resume` идут потоком, иначе Mastra склеивает текст всех шагов. Событие `step_text_dropped`
   * с числом сегментов и срезанных символов. Включено, false - отделение только у агента прайсов
   * (поведение 9u байт в байт).
   */
  STEP_TEXT_ALL_AGENTS_ENABLED: flagOn(),
  /**
   * Страховка итога от рассуждений модели (patch-147): в ходе сотрудника у всех агентов и на всех
   * путях (`stream`, `run`, `resume`, `streamResume`) из итога вырезаются абзацы связной
   * английской речи (код, ссылки, цитаты и латинские названия внутри русского текста не
   * трогаются), английское начало перед русским итогом («… Now the итог:») снимается; событие
   * `reply_foreign_paragraph_dropped`. В промпты всех агентов - правило «рассуждения не в
   * ответ». Включено, false - выключатель (итог и промпты прежние байт в байт).
   */
  REPLY_REASONING_GUARD_ENABLED: flagOn(),
  /**
   * Узкий режим правки прайса (.84l): ход сотрудника агенту прайсов о присланном xlsx идёт с
   * коротким промптом и набором из семи инструментов. Включено, false - выключатель (spec агента
   * прежний байт в байт). Действует вместе с `PRICE_EDIT_FIRST_ENABLED`.
   */
  PRICE_SHEET_MODE_ENABLED: flagOn(),
  /**
   * Файлы без задания в боте сайта (.70): если сотрудник прислал только файлы, код отвечает
   * «Файлы получил, что с ними сделать?» без хода модели, а когда приходит текст - один запуск
   * со всеми файлами. Открытая задача и ответ на вопрос бота идут как раньше; другие боты не
   * затрагиваются. false - выключатель (поведение прежнее).
   */
  SITE_FILES_FIRST_ENABLED: flagOn(),
  /**
   * Сканы и фото счетов и прайсов читаются и обрабатываются, а не пропускаются (этап 9v): копия
   * скана с новыми ценами и пересчитанными кодом суммами (`createScanPriceCopy`), позиции скан-
   * прайса идут в базу тем же путём, что текстовые файлы (спорные строки - на проверку), а
   * `reportToManager` scan_skipped отклоняется для прочитанного скана. Нужна опция разборщика
   * `keepScanText` (текст скана остаётся в документе). Включено, false - выключатель (9u).
   */
  PRICES_SCAN_FLOW_ENABLED: flagOn(),
  /**
   * Каждый файл, присланный сотрудником боту в чат, сохраняется в томе приёма
   * (`<INTAKE_ROOT>/chat-attachments`) на `CHAT_ATTACHMENTS_RETENTION_DAYS` суток для разбора
   * ошибок (этап 9s); рядом ведётся индекс «кто, когда, какому боту». Включено, false -
   * выключатель (сохранённое доживает срок).
   */
  CHAT_ATTACHMENTS_STORE_ENABLED: flagOn(),
  /** Срок хранения файлов чатов, суток. */
  CHAT_ATTACHMENTS_RETENTION_DAYS: emptyAsUnset(
    z.coerce
      .number()
      .int()
      .min(CHAT_ATTACHMENTS_MIN_RETENTION_DAYS)
      .max(CHAT_ATTACHMENTS_MAX_RETENTION_DAYS)
      .default(CHAT_ATTACHMENTS_DEFAULT_RETENTION_DAYS),
  ),
  /** Предел объёма архива файлов чатов, байт: сверх него удаляются самые старые файлы. */
  CHAT_ATTACHMENTS_MAX_BYTES: emptyAsUnset(
    z.coerce.number().int().positive().default(CHAT_ATTACHMENTS_DEFAULT_MAX_BYTES),
  ),
  // BITRIX24_MAX_TABLE_FILE_BYTES и B24_ATTACHMENT_MAX_TABLE_BYTES объявляет платформа 1.3.3:
  // повтор в схеме проекта роняет сборку («переменная уже есть в платформе»). Значения проект
  // берёт из конфигурации платформы (`bitrix24.maxTableFileBytes`,
  // `bitrix24.attachments.maxTableBytes`).
  /** Файл xlsx-шаблона для кнопки «Шаблон». */
  SUPPLIER_TEMPLATE_PATH: emptyAsUnset(z.string().min(1).default(DEFAULT_SUPPLIER_TEMPLATE_PATH)),
  /** Синхронизация цен с диска (диск - источник правды). */
  PRICE_DISK_SYNC_ENABLED: flag(),
  /** Первичный импорт существующих прайсов с диска (только вместе с синхронизацией). */
  PRICE_DISK_INITIAL_IMPORT_ENABLED: flag(),
  /**
   * Часы проверки диска по МСК (`HH:MM` через запятую), решение владельца 08.12: два раза в
   * сутки. Пусто - 06:00 и 22:00. Ошибка формата останавливает запуск (значение не печатается).
   */
  PRICE_DISK_SYNC_AT: emptyAsUnset(
    z
      .string()
      .optional()
      .refine((value) => parsePriceDiskSyncAt(value) !== null, {
        message: 'нужны времена HH:MM через запятую без повторов, например 06:00,22:00',
      }),
  ),
  /**
   * Сверка неточного названия поставщика из имени файла прайса моделью агента прайсов (п.4 от
   * 07.12). Включена по умолчанию (согласие владельца 08.12): модель зовётся только при
   * неточном совпадении. `false` - только код: при неточном совпадении спрашивают сотрудника.
   */
  PRICE_DISK_SUPPLIER_MODEL_ENABLED: flagOn(),
  /** Предел вызовов модели сверки за проход проверки диска. */
  PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS: emptyAsUnset(
    positiveInt(PRICE_DISK_SUPPLIER_MODEL_DEFAULT_MAX_CALLS),
  ),
  /** Суточный забор реестра Минпромторга (основной путь обновления; по умолчанию выключен). */
  MINPROMTORG_REFRESH_ENABLED: flag(),
  /** Переопределение прямого URL реестра (по умолчанию — зашитый в сервис документов). */
  MINPROMTORG_REGISTRY_URL: emptyAsUnset(z.string().url().optional()),
  /** Переопределение браузерного User-Agent для забора реестра. */
  MINPROMTORG_USER_AGENT: emptyAsUnset(z.string().trim().min(1).optional()),
  /** Адрес ящика-источника для разового прохода по общему ящику (команда, не служба). */
  INFO_MAILBOX_ENRICH_ADDRESS: emptyAsUnset(z.string().trim().min(1).optional()),
  /** Обращений к модели за один запуск команды разового прохода. */
  INFO_MAILBOX_ENRICH_MAX_CLASSIFY_PER_RUN: emptyAsUnset(
    positiveInt(SUPPLIER_MAIL_MAX_CLASSIFY_PER_RUN),
  ),
  /** Окно разового прохода, дней. */
  INFO_MAILBOX_ENRICH_WINDOW_DAYS: emptyAsUnset(positiveInt(SUPPLIER_MAIL_BACKFILL_WINDOW_DAYS)),
  /** Обзор почты сотрудников: предложения завести карточки. */
  SUPPLIER_MAIL_PROPOSALS_ENABLED: emptyAsUnset(flag()),
  SUPPLIER_MAIL_PROPOSALS_AUTO_ENRICH_ENABLED: emptyAsUnset(flag()),
  /**
   * Письма общего ящика info@ тем же обзором: предложения заводить карточки получает руководитель
   * закупок (тот же личный тред, что у отчёта CRM, `CRM_SUPPLIERS_REPORT_THREAD_ID`). Выключено.
   */
  SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED: emptyAsUnset(flag()),
  /** Раз в сколько суток просматривать почту. */
  SUPPLIER_MAIL_PROPOSALS_INTERVAL_DAYS: emptyAsUnset(
    positiveInt(SUPPLIER_MAIL_PROPOSALS_INTERVAL_DAYS),
  ),
  /** Не раньше какого часа (0-23) по `BUSINESS_TIMEZONE` начинается проход. */
  SUPPLIER_MAIL_PROPOSALS_CHECK_HOUR: emptyAsUnset(
    z.coerce.number().int().min(0).max(MAX_HOUR_OF_DAY).default(SUPPLIER_MAIL_PROPOSALS_CHECK_HOUR),
  ),
  /** За сколько суток читаются письма. */
  SUPPLIER_MAIL_PROPOSALS_WINDOW_DAYS: emptyAsUnset(
    positiveInt(SUPPLIER_MAIL_PROPOSALS_WINDOW_DAYS),
  ),
  /** Оценок моделью за сутки на все ящики. */
  SUPPLIER_MAIL_PROPOSALS_MAX_CLASSIFY_PER_RUN: emptyAsUnset(
    positiveInt(SUPPLIER_MAIL_PROPOSALS_MAX_CLASSIFY_PER_RUN),
  ),
  /**
   * Код поля компании «Все юридические лица» (`UF_CRM_...`), если искать его по названию не
   * нужно или нельзя. Не задан - поле ищется по названию в описании полей портала.
   */
  CRM_SUPPLIERS_LEGAL_FIELD: emptyAsUnset(
    z
      .string()
      .trim()
      .regex(/^UF_CRM_[A-Za-z0-9_]{1,60}$/)
      .optional(),
  ),
  /** Признак «поставщик» - тип компании CRM (код вроде `SUPPLIER`). */
  CRM_SUPPLIERS_COMPANY_TYPE: emptyAsUnset(
    z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_]{1,50}$/)
      // Коды COMPANY_TYPE в Bitrix24 заглавные или цифровые.
      .transform((value) => value.toUpperCase())
      .optional(),
  ),
  /** Признак «поставщик» - категория компаний CRM (id воронки). */
  CRM_SUPPLIERS_CATEGORY_ID: emptyAsUnset(z.coerce.number().int().positive().optional()),
  /**
   * Ночное обновление базы поставщиков из CRM. Выключено: включает владелец после пробного
   * прохода (`crm-suppliers-sync` без `--apply`) и его отчёта.
   */
  CRM_SUPPLIERS_NIGHTLY_ENABLED: emptyAsUnset(flag()),
  /** Не раньше какого часа (0-23) по `BUSINESS_TIMEZONE` начинается ночной проход. */
  CRM_SUPPLIERS_NIGHTLY_HOUR: emptyAsUnset(
    z.coerce.number().int().min(0).max(MAX_HOUR_OF_DAY).default(CRM_SUPPLIERS_NIGHTLY_HOUR),
  ),
  /**
   * Кому уходит отчёт ночного прохода: личный тред руководителя закупок. Не задан - отчёт
   * никому не уходит (запасного получателя нет намеренно), пункты ждут появления настройки.
   */
  CRM_SUPPLIERS_REPORT_THREAD_ID: emptyAsUnset(
    z
      .string()
      .trim()
      .refine(isPersonalThread, 'нужен личный тред <бот>/<id сотрудника>')
      .optional(),
  ),
  /**
   * Порог подозрительной пропажи: если из раздела CRM сразу исчезла большая доля связанных
   * компаний, это считается сбоем фильтра или прав, а не удалением. До 5 компаний - не сбой.
   */
  CRM_SUPPLIERS_MISSING_MAX_PERCENT: emptyAsUnset(
    z.coerce.number().int().min(0).max(MAX_PERCENT).default(SUPPLIER_CRM_MISSING_MAX_PERCENT),
  ),
  /** Сколько дней открытый заказ без КП показывается в утренней сводке отдельной строкой. */
  ORDER_DIGEST_OPEN_MAX_DAYS: emptyAsUnset(positiveInt(ORDER_DIGEST_OPEN_MAX_DAYS)),
  /** Часовой пояс бизнеса (IANA): по нему считаются рабочий день и час проверок. */
  BUSINESS_TIMEZONE: emptyAsUnset(
    z.string().refine(isValidTimeZone).default(DEFAULT_BUSINESS_TIMEZONE),
  ),
});

/** Разобранные предметные переменные Прагматики. */
export type PragmatikaConfig = z.infer<typeof pragmatikaConfigSchema>;

/** Что нужно кросс-проверке из платформенной конфигурации. */
export interface PlatformFacts {
  employeeMailboxEnabled: boolean;
  /** Портал Битрикс24 настроен (`BITRIX24_WEBHOOK_URL`). */
  bitrix24Configured: boolean;
}

/**
 * Проверки, которым нужны сразу несколько переменных. В схеме их не выразить: предметная схема
 * разбирается отдельно от платформенной. Возвращает имена переменных с ошибками (значения в
 * текст не попадают).
 */
export function crossCheckErrors(project: PragmatikaConfig, platform: PlatformFacts): string[] {
  const errors: string[] = [];
  if (project.SUPPLIER_EXPORT_ENABLED === 'true' && project.SUPPLIER_CARDS_ENABLED !== 'true') {
    errors.push('SUPPLIER_EXPORT_ENABLED требует SUPPLIER_CARDS_ENABLED');
  }
  if (
    project.TELEGRAM_CHANNEL_SOURCE_ENABLED === 'true' &&
    project.TELEGRAM_READER_TOKEN === undefined
  ) {
    errors.push('TELEGRAM_CHANNEL_SOURCE_ENABLED требует TELEGRAM_READER_TOKEN');
  }
  if (project.SUPPLIER_MAIL_PROPOSALS_ENABLED === 'true') {
    if (!platform.employeeMailboxEnabled) {
      errors.push('SUPPLIER_MAIL_PROPOSALS_ENABLED требует EMPLOYEE_MAILBOX_ENABLED');
    }
    if ((project.OWN_COMPANY_REQUISITES ?? []).length === 0) {
      errors.push('SUPPLIER_MAIL_PROPOSALS_ENABLED требует OWN_COMPANY_REQUISITES');
    }
  }
  if (project.SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED === 'true') {
    if (project.SUPPLIER_MAIL_PROPOSALS_ENABLED !== 'true') {
      errors.push('SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED требует SUPPLIER_MAIL_PROPOSALS_ENABLED');
    }
    if (project.CRM_SUPPLIERS_REPORT_THREAD_ID === undefined) {
      errors.push('SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED требует CRM_SUPPLIERS_REPORT_THREAD_ID');
    }
    if (project.INFO_MAILBOX_ENRICH_ADDRESS === undefined) {
      errors.push('SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED требует INFO_MAILBOX_ENRICH_ADDRESS');
    }
  }
  if (project.CRM_SUPPLIERS_NIGHTLY_ENABLED === 'true') {
    if (!platform.bitrix24Configured) {
      errors.push('CRM_SUPPLIERS_NIGHTLY_ENABLED требует BITRIX24_WEBHOOK_URL');
    }
    // Без реквизитов нашу фирму, заведённую в CRM поставщиком, нечем отсеять.
    if ((project.OWN_COMPANY_REQUISITES ?? []).length === 0) {
      errors.push('CRM_SUPPLIERS_NIGHTLY_ENABLED требует OWN_COMPANY_REQUISITES');
    }
  }
  return errors;
}

/** Бросить ошибку запуска с перечнем нарушенных связей между переменными. */
export function assertCrossChecks(project: PragmatikaConfig, platform: PlatformFacts): void {
  const errors = crossCheckErrors(project, platform);
  if (errors.length > 0) {
    throw new Error(`Некорректная конфигурация окружения: ${errors.join('; ')}`);
  }
}

/**
 * Слова белого списка детектора ПДн (названия собственной компании). Реальных названий в
 * репозитории нет: оператор задаёт их платформенной переменной `PII_ALLOWED_WORDS`.
 */
export const PRAGMATIKA_PII_ALLOWED_WORDS: readonly string[] = [];
