import { z } from 'zod';
import { marketPriceSampleSchema, type MarketPriceSample } from './market-price';
import {
  SHORTLIST_COMPARE_POOL,
  accuracyKeyOf,
  stampModelPlaces,
  SHORTLIST_ORDER_METHODS,
  SHORTLIST_REASON_MAX_CHARS,
  SOURCE_RANKS,
  orderShortlistByRule,
  shortlistTierOf,
  sourceRankOf,
  type ShortlistOrderMethod,
  type SourceRank,
} from './shortlist-compare';
import { pickArticles } from './shortlist-articles';
import { shortlistOfferingSchema, type ShortlistOffering } from './shortlist-profile';
import {
  SITE_BLOCKS,
  UNCHECKED_REASONS,
  webDetailSchema,
  type SiteBlock,
  type UncheckedReason,
  type WebDetail,
} from './shortlist-web-details';
import { SUPPLIER_KINDS, type SupplierKind } from './supplier-card-full';
import { locationIndexOf } from './shortlist-location';
import {
  requestSupplyKindDecisionSchema,
  type RequestSupplyKindDecision,
} from './request-supply-kind';
import { SUPPLIER_RATING_RATIONALE_MAX_LENGTH } from './supplier-rating-verdict';
import { supplierEnrichmentSchema, type SupplierEnrichment } from './supplier-enrichment';
import { TELEGRAM_FIELDS, TELEGRAM_SOURCE_MARK, type TelegramField } from './telegram-source';
import { PRICE_VAT_VALUES } from './models';
import { normalizeUnit } from './units';
import type { WebPrice } from './web-candidate';
import { registrableDomain, type ValidationIssue } from '@business-ai/core';
import { isMarketplaceSite } from './marketplace-sites';
import { isPortalHost } from './supplier-registry';
import { normalizePhone } from './supplier-card';

/**
 * Источники поиска поставщиков (параллельно, по ТЗ процесса 1). `telegram` - закрытый
 * Telegram-канал (этап 216): в шорт-листе идёт после базы знаний и перед интернетом (решение
 * владельца 01.12.2026), источник включается флагом.
 */
export const SUPPLIER_SOURCES = ['knowledge', 'web', 'telegram'] as const;
export type SupplierSource = (typeof SUPPLIER_SOURCES)[number];

/** Названия источников для сообщений менеджеру. */
export const SOURCE_LABELS: Record<SupplierSource, string> = {
  knowledge: 'база знаний',
  web: 'веб',
  telegram: TELEGRAM_SOURCE_MARK,
};

/**
 * Поля строки шорт-листа, которые могут быть взяты из интернета. Происхождение хранится по
 * полю (`webFields`), а не угадывается при показе: у строки после слияния базы и веба часть
 * сведений своя, часть найдена на сайте. Цены (`webPrice`, `webPrices`) в перечне нет: эти
 * поля по определению только из интернета и помечаются всегда.
 */
export const WEB_FIELDS = ['city', 'address', 'contacts', 'email', 'leadTime', 'site'] as const;
export type WebField = (typeof WEB_FIELDS)[number];

/**
 * Поля карточки базы, записанные дозаполнением из интернета и не проверенные человеком
 * (patch-172, `webMarks` карточки): сайт и срок поставки. Тип свой, как у статуса: модуль
 * карточки сам зависит от шорт-листа. В показе у них пометка «из интернета, не проверено».
 */
export const CARD_WEB_MARK_FIELDS = ['website', 'leadTime'] as const;
export type CardWebMarkField = (typeof CARD_WEB_MARK_FIELDS)[number];

/** Является ли значение поддерживаемым источником (старые записи могли хранить другие). */
function isSupplierSource(value: unknown): value is SupplierSource {
  return SUPPLIER_SOURCES.some((source) => source === value);
}

/** Максимальный размер шорт-листа по умолчанию (менеджеру нужен обозримый список). */
export const SHORTLIST_MAX_SIZE = 10;

/** Юридические формы, которые не отличают одного поставщика от другого при дедупликации. */
const LEGAL_FORMS: ReadonlySet<string> = new Set(['ооо', 'оао', 'зао', 'пао', 'ао', 'ип', 'тоо']);
const NAME_TOKEN = /[\p{L}\p{N}]+/gu;

/**
 * Статус поставщика из карточки (значения совпадают с `SupplierStatus` карточки; тип свой,
 * чтобы не зависеть от модуля карточки, который сам использует нормализацию названий).
 */
const CANDIDATE_STATUSES = ['active', 'new', 'other', 'inactive'] as const;
type CandidateStatus = (typeof CANDIDATE_STATUSES)[number];

/**
 * Вес статуса при ранжировании: действующий выше нового и поставщика без карточки, «прочий»
 * (доработки 07.12.2026) - ниже всех, кроме «не работаем»: по инструкции он для Прагматики,
 * скорее всего, не «приемлемый». Статус - только тай-брейк внутри одного источника: база
 * всегда выше канала и интернета (`groupSourceRank`), а внутри источника раньше статуса
 * сравниваются локации, ярус цены, наличие карточки и число источников. Поэтому «прочий» из
 * базы стоит ниже потенциального из базы при прочих равных, но выше любого веб-кандидата.
 */
const STATUS_RANK: Readonly<Record<CandidateStatus, number>> = {
  active: 1,
  new: 0,
  other: -1,
  inactive: 0,
};

/** Наименьшая оценка рейтинга и наибольшая (рейтинг из карточки: число 1..5 либо нет оценки). */
const CANDIDATE_RATING_MIN = 1;
const CANDIDATE_RATING_MAX = 5;

/**
 * Пометка рейтинга, полученного от модели. У оценки по запасному правилу пометки нет: так
 * считались все прежние записи, а её отсутствие не меняет отпечаток сохранённого шорт-листа.
 */
const MODEL_RATING_SOURCE = 'model';
type RatingSource = typeof MODEL_RATING_SOURCE;

/** Предел пометки «по товарной группе» у строки: группа и несколько слов словаря. */
export const CARD_GROUP_MAX_CHARS = 200;
/** Длина пометки о причине отсутствия цены. */
const PRICE_NOTE_MAX_CHARS = 200;

/**
 * Сведения о поставщике для строки шорт-листа (ТЗ, разд. 4). Все поля необязательны: старые
 * сохранённые записи их не содержат, а веб-кандидат знает только название и адрес страницы.
 * Контакты (ФИО, телефон, email) лежат только в состоянии и в сообщении менеджеру, их строит
 * код; модели они не отдаются.
 */
interface SupplierDetails {
  /** Город производства из карточки. */
  city?: string | undefined;
  /** Фактический адрес склада и производства из карточки. */
  address?: string | undefined;
  /** Краткая строка контактов основного контакта: ФИО, телефон, email - только то, что есть. */
  contacts?: string | undefined;
  /** Лучшие цены поставщика из прайса базы знаний, по позициям заявки; из веба цен нет. */
  prices?: MarketPriceSample[] | undefined;
  /**
   * Артикулы готовой продукции, подходящие заявке (п.9, 01.12.2026), уже отобранные
   * `pickArticles`. В минимальную цену и порядок поставщиков не входят: для них есть `prices`.
   */
  articles?: MarketPriceSample[] | undefined;
  /**
   * Цена веб-кандидата со страницы поставщика: число, валюта, единица. Нарочно НЕ в `prices`:
   * там только цены прайсов и канала, проверенные на соответствие товару.
   */
  webPrice?: WebPrice | undefined;
  /**
   * Цены веб-кандидата со страницы по позициям заявки (с 28.10; `webPrice` - у прежних
   * записей). Тоже НЕ в `prices`: происхождение цены видно по полю.
   */
  webPrices?: MarketPriceSample[] | undefined;
  /** Срок поставки текстом из условий карточки (у веб-кандидата - со страницы). */
  leadTime?: string | undefined;
  /** Сайт из карточки: нужен ранжированию (чем занимается поставщик), в показ не идёт. */
  website?: string | undefined;
  /** Текст предложения кандидата без страницы (пост канала): по нему идёт оценка кандидатов. */
  offerText?: string | undefined;
  /** Категории и бренды из карточки одной строкой - специализация для ранжирования. */
  specialization?: string | undefined;
  /**
   * Карточка нашлась только по товарной группе позиции («персонализация» - «гравировка»):
   * группа и совпавшие слова словаря, без значений карточки. Нужна строке «почему в списке»:
   * в названии и категориях карточки слов позиции нет.
   */
  cardGroup?: string | undefined;
  /**
   * Строки прайса поставщика нашлись, но проверка соответствия моделью не удалась (аварийная
   * страховка patch-142): строк и цен у него нет, в списке он идёт ниже проверенных, в том числе
   * интернет-кандидатов, с пометкой «товары не проверены». Решение - `UNCHECKED_GOODS_POLICY`.
   */
  goodsUnchecked?: true | undefined;
  /**
   * Проверка товара на сайте самого поставщика (D22): `exact` - товар на сайте есть (полоса
   * точности 0); `similar` - похожий (полоса 1). Неподтверждённая карточка наружу не выходит
   * (проверку делает поиск). Нет поля - проверки не было, строка читается как раньше.
   * Слияние: обычное доказательство (строка прайса, точная категория) не ухудшается.
   */
  siteProof?: SiteProof | undefined;
  /** Готовый текст проверки сайта: цитата и ссылка; показывается в строке поставщика. */
  siteProofNote?: string | undefined;
  /**
   * Точность находки по критериям запроса (D5, 19.12): 0 - все критерии (товар, цвет, объём,
   * бюджет, город) подтверждены её данными, 1 - что-то неизвестно или условно, 2 - конфликт.
   * Ставит поиск, когда у запроса есть критерии; нет поля - критериев нет, порядок прежний.
   */
  accuracy?: number | undefined;
  /** Расхождение объёма с нужным (доля нужного) при конфликте: ближайший выше дальнего. */
  accuracyGap?: number | undefined;
  /**
   * Ранг точности без города: есть, только когда город поднял `accuracy` («другой город» - 2 при
   * точности товара 1). Порядок отбора берёт его (`accuracyKeyOf`): город сортирует внутри
   * полосы пригодности, а не уводит точную категорию в конец (приёмка .82, D2).
   */
  accuracyByGoods?: number | undefined;
  /**
   * Подтверждены и предмет позиции, и редкое определение из слов сотрудника (жалоба 10, D12):
   * карточка называет их, а у строки прайса определение названо в названии товара. Порядок:
   * точнее неизвестного, но не точнее подтверждённого по всем критериям (`accuracyKeyOf`). Нет
   * поля - у позиций заявки нет редкого определения или оно не подтверждено.
   */
  definitionConfirmed?: true | undefined;
  /** Категория карточки называет предмет каждой позиции (код): ярус выше «похожего» товара. */
  categoryConfirmed?: true | undefined;
  /** Почему цены нет, хотя строка прайса была: «цена 900 ₽ - выше бюджета 550 ₽» (ставит код). */
  priceNote?: string | undefined;
  /**
   * Главная цена строки - со страницы сайта (`webPrices`): точность строки взята у находки сайта,
   * а цены базы неточнее. Показ, сравнение и «почему в списке» ставят цены сайта первыми.
   */
  webPriceLead?: true | undefined;
  /** Рейтинг 1..5 по карточке; `null` и отсутствие - «нет оценки» (не ноль). */
  rating?: number | null | undefined;
  /** `model` - оценка модели; нет пометки при наличии оценки - запасное правило. */
  ratingSource?: RatingSource | undefined;
  /** Короткое обоснование оценки модели (проверено кодом); у оценки по правилу его нет. */
  ratingRationale?: string | undefined;
  /**
   * Устарело (28.10): пометка «нет контактов» больше не ставится и не показывается; поле
   * оставлено, чтобы читались сохранённые раньше предложения.
   */
  noContacts?: true | undefined;
  /**
   * Происхождение строки из файла-раздела (R18, D23): в карточке-разделе лежат файлы разных
   * поставщиков, и строка идёт от файла, а не от карточки. Поставщик файла может быть неизвестен
   * (`supplier` нет): такая строка в порядке ниже. Нет поля - обычная строка карточки.
   */
  fileOrigin?: FileOrigin | undefined;
  /**
   * Сведения, найденные в интернете для поставщика базы с неполной карточкой. В карточку без
   * подтверждения сотрудника не записываются; в списке идут с пометкой «из интернета».
   */
  webEnrichment?: SupplierEnrichment | undefined;
  /**
   * Какие из полей строки (город, адрес, контакты, почта, срок, сайт) взяты из интернета; в
   * показе у них пометка «ИЗ ИНТЕРНЕТА». Нет поля - ничего не из интернета (так читаются и
   * записи, сохранённые до появления поля).
   */
  webFields?: WebField[] | undefined;
  /**
   * Сайт и срок из карточки базы, записанные дозаполнением из интернета и человеком не
   * проверенные (patch-172, действующие `webMarks` карточки на момент сборки). В показе - с
   * пометкой «из интернета, не проверено». Нет поля - пометок нет (и у прежних записей).
   */
  cardWebMarks?: CardWebMarkField[] | undefined;
  /**
   * Какие из полей строки взяты из Telegram-канала (город, контакты, почта, срок, цены); в
   * показе у них пометка «из Telegram-канала». Нет поля - ничего не из канала (так читаются и
   * записи, сохранённые до появления источника).
   */
  telegramFields?: TelegramField[] | undefined;
}
/** Самый низкий (худший) ранг точности: конфликт с критериями запроса. */
const ACCURACY_RANK_MAX = 2;

