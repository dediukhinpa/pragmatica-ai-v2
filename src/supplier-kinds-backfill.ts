import type { PgClient, PgRow } from '@business-ai/adapters';
import type { PriceItem } from './kit/domain/models';
import { technologiesOf } from './kit/domain/shortlist-profile';
import { AUTO_CONTACT_SOURCE_PREFIX } from './kit/domain/supplier-card';
import {
  SUPPLIER_KINDS,
  SUPPLIER_KIND_LABELS,
  type SupplierKind,
} from './kit/domain/supplier-card-full';

/**
 * Разовое проставление вида поставщика по данным базы (решение владельца 08.12.2026, п.2):
 * дальше вид правят вручную, поэтому скрипт заполняет только пустой вид и не трогает указанный
 * вручную, а повторный запуск ничего не меняет. По умолчанию пробный режим: только числа (без
 * названий и других сведений о поставщиках), запись - с `--apply`. Признаки:
 * - прайс с артикулами и остатками - складская продукция;
 * - папка прайса «2_Контрактная продукция» на диске - контрактная;
 * - «Персонификация» в пути к прайсу, виды нанесения в карточке и товарных группах - нанесение;
 * - дополнительно товарные группы, предложения карточки и адрес сайта.
 * Старый единственный вид (`supplier_kind`) не переносится (решение владельца 02.12).
 */

/** Правила: имя для отчёта и вид, который правило даёт. */
export const BACKFILL_RULES = [
  'prices_sku_stock',
  'prices_sku_only',
  'contract_folder',
  'personalization_folder',
  'card_personalization_types',
  'categories_branding',
  'categories_contract',
  'offerings',
  'website_branding',
  'website_contract',
] as const;
export type BackfillRule = (typeof BACKFILL_RULES)[number];

/**
 * Сколько строк с артикулом (без остатков) делают прайс складским: одна-две строки с номером
 * бывают и у прайса услуг, каталог готовой продукции - это десятки позиций.
 */
export const STOCK_SKU_MIN_ROWS = 10;

/** Подписи правил для отчёта владельцу. */
export const BACKFILL_RULE_LABELS: Readonly<Record<BackfillRule, string>> = {
  prices_sku_stock: 'прайс с артикулами и остатками -> складская',
  prices_sku_only: `прайс с артикулами без остатков (от ${STOCK_SKU_MIN_ROWS} строк) -> складская`,
  contract_folder: 'папка прайса «Контрактная продукция» -> контрактная',
  personalization_folder: '«Персонификация» в пути к прайсу -> нанесение',
  card_personalization_types: 'виды персонификации в карточке -> нанесение',
  categories_branding: 'нанесение в товарных группах -> нанесение',
  categories_contract: 'изготовление в товарных группах -> контрактная',
  offerings: 'предложения карточки (контрактная, нанесение)',
  website_branding: 'адрес сайта о нанесении -> нанесение',
  website_contract: 'адрес сайта о производстве -> контрактная',
};

/** Файл прайса поставщика: путь и сколько строк с артикулом, с артикулом и остатком. */
export interface PriceFileFacts {
  /** Путь файла на диске или в почте; нет - прайс без файла. */
  sourceFile: string | null;
  skuRows: number;
  skuStockRows: number;
}

/** Что о поставщике нужно правилам (никаких названий и контактов). */
export interface SupplierKindFacts {
  id: string;
  /** Уже указанные виды: непустые не трогаются. */
  kinds: readonly string[];
  categories: readonly string[];
  personalizationTypes: readonly string[];
  website: string | null;
  /** Виды предложений карточки (`offerings[].kind`). */
  offeringKinds: readonly string[];
  priceFiles: readonly PriceFileFacts[];
}

/** Папка контрактной продукции на диске Прагматики («2_Контрактная продукция»). */
const CONTRACT_FOLDER = /контрактн\p{L}*[\s_-]+продукц/iu;
/** Персонификация в пути («1 Персонификация_Сборка»): прайс исполнителя нанесения. */
const PERSONALIZATION_PATH = /персонифи|персонализ/iu;
/** Нанесение и изготовление словами в товарных группах. */
const CATEGORY_BRANDING =
  /нанесени|нанос|персонализ|персонифи|брендир|логотип|сувенирн\p{L}* печат/iu;
