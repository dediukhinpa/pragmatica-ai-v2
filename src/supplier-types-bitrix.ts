import type { Clock } from '@business-ai/core';
import { failureName } from '@business-ai/core';
import { supplierTypeUnknown } from './agents/suppliers/card-follow-ups';
import { SUPPLIER_CRM_SYNC_AUTHOR } from './agents/suppliers/crm-sync-apply';
import type { CrmSuppliers } from './kit/ports/crm-suppliers';
import type { SupplierRepository } from './kit/ports/repositories.owned';
import { normalizeSupplierName } from './kit/domain/shortlist';
import {
  SUPPLIER_STATUS_LABELS,
  SUPPLIER_STATUSES,
  normalizeInn,
  primaryStatus,
  type SupplierCard,
  type SupplierStatus,
  CATEGORIES_FIELD_LABEL,
} from './kit/domain/supplier-card';
import type { DocxReport } from './adapters/docx-report';

/**
 * Разовая разметка типов поставщиков по Bitrix24 (доработки 07.12.2026, п.1; решения владельца
 * 08.12). В Bitrix24 поставщиков разбили на «действующий / не действующий / прочий»: команда
 * переносит эту разбивку в карточки базы, а карточки, которые так и остались без типа, помечает
 * «прочий» и выдаёт их списком в Word.
 *
 * Правила записи (решает код, а не модель):
 * - трогается только карточка, тип которой никто не называл (`supplierTypeUnknown`: набора типов
 *   нет и стоит умолчание «потенциальный»); тип, заданный вручную или файлом, не меняется;
 * - компания Bitrix сопоставляется с карточкой сначала по ИНН, затем по точному названию после
 *   нормализации (без регистра, кавычек и формы собственности); с разными ИНН у карточки и
 *   компании совпадение по названию не засчитывается;
 * - спорное (несколько компаний с разными типами, название совпало, а ИНН разный) не пишется:
 *   карточка остаётся как есть и попадает в раздел «спорные» файла Word;
 * - карточка без компании в Bitrix или с компанией без типа помечается «прочий»;
 * - по умолчанию пробный режим: ничего не пишется, только отчёт; запись - только `apply`;
 *   повторный запуск ничего не меняет (размеченные карточки уже не «без типа»).
 * Названия и ИНН идут только в файл Word (права 600), в вывод команды - только числа.
 */

/** Автор записи в карточке: по нему видно, что тип поставила разовая команда. */
export const SUPPLIER_TYPES_BITRIX_AUTHOR = 'supplier-types-bitrix';
/** Сколько карточек читается из базы за раз. */
const CARD_PAGE_SIZE = 200;
/** Сколько компаний CRM запрашивается за один вызов порта. */
const CRM_PAGE_LIMIT = 200;
/** Предел порций CRM на один проход: защита от бесконечного чтения. */
const MAX_CRM_PAGES = 500;
/** Разделитель списков в ячейках Word. */
const LIST_JOIN = '; ';

/** Поле компании Bitrix24, в котором может стоять разбивка поставщиков. */
export interface CompanyTypeField {
  /** Код поля: `COMPANY_TYPE` или `UF_CRM_...`. */
  code: string;
  /** Подпись поля на портале (название, не данные компании). */
  label: string;
  /** Тип поля на портале: `crm_status`, `enumeration`, `string`, `boolean`. */
  type: string;
  /** Варианты значения: код и подпись (для списков и справочников). */
  values: ReadonlyArray<{ id: string; label: string }>;
}

