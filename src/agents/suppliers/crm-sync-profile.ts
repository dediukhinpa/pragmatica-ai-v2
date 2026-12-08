import { categoryGroupOf } from '../../kit/domain/category-groups';
import {
  SUPPLIER_STATUSES,
  SUPPLIER_STATUS_LABELS,
  type ContactRole,
  type SupplierStatus,
  type SupplierTerms,
} from '../../kit/domain/supplier-card';
import {
  MAX_EMPLOYEE_COUNT,
  MAX_FOUNDED_YEAR,
  MAX_TURNOVER_YEAR,
  MIN_FOUNDED_YEAR,
  MIN_TURNOVER_YEAR,
  SUPPLIER_KINDS,
  TRAINING_FORMATS,
  type DocumentFlow,
  type SupplierKind,
  type TrainingFormat,
} from '../../kit/domain/supplier-card-full';
import {
  MAX_TURNOVER_RUB,
  normalizeOkved,
  parseDiscountPercent,
  parsePackagingKind,
  parseTurnoverRub,
  parseVat,
} from '../../kit/domain/supplier-card-values';
import type {
  CrmProfileField,
  CrmProfileValue,
  CrmSupplierCompany,
} from '../../kit/ports/crm-suppliers';
import type { SupplierCardFields } from './card-fields';

/**
 * Анкета поставщика из CRM в поля карточки (patch-137, решение владельца 08.12). Разбор делает
 * код по таблице ТЗ, модель не участвует. Значение, которое не разбирается (два числа в
 * «численности», валюта не рубль, «НДС» без режима), не угадывается: поле пропускается и
 * попадает в счётчик «не разобрано» (`unparsed`), а не в карточку.
 *
 * Что пишется в карточку и когда (только пустые поля) - решает `emptyFieldsOnly` в
 * `crm-sync-apply.ts`; здесь только перевод значений CRM в поля карточки.
 */

/** Анкета компании: смысловой ключ -> значение как в CRM. */
type CrmProfile = Partial<Record<CrmProfileField, CrmProfileValue>>;

/** Поля карточки из анкеты и ключи анкеты, значения которых не разобраны. */
export interface CrmProfileFields {
  fields: SupplierCardFields;
  unparsed: CrmProfileField[];
}

/** Разделители элементов списка в текстовом поле CRM. */
const LIST_SEPARATORS = /[;\n]+|,\s*/u;
const SPACES = /\s+/gu;
/** Подпись «Ценового сегмента РРЦ» в аналитике: поля в карточке нет (решение владельца 08.12). */
export const PRICE_SEGMENT_PREFIX = 'Ценовой сегмент РРЦ: ';
/** Подпись сигнальных образцов в условиях образцов. */
const SIGNAL_SAMPLES_PREFIX = 'сигнальные образцы: ';
const TEXT_JOIN = ', ';
const PARTS_JOIN = '; ';
const YES_TEXT = 'да';
/** Да/нет как их отдаёт CRM ('Y'/'N') и как их пишут вручную. */
const YES_WORDS: ReadonlySet<string> = new Set(['y', 'yes', 'да', 'есть', 'true', '1']);
const NO_WORDS: ReadonlySet<string> = new Set(['n', 'no', 'нет', 'false', '0']);
/** Деньги портала: «123456|RUB», «1500.50|RUB». */
const PORTAL_MONEY = /^(\d+(?:[.,]\d+)?)\|([a-z]{3})$/iu;
const RUBLE_CODE = 'RUB';
const KOPECKS = 100;
const RUBLE_SUFFIX = ' руб.';
const THOUSANDS = /\B(?=(\d{3})+(?!\d))/gu;
/** Число в тексте: «1 200» (группы тысяч через пробел) или «50». */
const NUMBER_IN_TEXT = /\d{1,3}(?:[  ]\d{3})+(?!\d)|\d+/gu;
/** Примерное или диапазон («от 10», «до 50», «более 100», «50+»): числа нет, пропуск. */
const APPROXIMATE_WORDS = 'от|до|более|больше|свыше|около|менее|меньше|примерно|порядка';
const APPROXIMATE = new RegExp(`(?:^|[^\\p{L}])(?:${APPROXIMATE_WORDS})(?:[^\\p{L}]|$)|[<>~≈+]`, 'u');
const YEAR_IN_TEXT = /(?<!\d)(\d{4})(?!\d)/gu;
const NOT_DIGIT = /\D/gu;
/** Вид поставщика по подписи варианта CRM (решение владельца 08.12). */
const KIND_CONTRACT = /изготовл/u;
/** С начала слова: «изготовление» содержит «готов», но это контрактная. */
const KIND_STOCK = /(?:^|[^\p{L}])готов/u;
const KIND_SERVICES = /услуг/u;
/** Упоминание нанесения: без него «услуги» вида не дают (решение владельца 08.12). */
const BRANDING_MENTION = /нанес|персонализ|персониф/u;
const FLOW_EDO = /эдо|электрон/u;
const FLOW_NONE = /(?:^|[^\p{L}])нет(?:[^\p{L}]|$)|бумаж/u;
const TRAINING_WORDS: Readonly<Record<TrainingFormat, RegExp>> = {
  online: /онлайн|online|дистанц|вебинар/u,
  offline: /офлайн|offline|очн/u,
};
/** Уровень ЛПР -> роль контакта (те же слова, что у ролей по должности карточки). */
const LEVEL_OWNER = /собственник|владелец|учредитель/u;
const LEVEL_DIRECTOR = /(?:^|[^\p{L}])(?:генеральный\s+)?директор(?![\p{L}]*\s+по\s)/u;