/**
 * Технологии полиграфии: типография печатает изделие целиком (как контрактное), это не
 * нанесение на чужой товар; в запросе такие формы тоже идут как контрактные.
 */
const PRINT_TECHNOLOGIES: ReadonlySet<string> = new Set(['offset', 'digital']);
const CATEGORY_CONTRACT = /контрактн|под заказ|изготовлени|производств|пошив|отшив/iu;
/** Слова в адресе сайта (латиница доменов): нанесение и производство. */
const SITE_BRANDING = /graver|gravir|nanesen|vyshiv|vishiv|tampo|shelko|sublim|embroider|engrav/iu;
const SITE_CONTRACT = /fabrik|zavod|proizvod|factory|manufactur/iu;

/** Столько товарных групп и больше: список - ассортимент продавца, а не перечень услуг. */
const SIDE_SERVICE_MIN_CATEGORIES = 5;
/** Доля групп с «нанесением», до которой оно - побочная услуга продавца товара. */
const SIDE_SERVICE_MAX_SHARE = 0.2;

/**
 * «Нанесение» - одна группа из многих (пример: 1 из 14): поставщик продаёт готовый товар и
 * предлагает нанесение дополнительно, исполнителем нанесения (`branding`) он не является.
 * Разбор 18.12: такой вид уводил складского поставщика из складской группы шорт-листа.
 */
export function brandingIsSideService(categories: readonly string[]): boolean {
  const total = categories.filter((item) => item.trim() !== '').length;
  if (total < SIDE_SERVICE_MIN_CATEGORIES) return false;
  const branding = categories.filter((item) => CATEGORY_BRANDING.test(item)).length;
  return branding / total <= SIDE_SERVICE_MAX_SHARE;
}

/** Вид каждого правила. */
const RULE_KIND: Readonly<Record<Exclude<BackfillRule, 'offerings'>, SupplierKind>> = {
  prices_sku_stock: 'stock',
  prices_sku_only: 'stock',
  contract_folder: 'contract',
  personalization_folder: 'branding',
  card_personalization_types: 'branding',
  categories_branding: 'branding',
  categories_contract: 'contract',
  website_branding: 'branding',
  website_contract: 'contract',
};

/** Итог по одному поставщику: виды в порядке перечня и сработавшие правила. */
export interface SupplierKindVerdict {
  kinds: SupplierKind[];
  rules: BackfillRule[];
}

/** Параметры правил. */
export interface BackfillOptions {
  /** Считать складским прайс с артикулами без остатков (по умолчанию да). */
  skuOnlyStock: boolean;
}

/** Является ли строка видом поставщика. */
function isSupplierKind(value: string): value is SupplierKind {
  return (SUPPLIER_KINDS as readonly string[]).includes(value);
}

/**
 * Виды поставщика по данным. Файл в папке «Персонификация» - прайс нанесения, даже если папка
 * лежит внутри «Контрактной продукции» («2_Контрактная продукция/1 Персонификация_Сборка»): там
 * исполнители нанесения, а не изготовители. Складским считается только прайс вне этих папок.
 */
export function supplierKindsFromFacts(
  facts: SupplierKindFacts,
  options: BackfillOptions,
): SupplierKindVerdict {
  const rules = new Set<BackfillRule>();
  for (const file of facts.priceFiles) {
    const path = file.sourceFile ?? '';
    if (PERSONALIZATION_PATH.test(path)) {
      rules.add('personalization_folder');
    } else if (CONTRACT_FOLDER.test(path)) {
      rules.add('contract_folder');
    } else if (file.skuStockRows > 0) {
      rules.add('prices_sku_stock');
    } else if (options.skuOnlyStock && file.skuRows >= STOCK_SKU_MIN_ROWS) {
      rules.add('prices_sku_only');
    }
  }
  if (facts.personalizationTypes.some((type) => type.trim() !== '')) {
    rules.add('card_personalization_types');
  }
  const categories = facts.categories.join('; ');
  const brandingTechnology = [...technologiesOf(categories)].some(
    (id) => !PRINT_TECHNOLOGIES.has(id),
  );
  if (
    (CATEGORY_BRANDING.test(categories) && !brandingIsSideService(facts.categories)) ||
    brandingTechnology
  ) {
    rules.add('categories_branding');
  }
  if (CATEGORY_CONTRACT.test(categories)) rules.add('categories_contract');
  const offered = facts.offeringKinds.filter(isSupplierKind);
  if (offered.length > 0) rules.add('offerings');
  const site = facts.website ?? '';
  if (SITE_BRANDING.test(site)) rules.add('website_branding');
  if (SITE_CONTRACT.test(site)) rules.add('website_contract');
  const kinds = new Set<SupplierKind>(offered);
  for (const rule of rules) {
    if (rule !== 'offerings') kinds.add(RULE_KIND[rule]);
  }
  return {
    kinds: SUPPLIER_KINDS.filter((kind) => kinds.has(kind)),
    rules: BACKFILL_RULES.filter((rule) => rules.has(rule)),
  };
}