/** Поставщик файла-раздела: имя, уверенность, основание и карточка (если нашлась). */
export interface FileOriginSupplier {
  name: string;
  confidence: 'high' | 'medium';
  basis: string;
  cardId?: string | undefined;
}

/** Происхождение строки из файла-раздела (R18, D23). */
export interface FileOrigin {
  file: string;
  section: string;
  supplier?: FileOriginSupplier | undefined;
}

/** Предел основания определения поставщика файла. */
const FILE_ORIGIN_BASIS_MAX_CHARS = 300;

export const fileOriginSchema: z.ZodType<FileOrigin, z.ZodTypeDef, unknown> = z.object({
  file: z.string().min(1),
  section: z.string().min(1),
  supplier: z
    .object({
      name: z.string().min(1),
      confidence: z.enum(['high', 'medium']),
      basis: z.string().min(1).max(FILE_ORIGIN_BASIS_MAX_CHARS),
      cardId: z.string().min(1).optional(),
    })
    .optional(),
});

/** Ключ порядка: строка из файла без известного поставщика - ниже остальных (после источника). */
export function fileOriginRank(entry: { fileOrigin?: FileOrigin | undefined }): number {
  return entry.fileOrigin !== undefined && entry.fileOrigin.supplier === undefined ? 1 : 0;
}

/** Исход проверки товара на сайте поставщика (D22). */
export const SITE_PROOFS = ['exact', 'similar'] as const;
/** Предел готового текста проверки сайта. */
const SITE_PROOF_NOTE_MAX_CHARS = 400;
export type SiteProof = (typeof SITE_PROOFS)[number];

/** Самый длинный текст предложения кандидата для оценки (знаки). */
export const CANDIDATE_OFFER_TEXT_MAX_CHARS = 2000;
const supplierDetailsShape = {
  city: z.string().min(1).optional(),
  address: z.string().min(1).optional(),
  contacts: z.string().min(1).optional(),
  prices: z.array(marketPriceSampleSchema).optional(),
  articles: z.array(marketPriceSampleSchema).optional(),
  webPrice: z
    .object({
      amount: z.number().positive(),
      currency: z.string().min(1),
      unit: z.string().min(1).optional(),
      note: z.string().min(1).optional(),
      vat: z.enum(PRICE_VAT_VALUES).optional(),
    })
    .optional(),
  webPrices: z.array(marketPriceSampleSchema).optional(),
  leadTime: z.string().min(1).optional(),
  website: z.string().min(1).optional(),
  offerText: z.string().max(CANDIDATE_OFFER_TEXT_MAX_CHARS).optional(),
  specialization: z.string().min(1).optional(),
  cardGroup: z.string().min(1).max(CARD_GROUP_MAX_CHARS).optional(),
  goodsUnchecked: z.literal(true).optional(),
  siteProof: z.enum(SITE_PROOFS).optional(),
  siteProofNote: z.string().min(1).max(SITE_PROOF_NOTE_MAX_CHARS).optional(),
  accuracy: z.number().int().min(0).max(ACCURACY_RANK_MAX).optional(),
  accuracyGap: z.number().min(0).optional(),
  accuracyByGoods: z.number().int().min(0).max(ACCURACY_RANK_MAX).optional(),
  definitionConfirmed: z.literal(true).optional(),
  categoryConfirmed: z.literal(true).optional(),
  priceNote: z.string().min(1).max(PRICE_NOTE_MAX_CHARS).optional(),
  webPriceLead: z.literal(true).optional(),
  rating: z.number().min(CANDIDATE_RATING_MIN).max(CANDIDATE_RATING_MAX).nullable().optional(),
  ratingSource: z.literal(MODEL_RATING_SOURCE).optional(),
  ratingRationale: z.string().min(1).max(SUPPLIER_RATING_RATIONALE_MAX_LENGTH).optional(),
  noContacts: z.literal(true).optional(),
  fileOrigin: fileOriginSchema.optional(),
  webEnrichment: supplierEnrichmentSchema.optional(),
  webFields: z.array(z.enum(WEB_FIELDS)).min(1).optional(),
  cardWebMarks: z.array(z.enum(CARD_WEB_MARK_FIELDS)).min(1).optional(),
  telegramFields: z.array(z.enum(TELEGRAM_FIELDS)).min(1).optional(),
};

/**
 * Что делать с поставщиком, строки прайса которого модель не смогла проверить (patch-142, п.3;
 * предложение координатора 08.12, ждёт подтверждения владельца - меняется одной правкой здесь):
 * - `mark_below_checked` - поставщик идёт без строк с пометкой «товары не проверены», ниже всех
 *   проверенных (база, канал, интернет);
 * - `drop` - поставщика в списке нет.
 * Строки в обоих случаях не показываются (как «тот же товар» - никогда).
 */
export const UNCHECKED_GOODS_POLICY: 'mark_below_checked' | 'drop' = 'mark_below_checked';

/** Поставщик-кандидат, найденный одним источником. */
export interface SupplierCandidate extends SupplierDetails {
  name: string;
  /** Есть только у поставщиков из базы. У найденных вовне id присваивается при слиянии. */
  supplierId?: string | undefined;
  email?: string | undefined;
  /** Статус из карточки; нет - поставщик без карточки. `inactive` исключается из шорт-листа. */
  status?: CandidateStatus | undefined;
  /** Откуда взят кандидат: адрес страницы, id сообщения, id документа. Без текста с ПДн. */
  reference?: string | undefined;
  /** Релевантность по версии источника, от 0 до 1. */
  score: number;
  /**
   * Вердикт по странице сайта: его дал тот же вызов, что извлёк цену и контакты (.83, Q2 п.2),
   * цитата сверена с текстами страницы. Нет поля - страницы не было или модель вердикт не
   * вернула: кандидата оценивает общая пачка. Код вердикт не меняет.
   */
  siteVerdict?: ShortlistVerdict | undefined;
  /** Вердикт оценки модели по этому кандидату (.83, E1); при слиянии - лучший по рангу. */
  verdict?: ShortlistVerdict | undefined;
  /** Место в порядке ответа оценки (E17), внутри одной пачки; 0 - лучшая. Нет - запасной путь. */
  modelOrder?: number | undefined;
  /** Номер пачки оценки (E17): между пачками порядок решает ранг вердикта. */
  modelBatch?: number | undefined;
  /**
   * Текст предложения для оценки пачкой, когда у кандидата нет страницы (пост канала): только
   * данные кандидата, не длиннее предела.
   */
  offerText?: string | undefined;
}
/** Какой вердикт страницы берётся при нескольких у одного поставщика: от лучшего к худшему. */
const SITE_VERDICT_PREFERENCE: readonly string[] = ['same', 'similar', 'unknown', 'foreign'];
const supplierCandidateSchema: z.ZodType<SupplierCandidate, z.ZodTypeDef, unknown> =
  z.object({
    name: z.string().min(1),
    supplierId: z.string().min(1).optional(),
    email: z.string().min(1).optional(),
    status: z.enum(CANDIDATE_STATUSES).optional(),
    reference: z.string().min(1).optional(),
    score: z.number().min(0).max(1),
    // Схема вердикта объявлена ниже в файле: ссылка откладывается до первого разбора.
    siteVerdict: z.lazy(() => shortlistVerdictSchema).optional(),
    verdict: z.lazy(() => shortlistVerdictSchema).optional(),
    modelOrder: z.number().int().min(0).optional(),
    modelBatch: z.number().int().min(0).optional(),
    ...supplierDetailsShape,
  });

/** Итог поиска по одному источнику: недоступность источника — не ошибка всего поиска. */
export interface SourceResult {
  source: SupplierSource;
  status: 'ok' | 'unavailable';
  /** Код причины недоступности (не текст с деталями). */
  reason?: string | undefined;
  /** Поиск в интернете отверг все найденные сайты и повтор не помог (ставит поиск, не сборка). */
  webAllRejected?: true | undefined;
  /** Проверка найденных сайтов не сработала даже после повтора (D20): сайты не показываются. */
  webCheckFailed?: true | undefined;
  candidates: SupplierCandidate[];
}
export const sourceResultSchema: z.ZodType<SourceResult, z.ZodTypeDef, unknown> = z.object({
  source: z.enum(SUPPLIER_SOURCES),
  status: z.enum(['ok', 'unavailable']),
  reason: z.string().optional(),
  webAllRejected: z.literal(true).optional(),
  webCheckFailed: z.literal(true).optional(),
  candidates: z.array(supplierCandidateSchema),
});