/** Свёртка для сравнения: регистр, «ё» и пробелы не важны. */
function fold(text: string): string {
  return text.replace(SPACES, ' ').trim().toLowerCase().replaceAll('ё', 'е');
}

/** Элементы списка: у множественного выбора - подписи, у текста - части через «,», «;». */
export function crmListOf(value: CrmProfileValue | undefined): string[] {
  if (value === undefined) return [];
  const items = Array.isArray(value) ? value : value.split(LIST_SEPARATORS);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const text = item.replace(SPACES, ' ').trim();
    const key = fold(text);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    result.push(text);
  }
  return result;
}

/** Текст поля: у множественного выбора - подписи через запятую; пусто - undefined. */
export function crmTextOf(value: CrmProfileValue | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = Array.isArray(value)
    ? value
        .map((item) => item.trim())
        .filter((item) => item !== '')
        .join(TEXT_JOIN)
    : value.trim();
  return text === '' ? undefined : text;
}

/** Да/нет: 'Y'/'N' портала, «да»/«нет»; иное - undefined. */
export function crmYesNoOf(value: CrmProfileValue | undefined): boolean | undefined {
  const text = crmTextOf(value);
  if (text === undefined) return undefined;
  const key = fold(text).replace(/[.!]+$/u, '');
  if (YES_WORDS.has(key)) return true;
  return NO_WORDS.has(key) ? false : undefined;
}

/**
 * Сумма в рублях: деньги портала («123456|RUB») или запись суммы («120 млн», «500 000 руб.»).
 * Другая валюта, голое маленькое число и несколько сумм - undefined.
 */
export function crmMoneyRubOf(value: CrmProfileValue | undefined): number | undefined {
  const text = crmTextOf(value);
  if (text === undefined) return undefined;
  const portal = PORTAL_MONEY.exec(text.replace(SPACES, ''));
  if (portal !== null) {
    if ((portal[2] ?? '').toUpperCase() !== RUBLE_CODE) return undefined;
    const rub = Number((portal[1] ?? '').replace(',', '.'));
    if (!Number.isFinite(rub) || rub < 0 || rub > MAX_TURNOVER_RUB) return undefined;
    return Math.round(rub * KOPECKS) / KOPECKS;
  }
  const parsed = parseTurnoverRub(text);
  return parsed.ok ? parsed.value : undefined;
}

/** Сумма для текстового поля карточки: «150 000 руб.», копейки - через запятую. */
export function rublesText(rub: number): string {
  const [whole = '0', fraction = '00'] = rub.toFixed(2).split('.');
  const grouped = whole.replace(THOUSANDS, ' ');
  return `${grouped}${fraction === '00' ? '' : `,${fraction}`}${RUBLE_SUFFIX}`;
}