/**
 * Правила, которых одних мало, чтобы писать вид без человека (patch-143, Z6: «только при
 * уверенном признаке, сомнение - не писать»). Артикулы без остатков бывают и у прайса услуг или
 * базовой контрактной продукции (разовый проход потому и выключает их `--no-sku-only`), а
 * «завод» и «фабрика» в адресе сайта носят и продавцы готового товара («фабрика подарков»).
 * Остальные правила опираются на то, что внёс человек (папки прайсов, поля карточки, товарные
 * группы), на остатки по артикулам или на технологию нанесения в самом адресе сайта.
 */
export const WEAK_BACKFILL_RULES: ReadonlySet<BackfillRule> = new Set<BackfillRule>([
  'prices_sku_only',
  'website_contract',
]);

/** Вид по уверенным признакам и вид в сомнении. */
export interface ConfidentKindVerdict {
  /** Виды уверенных правил: только их можно писать в карточку. */
  kinds: SupplierKind[];
  /** Сработавшие уверенные правила (для заметки-источника). */
  rules: BackfillRule[];
  /** Виды, которые дали только слабые правила: сомнение, не пишутся. */
  doubtful: SupplierKind[];
}

/**
 * Виды по тем же правилам эвристики 08.12, разделённые на уверенные и сомнительные. Вид,
 * который подтверждает хотя бы одно уверенное правило, уверенный; вид только из слабых правил -
 * сомнение. Артикулы без остатков считаются (как у разового прохода по умолчанию), но слабыми.
 */
export function confidentSupplierKinds(facts: SupplierKindFacts): ConfidentKindVerdict {
  const verdict = supplierKindsFromFacts(facts, { skuOnlyStock: true });
  const rules = verdict.rules.filter((rule) => !WEAK_BACKFILL_RULES.has(rule));
  const sure = new Set<SupplierKind>();
  for (const rule of rules) {
    if (rule === 'offerings') {
      for (const kind of facts.offeringKinds.filter(isSupplierKind)) sure.add(kind);
    } else {
      sure.add(RULE_KIND[rule]);
    }
  }
  return {
    kinds: SUPPLIER_KINDS.filter((kind) => sure.has(kind)),
    rules,
    doubtful: verdict.kinds.filter((kind) => !sure.has(kind)),
  };
}

/** Файлы прайсов поставщика для эвристики вида: строки с артикулом и с артикулом и остатком. */
export function priceFileFactsOf(items: readonly PriceItem[]): PriceFileFacts[] {
  const files = new Map<string, PriceFileFacts>();
  for (const item of items) {
    const key = item.sourceFile ?? '';
    const file = files.get(key) ?? {
      sourceFile: item.sourceFile ?? null,
      skuRows: 0,
      skuStockRows: 0,
    };
    if ((item.sku ?? '').trim() !== '') {
      file.skuRows += 1;
      if (item.stockQuantity !== undefined) file.skuStockRows += 1;
    }
    files.set(key, file);
  }
  return [...files.values()];
}

/**
 * Заметка-источник записанного вида: виды, сработавшие правила, кто определил (`origin` с
 * запятой и пробелом на конце; пусто - ночной проход) и дата.
 */
export function supplierKindNote(
  kinds: readonly SupplierKind[],
  rules: readonly BackfillRule[],
  origin: string,
  date: string,
): string {
  const kindsText = kinds.map((kind) => SUPPLIER_KIND_LABELS[kind]).join(', ');
  const rulesText = rules.map((rule) => BACKFILL_RULE_LABELS[rule]).join('; ');
  const source = `${AUTO_CONTACT_SOURCE_PREFIX}${origin}правила по данным базы (${rulesText})`;
  return `Вид поставщика: ${kindsText}. ${source}, ${date}`;
}