/** Значения вердикта оценки кандидата моделью. */
export const SHORTLIST_VERDICTS = ['same', 'similar', 'foreign', 'unknown'] as const;
/** Состояния названного сотрудником признака в вердикте. */
export const SHORTLIST_TRAIT_STATES = ['confirmed', 'contradicts', 'absent'] as const;
/** Самая длинная строка поля вердикта (знаки). */
const SHORTLIST_VERDICT_TEXT_MAX_CHARS = 400;
/** Сколько признаков хранится в вердикте. */
const SHORTLIST_VERDICT_MAX_TRAITS = 20;

/** Вердикт модели по кандидату, проверенный кодом (`src/candidate-verdict.ts`). */
export interface ShortlistVerdict {
  verdict: (typeof SHORTLIST_VERDICTS)[number];
  /** Чем отличается (для `similar`). */
  differs?: string | undefined;
  traits?:
    | ReadonlyArray<{ trait: string; state: (typeof SHORTLIST_TRAIT_STATES)[number] }>
    | undefined;
  /** Цитата из данных кандидата, найденная во входе буквально. */
  quote?: string | undefined;
  /** Откуда вердикт: пачка оценки, страница сайта, память, сбой. */
  source: 'batch' | 'site' | 'memory' | 'failure';
}

/** Ранги вердикта для порядка списка (E1): меньше - выше. */
export const VERDICT_RANK_CONFIRMED = 0;
export const VERDICT_RANK_SAME_UNSURE = 1;
export const VERDICT_RANK_SIMILAR = 2;
export const VERDICT_RANK_CONTRADICTS = 3;
export const VERDICT_RANK_UNKNOWN = 4;
/** `foreign` не показывается никогда и в ранг списка не входит. */
export const VERDICT_RANK_FOREIGN = 5;

/** Шаг номера пачки при сравнении мест строк одного поставщика (E17). */
const MODEL_BATCH_STEP = 1_000_000;

/**
 * Ранг вердикта строки (E1): 0 - `same`, все названные признаки подтверждены (или их нет);
 * 1 - `same`, есть не указанные; 2 - `similar` без противоречий; 3 - `same`/`similar` с
 * противоречием названному признаку; 4 - `unknown` (и строка без вердикта, E10); 5 - `foreign`.
 */
export function verdictRankOf(entry: { verdict?: ShortlistVerdict | undefined }): number {
  const verdict = entry.verdict;
  if (verdict === undefined || verdict.verdict === 'unknown') return VERDICT_RANK_UNKNOWN;
  if (verdict.verdict === 'foreign') return VERDICT_RANK_FOREIGN;
  const states = (verdict.traits ?? []).map((item) => item.state);
  if (states.includes('contradicts')) return VERDICT_RANK_CONTRADICTS;
  if (verdict.verdict === 'similar') return VERDICT_RANK_SIMILAR;
  return states.includes('absent') ? VERDICT_RANK_SAME_UNSURE : VERDICT_RANK_CONFIRMED;
}

/** Строку можно показывать: не `foreign`. */
export function isShownVerdict(entry: { verdict?: ShortlistVerdict | undefined }): boolean {
  return verdictRankOf(entry) < VERDICT_RANK_FOREIGN;
}

const shortlistVerdictSchema: z.ZodType<ShortlistVerdict, z.ZodTypeDef, unknown> = z.object({
  verdict: z.enum(SHORTLIST_VERDICTS),
  differs: z.string().max(SHORTLIST_VERDICT_TEXT_MAX_CHARS).optional(),
  traits: z.array(z.object({
    trait: z.string().min(1).max(SHORTLIST_VERDICT_TEXT_MAX_CHARS),
    state: z.enum(SHORTLIST_TRAIT_STATES),
  })).max(SHORTLIST_VERDICT_MAX_TRAITS).optional(),
  quote: z.string().max(SHORTLIST_VERDICT_TEXT_MAX_CHARS).optional(),
  source: z.enum(['batch', 'site', 'memory', 'failure']),
});

/** Строка шорт-листа: поставщик, источники, по которым он найден, и оценка. */
export interface ShortlistEntry extends SupplierDetails {
  supplierId: string;
  name: string;
  email?: string | undefined;
  sources: SupplierSource[];
  score: number;
  references: string[];
  /**
   * Поставщика назвал сотрудник в заявке или сообщении: строка добавлена вне лимита
   * ранжирования (иначе дорогой названный поставщик вытеснялся дешёвыми и его нельзя было
   * выбрать, бой 29.10). В списке идёт первой с пометкой «вы указали».
   */
  namedByManager?: true | undefined;
  /**
   * Карточка названного сотрудником поставщика со статусом «не работаем»: автоматически такие
   * исключаются, но по прямому указанию сотрудника строка остаётся, с пометкой в списке.
   */
  namedInactive?: true | undefined;
  /**
   * К какой из названных локаций отнесён поставщик (как назвал сотрудник); нет поля - локацию
   * не называли или поставщик в неё не попал. Ставит код при сборке шорт-листа.
   */
  locationGroup?: string | undefined;
  /**
   * Место поставщика не подтверждено при названной локации: «другой город: Пермь» или «город
   * не подтверждён» (разбор order/2466). Ставит код при сборке; у подтверждённых нет.
   */
  placeNote?: string | undefined;
  /** Почему модель взяла поставщика в список (коротко); нет - порядок дало правило. */
  rankReason?: string | undefined;
  /**
   * «Почему в списке», собранное кодом после обогащения (`withShortlistReasons`): в показе
   * вместо `rankReason` модели. Нет - запись сохранена раньше, показ соберёт её сам.
   */
  reason?: string | undefined;
  /** Проверка сайта перед показом (`checkShownSites`): открывается ли ссылка. */
  siteCheck?: SiteCheck | undefined;
  /**
   * Вердикт модели «тот же / похожий / чужой» для строки (.83, E1). Ставит оценка кандидатов
   * перед показом; нет поля - строку не оценивали. Код вердикт не меняет.
   */
  verdict?: ShortlistVerdict | undefined;
  /** Место в порядке ответа оценки (E17), внутри одной пачки; 0 - лучшая. */
  modelOrder?: number | undefined;
  /** Номер пачки оценки (E17). */
  modelBatch?: number | undefined;
  /** Сквозное место по порядку модели (E17): считает `stampModelPlaces`; нет - порядок по рангу. */
  modelPlace?: number | undefined;
  /**
   * Виды поставщика из карточки (п.9, 01.12.2026). Пусто - карточки нет или вид в ней не
   * указан, в показе «вид не указан»; поля нет - карточку не прочитали (сбой, прежняя запись).
   */
  kinds?: SupplierKind[] | undefined;
  /**
   * Агент определял вид карточки без вида при составлении шорт-листа и не определил: сомнение
   * или признаков нет (patch-143, Z6). В карточку ничего не записано; строка показывает «вид не
   * определён». Нет поля - вид в карточке есть, найден или не определялся.
   */
  kindUndetermined?: true | undefined;
  /**
   * Компания поставщика в Битрикс24 (задача 201): id из карточки базы. Нет - поставщика нет в
   * Битриксе (в показе «нет в Битрикс24»); поля нет и у строк из интернета и канала.
   */
  bitrixCompanyId?: string | undefined;
  /**
   * Результат сверки с Битриксом: true - у карточки есть компания, false - нет. Поля нет, если
   * карточку не читали (поставщик из интернета или канала, сбой чтения): метки в показе нет.
   */
  inBitrix?: boolean | undefined;
  /** Ссылка на компанию в Битриксе: строится при сборке из id и адреса портала. */
  bitrixUrl?: string | undefined;
  /** Предложения карточки, подходящие запросу (`matchOfferings`). */
  offerings?: ShortlistOffering[] | undefined;
  /** Поставщик наносит, но технология в заявке не названа: подобрать прайс не к чему. */
  technologyMissing?: true | undefined;
  /** Недостающее с сайта поставщика и отраслевых сайтов: дословные цитаты (п.9, п.4). */
  webDetails?: WebDetail[] | undefined;
  /** Проверка в интернете не закончена: не хватило времени хода или лимита. */
  unchecked?: UncheckedReason | undefined;
  /**
   * Сайт поставщика отдал заглушку вместо страниц (patch-147): сведений с него нет, сотрудник
   * смотрит сам. Прежняя версия поле молча отбрасывает (схема не строгая) - откат безопасен.
   */
  siteBlocked?: SiteBlock | undefined;
  /**
   * R14: главный складской поставщик без цен по позиции, сайт прочитан, нужного товара на нём
   * не нашли. Строка остаётся в списке и говорит об этом прямо, а не пропадает молча.
   */
  siteProductMissing?: true | undefined;
}

/** Предел длины строки «Почему в списке», собранной кодом. */
export const SHORTLIST_CODE_REASON_MAX_CHARS = 600;
/** Предел длины адреса проверенного сайта. */
const SITE_CHECK_URL_MAX_CHARS = 300;

/** Исход проверки сайта: открывается, не открывается или проверить не удалось. */
export const SITE_CHECK_STATUSES = ['ok', 'broken', 'unknown'] as const;
export type SiteCheckStatus = (typeof SITE_CHECK_STATUSES)[number];

/** Проверенный сайт строки: адрес, который открывался (или проверялся), исход и время. */
export interface SiteCheck {
  /** Абсолютный адрес: у сайта без схемы - тот вариант (https/http), что открылся. */
  url: string;
  status: SiteCheckStatus;
  /** Откуда сайт: карточка базы или найденный обогащением из интернета. */
  origin: 'card' | 'web';
  checkedAt: string;
}
const siteCheckSchema: z.ZodType<SiteCheck, z.ZodTypeDef, unknown> = z.object({
  url: z.string().min(1).max(SITE_CHECK_URL_MAX_CHARS),
  status: z.enum(SITE_CHECK_STATUSES),
  origin: z.enum(['card', 'web']),
  checkedAt: z.string().min(1),
});
const shortlistEntrySchema: z.ZodType<ShortlistEntry, z.ZodTypeDef, unknown> = z.object({
  supplierId: z.string().min(1),
  name: z.string().min(1),
  email: z.string().min(1).optional(),
  sources: z.array(z.enum(SUPPLIER_SOURCES)).min(1),
  score: z.number(),
  references: z.array(z.string()),
  namedByManager: z.literal(true).optional(),
  namedInactive: z.literal(true).optional(),
  locationGroup: z.string().min(1).optional(),
  placeNote: z.string().min(1).optional(),
  rankReason: z.string().min(1).max(SHORTLIST_REASON_MAX_CHARS).optional(),
  reason: z.string().min(1).max(SHORTLIST_CODE_REASON_MAX_CHARS).optional(),
  siteCheck: siteCheckSchema.optional(),
  verdict: shortlistVerdictSchema.optional(),
  modelOrder: z.number().int().min(0).optional(),
  modelBatch: z.number().int().min(0).optional(),
  modelPlace: z.number().int().min(0).optional(),
  kinds: z.array(z.enum(SUPPLIER_KINDS)).optional(),
  kindUndetermined: z.literal(true).optional(),
  bitrixCompanyId: z.string().regex(/^[0-9]+$/u).optional(),
  inBitrix: z.boolean().optional(),
  bitrixUrl: z.string().url().optional(),
  offerings: z.array(shortlistOfferingSchema).optional(),
  technologyMissing: z.literal(true).optional(),
  webDetails: z.array(webDetailSchema).optional(),
  unchecked: z.enum(UNCHECKED_REASONS).optional(),
  siteBlocked: z.enum(SITE_BLOCKS).optional(),
  siteProductMissing: z.literal(true).optional(),
  ...supplierDetailsShape,
});