/** Целое число из строки («50 чел.» -> 50); несколько чисел, диапазон, «около» - undefined. */
export function crmCountOf(value: CrmProfileValue | undefined, max: number): number | undefined {
  const text = crmTextOf(value);
  if (text === undefined || APPROXIMATE.test(fold(text))) return undefined;
  const numbers = [...text.matchAll(NUMBER_IN_TEXT)].map((match) =>
    Number(match[0].replace(NOT_DIGIT, '')),
  );
  const [only] = numbers;
  return numbers.length === 1 && only !== undefined && only >= 0 && only <= max ? only : undefined;
}

/** Год из строки («2005», «2005 г.», «01.03.2005»); два разных года или вне границ - undefined. */
export function crmYearOf(
  value: CrmProfileValue | undefined,
  min: number,
  max: number,
): number | undefined {
  const text = crmTextOf(value);
  if (text === undefined) return undefined;
  const years = new Set([...text.matchAll(YEAR_IN_TEXT)].map((match) => Number(match[1])));
  const [only] = years;
  return years.size === 1 && only !== undefined && only >= min && only <= max ? only : undefined;
}

/** Типы поставщика по подписям («действующий» = active, «потенциальный» = new). */
export function crmStatusesOf(value: CrmProfileValue | undefined): SupplierStatus[] | undefined {
  const labels = new Set(crmListOf(value).map(fold));
  const statuses = SUPPLIER_STATUSES.filter((status) =>
    labels.has(fold(SUPPLIER_STATUS_LABELS[status])),
  );
  return statuses.length === 0 ? undefined : statuses;
}

/**
 * Виды поставщика по правилу владельца (08.12): «под изготовление» - контрактная, «готовая
 * продукция» - складская, «услуги» - нанесение ТОЛЬКО если нанесение упомянуто (заполнены «Виды
 * персонификации» или в товарных группах либо сырье есть нанесение или персонализация), иначе
 * «услуги» вида не дают. Множественный выбор - несколько видов.
 */
export function crmSupplierKindsOf(profile: CrmProfile): SupplierKind[] | undefined {
  const mentioned =
    crmListOf(profile.personalizationTypes).length > 0 ||
    [...crmListOf(profile.productGroups), ...crmListOf(profile.materials)].some((item) =>
      BRANDING_MENTION.test(fold(item)),
    );
  const found = new Set<SupplierKind>();
  for (const label of crmListOf(profile.supplierKinds).map(fold)) {
    if (KIND_CONTRACT.test(label)) found.add('contract');
    if (KIND_STOCK.test(label)) found.add('stock');
    if (KIND_SERVICES.test(label) && mentioned) found.add('branding');
  }
  const kinds = SUPPLIER_KINDS.filter((kind) => found.has(kind));
  return kinds.length === 0 ? undefined : kinds;
}

/**
 * Товарные группы через синонимы (словарь `category-groups`): направление, которое целиком
 * называет группу («Нанесение», «Текстиль»), пишется названием группы; иное - как в CRM.
 */