/** Итог прохода: только числа. */
export interface BackfillReport {
  total: number;
  /** Вид уже указан: карточка не трогается. */
  alreadySet: number;
  /** Без вида и без признаков: остаются без вида (в шорт-листе - в конце). */
  noSignals: number;
  /** Получат (получили) вид: по сочетаниям видов, ключ - виды через «+». */
  byKinds: Record<string, number>;
  /** Сколько карточек дало каждое правило. */
  byRule: Record<BackfillRule, number>;
  /** Сколько записано; в пробном режиме 0. */
  written: number;
  /** Вид появился между чтением и записью (поставили вручную): запись пропущена. */
  skippedChanged: number;
  apply: boolean;
}

/** Карточки поставщиков: id, виды, товарные группы, виды персонификации, сайт, предложения. */
const SUPPLIERS_SQL =
  'SELECT id, to_jsonb(supplier_kinds)::text AS kinds, to_jsonb(categories)::text AS categories, ' +
  'to_jsonb(personalization_types)::text AS personalization_types, website, ' +
  "COALESCE((SELECT jsonb_agg(o->>'kind') FROM jsonb_array_elements(" +
  "CASE WHEN jsonb_typeof(offerings) = 'array' THEN offerings ELSE '[]'::jsonb END) o), " +
  "'[]'::jsonb)::text AS offering_kinds FROM suppliers ORDER BY id";

/** Файлы прайсов по поставщикам: строки с артикулом и с артикулом и остатком. */
const PRICE_FILES_SQL =
  'SELECT supplier_id, source_file, ' +
  "count(*) FILTER (WHERE sku IS NOT NULL AND btrim(sku) <> '')::int AS sku_rows, " +
  "count(*) FILTER (WHERE sku IS NOT NULL AND btrim(sku) <> '' " +
  'AND stock_quantity IS NOT NULL)::int AS sku_stock_rows ' +
  'FROM price_items GROUP BY supplier_id, source_file';

/**
 * Запись вида: только если вид всё ещё пустой (между чтением и записью его могли указать
 * вручную - тогда строка не меняется). Массив передаётся JSON-текстом, как у адаптера карточки.
 */
const UPDATE_SQL =
  'UPDATE suppliers s SET supplier_kinds = ARRAY(SELECT jsonb_array_elements_text(p.kinds)), ' +
  'updated_at = now() FROM jsonb_to_recordset($1::text::jsonb) AS p(id text, kinds jsonb) ' +
  "WHERE s.id = p.id AND s.supplier_kinds = '{}' RETURNING s.id";

/**
 * Карточек в одном UPDATE: запись пачками укладывается в клиентские пределы запроса и
 * транзакции (35 и 70 с), а построчная запись тысяч карточек могла бы в них не уложиться.
 */
export const UPDATE_BATCH_SIZE = 500;

/** Строковый массив из JSON-текста столбца; не массив - пусто. */
function textArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === 'string');
}

/** Число из строки запроса (count приводится к int, но драйвер может вернуть строку). */
function count(raw: unknown): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(value) ? value : 0;
}