/** Запись, у которой есть массив по ключу (для тихой чистки устаревших источников). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Чистка сохранённого шорт-листа от источников, которых больше нет (например, прежний
 * «community»): такие статусы отбрасываются, из строк убираются устаревшие источники, а строки,
 * найденные только ими, пропускаются. Остальные данные не меняются.
 */
function dropLegacySources(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const cleaned: Record<string, unknown> = { ...raw };
  if (Array.isArray(raw.sources)) {
    cleaned.sources = raw.sources.filter(
      (item) => !isRecord(item) || isSupplierSource(item.source),
    );
  }
  if (Array.isArray(raw.entries)) {
    cleaned.entries = raw.entries.flatMap((entry: unknown) => {
      if (!isRecord(entry) || !Array.isArray(entry.sources)) return [entry];
      const sources = entry.sources.filter(isSupplierSource);
      return sources.length === 0 ? [] : [{ ...entry, sources }];
    });
  }
  return cleaned;
}

/** Поля средней цены в прежних записях; по ним же узнаётся причина со сравнением с ней. */
const LEGACY_AVERAGE_KEYS = ['market', 'webMarket', 'telegramMarket'] as const;

/**
 * Шорт-лист, собранный до отмены средней цены (п.6, 01.12.2026). Сами поля средней отбросит
 * схема, а сохранённая «Почему в списке» сравнивала с ней цены («на 15% дешевле средней»),
 * поэтому убирается и она: показ соберёт причину заново по данным строки.
 */
function dropLegacyAverage(raw: unknown): unknown {
  if (!isRecord(raw) || !LEGACY_AVERAGE_KEYS.some((key) => key in raw)) return raw;
  if (!Array.isArray(raw.entries)) return raw;
  return {
    ...raw,
    entries: raw.entries.map((entry: unknown) => {
      if (!isRecord(entry)) return entry;
      const { reason: _reason, ...rest } = entry;
      return rest;
    }),
  };
}

/** Состояние источника в шорт-листе: ok, недоступен или вообще не запрашивался. */
export interface SourceStatus {
  source: SupplierSource;
  status: 'ok' | 'unavailable' | 'not_searched';
  reason?: string | undefined;
}
const sourceStatusSchema: z.ZodType<SourceStatus, z.ZodTypeDef, unknown> = z.object({
  source: z.enum(SUPPLIER_SOURCES),
  status: z.enum(['ok', 'unavailable', 'not_searched']),
  reason: z.string().optional(),
});

/** Предложенный менеджеру шорт-лист по заявке (из него менеджер выбирает адресатов). */
export interface ShortlistProposal {
  requestId: string;
  /** Отпечаток состава: меняется, если состав или статусы источников изменились. */
  version: string;
  createdAt: string;
  /** Тред менеджера по закупу, куда уходят вопрос, напоминание. */
  managerThreadId: string;
  entries: ShortlistEntry[];
  /** Сколько кандидатов не вошло из-за ограничения размера. */
  truncated: number;
  sources: SourceStatus[];
  /**
   * Сколько кандидатов сравнивалось по критериям (срок, цена, рейтинг) и чем упорядочен
   * список: `model` - порядок дала модель, `rule` - правило кода. Нет в записях, сохранённых
   * до появления полей.
   */
  compared?: number | undefined;
  orderMethod?: ShortlistOrderMethod | undefined;
  /**
   * Вид запроса, по которому построен список (решение владельца 08.12.2026): «ещё 10» строит
   * следующие страницы по нему же, показ объясняет выбор. Нет у записей, сохранённых раньше.
   */
  supplyKind?: RequestSupplyKindDecision | undefined;
  /**
   * Место, которое требовала заявка («в Екатеринбурге»): по нему шапка списка говорит, что
   * подтверждённых в этом месте нет. Нет - место не требовали или запись сохранена раньше.
   */
  placeWhere?: string | undefined;
  /** Названия поставщиков, исключённых отказом сотрудника по заявке (строка «исключены»). */
  excludedNames?: string[] | undefined;
  /** Id отклонённых поставщиков: исключение идёт по ним, тёзки с другим id остаются. */
  excludedIds?: string[] | undefined;
  /**
   * Отказ от других регионов (R16): сколько поставщиков из других городов и сколько с
   * неподтверждённым городом или товаром скрыто. Поле есть - отказ действовал (даже при 0).
   */
  hiddenOther?: number | undefined;
  hiddenUnknown?: number | undefined;
  /** Отказ от готового (R29): сколько складских скрыто; поле есть - отказ действовал. */
  hiddenReady?: number | undefined;
  /** Поиск в интернете отверг все сайты и повтор не помог: строка «в интернете не нашли». */
  webAllRejected?: true | undefined;
  /** Проверка найденных сайтов не сработала (D20): строка «повторите запрос». */
  webCheckFailed?: true | undefined;
  /** F12: «тех же» нет ни одного, показаны ближайшие похожие: шапка «Тех же нет...». */
  noSame?: true | undefined;
}

/** Строка исключена отказом сотрудника: по id, а у записей без id отказов - по названию. */
export function isExcludedEntry(
  proposal: Pick<ShortlistProposal, 'excludedNames' | 'excludedIds'>,
  entry: Pick<ShortlistEntry, 'supplierId' | 'name'>,
): boolean {
  if (proposal.excludedIds !== undefined) return proposal.excludedIds.includes(entry.supplierId);
  return (proposal.excludedNames ?? []).includes(entry.name);
}
export const shortlistProposalSchema: z.ZodType<ShortlistProposal, z.ZodTypeDef, unknown> =
  z.preprocess(
    (raw) => dropLegacyAverage(dropLegacySources(raw)),
    z.object({
      requestId: z.string().min(1),
      version: z.string().min(1),
      createdAt: z.string(),
      managerThreadId: z.string().min(1),
      entries: z.array(shortlistEntrySchema),
      truncated: z.number().int().nonnegative(),
      sources: z.array(sourceStatusSchema),
      compared: z.number().int().positive().optional(),
      orderMethod: z.enum(SHORTLIST_ORDER_METHODS).optional(),
      supplyKind: requestSupplyKindDecisionSchema.optional(),
      placeWhere: z.string().min(1).max(200).optional(),
      excludedNames: z.array(z.string().min(1)).optional(),
      excludedIds: z.array(z.string().min(1)).optional(),
      hiddenOther: z.number().int().nonnegative().optional(),
      hiddenUnknown: z.number().int().nonnegative().optional(),
      hiddenReady: z.number().int().nonnegative().optional(),
      webAllRejected: z.literal(true).optional(),
      webCheckFailed: z.literal(true).optional(),
      noSame: z.literal(true).optional(),
    }),
  );

/** Название для сравнения: без регистра, знаков, кавычек и юридической формы. */
export function normalizeSupplierName(name: string): string {
  const tokens = (name.toLowerCase().replaceAll('ё', 'е').match(NAME_TOKEN) ?? []).filter(
    (token) => token !== '',
  );
  const significant = tokens.filter((token) => !LEGAL_FORMS.has(token));
  return (significant.length > 0 ? significant : tokens).join(' ');
}

/** Соцсети, мессенджеры и файлообменники: страница там не бывает сайтом компании. */
const NON_SITE_DOMAINS: ReadonlySet<string> = new Set([
  'instagram.com', 'facebook.com', 'youtube.com', 'youtu.be', 'twitter.com', 'x.com',
  'linkedin.com', 'tiktok.com', 'pinterest.com', 'wa.me', 'whatsapp.com', 'telegram.org',
  'max.ru', 'dropbox.com', 'wetransfer.com', 'we.tl', 'mega.nz', 'mediafire.com', 'box.com',
  'onedrive.live.com', '1drv.ms', 'icloud.com', 'sendspace.com',
]);
/** Путь адреса, который ещё означает «весь сайт»: корень и главная страница. */
const SITE_ROOT_PATH = /^\/(?:index\.(?:html?|php))?$/iu;

/**
 * Регистрируемый домен сайта компании по адресу; портал, площадка, соцсеть, файлообменник и
 * не адрес - `undefined`. `rootOnly` - адрес должен вести на корень сайта (так записан сайт
 * карточки: адрес со страницей внутри чужого сайта сайтом компании не считается).
 */
export function ownSiteDomain(raw: string | undefined, rootOnly = false): string | undefined {
  const text = raw?.trim() ?? '';
  if (text === '') return undefined;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//iu.test(text) ? text : `https://${text}`);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  if (rootOnly && (!SITE_ROOT_PATH.test(url.pathname) || url.search !== '')) return undefined;
  const domain = registrableDomain(url.hostname);
  if (domain === '' || !domain.includes('.')) return undefined;
  if (NON_SITE_DOMAINS.has(domain) || isPortalHost(domain) || isMarketplaceSite(domain)) {
    return undefined;
  }
  return domain;
}

/**
 * Домен сайта -> единственная карточка базы с этим сайтом среди кандидатов. Домен у двух и
 * более карточек (или в `sharedDomains`: там это известно по всей базе) - владельца нет.
 */
function siteOwners(
  candidates: readonly SupplierCandidate[],
  sharedDomains: ReadonlySet<string>,
): Map<string, string> {
  const found = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    if (candidate.supplierId === undefined) continue;
    const domain = ownSiteDomain(candidate.website, true);
    if (domain === undefined || sharedDomains.has(domain)) continue;
    found.set(domain, (found.get(domain) ?? new Set()).add(candidate.supplierId));
  }
  const owners = new Map<string, string>();
  for (const [domain, ids] of found) {
    const [only] = ids;
    if (ids.size === 1 && only !== undefined) owners.set(domain, only);
  }
  return owners;
}

/** Почта целиком (адрес, не домен): общий домен, публичный или свой, признаком не является. */
const CONTACT_EMAIL =
  /(?<![\p{L}\d._%+-])[\p{L}\d._%+-]{1,64}@[\p{L}\d-]{1,63}(?:\.[\p{L}\d-]{1,63}){1,4}/gu;
/** Ссылки: цифры из адреса страницы телефоном не считаются. */
const CONTACT_URL = /https?:\/\/\S+/giu;
/** Цифры номера с пробелами, скобками, точками и дефисами; запятая разделяет номера. */
const CONTACT_PHONE = /(?<![\p{L}\d])\+?\d(?:[ \u00a0().‑–-]{0,3}\d){8,}(?!\d)/gu;
/** Полный российский номер после приведения; короткие и неполные не сравниваются. */
const FULL_PHONE = /^\+7[3-689]\d{9}$/u;