export function crmCategoriesOf(value: CrmProfileValue | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const label of crmListOf(value)) {
    const name = categoryGroupOf(label)?.name ?? label;
    const key = fold(name);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

/** Роли контакта по уровню ЛПР: «директор, собственник» - директор и владелец. */
export function crmContactRolesOf(level: string | undefined): ContactRole[] {
  if (level === undefined) return [];
  const key = fold(level);
  const roles: ContactRole[] = [];
  if (LEVEL_DIRECTOR.test(key)) roles.push('director');
  if (LEVEL_OWNER.test(key)) roles.push('owner');
  return roles;
}

/** Почта, телефон и сайт из комментария компании: остальной текст в карточку не идёт. */
export interface CrmCommentContacts {
  emails: string[];
  phones: string[];
  websites: string[];
}

const COMMENT_EMAIL = /[\p{L}\p{N}._%+-]+@(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}/gu;
/** Российский номер: +7 или 8 и десять цифр с обычными разделителями. */
const COMMENT_PHONE = /(?:\+7|(?<![\d+])8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/gu;
/** Сайт: узел с известной зоной (без зоны «т.е.» и «г.Москва» сайтом не считаются). */
const COMMENT_SITE_ZONES = 'ru|рф|su|com|net|org|pro|info|biz|online|shop|store|site|by|kz|io';
const COMMENT_SITE = new RegExp(
  `(?:https?://)?(?:www\\.)?(?:[\\p{L}\\p{N}-]+\\.)+(?:${COMMENT_SITE_ZONES})` +
    `(?![\\p{L}\\p{N}-])(?:/[^\\s,;)]*)?`,
  'giu',
);
const PHONE_DIGITS = /\D/gu;
/** Номер сравнивается по последним десяти цифрам: «+7» и «8» в начале - одно и то же. */
const PHONE_KEY_DIGITS = -10;

/** Ключ сравнения телефона. */
export function crmPhoneKey(phone: string): string {
  return phone.replace(PHONE_DIGITS, '').slice(PHONE_KEY_DIGITS);
}

function uniqueBy(items: readonly string[], key: (item: string) => string): string[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const value = key(item);
    if (value === '' || seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

/**
 * Почта, телефоны и сайты из комментария компании (решение владельца 08.12): регулярными
 * выражениями, свободный текст не переносится. Почта и телефон вырезаются до поиска сайта,
 * чтобы домен почты не стал сайтом.
 */
export function crmCommentContacts(comment: string | undefined): CrmCommentContacts {
  if (comment === undefined) return { emails: [], phones: [], websites: [] };
  const emails = uniqueBy(
    [...comment.matchAll(COMMENT_EMAIL)].map((match) => match[0]),
    (item) => item.toLowerCase(),
  );
  const rest = comment.replace(COMMENT_EMAIL, ' ');
  const phones = uniqueBy(
    [...rest.matchAll(COMMENT_PHONE)].map((match) => match[0].trim()),
    crmPhoneKey,
  );
  const websites = uniqueBy(
    [...rest.replace(COMMENT_PHONE, ' ').matchAll(COMMENT_SITE)].map((match) =>
      match[0].replace(/[.]+$/u, ''),
    ),
    (item) => item.toLowerCase().replace(/^https?:\/\//u, '').replace(/^www\./u, ''),
  );
  return { emails, phones, websites };
}

function documentFlowOf(value: CrmProfileValue | undefined): DocumentFlow | undefined {
  const text = crmTextOf(value);
  if (text === undefined) return undefined;
  const key = fold(text);
  const edo = FLOW_EDO.test(key);
  const none = FLOW_NONE.test(key);
  if (edo === none) return undefined;
  return edo ? 'edo' : 'none';
}

function trainingFormatsOf(value: CrmProfileValue | undefined): TrainingFormat[] | undefined {
  const text = crmTextOf(value);
  if (text === undefined) return undefined;
  const key = fold(text);
  const formats = TRAINING_FORMATS.filter((format) => TRAINING_WORDS[format].test(key));
  return formats.length === 0 ? undefined : formats;
}

/**
 * «Да» - только «Y» (решение владельца 08.12): «нет» на портале не отличить от «не заполняли»,
 * а ложное «нет» (нет дизайнеров, контроля качества, бесплатной доставки) хуже пустого поля.
 * Поэтому «нет» не пишется никогда, даже в пустое поле, и «не разобранным» не считается.
 */
function yesOnly(value: CrmProfileValue | undefined): true | undefined {
  return crmYesNoOf(value) === true ? true : undefined;
}

/** «да» словом, «нет» - ничего, иначе текст как есть. */
function yesOrText(value: CrmProfileValue | undefined): string | undefined {
  const flag = crmYesNoOf(value);
  if (flag !== undefined) return flag ? YES_TEXT : undefined;
  return crmTextOf(value);
}

function joined(parts: ReadonlyArray<string | undefined>): string | undefined {
  const present = parts.filter((part): part is string => part !== undefined);
  return present.length === 0 ? undefined : present.join(PARTS_JOIN);
}

function nonEmpty<T>(list: readonly T[]): T[] | undefined {
  return list.length === 0 ? undefined : [...list];
}

/** Сборка полей: ключ пишется, только если значение есть. */
class FieldsBuilder {
  readonly fields: SupplierCardFields = {};
  readonly unparsed: CrmProfileField[] = [];

  constructor(private readonly profile: CrmProfile) {}

  put<K extends keyof SupplierCardFields>(key: K, value: SupplierCardFields[K] | undefined): void {
    if (value !== undefined) this.fields[key] = value;
  }

  /** Значение поля анкеты есть, но не разобрано: считается, в карточку не идёт. */
  parsed<T>(from: CrmProfileField, value: T | undefined): T | undefined {
    if (value === undefined && this.profile[from] !== undefined) this.unparsed.push(from);
    return value;
  }
}

function termsOf(profile: CrmProfile): SupplierTerms | undefined {
  const terms: SupplierTerms = {};
  const pairs: Array<[keyof SupplierTerms, CrmProfileField]> = [
    ['payment', 'paymentTerms'],
    ['delivery', 'deliveryTerms'],
    ['minBatch', 'minBatch'],
    ['leadTime', 'leadTime'],
    ['discounts', 'extraDiscounts'],
  ];
  for (const [key, from] of pairs) {
    const text = crmTextOf(profile[from]);
    if (text !== undefined) terms[key] = text;
  }
  return Object.keys(terms).length === 0 ? undefined : terms;
}

/** Образцы: «да» - признак, текст и сигнальные образцы - условия; «нет» не пишется. */
function putSamples(out: FieldsBuilder, profile: CrmProfile): void {
  const flag = crmYesNoOf(profile.samples);
  out.put('samplesAvailable', yesOnly(profile.samples));
  const signal = yesOrText(profile.signalSamples);
  out.put(
    'samplesTerms',
    joined([
      flag === undefined ? crmTextOf(profile.samples) : undefined,
      signal === undefined ? undefined : `${SIGNAL_SAMPLES_PREFIX}${signal}`,
    ]),
  );
}

/** Дизайнеры: «да» - признак, иной текст - услуги дизайна; «нет» не пишется. */
function putDesigners(out: FieldsBuilder, profile: CrmProfile): void {
  const flag = crmYesNoOf(profile.designers);
  out.put('hasOwnDesigners', yesOnly(profile.designers));
  out.put('designServices', flag === undefined ? crmTextOf(profile.designers) : undefined);
}

/** Контроль качества: «да» - признак; «нет» не пишется; иное - «не разобрано». */
function putQualityControl(out: FieldsBuilder, profile: CrmProfile): void {
  const flag = crmYesNoOf(profile.qualityControl);
  if (flag === undefined) out.parsed('qualityControl', undefined);
  out.put('hasQualityControl', yesOnly(profile.qualityControl));
}

/** Оборот: с годом - по годам, без года - одной суммой (как у прежних карточек). */
function putTurnover(out: FieldsBuilder, profile: CrmProfile): void {
  const rub = out.parsed('turnover', crmMoneyRubOf(profile.turnover));
  if (rub === undefined) return;
  const year = out.parsed(
    'turnoverYear',
    crmYearOf(profile.turnoverYear, MIN_TURNOVER_YEAR, MAX_TURNOVER_YEAR),
  );
  if (year === undefined) out.put('turnoverRub', rub);
  else out.put('turnoverByYear', [{ year, rub }]);
}

function putVat(out: FieldsBuilder, profile: CrmProfile): void {
  const text = crmTextOf(profile.vat);
  if (text === undefined) return;
  const vat = parseVat(text);
  if (!vat.ok) {
    out.unparsed.push('vat');
    return;
  }
  out.put('vatMode', vat.mode);
  out.put('vatRatePercent', vat.ratePercent);
}

/** Скидка РА, упаковка и ОКВЭД: разбор общими разборщиками карточки. */
function putParsedTexts(out: FieldsBuilder, profile: CrmProfile): void {
  const discount = crmTextOf(profile.agencyDiscount);
  const percent = discount === undefined ? undefined : parseDiscountPercent(discount);
  const percentValue = percent?.ok === true ? percent.value : undefined;
  out.put('agencyDiscountPercent', out.parsed('agencyDiscount', percentValue));
  const packagingText = crmTextOf(profile.packaging);
  const packaging = packagingText === undefined ? undefined : parsePackagingKind(packagingText);
  const kind = packaging?.status === 'ok' ? packaging.kind : undefined;
  out.put('packaging', out.parsed('packaging', kind));
  const okvedText = crmTextOf(profile.okved);
  const okved = okvedText === undefined ? undefined : normalizeOkved(okvedText);
  out.put('okved', out.parsed('okved', okved?.ok === true ? okved.code : undefined));
}

/** Сумма заказа - текстовое поле карточки: деньги портала пишутся суммой в рублях. */
function minOrderText(value: CrmProfileValue | undefined): string | undefined {
  const rub = crmMoneyRubOf(value);
  return rub === undefined ? crmTextOf(value) : rublesText(rub);
}

/**
 * Поля карточки из анкеты компании CRM (таблица ТЗ patch-137). Контакты, сайт и реквизиты
 * собирает `fieldsOf` (`crm-sync-fields.ts`).
 */
export function crmProfileFieldsOf(
  company: Pick<CrmSupplierCompany, 'profile'>,
): CrmProfileFields {
  const profile: CrmProfile = company.profile ?? {};
  const out = new FieldsBuilder(profile);
  out.put('statuses', out.parsed('supplierType', crmStatusesOf(profile.supplierType)));
  // «Услуги» без упоминания нанесения вида не дают по правилу владельца: это не «не разобрано».
  out.put('supplierKinds', crmSupplierKindsOf(profile));
  out.put('regions', nonEmpty(crmListOf(profile.region)));
  out.put('productionCity', crmTextOf(profile.productionCity));
  out.put('address', crmTextOf(profile.warehouseAddress));
  out.put('categories', nonEmpty(crmCategoriesOf(profile.productGroups)));
  out.put(
    'technologies',
    nonEmpty(crmListOf([...crmListOf(profile.materials), ...crmListOf(profile.technologies)])),
  );
  out.put('personalizationTypes', nonEmpty(crmListOf(profile.personalizationTypes)));
  out.put('terms', termsOf(profile));
  out.put('paymentNotes', crmTextOf(profile.paymentNotes));
  putVat(out, profile);
  out.put('documentFlow', out.parsed('documentFlow', documentFlowOf(profile.documentFlow)));
  out.put('contractNotes', crmTextOf(profile.edoTerms));
  out.put('freeDelivery', yesOrText(profile.freeDelivery));
  putParsedTexts(out, profile);
  out.put('minOrderAmount', minOrderText(profile.minOrderAmount));
  out.put(
    'foundedYear',
    out.parsed('foundedYear', crmYearOf(profile.foundedYear, MIN_FOUNDED_YEAR, MAX_FOUNDED_YEAR)),
  );
  out.put('customers', crmTextOf(profile.customers));
  out.put('strengths', crmTextOf(profile.strengths));
  out.put('weaknesses', crmTextOf(profile.weaknesses));
  out.put('competitiveAdvantages', crmTextOf(profile.competitiveAdvantages));
  putSamples(out, profile);
  out.put('claimsHandling', crmTextOf(profile.claims));
  putDesigners(out, profile);
  out.put(
    'marketingSupport',
    joined([yesOrText(profile.marketing), crmTextOf(profile.marketingExtra)]),
  );
  out.put('trainingFormats', out.parsed('training', trainingFormatsOf(profile.training)));
  out.put('additionalServices', crmTextOf(profile.additionalServices));
  putQualityControl(out, profile);
  putTurnover(out, profile);
  out.put(
    'employeeCount',
    out.parsed('employeeCount', crmCountOf(profile.employeeCount, MAX_EMPLOYEE_COUNT)),
  );
  const segment = crmTextOf(profile.priceSegment);
  out.put('analytics', segment === undefined ? undefined : `${PRICE_SEGMENT_PREFIX}${segment}`);
  return { fields: out.fields, unparsed: out.unparsed };
}