/** Чтение полей и их значений у компаний (только чтение портала). */
export interface CompanyTypeReader {
  /** Поля компании, которые могут хранить тип: справочник «Тип компании» и UF-поля. */
  listTypeFields(signal?: AbortSignal): Promise<CompanyTypeField[]>;
  /** Значения полей у компаний по id: id компании -> код поля -> значения (пусто - []). */
  readFieldValues(
    ids: readonly string[],
    fields: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, Record<string, string[]>>>;
}

/** Компания-поставщик Bitrix24 для сопоставления. */
export interface BitrixCompany {
  id: string;
  title: string;
  inn?: string | undefined;
  /** Типы по выбранному полю (через сопоставление значений); пусто - типа в Bitrix нет. */
  statuses: SupplierStatus[];
  /** Значение поля, для которого сопоставления не задано (без самого значения). */
  unmapped: boolean;
  /**
   * Значение поля не прочитано: компании нет в ответе `crm.company.list` по id (удалили или
   * скрыли между чтениями). Это не «типа нет»: карточка такой компании не получает «прочий».
   */
  unread?: boolean | undefined;
}

/**
 * Id компаний, по которым портал не вернул значения полей (компании нет в ответе или, если задан
 * `code`, в её строке нет этого поля). Не пусто - список неполный, как при непрочитанной порции
 * `crm.company.list`: запись отменяется.
 */
export function unreadValueIds(
  ids: readonly string[],
  values: ReadonlyMap<string, Record<string, string[]>>,
  code?: string,
): string[] {
  return ids.filter((id) => {
    const record = values.get(id);
    return record === undefined || (code !== undefined && !(code in record));
  });
}

/** Компании CRM целиком: все проходы, все порции. */
export interface CrmCompanyList {
  companies: Array<{ id: string; title: string; inn?: string | undefined }>;
  /** Список прочитан не целиком (непрочитанные строки, реквизиты или предел порций). */
  incomplete: boolean;
}

/** Прочитать все компании-поставщики CRM (только чтение, как у ночного прохода). */
export async function readAllCrmCompanies(
  crm: CrmSuppliers,
  signal?: AbortSignal,
): Promise<CrmCompanyList> {
  const byId = new Map<string, { id: string; title: string; inn?: string | undefined }>();
  let incomplete = false;
  for (const pass of crm.passes) {
    let after: { modifiedAt: string; id: string } | null = null;
    let finished = false;
    for (let page = 0; page < MAX_CRM_PAGES; page += 1) {
      const result = await crm.listSupplierCompanies({
        pass,
        after,
        limit: CRM_PAGE_LIMIT,
        signal,
      });
      if (result.unreadable > 0) incomplete = true;
      for (const company of result.companies) {
        // ИНН нужен для сопоставления: без прочитанных реквизитов вывод «нет в Bitrix» неверен.
        if (company.unread?.includes('requisites') === true) incomplete = true;
        byId.set(company.id, {
          id: company.id,
          title: company.title,
          ...(company.inn === undefined ? {} : { inn: company.inn }),
        });
      }
      if (!result.hasMore || result.viewedUntil === null) {
        finished = !result.hasMore;
        break;
      }
      after = result.viewedUntil;
    }
    if (!finished) incomplete = true;
  }
  return { companies: [...byId.values()], incomplete };
}

/** Текст для сравнения значений поля: регистр, «ё» и пробелы по краям не важны. */
function foldValue(value: string): string {
  return value.trim().toLowerCase().replaceAll('ё', 'е');
}

/** Тип поставщика по коду или подписи: `other`, «прочий». */
export function statusOfWord(word: string): SupplierStatus | undefined {
  const wanted = foldValue(word);
  return SUPPLIER_STATUSES.find(
    (status) => status === wanted || foldValue(SUPPLIER_STATUS_LABELS[status]) === wanted,
  );
}

/**
 * Сопоставление «значение поля -> тип». Ключ - код значения или его подпись на портале
 * (сравнение без регистра). Значение без сопоставления типа не даёт.
 */
export type ValueMapping = ReadonlyMap<string, SupplierStatus>;

/** Разобрать пары `значение=тип`; ошибка - текст без данных компаний. */
export function parseValueMapping(pairs: readonly string[]): ValueMapping | { error: string } {
  const mapping = new Map<string, SupplierStatus>();
  for (const pair of pairs) {
    const at = pair.lastIndexOf('=');
    const value = at <= 0 ? '' : foldValue(pair.slice(0, at));
    const status = at <= 0 ? undefined : statusOfWord(pair.slice(at + 1));
    if (value === '' || status === undefined) {
      return {
        error:
          `--map ожидает «значение=тип», тип - ${SUPPLIER_STATUSES.join(', ')} ` +
          'или подпись (действующий, потенциальный, прочий, не действующий)',
      };
    }
    mapping.set(value, status);
  }
  return mapping.size === 0 ? { error: 'не задано ни одного --map' } : mapping;
}

/** Типы по значениям поля компании: по коду значения или его подписи. */
export function statusesOfValues(
  values: readonly string[],
  field: CompanyTypeField | undefined,
  mapping: ValueMapping,
): { statuses: SupplierStatus[]; unmapped: boolean } {
  const statuses = new Set<SupplierStatus>();
  let unmapped = false;
  for (const raw of values) {
    const label = field?.values.find((item) => item.id === raw)?.label;
    const byLabel = label === undefined ? undefined : mapping.get(foldValue(label));
    const status = mapping.get(foldValue(raw)) ?? byLabel;
    if (status === undefined) unmapped = true;
    else statuses.add(status);
  }
  return { statuses: SUPPLIER_STATUSES.filter((status) => statuses.has(status)), unmapped };
}

/** Почему карточка в разделе «спорные» (без значений). */
export type DisputeReason =
  | 'inn_types_differ'
  | 'name_types_differ'
  | 'name_inn_differs'
  | 'value_unread';

export const DISPUTE_REASON_TEXT: Readonly<Record<DisputeReason, string>> = {
  inn_types_differ: 'у компаний Bitrix24 с этим ИНН разные типы',
  name_types_differ: 'у компаний Bitrix24 с этим названием разные типы',
  name_inn_differs: 'название совпало с компанией Bitrix24, но ИНН разный',
  value_unread: 'тип в Bitrix24 не прочитан: компанию удалили или скрыли во время прогона',
};

/** Решение по одной карточке. */
export type CardDecision =
  | { kind: 'set'; card: SupplierCard; statuses: SupplierStatus[]; via: 'inn' | 'name' }
  | { kind: 'other'; card: SupplierCard; reason: 'not_found' | 'no_type' }
  | { kind: 'disputed'; card: SupplierCard; reason: DisputeReason; companies: BitrixCompany[] }
  | { kind: 'manual_differs'; card: SupplierCard; bitrix: SupplierStatus[] }
  | { kind: 'skip'; card: SupplierCard };

/** План разметки: решения по карточкам и компании Bitrix с типом, не нашедшие карточку. */
export interface TypesPlan {
  decisions: CardDecision[];
  /** Компании с типом из Bitrix, которым не нашлось карточки (для раздела «несовпавшие»). */
  unmatchedCompanies: BitrixCompany[];
}

function sameSet(left: readonly SupplierStatus[], right: readonly SupplierStatus[]): boolean {
  return left.length === right.length && left.every((status) => right.includes(status));
}

/** Типы группы компаний: один набор у всех с типом либо `differ`; без типа - пусто. */
function groupStatuses(companies: readonly BitrixCompany[]): SupplierStatus[] | 'differ' {
  const typed = companies.filter((company) => company.statuses.length > 0);
  const first = typed[0];
  if (first === undefined) return [];
  return typed.every((company) => sameSet(company.statuses, first.statuses))
    ? first.statuses
    : 'differ';
}

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

/**
 * Решить, что делать с каждой карточкой. Чистая функция: ничего не читает и не пишет.
 * Порядок: ИНН, затем точное название; тип, заданный вручную, не меняется никогда.
 */
export function planSupplierTypes(
  cards: readonly SupplierCard[],
  companies: readonly BitrixCompany[],
): TypesPlan {
  const byInn = new Map<string, BitrixCompany[]>();
  const byName = new Map<string, BitrixCompany[]>();
  for (const company of companies) {
    const inn = company.inn === undefined ? '' : normalizeInn(company.inn);
    if (inn !== '') pushTo(byInn, inn, company);
    const name = normalizeSupplierName(company.title);
    if (name !== '') pushTo(byName, name, company);
  }
  const matched = new Set<string>();
  const decisions = cards.map((card): CardDecision => {
    const inn = card.inn === undefined ? '' : normalizeInn(card.inn);
    const innHits = inn === '' ? [] : (byInn.get(inn) ?? []);
    const name = normalizeSupplierName(card.name);
    const nameHits = innHits.length > 0 || name === '' ? [] : (byName.get(name) ?? []);
    const hits = innHits.length > 0 ? innHits : nameHits;
    for (const company of hits) matched.add(company.id);
    const statuses = groupStatuses(hits);
    if (!supplierTypeUnknown(card)) {
      const own = card.statuses ?? [card.status];
      return statuses !== 'differ' && statuses.length > 0 && !sameSet(own, statuses)
        ? { kind: 'manual_differs', card, bitrix: statuses }
        : { kind: 'skip', card };
    }
    if (hits.length === 0) return { kind: 'other', card, reason: 'not_found' };
    // Тип совпавшей компании неизвестен: «прочий» по пустому значению был бы ошибкой.
    if (hits.some((company) => company.unread === true)) {
      return { kind: 'disputed', card, reason: 'value_unread', companies: hits };
    }
    if (innHits.length === 0) {
      // Совпало только название: компания с другим ИНН - другое юрлицо, решает человек.
      const otherInn = nameHits.some((company) => {
        const companyInn = company.inn === undefined ? '' : normalizeInn(company.inn);
        return inn !== '' && companyInn !== '' && companyInn !== inn;
      });
      if (otherInn) return { kind: 'disputed', card, reason: 'name_inn_differs', companies: hits };
    }
    if (statuses === 'differ') {
      const reason = innHits.length > 0 ? 'inn_types_differ' : 'name_types_differ';
      return { kind: 'disputed', card, reason, companies: hits };
    }
    if (statuses.length === 0) return { kind: 'other', card, reason: 'no_type' };
    return { kind: 'set', card, statuses, via: innHits.length > 0 ? 'inn' : 'name' };
  });
  const unmatchedCompanies = companies.filter(
    (company) => company.statuses.length > 0 && !matched.has(company.id),
  );
  return { decisions, unmatchedCompanies };
}

/** Итог прогона: только числа (их печатает команда). */
export interface TypesRunCounts {
  cards: number;
  typedManually: number;
  setFromBitrix: Record<SupplierStatus, number>;
  byInn: number;
  byName: number;
  otherNotFound: number;
  otherNoType: number;
  disputed: number;
  manualDiffers: number;
  unmatchedCompanies: number;
  /** Записано (только при `apply`). */
  written: number;
  /** Не записано: карточку изменили после чтения или она не прошла проверку. */
  failed: number;
}

/** Числа плана (без записи). */
export function countPlan(plan: TypesPlan): TypesRunCounts {
  const setFromBitrix: Record<SupplierStatus, number> = {
    active: 0,
    new: 0,
    other: 0,
    inactive: 0,
  };
  const counts: TypesRunCounts = {
    cards: plan.decisions.length,
    typedManually: 0,
    setFromBitrix,
    byInn: 0,
    byName: 0,
    otherNotFound: 0,
    otherNoType: 0,
    disputed: 0,
    manualDiffers: 0,
    unmatchedCompanies: plan.unmatchedCompanies.length,
    written: 0,
    failed: 0,
  };
  for (const decision of plan.decisions) {
    if (decision.kind === 'set') {
      const main = primaryStatus(decision.statuses);
      if (main !== undefined) setFromBitrix[main] += 1;
      if (decision.via === 'inn') counts.byInn += 1;
      else counts.byName += 1;
    } else if (decision.kind === 'other') {
      if (decision.reason === 'not_found') counts.otherNotFound += 1;
      else counts.otherNoType += 1;
    } else if (decision.kind === 'disputed') {
      counts.disputed += 1;
    } else {
      counts.typedManually += 1;
      if (decision.kind === 'manual_differs') counts.manualDiffers += 1;
    }
  }
  return counts;
}

/** Все карточки базы: страницами id, затем карточки пачкой. */
export async function readAllCards(suppliers: SupplierRepository): Promise<SupplierCard[]> {
  const cards: SupplierCard[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await suppliers.listPage(after, CARD_PAGE_SIZE);
    if (page.length === 0) return cards;
    cards.push(...(await suppliers.getCards(page.map((item) => item.id))));
    after = page.at(-1)?.id ?? null;
    if (after === null) return cards;
  }
}

/** Какие типы записать по решению; не пишется - undefined. */
function statusesToWrite(decision: CardDecision): SupplierStatus[] | undefined {
  if (decision.kind === 'set') return decision.statuses;
  if (decision.kind === 'other') return ['other'];
  return undefined;
}

/** Журнал: событие и числа. */
export type TypesLog = (event: string, fields: Record<string, string | number>) => void;

/**
 * Записать план. Каждая карточка перечитывается: если тип уже кто-то назвал или карточку
 * изменили после чтения, она не трогается (правку сотрудника не затираем). Сбой одной карточки
 * не останавливает остальные.
 */
export async function applySupplierTypes(
  plan: TypesPlan,
  deps: { suppliers: SupplierRepository; clock: Clock; log?: TypesLog | undefined },
): Promise<{ written: number; failed: number }> {
  let written = 0;
  let failed = 0;
  for (const decision of plan.decisions) {
    const statuses = statusesToWrite(decision);
    if (statuses === undefined) continue;
    const current = await deps.suppliers.getCard(decision.card.id);
    if (
      current === null ||
      !supplierTypeUnknown(current) ||
      current.updatedAt !== decision.card.updatedAt
    ) {
      failed += 1;
      continue;
    }
    const main = primaryStatus(statuses) ?? current.status;
    try {
      await deps.suppliers.saveCard(
        {
          ...current,
          statuses: [...statuses],
          status: main,
          updatedBy: SUPPLIER_TYPES_BITRIX_AUTHOR,
          updatedAt: deps.clock.now().toISOString(),
        },
        current.updatedAt === undefined ? {} : { expectedUpdatedAt: current.updatedAt },
      );
      written += 1;
    } catch (error) {
      failed += 1;
      deps.log?.('supplier_types_bitrix_write_failed', { code: failureName(error) });
    }
  }
  return { written, failed };
}

/** Откуда карточка: для столбца «Источник» файла Word. */
export function cardSourceText(card: SupplierCard): string {
  if (card.createdBy === SUPPLIER_CRM_SYNC_AUTHOR) return 'Bitrix24 CRM';
  if (card.source === 'chat') return 'чат с агентом';
  if (card.source === 'file') return 'файл (шаблон, анкета, прайс)';
  if (card.source === 'email') return 'письмо';
  return 'не указан (карточка из прежней базы)';
}

function companyText(company: BitrixCompany): string {
  const inn = company.inn === undefined ? 'ИНН нет' : `ИНН ${company.inn}`;
  const types = company.statuses.map((status) => SUPPLIER_STATUS_LABELS[status]).join(', ');
  return `${company.title} (${inn}; ${types === '' ? 'тип не указан' : types})`;
}

function statusesText(statuses: readonly SupplierStatus[]): string {
  return statuses.map((status) => SUPPLIER_STATUS_LABELS[status]).join(', ');
}

const CARD_COLUMNS = [
  '№',
  'Название',
  'ИНН',
  CATEGORIES_FIELD_LABEL,
  'Источник карточки',
] as const;

function cardRow(card: SupplierCard, index: number): string[] {
  return [
    String(index + 1),
    card.name,
    card.inn ?? '',
    card.supplies.categories.join(LIST_JOIN),
    cardSourceText(card),
  ];
}

/**
 * Отчёт Word: раздел «Прочие» (все карточки, у которых после разметки тип «прочий», в том числе
 * поставленный раньше), затем «Спорные и несовпавшие». `applied` - была ли запись.
 */
export function buildTypesReport(
  plan: TypesPlan,
  options: { cards: readonly SupplierCard[]; applied: boolean; dateText: string },
): DocxReport {
  const marked = new Set(
    plan.decisions.flatMap((decision) => (decision.kind === 'other' ? [decision.card.id] : [])),
  );
  const others = options.cards
    .filter((card) => marked.has(card.id) || (card.statuses ?? []).includes('other'))
    .sort((left, right) => left.name.localeCompare(right.name, 'ru'));
  const disputed = plan.decisions.flatMap((decision) =>
    decision.kind === 'disputed'
      ? [
          [
            decision.card.name,
            decision.card.inn ?? '',
            DISPUTE_REASON_TEXT[decision.reason],
            decision.companies.map(companyText).join(LIST_JOIN),
          ],
        ]
      : [],
  );
  const differs = plan.decisions.flatMap((decision) =>
    decision.kind === 'manual_differs'
      ? [
          [
            decision.card.name,
            decision.card.inn ?? '',
            statusesText(decision.card.statuses ?? [decision.card.status]),
            statusesText(decision.bitrix),
          ],
        ]
      : [],
  );
  const unmatched = plan.unmatchedCompanies.map((company) => [
    company.title,
    company.inn ?? '',
    statusesText(company.statuses),
  ]);
  const mode = options.applied
    ? 'Разметка записана в базу.'
    : 'Пробный прогон: в базу ничего не записано, список показывает, что будет после записи.';
  return {
    title: `Поставщики с типом «прочий» (${options.dateText})`,
    paragraphs: [
      mode,
      'Тип взят из Bitrix24 по ИНН, затем по точному названию. Карточки без компании в Bitrix24 ' +
        'или без типа там помечены «прочий». Тип, заданный вручную, не менялся.',
    ],
    sections: [
      {
        heading: `1. Прочие (${others.length})`,
        table: { columns: [...CARD_COLUMNS], rows: others.map(cardRow) },
      },
      {
        heading: `2. Спорные: тип не записан, решает сотрудник (${disputed.length})`,
        table: {
          columns: ['Название', 'ИНН', 'Почему спорно', 'Компании Bitrix24'],
          rows: disputed,
        },
      },
      {
        heading: `3. Тип в карточке задан вручную и расходится с Bitrix24 (${differs.length})`,
        note: 'Карточки не менялись.',
        table: { columns: ['Название', 'ИНН', 'Тип в карточке', 'Тип в Bitrix24'], rows: differs },
      },
      {
        heading: `4. Компании Bitrix24 с типом, не найденные в базе (${unmatched.length})`,
        table: { columns: ['Компания Bitrix24', 'ИНН', 'Тип в Bitrix24'], rows: unmatched },
      },
    ],
  };
}

/** Строка осмотра поля: код, подпись, тип и число компаний по значениям (без названий). */
export interface FieldInspection {
  field: CompanyTypeField;
  /** Подпись или код значения -> сколько компаний; пустое значение - «(пусто)». */
  counts: Array<[string, number]>;
}

/** Подпись пустого значения в осмотре. */
export const EMPTY_VALUE_TEXT = '(пусто)';
/** Поле есть в описании, но портал не вернул его в строке компании. */
export const UNREAD_VALUE_TEXT = '(не прочитано)';
/**
 * Значение свободного поля (без списка вариантов) печатается, только если оно общее хотя бы у
 * стольких компаний: «Действующий» у сотни компаний - разбивка, а редкое значение может быть
 * ФИО или названием, и в вывод команды ему нельзя.
 */
export const MIN_SHARED_VALUE_COMPANIES = 3;
/** Длиннее - тоже не печатается: разбивка - короткое слово, длинный текст - заметка. */
export const MAX_SHOWN_VALUE_LENGTH = 40;

/** Подпись значения для вывода: вариант списка - подписью и кодом, свободный текст - как есть. */
function valueText(field: CompanyTypeField, value: string): string {
  const label = field.values.find((item) => item.id === value)?.label;
  return label === undefined ? value : `${label} [${value}]`;
}

/**
 * Числа по значениям для вывода: у свободного поля редкие и длинные значения сводятся в одну
 * строку «(прочие значения: N разных)» - без самих значений.
 */
export function shownValueCounts(
  field: CompanyTypeField,
  counts: ReadonlyMap<string, number>,
): Array<[string, number]> {
  const shown: Array<[string, number]> = [];
  let hiddenCompanies = 0;
  let hiddenValues = 0;
  for (const [value, count] of counts) {
    const listed = field.values.some((item) => item.id === value);
    const safe =
      value === EMPTY_VALUE_TEXT ||
      value === UNREAD_VALUE_TEXT ||
      listed ||
      (count >= MIN_SHARED_VALUE_COMPANIES && value.length <= MAX_SHOWN_VALUE_LENGTH);
    if (safe) {
      const service = value === EMPTY_VALUE_TEXT || value === UNREAD_VALUE_TEXT;
      shown.push([service ? value : valueText(field, value), count]);
    } else {
      hiddenCompanies += count;
      hiddenValues += 1;
    }
  }
  shown.sort((left, right) => right[1] - left[1]);
  if (hiddenValues > 0) {
    shown.push([`(прочие значения: ${hiddenValues} разных, не показаны)`, hiddenCompanies]);
  }
  return shown;
}

/** Посчитать компании по значениям каждого поля-кандидата. Чистая функция. */
export function inspectFieldValues(
  fields: readonly CompanyTypeField[],
  values: ReadonlyMap<string, Record<string, string[]>>,
  companyIds: readonly string[],
): FieldInspection[] {
  return fields.map((field) => {
    const counts = new Map<string, number>();
    for (const id of companyIds) {
      const raw = values.get(id)?.[field.code];
      const keys =
        raw === undefined ? [UNREAD_VALUE_TEXT] : raw.length === 0 ? [EMPTY_VALUE_TEXT] : raw;
      for (const key of keys) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return { field, counts: shownValueCounts(field, counts) };
  });
}