/** Ключи связи по контактам: точные адреса почты и полные номера телефонов. */
function contactKeys(candidate: SupplierCandidate): string[] {
  const text = `${candidate.email ?? ''} ; ${candidate.contacts ?? ''}`.replace(CONTACT_URL, ' ');
  const emails = (text.match(CONTACT_EMAIL) ?? []).map((email) => email.toLowerCase());
  const phones = (text.replace(CONTACT_EMAIL, ' ').match(CONTACT_PHONE) ?? [])
    .map((phone) => normalizePhone(phone))
    .filter((phone) => FULL_PHONE.test(phone));
  return [...new Set([...emails, ...phones])];
}

/** Контакт -> карточка базы, у которой он записан; контакт у нескольких карточек - `null`. */
function contactOwners(candidates: readonly SupplierCandidate[]): Map<string, string | null> {
  const owners = new Map<string, string | null>();
  for (const candidate of candidates) {
    const id = candidate.supplierId;
    if (id === undefined) continue;
    for (const key of contactKeys(candidate)) {
      const current = owners.get(key);
      owners.set(key, current === undefined || current === id ? id : null);
    }
  }
  return owners;
}

/**
 * Единственная карточка базы по контактам кандидата; разные карточки - ни одной. Страница
 * площадки, портала или агрегатора не связывается: контакт и цены там могут быть чужими.
 */
function contactOwnerOf(
  candidate: SupplierCandidate,
  owners: ReadonlyMap<string, string | null>,
): string | undefined {
  if (ownSiteDomain(candidate.reference) === undefined) return undefined;
  const found = new Set(contactKeys(candidate).flatMap((key) => owners.get(key) ?? []));
  const [only] = found;
  return found.size === 1 ? only : undefined;
}

/** Скобки без вложенных скобок. */
const PAREN_RE = /\(([^()]*)\)/gu;
/** «ТМ Бренд», «торговая марка Бренд» в скобках. */
const TRADEMARK_RE = /^(?:тм|t\.?\s?m\.?|торговая\s+марка)\s+(.+)$/iu;
/** Наименьшее число букв в имени-псевдониме. */
const MIN_ALIAS_LETTERS = 3;
/**
 * Основы слов, называющих вид организации, а не поставщика («Типография», «Студия», «Фабрика»):
 * одно такое слово вне скобок не имя карточки. Это виды организаций, не товары и не фирмы.
 */
const ORG_KIND_STEMS: readonly string[] = [
  'типограф', 'студи', 'фабрик', 'завод', 'мастерск', 'компани', 'ателье', 'цех', 'производств',
  'агентств', 'салон', 'магазин', 'центр', 'торгов', 'групп', 'холдинг', 'артел', 'предприяти',
  'организаци', 'корпораци', 'объединени', 'лаборатори', 'склад', 'база',
];

/** Состоит ли часть вне скобок только из слов вида организации и юрформ. */
function isGenericOutside(outside: string): boolean {
  const words = (outside.toLowerCase().match(NAME_TOKEN) ?? []).filter(
    (word) => !LEGAL_FORMS.has(word),
  );
  return (
    words.length === 0 ||
    words.every((word) => ORG_KIND_STEMS.some((stem) => word.startsWith(stem)))
  );
}

/**
 * Другие имена одной карточки (для поиска дублей и сопоставления прайса): название целиком,
 * часть вне скобок, имена из скобок через запятую («Бренд (Имя, Имя2)») и «ТМ Бренд» в скобках.
 * Город, юрформа и пояснение товара в скобках («(полотенца)», «(российское представительство)»)
 * именем не считаются: единственное слово или фраза в скобках без запятой и без «ТМ» - не имя.
 */