/** Строка как текст или null. */
function textOrNull(raw: unknown): string | null {
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

/** Сведения поставщиков из двух запросов: карточки и сводка прайсов. */
export async function loadSupplierKindFacts(db: PgClient): Promise<SupplierKindFacts[]> {
  const files = new Map<string, PriceFileFacts[]>();
  for (const row of await db.query(PRICE_FILES_SQL)) {
    const id = String(row.supplier_id);
    const list = files.get(id) ?? [];
    list.push({
      sourceFile: textOrNull(row.source_file),
      skuRows: count(row.sku_rows),
      skuStockRows: count(row.sku_stock_rows),
    });
    files.set(id, list);
  }
  return (await db.query(SUPPLIERS_SQL)).map((row: PgRow) => ({
    id: String(row.id),
    kinds: textArray(row.kinds),
    categories: textArray(row.categories),
    personalizationTypes: textArray(row.personalization_types),
    website: textOrNull(row.website),
    offeringKinds: textArray(row.offering_kinds),
    priceFiles: files.get(String(row.id)) ?? [],
  }));
}

/** Пустой счётчик правил. */
function emptyRuleCounts(): Record<BackfillRule, number> {
  return Object.fromEntries(BACKFILL_RULES.map((rule) => [rule, 0])) as Record<
    BackfillRule,
    number
  >;
}

/**
 * Проход: прочитать, решить, в пробном режиме только посчитать, с `apply` - записать одной
 * транзакцией. Пишется только пустой вид, и только если он пуст и в момент записи.
 */
export async function runSupplierKindsBackfill(
  db: PgClient,
  options: BackfillOptions & { apply: boolean },
): Promise<BackfillReport> {
  const facts = await loadSupplierKindFacts(db);
  const report: BackfillReport = {
    total: facts.length,
    alreadySet: 0,
    noSignals: 0,
    byKinds: {},
    byRule: emptyRuleCounts(),
    written: 0,
    skippedChanged: 0,
    apply: options.apply,
  };
  const planned: Array<{ id: string; kinds: SupplierKind[] }> = [];
  for (const supplier of facts) {
    if (supplier.kinds.length > 0) {
      report.alreadySet += 1;
      continue;
    }
    const verdict = supplierKindsFromFacts(supplier, options);
    if (verdict.kinds.length === 0) {
      report.noSignals += 1;
      continue;
    }
    const key = verdict.kinds.join('+');
    report.byKinds[key] = (report.byKinds[key] ?? 0) + 1;
    for (const rule of verdict.rules) report.byRule[rule] += 1;
    planned.push({ id: supplier.id, kinds: verdict.kinds });
  }
  if (!options.apply || planned.length === 0) return report;
  await db.transaction(async (tx) => {
    for (let start = 0; start < planned.length; start += UPDATE_BATCH_SIZE) {
      const batch = planned.slice(start, start + UPDATE_BATCH_SIZE);
      const rows = await tx.query(UPDATE_SQL, [JSON.stringify(batch)]);
      report.written += rows.length;
      report.skippedChanged += batch.length - rows.length;
    }
  });
  return report;
}

/** Подписи видов для отчёта. */
const KIND_REPORT_LABELS: Readonly<Record<SupplierKind, string>> = {
  stock: 'складская',
  contract: 'контрактная',
  branding: 'нанесение',
};

/** Отчёт владельцу построчно: только числа и подписи правил. */
export function backfillReportLines(report: BackfillReport): string[] {
  const kindsLabel = (key: string): string =>
    key
      .split('+')
      .map((kind) => (isSupplierKind(kind) ? KIND_REPORT_LABELS[kind] : kind))
      .join(' + ');
  const planned = Object.values(report.byKinds).reduce((sum, value) => sum + value, 0);
  return [
    report.apply ? 'Режим: запись (--apply).' : 'Режим: пробный, в базу ничего не записано.',
    `Карточек всего: ${report.total}.`,
    `Вид уже указан (не трогаются): ${report.alreadySet}.`,
    `${report.apply ? 'Получают' : 'Получат'} вид: ${planned}.`,
    ...Object.entries(report.byKinds)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => `  ${kindsLabel(key)}: ${value}`),
    `Без признаков (остаются без вида, в шорт-листе - в конце): ${report.noSignals}.`,
    'Сработавшие правила (карточек):',
    ...BACKFILL_RULES.map((rule) => `  ${BACKFILL_RULE_LABELS[rule]}: ${report.byRule[rule]}`),
    ...(report.apply
      ? [
          `Записано: ${report.written}.`,
          `Пропущено (вид указали вручную во время прохода): ${report.skippedChanged}.`,
        ]
      : []),
  ];
}

/** Разбор аргументов: `--apply`, `--no-sku-only`; остальное - ошибка. */
export function parseBackfillKindsArgs(
  argv: readonly string[],
): { apply: boolean; skuOnlyStock: boolean } | { error: string } {
  const known = new Set(['--apply', '--no-sku-only']);
  const unknown = argv.filter((arg) => !known.has(arg));
  if (unknown.length > 0) {
    return { error: 'использование: supplier-kinds-backfill [--apply] [--no-sku-only]' };
  }
  return { apply: argv.includes('--apply'), skuOnlyStock: !argv.includes('--no-sku-only') };
}