export function supplierNameAliases(name: string): string[] {
  const found = [name];
  const outside = name.replace(PAREN_RE, ' ').replace(/\s+/gu, ' ').trim();
  // Общее слово с пояснением в скобках («Типография (5050.ru)») именем карточки не становится.
  if (outside !== '' && outside !== name && !isGenericOutside(outside)) found.push(outside);
  for (const match of name.matchAll(PAREN_RE)) {
    const items = (match[1] ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
    for (const item of items) {
      const mark = TRADEMARK_RE.exec(item);
      if (mark?.[1] !== undefined) found.push(mark[1]);
      else if (items.length >= 2) found.push(item);
    }
  }
  return found;
}

/** Нормализованные ключи имён карточки (без повторов и слишком коротких). */
export function supplierNameKeys(name: string): string[] {
  const keys = new Set<string>();
  for (const alias of supplierNameAliases(name)) {
    const key = normalizeSupplierName(alias);
    if ((key.match(/\p{L}/gu)?.length ?? 0) >= MIN_ALIAS_LETTERS) keys.add(key);
  }
  return [...keys];
}

/** Параметры слияния кандидатов. */
export interface MergeOptions {
  /** Сколько строк оставить в шорт-листе. */
  limit: number;
  /** Идентификатор для кандидата не из базы: детерминированный по нормализованному названию. */
  externalId: (normalizedName: string) => string;
  /** Сколько кандидатов сравнивать; по умолчанию `SHORTLIST_COMPARE_POOL`. */
  poolSize?: number | undefined;
  /** Названные сотрудником локации по порядку упоминания: их поставщики идут первыми. */
  locations?: readonly string[] | undefined;
  /**
   * Домены сайтов, которые в базе записаны у нескольких карточек (известно по всей базе, а не
   * только по кандидатам): веб-кандидат по такому домену к карточке не присоединяется.
   */
  sharedSiteDomains?: ReadonlySet<string> | undefined;
  /**
   * Фильтр по отказам сотрудника (R16, R29): возвращает причину, по которой строку нельзя
   * показывать («другой город», «готовое»), или `undefined`. Применяется ДО сортировки и
   * отсечения по пределу, поэтому скрытые не занимают места и не возвращаются на следующих
   * страницах; число скрытых по причинам - в `hidden`.
   */
  screen?: ((entry: ShortlistEntry) => string | undefined) | undefined;
}

interface Group {
  supplierId: string;
  name: string;
  email: string | undefined;
  status: CandidateStatus | undefined;
  sources: Set<SupplierSource>;
  score: number;
  /** Найден ли поставщик в нашей базе (есть `supplierId` у одного из кандидатов). */
  fromBase: boolean;
  references: string[];
  city: string | undefined;
  address: string | undefined;
  contacts: string | undefined;
  prices: Map<string, MarketPriceSample>;
  articles: MarketPriceSample[];
  webPrice: WebPrice | undefined;
  webPrices: MarketPriceSample[] | undefined;
  /** Лучший вердикт страницы сайта среди веб-кандидатов группы (ответ модели, не решение кода). */
  siteVerdict: ShortlistVerdict | undefined;
  /** В группе есть кандидат не из интернета: вердикт страницы к строке целиком не относится. */
  hasNonWebCandidate: boolean;
  leadTime: string | undefined;
  website: string | undefined;
  offerText: string | undefined;
  specialization: string | undefined;
  cardGroup: string | undefined;
  goodsUnchecked: boolean;
  /** Кандидаты группы без `siteProof` (обычные) и их пометки проверки сайта. */
  plainCandidates: number;
  siteProofs: Set<SiteProof>;
  siteProofNote: string | undefined;
  /** Лучшая точность среди кандидатов группы (`accuracy`); нет - критериев не было. */
  accuracy: number | undefined;
  accuracyGap: number | undefined;
  accuracyByGoods: number | undefined;
  definitionConfirmed: boolean;
  categoryConfirmed: boolean;
  priceNote: string | undefined;
  /** Лучшая точность находок с ценой: базы (и канала), сайта; без цены (`adoptAccuracy`). */
  baseAccuracy: GroupAccuracy | undefined;
  webAccuracy: GroupAccuracy | undefined;
  plainAccuracy: GroupAccuracy | undefined;
  /** Главная цена группы - цена находки сайта (она точнее цен базы). */
  webLead: boolean;
  /** Находки с ценой, но без оценки точности: базы (канала) и сайта. */
  baseUnrated: boolean;
  webUnrated: boolean;
  rating: number | null | undefined;
  ratingSource: RatingSource | undefined;
  ratingRationale: string | undefined;
  noContacts: true | undefined;
  fileOrigin: FileOrigin | undefined;
  /** Лучший по рангу вердикт кандидатов группы; чужой только если чужими были все (.83). */
  verdict: ShortlistVerdict | undefined;
  verdictRank: number;
  /** Место и пачка строки, давшей вердикт группе (E17). */
  modelOrder: number | undefined;
  modelBatch: number | undefined;
  /** Поля, чьё значение взято у веб-кандидата (см. `webFields` строки). */
  webFields: Set<WebField>;
  /** Сайт и срок группы, взятые у карточки с пометкой «из интернета» (`cardWebMarks`). */
  cardWebMarks: Set<CardWebMarkField>;
  /** Поля, чьё значение взято у кандидата из Telegram-канала (см. `telegramFields` строки). */
  telegramFields: Set<TelegramField>;
}

/** Результат слияния. */
export interface MergeOutcome {
  /** Показанные строки: пул, упорядоченный правилом кода (без модели), не больше `limit`. */
  entries: ShortlistEntry[];
  /**
   * Пул для сравнения (до `poolSize` кандидатов, с гарантированными местами веба) в порядке
   * ярусного ранжирования; нет поля - кандидатов нет. Модель упорядочивает именно его.
   */
  pool?: ShortlistEntry[] | undefined;
  /** Сколько активных кандидатов не показано (из пула и сверх него). */
  truncated: number;
  /** Сколько поставщиков исключено, потому что у карточки статус «не работаем» (нет - 0). */
  excludedInactive?: number | undefined;
  /** Сколько строк скрыл фильтр `screen`, по причинам; нет поля - фильтра не было. */
  hidden?: Record<string, number> | undefined;
}

/**
 * Объединить кандидатов источников в шорт-лист без участия модели: дедупликация по поставщику
 * (id из базы либо нормализованное название), у каждого перечислены источники. Ярусное
 * ранжирование (база с ценами, база по карточке, веб; внутри яруса - больше источников,
 * «действующий» выше «нового», оценка, e-mail, название) только отбирает пул сравнения до
 * `poolSize` с гарантированными `webMinSlots` местами веба. Показ упорядочен по критериям
 * владельца (`compareByCriteria`: срок, цена, рейтинг), при равенстве - по ярусу; модель
 * может переупорядочить `pool` сама. Поставщик, у которого хоть один источник назвал статус
 * «не работаем», в шорт-лист не попадает (и не вытесняется внешним кандидатом с тем же
 * названием); число таких - в `excludedInactive`. Недоступные источники кандидатов не дают.
 * Результат ограничен `limit`.
 */
export function mergeCandidates(
  results: readonly SourceResult[],
  options: MergeOptions,
): MergeOutcome {
  const groups = new Map<string, Group>();
  const byName = new Map<string, Group>();
  const pairs = results
    .filter((result) => result.status === 'ok')
    .flatMap((result) =>
      result.candidates
        // .83, E1: чужая строка (вердикт foreign) не участвует в слиянии вовсе: её цены, город,
        // цитата не попадают ни в текст, ни в xlsx, ни в «ещё N»; видна лучшая по рангу строка.
        .filter((candidate) => verdictRankOf(candidate) !== VERDICT_RANK_FOREIGN)
        .map((candidate) => ({ source: result.source, candidate })),
    );
  // Сначала поставщики из базы: внешние кандидаты с тем же названием присоединяются к ним.
  const fromBase = (pair: { candidate: SupplierCandidate }): number =>
    Number(pair.candidate.supplierId !== undefined);
  pairs.sort((a, b) => fromBase(b) - fromBase(a));
  // Одно название у нескольких карточек: строка канала без карточки ни к одной не клеится.
  const cardsOfName = new Map<string, Set<string>>();
  for (const { candidate } of pairs) {
    if (candidate.supplierId === undefined) continue;
    const name = normalizeSupplierName(candidate.name);
    cardsOfName.set(name, (cardsOfName.get(name) ?? new Set()).add(candidate.supplierId));
  }
  // Веб-кандидат, чья страница лежит на сайте карточки базы, - та же компания: присоединяется к
  // карточке по домену (название у сайта и у карточки часто разное). Данные карточки остаются,
  // сведения веба берутся только в пустые поля и несут пометку «из интернета».
  const ownerOfSite = siteOwners(
    pairs.map((pair) => pair.candidate),
    options.sharedSiteDomains ?? new Set(),
  );
  // Сайт у карточки и в интернете бывает разным: тогда связывает точный телефон или почта.
  const ownerOfContact = contactOwners(pairs.map((pair) => pair.candidate));
  for (const { source, candidate } of pairs) {
    const normalized = normalizeSupplierName(candidate.name);
    const siteOwner =
      source === 'web' && candidate.supplierId === undefined
        ? ownerOfSite.get(ownSiteDomain(candidate.reference) ?? '')
        : undefined;
    const doubtful =
      source === 'telegram' &&
      candidate.supplierId === undefined &&
      (cardsOfName.get(normalized)?.size ?? 0) > 1;
    const supplierId =
      candidate.supplierId ??
      siteOwner ??
      (doubtful ? undefined : byName.get(normalized)?.supplierId) ??
      (source === 'web' ? contactOwnerOf(candidate, ownerOfContact) : undefined) ??
      options.externalId(normalized);
    let group = groups.get(supplierId);
    if (group === undefined) {
      group = {
        supplierId,
        name: candidate.name,
        // Почта берётся ниже вместе с происхождением (`adoptField`): прежний `??=` тот же.
        email: undefined,
        status: undefined,
        sources: new Set(),
        score: 0,
        fromBase: false,
        references: [],
        city: undefined,
        address: undefined,
        contacts: undefined,
        prices: new Map(),
        articles: [],
        webPrice: undefined,
        webPrices: undefined,
        siteVerdict: undefined,
        hasNonWebCandidate: false,
        leadTime: undefined,
        website: undefined,
        offerText: undefined,
        specialization: undefined,
        cardGroup: undefined,
        goodsUnchecked: false,
        plainCandidates: 0,
        siteProofs: new Set(),
        siteProofNote: undefined,
        accuracy: undefined,
        accuracyGap: undefined,
        accuracyByGoods: undefined,
        definitionConfirmed: false,
        categoryConfirmed: false,
        priceNote: undefined,
        baseAccuracy: undefined,
        webAccuracy: undefined,
        plainAccuracy: undefined,
        webLead: false,
        baseUnrated: false,
        webUnrated: false,
        rating: undefined,
        ratingSource: undefined,
        ratingRationale: undefined,
        noContacts: undefined,
        fileOrigin: undefined,
        verdict: undefined,
        verdictRank: Number.POSITIVE_INFINITY,
        modelOrder: undefined,
        modelBatch: undefined,
        webFields: new Set(),
        cardWebMarks: new Set(),
        telegramFields: new Set(),
      };
      groups.set(supplierId, group);
    }
    if (!doubtful) byName.set(normalized, group);
    group.sources.add(source);
    group.score = Math.max(group.score, candidate.score);
    group.fromBase ||= candidate.supplierId !== undefined;
    adoptAccuracy(group, candidate, source);
    // Происхождение полей: пометка «ИЗ ИНТЕРНЕТА» ставится только тем полям, значение которых
    // группа взяла именно у веб-кандидата (у базы поле уже есть - остаётся без пометки);
    // «из Telegram-канала» - по тому же правилу для кандидата канала.
    const fromWeb = candidateWebFields(source, candidate);
    const fromTelegram = candidateTelegramFields(source, candidate);
    const origin = (field: AdoptedField): FieldOrigin => {
      if ((fromWeb as ReadonlySet<string>).has(field)) return 'web';
      return (fromTelegram as ReadonlySet<string>).has(field) ? 'telegram' : undefined;
    };
    adoptField(group, 'email', candidate.email, origin('email'));
    adoptField(group, 'city', candidate.city, origin('city'));
    adoptField(group, 'address', candidate.address, origin('address'));
    adoptField(group, 'contacts', candidate.contacts, origin('contacts'));
    group.webPrice ??= candidate.webPrice;
    group.webPrices ??= candidate.webPrices;
    if (source !== 'web') group.hasNonWebCandidate = true;
    else if (candidate.siteVerdict !== undefined) {
      const current = group.siteVerdict;
      const order = (value: ShortlistVerdict): number =>
        SITE_VERDICT_PREFERENCE.indexOf(value.verdict);
      if (current === undefined || order(candidate.siteVerdict) < order(current)) {
        group.siteVerdict = candidate.siteVerdict;
      }
    }
    group.noContacts ??= candidate.noContacts;
    group.fileOrigin ??= candidate.fileOrigin;
    // Кандидат без вердикта - ранг «не определено»: он не даёт группе стать «чужой».
    const candidateRank = verdictRankOf(candidate);
    // Тот же ранг у двух строк поставщика - берётся строка с лучшим местом (пачка, затем порядок).
    const placeOf = (batch: number | undefined, order: number | undefined): number =>
      order === undefined ? Number.POSITIVE_INFINITY : (batch ?? 0) * MODEL_BATCH_STEP + order;
    const better =
      candidateRank === group.verdictRank &&
      placeOf(candidate.modelBatch, candidate.modelOrder) <
        placeOf(group.modelBatch, group.modelOrder);
    if (candidateRank < group.verdictRank || better) {
      group.verdict = candidate.verdict;
      group.verdictRank = candidateRank;
      group.modelOrder = candidate.modelOrder;
      group.modelBatch = candidate.modelBatch;
    }
    const hadLeadTime = group.leadTime !== undefined;
    adoptField(group, 'leadTime', candidate.leadTime, origin('leadTime'));
    // Пометка карточки идёт за значением: срок взят у этого кандидата - и пометка его.
    if (!hadLeadTime) markCardWebField(group, candidate, 'leadTime');
    // Сайт и специализация идут только из карточки базы: у них нет пометки происхождения, а
    // веб-кандидат их и не ставит (сайт веб-кандидата - `reference`, поле `site` в `webFields`).
    if (source !== 'web') {
      if (group.website === undefined) markCardWebField(group, candidate, 'website');
      group.website ??= candidate.website;
      group.offerText ??= candidate.offerText;
      group.specialization ??= candidate.specialization;
      group.cardGroup ??= candidate.cardGroup;
      group.goodsUnchecked ||= candidate.goodsUnchecked === true;
      if (candidate.siteProof === undefined) group.plainCandidates += 1;
      else {
        group.siteProofs.add(candidate.siteProof);
        group.siteProofNote ??= candidate.siteProofNote;
      }
      group.definitionConfirmed ||= candidate.definitionConfirmed === true;
      group.categoryConfirmed ||= candidate.categoryConfirmed === true;
      group.priceNote ??= candidate.priceNote;
    }
    // D30: проверка по заголовку найденной страницы (интернет-кандидат): товар назван, цвет и объём
    // подтверждены. Она доходит до строки и при слиянии с карточкой базы; обычных кандидатов не считает.
    if (source === 'web' && candidate.siteProof !== undefined) {
      group.siteProofs.add(candidate.siteProof);
      group.siteProofNote ??= candidate.siteProofNote;
    }
    // Рейтинг, источник и обоснование берутся вместе из одного кандидата. Условие прежнее
    // (`??=`): пока оценки нет (undefined или null), её занимает следующий кандидат, в том
    // числе пустым значением; от этого зависит состав записи и отпечаток шорт-листа.
    if (group.rating === undefined || group.rating === null) {
      group.rating = candidate.rating;
      group.ratingSource = candidate.ratingSource;
      group.ratingRationale = candidate.ratingRationale;
    }
    // Происхождение цены хранится у самой цены: цены канала несут признак, даже если
    // источник его не поставил (кандидат источника `telegram` целиком из канала).
    for (const price of candidate.prices ?? []) {
      addPrice(group.prices, source === 'telegram' ? { ...price, fromTelegram: true } : price);
    }
    group.articles.push(...(candidate.articles ?? []));
    group.status = mergeStatus(group.status, candidate.status);
    if (candidate.reference !== undefined && !group.references.includes(candidate.reference)) {
      group.references.push(candidate.reference);
      if (fromWeb.has('site')) group.webFields.add('site');
    }
  }
  const all = [...groups.values()];
  const notInactive = all.filter((group) => group.status !== 'inactive');
  // .83, E1: `foreign` не показывается и не считается ни в пуле, ни в «ещё N».
  // Чужой и по вердикту страницы сайта (строка целиком из интернета, общего вердикта нет).
  const foreignBySite = (group: Group): boolean =>
    group.verdict === undefined &&
    !group.hasNonWebCandidate &&
    group.siteVerdict?.verdict === 'foreign';
  const active = notInactive.filter(
    (group) => group.verdictRank !== VERDICT_RANK_FOREIGN && !foreignBySite(group),
  );
  // E17: места по порядку модели считаются по всему набору групп: пул и показ видят один порядок.
  const namedLocations = options.locations ?? [];
  const stamped = stampModelPlaces(
    active.map((group) => toEntry(group)),
    namedLocations.length === 0 ? undefined : (entry) => locationIndexOf(entry, namedLocations),
  );
  const entryOf = new Map(active.map((group, at) => [group.supplierId, stamped[at] as ShortlistEntry]));
  const accuracyKeyOfGroup = (group: Group): number => {
    // Ключ считается по строке показа, а не по группе: у группы источники - множество, а не список.
    return accuracyKeyOf(entryOf.get(group.supplierId) ?? toEntry(group));
  };
  const tierOf = (group: Group): number => {
    const entry = entryOf.get(group.supplierId);
    return entry === undefined ? 0 : shortlistTierOf(entry);
  };
  // Порядок набора пула - по ярусам цен (база с подходящей ценой, веб с ценой, похожие товары,
  // без цены): фиксированных мест веба нет, он добирает то, чего не хватило базе (решение
  // владельца, этап 135). Внутри яруса - больше источников, «действующий» выше «нового».
  const locations = options.locations ?? [];
  // Фильтр по отказам сотрудника - до сортировки и отсечения по пределу (R16, R29).
  const hidden: Record<string, number> = {};
  const visible =
    options.screen === undefined
      ? active
      : active.filter((group) => {
          const reason = options.screen?.(entryOf.get(group.supplierId) ?? toEntry(group));
          if (reason !== undefined) hidden[reason] = (hidden[reason] ?? 0) + 1;
          return reason === undefined;
        });
  const ranked = visible.sort(
    (a, b) =>
      // Топ собирается из базы, канал добирает места после неё, интернет - после канала
      // (решение владельца 01.12.2026): в том же порядке источники идут в пул, чтобы при его
      // обрезке канал не вытеснил базу, а интернет - канал. Внутри источника первыми идут
      // названные локации, чтобы их поставщики не отсеялись.
      // D5 (19.12): первый ключ - точность по критериям запроса, источник - второй.
      accuracyKeyOfGroup(a) - accuracyKeyOfGroup(b) ||
      groupSourceRank(a) - groupSourceRank(b) ||
      Number(b.fromBase) - Number(a.fromBase) ||
      locationIndexOf(a, locations) - locationIndexOf(b, locations) ||
      fileOriginRank(a) - fileOriginRank(b) ||
      tierOf(b) - tierOf(a) ||
      // Внутри яруса поставщик с карточкой в базе выше веб-кандидата (в хвосте без цен тоже).
      Number(b.fromBase) - Number(a.fromBase) ||
      b.sources.size - a.sources.size ||
      statusRank(b.status) - statusRank(a.status) ||
      b.score - a.score ||
      Number(b.email !== undefined) - Number(a.email !== undefined) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  const poolLimit = options.poolSize ?? SHORTLIST_COMPARE_POOL;
  const pool = ranked
    .slice(0, poolLimit)
    .map((group) => entryOf.get(group.supplierId) ?? toEntry(group));
  // Без модели порядок даёт правило; с моделью шорт-лист пересоберёт её ответ (по тем же ярусам).
  const kept = orderShortlistByRule(pool, options.limit, locations, poolLimit);
  return {
    entries: kept,
    ...(pool.length === 0 ? {} : { pool }),
    truncated: ranked.length - kept.length,
    ...(options.screen === undefined ? {} : { hidden }),
    ...(all.length > notInactive.length
      ? { excludedInactive: all.length - notInactive.length }
      : {}),
  };
}

/**
 * Итог проверки сайта по группе: обычное доказательство другого кандидата (строка прайса, точная
 * категория) не ухудшается `similar`; `exact` его повышает. Без обычного доказательства:
 * exact, затем similar. Проверки не было - `undefined`.
 */
function siteProofOfGroup(group: Group): SiteProof | undefined {
  if (group.siteProofs.has('exact')) return 'exact';
  if (group.plainCandidates > 0) return undefined;
  return group.siteProofs.has('similar') ? 'similar' : undefined;
}

/** Строка шорт-листа из группы слияния. */
function toEntry(group: Group): ShortlistEntry {
  return {
    supplierId: group.supplierId,
    name: group.name,
    ...(group.email === undefined ? {} : { email: group.email }),
    sources: SUPPLIER_SOURCES.filter((source) => group.sources.has(source)),
    score: group.score,
    references: group.references,
    ...(group.city === undefined ? {} : { city: group.city }),
    ...(group.address === undefined ? {} : { address: group.address }),
    ...(group.contacts === undefined ? {} : { contacts: group.contacts }),
    ...(group.prices.size === 0 ? {} : { prices: [...group.prices.values()] }),
    ...(group.articles.length === 0 ? {} : { articles: pickArticles(group.articles) }),
    ...(group.webPrice === undefined ? {} : { webPrice: group.webPrice }),
    ...(group.webPrices === undefined ? {} : { webPrices: group.webPrices }),
    // Вердикт страницы идёт в строку, только если вся строка - из интернета: у строки с карточкой
    // базы вердикт даёт общая оценка кандидатов.
    ...(group.siteVerdict === undefined || group.hasNonWebCandidate
      ? {}
      : { verdict: group.siteVerdict }),
    ...(group.leadTime === undefined ? {} : { leadTime: group.leadTime }),
    ...(group.website === undefined ? {} : { website: group.website }),
    ...(group.offerText === undefined ? {} : { offerText: group.offerText }),
    ...(group.specialization === undefined ? {} : { specialization: group.specialization }),
    ...(group.cardGroup === undefined ? {} : { cardGroup: group.cardGroup }),
    // Пометка - только у строки без единой цены: цена из другого источника её снимает.
    ...(group.goodsUnchecked && !groupHasPrice(group) ? { goodsUnchecked: true as const } : {}),
    ...(siteProofOfGroup(group) === undefined ? {} : { siteProof: siteProofOfGroup(group) }),
    ...(siteProofOfGroup(group) === undefined || group.siteProofNote === undefined
      ? {}
      : { siteProofNote: group.siteProofNote }),
    ...(group.accuracy === undefined ? {} : { accuracy: group.accuracy }),
    ...(group.accuracyGap === undefined ? {} : { accuracyGap: group.accuracyGap }),
    ...(group.accuracyByGoods === undefined ? {} : { accuracyByGoods: group.accuracyByGoods }),
    ...(group.definitionConfirmed ? { definitionConfirmed: true as const } : {}),
    ...(group.categoryConfirmed ? { categoryConfirmed: true as const } : {}),
    ...(group.priceNote === undefined ? {} : { priceNote: group.priceNote }),
    ...(group.webLead && (group.prices.size > 0 || group.articles.length > 0)
      ? { webPriceLead: true as const }
      : {}),
    ...(group.rating === undefined ? {} : { rating: group.rating }),
    ...(group.ratingSource === undefined ? {} : { ratingSource: group.ratingSource }),
    ...(group.ratingRationale === undefined ? {} : { ratingRationale: group.ratingRationale }),
    ...(group.noContacts === undefined ? {} : { noContacts: group.noContacts }),
    ...(group.fileOrigin === undefined ? {} : { fileOrigin: group.fileOrigin }),
    ...(group.verdict === undefined ? {} : { verdict: group.verdict }),
    ...(group.modelOrder === undefined ? {} : { modelOrder: group.modelOrder }),
    ...(group.modelBatch === undefined ? {} : { modelBatch: group.modelBatch }),
    ...(group.webFields.size === 0
      ? {}
      : { webFields: WEB_FIELDS.filter((field) => group.webFields.has(field)) }),
    ...(group.cardWebMarks.size === 0
      ? {}
      : { cardWebMarks: CARD_WEB_MARK_FIELDS.filter((field) => group.cardWebMarks.has(field)) }),
    ...(telegramFieldsOfGroup(group).length === 0
      ? {}
      : { telegramFields: telegramFieldsOfGroup(group) }),
  };
}

/** Запомнить пометку карточки у поля, значение которого группа берёт у кандидата. */
function markCardWebField(
  group: Group,
  candidate: SupplierCandidate,
  field: CardWebMarkField,
): void {
  if (candidate[field] === undefined) return;
  if (candidate.cardWebMarks?.includes(field) === true) group.cardWebMarks.add(field);
}

/** Сайт или срок строки записан из интернета и человеком не проверен (`cardWebMarks`). */
export function isCardWebMarked(
  entry: Pick<ShortlistEntry, 'cardWebMarks'>,
  field: CardWebMarkField,
): boolean {
  return entry.cardWebMarks?.includes(field) === true;
}

/** Точность одной находки группы: ранг и расхождение объёма (нет - бесконечность). */
interface GroupAccuracy {
  rank: number;
  gap: number;
  /** Ранг без города, если город поднял `rank`. */
  goods?: number | undefined;
}

/** Лучше ли `a`, чем `b`: меньший ранг, при равном - меньшее расхождение объёма. */
function betterGroupAccuracy(a: GroupAccuracy, b: GroupAccuracy): boolean {
  return a.rank < b.rank || (a.rank === b.rank && a.gap < b.gap);
}

/** Точность «неизвестно» для находки с ценой, у которой оценки нет (названный поставщик). */
const UNKNOWN_GROUP_ACCURACY: GroupAccuracy = { rank: 1, gap: Number.POSITIVE_INFINITY };

/**
 * Точность группы - лучшая среди находок С ЦЕНОЙ (решение владельца D5: точное совпадение выше
 * похожего), и главной ценой строки становится цена этой находки (`shownPricesOf`). Лучшая у базы
 * или канала - порядок цен прежний (база, затем сайт); лучшая строго у сайта - строка помечена
 * `webPriceLead`. При равной точности выбор прежний (база). Находка без цены точность группы с
 * ценами не повышает: она считается, только когда цен у группы нет. Находка базы с ценой, но без
 * оценки (поставщик назван сотрудником), для сравнения «неизвестна», а не «никакая»: сайт ведёт
 * вперёд, только если строго лучше. Цена - это и строки прайса, и артикулы. От порядка находок не
 * зависит. Критериев в запросе нет ни у кого - ничего не ставится.
 */
function adoptAccuracy(group: Group, candidate: SupplierCandidate, source: SupplierSource): void {
  const priced =
    (candidate.prices?.length ?? 0) > 0 ||
    (candidate.articles?.length ?? 0) > 0 ||
    (candidate.webPrices?.length ?? 0) > 0 ||
    candidate.webPrice !== undefined;
  const isWeb = source === 'web';
  if (candidate.accuracy === undefined) {
    if (priced && isWeb) group.webUnrated = true;
    else if (priced) group.baseUnrated = true;
  } else {
    const next: GroupAccuracy = {
      rank: candidate.accuracy,
      gap: candidate.accuracyGap ?? Number.POSITIVE_INFINITY,
      goods: candidate.accuracyByGoods,
    };
    const slot = !priced ? 'plainAccuracy' : isWeb ? 'webAccuracy' : 'baseAccuracy';
    const known = group[slot];
    if (known === undefined || betterGroupAccuracy(next, known)) group[slot] = next;
  }
  const rated = group.baseAccuracy ?? group.webAccuracy ?? group.plainAccuracy;
  if (rated === undefined) return;
  const base = group.baseAccuracy ?? (group.baseUnrated ? UNKNOWN_GROUP_ACCURACY : undefined);
  const web = group.webAccuracy ?? (group.webUnrated ? UNKNOWN_GROUP_ACCURACY : undefined);
  group.webLead =
    group.webAccuracy !== undefined &&
    web !== undefined &&
    (base === undefined || betterGroupAccuracy(web, base));
  const shown = base === undefined && web === undefined ? group.plainAccuracy : group.webLead ? web : base;
  if (shown === undefined) return;
  group.accuracy = shown.rank;
  group.accuracyGap = Number.isFinite(shown.gap) ? shown.gap : undefined;
  group.accuracyByGoods = shown.goods;
}

/** Есть ли у группы хоть одна цена (прайс, страница сайта). */
function groupHasPrice(group: Group): boolean {
  return (
    group.prices.size > 0 || group.webPrice !== undefined || (group.webPrices?.length ?? 0) > 0
  );
}

/** Поля группы из канала в порядке перечня; «цены» - если хоть одна цена группы из канала. */
function telegramFieldsOfGroup(group: Group): TelegramField[] {
  return TELEGRAM_FIELDS.filter((field) =>
    field === 'prices'
      ? [...group.prices.values()].some((price) => price.fromTelegram === true)
      : group.telegramFields.has(field),
  );
}

/**
 * Ранг источника группы для набора пула: карточка или подсказка базы, затем Telegram-канал,
 * затем интернет (тот же порядок, что у показа, см. `sourceRankOf`).
 */
function groupSourceRank(group: Group): SourceRank {
  return group.fromBase ? SOURCE_RANKS.base : sourceRankOf({ sources: [...group.sources] });
}

/** Строковые поля группы, которые берутся у кандидата «первое непустое» и помечаются. */
type AdoptedField = 'email' | 'city' | 'address' | 'contacts' | 'leadTime';

/** Откуда взято значение поля: из интернета, из Telegram-канала или своё (база). */
type FieldOrigin = 'web' | 'telegram' | undefined;

/**
 * Взять значение у кандидата, если у группы его ещё нет (прежнее `??=`), и запомнить, откуда
 * оно: из интернета или из канала, когда кандидат отнёс поле к своим помеченным полям.
 */
function adoptField(
  group: Group,
  field: AdoptedField,
  value: string | undefined,
  origin: FieldOrigin,
): void {
  if (group[field] !== undefined || value === undefined) return;
  group[field] = value;
  if (origin === 'web') group.webFields.add(field);
  if (origin === 'telegram' && isTelegramField(field)) group.telegramFields.add(field);
}

/** Является ли поле одним из полей, которые помечаются как взятые из канала. */
function isTelegramField(field: string): field is TelegramField {
  return TELEGRAM_FIELDS.some((known) => known === field);
}

/** Абсолютная ссылка: только такая годится как «Сайт» (в `references` бывают и id документов). */
const SITE_URL = /^https?:\/\/\S+$/u;

/**
 * Поля веб-кандидата, взятые со страницы: заполненные город, адрес, контакты, почта, срок и
 * сайт (ссылка в `reference`). Вызывает тот, кто создаёт веб-кандидата, один раз; слияние и
 * показ только читают результат.
 */
export function webFieldsOfCandidate(candidate: SupplierCandidate): WebField[] {
  return presentWebFields(candidate, candidate.reference);
}

/** Какие из веб-полей заполнены у сведений; сайт - если дана абсолютная ссылка. */
function presentWebFields(
  details: Pick<SupplierCandidate, 'city' | 'address' | 'contacts' | 'email' | 'leadTime'>,
  siteReference: string | undefined,
): WebField[] {
  const present: Record<WebField, boolean> = {
    city: details.city !== undefined,
    address: details.address !== undefined,
    contacts: details.contacts !== undefined,
    email: details.email !== undefined,
    leadTime: details.leadTime !== undefined,
    site: siteReference !== undefined && SITE_URL.test(siteReference),
  };
  return WEB_FIELDS.filter((field) => present[field]);
}

/**
 * Веб-поля строки шорт-листа при показе. Явные `webFields` - как сохранены. Запись, сохранённая
 * до появления поля, у которой единственный источник - «web», выводится из заполненных сведений
 * (всё, что есть у веб-кандидата, найдено в сети; так же читает старые записи `mergeCandidates`).
 * Старая запись с базой и вебом вместе остаётся без вывода: чьё значение, не восстановить, а
 * пометить сведения базы как интернет было бы неверно.
 */
export function webFieldsOfEntry(entry: ShortlistEntry): readonly WebField[] {
  if (entry.webFields !== undefined) return entry.webFields;
  const webOnly = entry.sources.length > 0 && entry.sources.every((source) => source === 'web');
  if (!webOnly) return [];
  return presentWebFields(entry, entry.references.find((item) => SITE_URL.test(item)));
}

/**
 * Веб-поля кандидата при слиянии: явные `webFields`; запись источника «web», сохранённая до
 * появления поля, - выводится из заполненных сведений (всё, что у веб-кандидата есть, найдено
 * в интернете); кандидат базы - пусто.
 */
function candidateWebFields(
  source: SupplierSource,
  candidate: SupplierCandidate,
): ReadonlySet<WebField> {
  if (candidate.webFields !== undefined) return new Set(candidate.webFields);
  return new Set(source === 'web' ? webFieldsOfCandidate(candidate) : []);
}

/**
 * Поля кандидата из Telegram-канала: заполненные город, контакты, почта, срок и цены. Вызывает
 * тот, кто создаёт кандидата канала, один раз; слияние и показ только читают результат.
 */
export function telegramFieldsOfCandidate(
  candidate: Pick<SupplierCandidate, 'city' | 'contacts' | 'email' | 'leadTime' | 'prices'>,
): TelegramField[] {
  const present: Record<TelegramField, boolean> = {
    city: candidate.city !== undefined,
    contacts: candidate.contacts !== undefined,
    email: candidate.email !== undefined,
    leadTime: candidate.leadTime !== undefined,
    prices: (candidate.prices ?? []).length > 0,
  };
  return TELEGRAM_FIELDS.filter((field) => present[field]);
}

/**
 * Поля кандидата из канала при слиянии: явные `telegramFields`; запись источника «telegram»
 * без поля - выводится из заполненных сведений (всё, что у кандидата канала есть, найдено в
 * канале); кандидат другого источника - пусто.
 */
function candidateTelegramFields(
  source: SupplierSource,
  candidate: SupplierCandidate,
): ReadonlySet<TelegramField> {
  if (candidate.telegramFields !== undefined) return new Set(candidate.telegramFields);
  return new Set(source === 'telegram' ? telegramFieldsOfCandidate(candidate) : []);
}

/** Есть ли среди цен хоть одна точная (не приблизительная). */
export function hasExactPrice(prices: readonly MarketPriceSample[] | undefined): boolean {
  return (prices ?? []).some((price) => price.approximate !== true);
}

/** Ключ цены поставщика: позиция, валюта, единица (без регистра). */
function priceKey(price: MarketPriceSample): string {
  const unit = price.unit === undefined ? '' : normalizeUnit(price.unit);
  const parts = [price.item ?? '', price.currency, unit];
  return JSON.stringify(parts.map((part) => part.trim().toLowerCase()));
}

/**
 * Добавить цену поставщика; для одной позиции, валюты и единицы остаётся одна. Точная цена
 * важнее приблизительной, даже если та ниже: иначе чужой товар вытеснил бы нашу. Среди равных по
 * точности цена базы важнее цены канала даже при большей сумме (канал не подменяет базу и
 * её цены); затем самая низкая. Признак происхождения едет вместе с выигравшей ценой.
 */
function addPrice(prices: Map<string, MarketPriceSample>, price: MarketPriceSample): void {
  const key = priceKey(price);
  const known = prices.get(key);
  if (known === undefined) {
    prices.set(key, price);
    return;
  }
  const knownApproximate = known.approximate === true;
  const priceApproximate = price.approximate === true;
  const knownChannel = known.fromTelegram === true;
  const priceChannel = price.fromTelegram === true;
  const better =
    knownApproximate !== priceApproximate
      ? knownApproximate
      : knownChannel !== priceChannel
        ? knownChannel
        : price.amount < known.amount;
  if (better) prices.set(key, price);
}

function statusRank(status: CandidateStatus | undefined): number {
  return status === undefined ? 0 : STATUS_RANK[status];
}

/** «Не работаем» сильнее всего; затем «действующий»; «новый» - если других сведений нет. */
function mergeStatus(
  current: CandidateStatus | undefined,
  next: CandidateStatus | undefined,
): CandidateStatus | undefined {
  if (current === 'inactive' || next === 'inactive') return 'inactive';
  if (current === 'active' || next === 'active') return 'active';
  return current ?? next;
}

/** Выбор менеджера должен быть непустым подмножеством предложенного шорт-листа. */
export function validateShortlistSelection(
  selectedSupplierIds: readonly string[],
  proposal: ShortlistProposal,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (selectedSupplierIds.length === 0) {
    issues.push({ code: 'no_selection', message: 'Не выбран ни один поставщик.' });
  }
  const proposed = new Set(proposal.entries.map((entry) => entry.supplierId));
  for (const id of new Set(selectedSupplierIds)) {
    if (!proposed.has(id)) {
      issues.push({
        code: 'not_in_proposal',
        message: `Поставщик ${id} не предлагался в шорт-листе заявки ${proposal.requestId}.`,
      });
    }
  }
  return issues;
}

/** Откуда цена строки: прайс базы, Telegram-канал, страница сайта. */
export type ShownPriceOrigin = 'base' | 'telegram' | 'web';

/** Цена строки с источником; `main` - цена главной группы (см. `shownPricesOf`). */
export interface ShownPrice {
  price: MarketPriceSample;
  origin: ShownPriceOrigin;
  main: boolean;
}

const positionOf = (price: MarketPriceSample): string => price.item ?? '';

/**
 * ЕДИНАЯ точка выбора главной цены строки и порядка остальных: её вызывают показ (чат, xlsx),
 * «почему в списке», сравнение и всё, что берёт цены строки. `base` - цены базы, которые
 * показывает вызывающий (прайс или артикулы).
 *
 * Критериев в запросе нет (у строки нет `accuracy`) - всё как прежде: база, затем сайт, все цены
 * главные. Иначе главная группа - та, чья находка точнее (`webPriceLead`: сайт; иначе база, а
 * если базовых цен нет вовсе - сайт). Цены другой группы идут после главных и главную не
 * подменяют: главными они становятся только по позициям, которых у главной группы нет. Если у
 * базы есть артикулы, но цены не названы (цена по запросу), цены сайта главными не становятся:
 * неточная цена сайта не заменяет базу.
 */
export function shownPricesOf(
  entry: Pick<
    ShortlistEntry,
    'accuracy' | 'webPriceLead' | 'prices' | 'articles' | 'webPrice' | 'webPrices'
  >,
  base: readonly MarketPriceSample[] = entry.prices ?? [],
): ShownPrice[] {
  const own = base.map(
    (price): ShownPrice => ({
      price,
      origin: price.fromTelegram === true ? 'telegram' : 'base',
      main: true,
    }),
  );
  const web = webPricesOf(entry).map(
    (price): ShownPrice => ({ price, origin: 'web', main: true }),
  );
  if (entry.accuracy === undefined) return [...own, ...web];
  const baseExists = own.length > 0 || (entry.articles?.length ?? 0) > 0;
  const webLeads = web.length > 0 && (entry.webPriceLead === true || !baseExists);
  const lead = webLeads ? web : own;
  const rest = webLeads ? own : web;
  const covered = new Set(lead.map((item) => positionOf(item.price)));
  const fills = lead.length > 0 || !baseExists || webLeads;
  const demoted = rest.map((item) => ({
    ...item,
    main: fills && !covered.has(positionOf(item.price)),
  }));
  return [...lead, ...demoted];
}

/**
 * Цены веб-кандидата со страницы для показа и сравнения: по позициям (`webPrices`), у прежних
 * записей - одна цена без позиции (`webPrice`).
 */
export function webPricesOf(
  entry: Pick<SupplierDetails, 'webPrice' | 'webPrices'>,
): MarketPriceSample[] {
  if (entry.webPrices !== undefined) return entry.webPrices;
  return entry.webPrice === undefined ? [] : [entry.webPrice];
}
