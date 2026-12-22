import { z } from 'zod';
import {
  DomainError,
  assertEmployeeChatTurn,
  defineTool,
  isDomainError,
  isEmployeeChatTurn,
  joinKey,
  loadWorkOwner,
  readState,
  requirePort,
  turnPredecessor,
  writeState,
  type ToolContext,
} from '@business-ai/core';
import type { TableCell, TableSheet } from '@business-ai/core';
import {
  SOURCE_LABELS,
  isExcludedEntry,
  type ShortlistEntry,
  type ShortlistProposal,
} from '../../kit/domain/shortlist';
import {
  CONTACT_ROLES,
  CONTACT_ROLE_LABELS,
  contactHasRole,
  directorFieldContact,
  statusesLabel,
  webMarkNote,
  webMarkOf,
  type SupplierCard,
  type SupplierContact,
  type WebMarkField,
} from '../../kit/domain/supplier-card';
import { LOCATION_KIND_LABELS, OFFERING_KIND_LABELS } from '../../kit/domain/supplier-card-extra';
import {
  DOCUMENT_FLOW_LABELS,
  PACKAGING_KIND_LABELS,
  PACKAGING_PRICING_LABELS,
  TRAINING_FORMAT_LABELS,
  type MaterialKind,
} from '../../kit/domain/supplier-card-full';
import { VAT_MODE_LABELS } from '../../kit/domain/supplier-card-values';
import { cardCellValue } from '../suppliers/card-cells';
import {
  EVALUATION_BLOCK_TITLE,
  EVALUATION_COLUMN_KEYS,
  evaluationColumnHeader,
  type EvaluationColumnKey,
} from '../suppliers/supplier-template';
import { FILE_MAX_BYTES } from '../shared/create-file.owned';
import { workSubject } from '../shared/work-owner.owned';
import { EXTERNAL_SUPPLIER_PREFIX, SUMMARY_FILE_FORMAT, type OrderCalcDeps } from './deps';
import { assertOrderOwner } from './order-access';
import { requestLabel } from './request-title';
import { FILE_NAME_FORBIDDEN, textCell } from './shortlist-xlsx';
import { loadProposal } from './state';
import { unclearSupplierIds } from './suspicious-file-card';

/**
 * Файл с карточками поставщиков шорт-листа (решение владельца 01.12.2026, ответ 2). Его получает
 * любой сотрудник, даже без права на карточки и выгрузку базы, но только по поставщикам своего
 * показанного шорт-листа. Поэтому право держит код, а не модель:
 *
 * - право выдаётся при показе: тред, сотрудник, заявка, версия списка, поставщики и срок;
 * - при выдаче проверяются ход сотрудника, тред, сотрудник, владелец заявки, срок и то, что
 *   показанная версия всё ещё текущая. Нет записи или её не прочитать - отказ;
 * - модель передаёт только заявку. Поставщиков она не называет, значений карточек не видит.
 *
 * Поля файла заданы белым списком: новое поле карточки в файл само не попадёт. С patch-142 в
 * файле два листа: «Карточки» (строка на поставщика, все поля карточки по белому списку) и
 * «Контакты» (отдельный блок: строка на человека, по поставщикам, внутри - по ролям ТЗ п.2, с
 * источником контакта). С patch-145 в конце листа «Карточки» - отдельный блок колонок «Оценка
 * поставщика» (раздел 9 инструкции). Оформление - общий слой xlsx проекта за портом
 * `TableExporter`.
 */

/** Название инструмента повторной отправки. */
export const SHORTLIST_CARDS_TOOL = 'sendShortlistCards';
/** Действие в журнале аудита: номер заявки, id поставщиков и их число, без данных карточек. */
export const SHORTLIST_CARDS_AUDIT_ACTION = 'suppliers.shortlist_cards';
/** Право на файл: ключ - тред и заявка. */
export const SHORTLIST_CARDS_NAMESPACE = 'order-calc:shortlist-cards';

const MS_PER_HOUR = 3_600_000;
const GRANT_TTL_HOURS = 24;
/**
 * Срок права, мс. Сутки: сотрудник может вернуться к списку на следующее утро. Позже список
 * показывают заново, и право выдаётся по свежему составу.
 */
export const SHORTLIST_CARDS_TTL_MS = GRANT_TTL_HOURS * MS_PER_HOUR;

const CARDS_SHEET_NAME = 'Карточки';
const CONTACTS_SHEET_NAME = 'Контакты';
const CARDS_FILE_PREFIX = 'Карточки_';
/** Предел текста ячейки Excel: длиннее файл не откроется. */
const CELL_MAX_CHARS = 32_000;
const LIST_SEPARATOR = '; ';
const LINE_SEPARATOR = '\n';
/** Между ролями одного контакта: роли стоят в скобках после ФИО. */
const ROLES_SEPARATOR = ', ';

const NO_GRANT_TEXT =
  'Карточки можно отправить только по шорт-листу, который показан вам в этом чате. ' +
  'Файл не создан; покажите шорт-лист по этой заявке.';
const EXPIRED_TEXT =
  'Шорт-лист показан больше суток назад. Файл не создан; покажите шорт-лист заново.';
const REBUILT_TEXT =
  'Шорт-лист пересобран после показа. Файл не создан; сначала покажите новый список.';
const NO_CARDS_TEXT = 'В показанном шорт-листе нет поставщиков. Файл не создан.';
const TOO_LARGE_TEXT = 'Файл с карточками больше допустимого размера и не создан.';

/** Право на файл, записанное кодом при показе шорт-листа. */
const grantSchema = z.object({
  requestId: z.string().min(1),
  version: z.string().min(1),
  threadId: z.string().min(1),
  userId: z.string().min(1),
  supplierIds: z.array(z.string().min(1)),
  expiresAt: z.string(),
});
type CardsGrant = z.infer<typeof grantSchema>;

const grantKey = (threadId: string, requestId: string): string => joinKey(threadId, requestId);

type CardsDeps = OrderCalcDeps;

/**
 * Все поставщики показанного списка, в его порядке (patch-166). Бой 10.12: в списке 10, в файле
 * 7 - кандидаты из интернета и Telegram (id `ext-…`) отбрасывались. Теперь в файл идут все: у
 * кого нет карточки, строка собирается из того, что есть в списке, с пометкой источника.
 */
function listIdsOf(proposal: ShortlistProposal): string[] {
  return [...new Set(visibleEntries(proposal).map((entry) => entry.supplierId))];
}

/**
 * Строки списка без отклонённых сотрудником («1 и 2 не подходят»): в нумерованном списке они
 * остаются (номера сквозные), а в файл карточек не идут.
 */
function visibleEntries(proposal: ShortlistProposal): ShortlistEntry[] {
  return proposal.entries.filter((entry) => !isExcludedEntry(proposal, entry));
}

/** Id из базы: только по ним читаются карточки (кандидат `ext-…` карточку не получает). */
function isBaseId(id: string): boolean {
  return !id.startsWith(EXTERNAL_SUPPLIER_PREFIX);
}

// --- Белый список полей ---

const text = (value: string | undefined): TableCell =>
  value === undefined || value.trim() === '' ? null : value;

/**
 * Сайт или срок карточки; записанный дозаполнением из интернета и не исправленный человеком -
 * с пометкой «из интернета, не проверено», страницей и датой (patch-172, `webMarks`).
 */
function webMarked(card: SupplierCard, field: WebMarkField, value: string | undefined): TableCell {
  const shown = text(value);
  const mark = webMarkOf(card, field);
  return shown === null || mark === undefined ? shown : `${shown} (${webMarkNote(mark)})`;
}

function joined(parts: ReadonlyArray<string | undefined>, separator = LIST_SEPARATOR): TableCell {
  const filled = parts.filter((part) => part !== undefined && part.trim() !== '');
  return filled.length === 0 ? null : filled.join(separator);
}

function yesNo(value: boolean | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value ? 'да' : 'нет';
}

/**
 * Роли контакта словами по порядку ТЗ п.2: «генеральный директор, владелец». Роль, понятная по
 * должности (карточки, заведённые до отметок ролей), тоже названа. Ролей нет - undefined.
 */
function rolesText(contact: SupplierContact): string | undefined {
  const roles = CONTACT_ROLES.filter((role) => contactHasRole(contact, role));
  return roles.length === 0
    ? undefined
    : roles.map((role) => CONTACT_ROLE_LABELS[role]).join(ROLES_SEPARATOR);
}

/** Подпись контакта без обязательной роли: такие идут в блоке после ролей ТЗ п.2. */
export const OTHER_CONTACT_LABEL = 'другой контакт';
/** ФИО обязательной роли, которой в карточке нет (видно, кого искать у поставщика). */
export const MISSING_ROLE_TEXT = 'нет данных';

/** Место контакта в блоке: по первой роли в порядке CONTACT_ROLES, без роли - в конце. */
function roleRank(contact: SupplierContact): number {
  const index = CONTACT_ROLES.findIndex((role) => contactHasRole(contact, role));
  return index === -1 ? CONTACT_ROLES.length : index;
}

/**
 * Контакты карточки блоком по ролям: генеральный директор, владельцы, ответственный за работу с
 * Прагматикой, затем остальные; внутри роли - порядок карточки. Руководитель из реквизитов без
 * контакта с этой ролью - контактом с ролью (решение 17: отдельной колонки «Руководитель» нет).
 * Обязательная роль без контакта - строкой «нет данных» на своём месте. Решение владельца
 * 02.12 (ответ 3а): файл заменяет карточку (п.9), поэтому в нём есть и ФИО, которые код нашёл и
 * записал сам (директор и владельцы из реестров), - с источником. В шорт-листе, документах и у
 * модели эти ФИО по-прежнему скрыты (`contactNameForUse`).
 */
export function contactsByRole(card: SupplierCard): SupplierContact[] {
  const director = directorFieldContact(card);
  const contacts = director === undefined ? card.contacts : [director, ...card.contacts];
  const missing = CONTACT_ROLES.filter(
    (role) => !contacts.some((contact) => contactHasRole(contact, role)),
  ).map((role): SupplierContact => ({ roles: [role], isPrimary: false }));
  return [...contacts, ...missing]
    .map((contact, index) => ({ contact, index }))
    .sort((a, b) => roleRank(a.contact) - roleRank(b.contact) || a.index - b.index)
    .map(({ contact }) => contact);
}

/** Столбец листа «Контакты»: заголовок, поле контакта (для сверки полей) и значение. */
interface ContactFileField {
  title: string;
  path: string;
  read: (contact: SupplierContact) => TableCell;
}

/** Столбцы блока контактов: всё, что есть у контакта в карточке (инструкция, раздел 2). */
export const SHORTLIST_CONTACT_FIELDS: readonly ContactFileField[] = [
  {
    title: 'Роль',
    path: 'contacts.roles',
    read: (contact) => rolesText(contact) ?? OTHER_CONTACT_LABEL,
  },
  {
    title: 'ФИО',
    path: 'contacts.fullName',
    read: (contact) =>
      contact.fullName ?? contact.phone ?? contact.email ?? contact.messenger
        ? text(contact.fullName)
        : MISSING_ROLE_TEXT,
  },
  { title: 'Должность', path: 'contacts.position', read: (contact) => text(contact.position) },
  { title: 'Телефон', path: 'contacts.phone', read: (contact) => text(contact.phone) },
  { title: 'Email', path: 'contacts.email', read: (contact) => text(contact.email) },
  { title: 'Источник контакта', path: 'contacts.source', read: (contact) => text(contact.source) },
];

function vatText(card: SupplierCard): string | undefined {
  if (card.vatMode === undefined) return undefined;
  const label = VAT_MODE_LABELS[card.vatMode];
  return card.vatMode === 'no_vat' || card.vatRatePercent === undefined
    ? label
    : `${label}, ${card.vatRatePercent}%`;
}

function locationLines(card: SupplierCard): TableCell {
  const lines = (card.locations ?? []).map((place) =>
    joined(
      [
        LOCATION_KIND_LABELS[place.kind],
        place.city,
        place.address,
        place.schedule,
        place.contact,
        place.entry,
        place.loading,
        place.note,
      ],
      ', ',
    ),
  );
  return joined(lines.map((line) => (typeof line === 'string' ? line : undefined)), LINE_SEPARATOR);
}

/** Предложение без аргументов для продаж, кейсов и источника: это внутренние сведения. */
function offeringLines(card: SupplierCard): TableCell {
  const lines = (card.offerings ?? []).map((offering) => {
    const line = joined([
      `${OFFERING_KIND_LABELS[offering.kind]}: ${offering.name}`,
      offering.description,
      offering.terms,
      offering.prices,
      offering.date,
    ]);
    return typeof line === 'string' ? line : undefined;
  });
  return joined(lines, LINE_SEPARATOR);
}

/** Ссылки на материалы одного вида (презентации или портфолио) в базе знаний. */
function materialRefs(card: SupplierCard, kind: MaterialKind): TableCell {
  return joined(
    (card.materials ?? []).filter((item) => item.kind === kind).map((item) => item.ref),
  );
}

/** Столбец файла: заголовок, поля карточки (пути правки, для сверки полей) и значение. */
interface CardFileField {
  title: string;
  paths: readonly string[];
  read: (card: SupplierCard) => TableCell;
}

/**
 * Белый список: поля разделов 10.1-10.8 ТЗ и доработок (решения владельца 01.12, ответ 2: без
 * банковских реквизитов; 02.12, ответ 3б: тип, сводка, логотип, руководитель, год основания,
 * примечания к оплате и договору, материалы, сервис - добавить). Раздел 10.9 - отдельным блоком
 * после этого списка (`SHORTLIST_EVALUATION_FIELDS`, решение владельца 09.12.2026).
 * Сюда намеренно не входят поля из `SHORTLIST_CARD_FILE_EXCLUDED` (с причинами). Новое поле
 * карточки в файл не попадёт, пока его не добавят сюда или туда: тест сверки полей общий для
 * анкеты и файла. Поля, скрытые 08.12 (вид, сводка, бренды, регионы, город производства,
 * скидка для агентства, эксклюзивность, мессенджер), в файле не показываются: решение 7
 * patch-141 отменено владельцем 09.12 (patch-147). Основного контакта в файле тоже нет.
 * Руководитель - контактом с ролью на листе «Контакты» (решение 17), отдельной колонки нет.
 */
export const SHORTLIST_CARD_FIELDS: readonly CardFileField[] = [
  // Раздел 1. О компании.
  { title: 'Поставщик', paths: ['name'], read: (card) => card.name },
  { title: 'Тип', paths: ['statuses', 'status'], read: (card) => text(statusesLabel(card)) },
  { title: 'ИНН', paths: ['inn'], read: (card) => text(card.inn) },
  { title: 'КПП', paths: ['kpp'], read: (card) => text(card.kpp) },
  { title: 'ОГРН', paths: ['ogrn'], read: (card) => text(card.ogrn) },
  { title: 'Юридический адрес', paths: ['legalAddress'], read: (card) => text(card.legalAddress) },
  { title: 'Год основания', paths: ['foundedYear'], read: (card) => card.foundedYear ?? null },
  {
    title: 'Юридические лица',
    paths: ['legalEntities', 'legalEntities.name', 'legalEntities.inn'],
    read: (card) =>
      joined(
        (card.legalEntities ?? []).map((item) =>
          item.inn === undefined ? item.name : `${item.name} ${item.inn}`,
        ),
      ),
  },
  { title: 'Сайт', paths: ['website'], read: (card) => webMarked(card, 'website', card.website) },
  { title: 'Логотип', paths: ['logoRef'], read: (card) => text(card.logoRef) },
  // Раздел 7. Расположение. Адрес и сведения для транспортной компании отдельными колонками
  // сняты (patch-148): они дублируют места (SHORTLIST_CARD_FILE_EXCLUDED). Город производства
  // скрыт ещё отменой решения 7 (patch-147).
  {
    title: 'Офисы, склады, производства',
    paths: [
      'locations',
      'locations.kind',
      'locations.city',
      'locations.address',
      'locations.schedule',
      'locations.contact',
      'locations.entry',
      'locations.loading',
      'locations.note',
    ],
    read: locationLines,
  },
  // Раздел 6. О продукции.
  {
    title: 'Товарные группы',
    paths: ['categories'],
    read: (card) => joined(card.supplies.categories),
  },
  {
    title: 'Контрактная продукция и нанесение',
    paths: [
      'offerings',
      'offerings.kind',
      'offerings.name',
      'offerings.description',
      'offerings.terms',
      'offerings.prices',
      'offerings.date',
    ],
    read: offeringLines,
  },
  { title: 'Технологии', paths: ['technologies'], read: (card) => joined(card.technologies ?? []) },
  {
    title: 'Виды персонализации',
    paths: ['personalizationTypes'],
    read: (card) => joined(card.personalizationTypes ?? []),
  },
  {
    title: 'Технические требования',
    paths: ['technicalRequirements'],
    read: (card) => text(card.technicalRequirements),
  },
  {
    title: 'Презентации',
    paths: ['materials', 'materials.kind', 'materials.ref'],
    read: (card) => materialRefs(card, 'presentation'),
  },
  {
    title: 'Портфолио',
    paths: ['materials', 'materials.kind', 'materials.ref'],
    read: (card) => materialRefs(card, 'portfolio'),
  },
  {
    title: 'Портфолио заказов в Прагматике',
    paths: ['pragmatikaPortfolio'],
    read: (card) => text(card.pragmatikaPortfolio),
  },
  // Раздел 3. Условия работы.
  {
    title: 'Система ценообразования',
    paths: ['pricingSystem'],
    read: (card) => text(card.pricingSystem),
  },
  {
    title: 'Срок',
    paths: ['terms', 'terms.leadTime'],
    read: (card) => webMarked(card, 'leadTime', card.terms.leadTime),
  },
  { title: 'Оплата', paths: ['terms.payment'], read: (card) => text(card.terms.payment) },
  {
    title: 'Комментарии по оплате',
    paths: ['paymentNotes'],
    read: (card) => text(card.paymentNotes),
  },
  {
    title: 'Минимальная партия',
    paths: ['terms.minBatch'],
    read: (card) => text(card.terms.minBatch),
  },
  {
    title: 'Минимальная сумма заказа',
    paths: ['minOrderAmount'],
    read: (card) => text(card.minOrderAmount),
  },
  { title: 'Скидки', paths: ['terms.discounts'], read: (card) => text(card.terms.discounts) },
  { title: 'НДС', paths: ['vatMode', 'vatRatePercent'], read: (card) => text(vatText(card)) },
  {
    title: 'Образцы',
    paths: ['samplesAvailable', 'samplesQuantity', 'samplesTerms'],
    read: (card) =>
      joined([
        yesNo(card.samplesAvailable),
        card.samplesQuantity === undefined ? undefined : `${card.samplesQuantity} шт`,
        card.samplesTerms,
      ]),
  },
  // Раздел 4. Доставка.
  { title: 'Доставка', paths: ['terms.delivery'], read: (card) => text(card.terms.delivery) },
  {
    title: 'Бесплатная доставка',
    paths: ['freeDelivery'],
    read: (card) => text(card.freeDelivery),
  },
  {
    title: 'Упаковка',
    paths: ['packaging', 'packagingPricing'],
    read: (card) =>
      joined([
        card.packaging === undefined ? undefined : PACKAGING_KIND_LABELS[card.packaging],
        card.packagingPricing === undefined
          ? undefined
          : PACKAGING_PRICING_LABELS[card.packagingPricing],
      ]),
  },
  // Раздел 5. Документы и договор.
  {
    title: 'Документооборот',
    paths: ['documentFlow'],
    read: (card) =>
      card.documentFlow === undefined ? null : DOCUMENT_FLOW_LABELS[card.documentFlow],
  },
  {
    title: 'Договор и соглашения',
    paths: ['contractNotes'],
    read: (card) => text(card.contractNotes),
  },
  // Раздел 8. Сервис.
  {
    title: 'Маркетинговая поддержка',
    paths: ['marketingSupport'],
    read: (card) => text(card.marketingSupport),
  },
  {
    title: 'Обучение менеджеров',
    paths: ['trainingFormats'],
    read: (card) =>
      joined((card.trainingFormats ?? []).map((format) => TRAINING_FORMAT_LABELS[format])),
  },
  {
    title: 'Дизайн',
    paths: ['hasOwnDesigners', 'designServices'],
    read: (card) => joined([yesNo(card.hasOwnDesigners), card.designServices]),
  },
  {
    title: 'Контроль качества',
    paths: ['hasQualityControl'],
    read: (card) => text(yesNo(card.hasQualityControl)),
  },
  {
    title: 'Дополнительные услуги',
    paths: ['additionalServices'],
    read: (card) => text(card.additionalServices),
  },
];

// --- Блок «Оценка поставщика» (раздел 9 инструкции) ---

/**
 * Поля карточки за колонкой блока (пути правки, для сверки полей). Оборот - одна колонка: по
 * годам, если они есть, иначе прежняя сумма без года.
 */
const EVALUATION_PATHS: Readonly<Record<EvaluationColumnKey, readonly string[]>> = {
  strengths: ['strengths'],
  weaknesses: ['weaknesses'],
  defectRatePercent: ['defectRatePercent'],
  claimsHandling: ['claimsHandling'],
  competitiveAdvantages: ['competitiveAdvantages'],
  customers: ['customers'],
  turnover: ['turnoverByYear', 'turnoverByYear.year', 'turnoverByYear.rub', 'turnoverRub'],
  okved: ['okved'],
  employeeCount: ['employeeCount'],
};

/**
 * Заголовок колонки блока: название блока и колонка анкеты («Оценка поставщика: заказчики»).
 * Шапка листа одна, поэтому блок виден по началу заголовка, а не по строке над ней.
 */
function evaluationTitle(key: EvaluationColumnKey): string {
  const header = evaluationColumnHeader(key);
  return `${EVALUATION_BLOCK_TITLE}: ${header.charAt(0).toLowerCase()}${header.slice(1)}`;
}

/**
 * Блок «Оценка поставщика» (patch-145): решение владельца 09.12.2026 отменило решение 01.12
 * «раздел 9 в файл не идёт». Отдельные колонки после всех колонок `SHORTLIST_CARD_FIELDS`, в
 * порядке анкеты и с теми же значениями (`cardCellValue`): оборот по годам, иначе прежняя сумма;
 * процент брака и работа с рекламациями - две соседние колонки. Колонки есть всегда, нет данных -
 * пустая ячейка: оборот, ОКВЭД и численность код сам не ищет (бесплатного источника нет).
 */
export const SHORTLIST_EVALUATION_FIELDS: readonly CardFileField[] = EVALUATION_COLUMN_KEYS.map(
  (key) => ({
    title: evaluationTitle(key),
    paths: EVALUATION_PATHS[key],
    read: (card: SupplierCard) => cardCellValue(card, key),
  }),
);

/** Столбцы листа «Карточки»: белый список, затем блок «Оценка поставщика». */
const CARDS_SHEET_FIELDS: readonly CardFileField[] = [
  ...SHORTLIST_CARD_FIELDS,
  ...SHORTLIST_EVALUATION_FIELDS,
];

const EDIT_OPERATION = 'операция правки, не поле карточки.';

/** Причина для дублей раздела 7 (patch-148): то же есть в колонке «Офисы, склады, производства». */
const ADDRESS_DUPLICATE =
  'дубль колонки «Офисы, склады, производства» (patch-148, раздел 7); данные в базе остаются.';

/**
 * Поля правки карточки, которых в файле нет, и почему. Остальные файл обязан показать: тест
 * сверки полей (общий с анкетой) сверяет вход правки с белым списком, блоком контактов и этим
 * списком - новое поле без столбца и без причины здесь - красный тест.
 */
/** Почему в файле нет полей, скрытых 08.12. */
const HIDDEN_0812_REASON =
  'скрыто 08.12: решение 7 patch-141 отменено владельцем 09.12 (patch-147); данные в базе ' +
  'остаются, поиск по брендам и регионам - как прежде.';

export const SHORTLIST_CARD_FILE_EXCLUDED: Readonly<Record<string, string>> = {
  supplierKinds: HIDDEN_0812_REASON,
  analytics: HIDDEN_0812_REASON,
  brands: HIDDEN_0812_REASON,
  regions: HIDDEN_0812_REASON,
  productionCity: HIDDEN_0812_REASON,
  agencyDiscountPercent: HIDDEN_0812_REASON,
  exclusivity: HIDDEN_0812_REASON,
  'contacts.messenger': HIDDEN_0812_REASON,
  'contacts.isPrimary': 'основного контакта в файле нет (patch-147): его ставит система.',
  bankName: 'банковские реквизиты в файл не идут (решение владельца 01.12, ответ 2).',
  bik: 'банковские реквизиты в файл не идут (решение владельца 01.12, ответ 2).',
  settlementAccount: 'банковские реквизиты в файл не идут (решение владельца 01.12, ответ 2).',
  correspondentAccount:
    'банковские реквизиты в файл не идут (решение владельца 01.12, ответ 2).',
  'offerings.cases': 'кейсы и аргументы для продаж - внутренние сведения Прагматики.',
  'offerings.salesPoints': 'кейсы и аргументы для продаж - внутренние сведения Прагматики.',
  'offerings.source': 'служебное поле: откуда взято предложение.',
  'materials.title': 'название файла; в файле - сами ссылки на материалы.',
  note: 'заметки к карточке - внутренние (решение владельца 01.12, ответ 2).',
  clear: EDIT_OPERATION,
  removeContacts: EDIT_OPERATION,
  removeLocations: EDIT_OPERATION,
  removeOfferings: EDIT_OPERATION,
  removeCategories: EDIT_OPERATION,
  removeBrands: EDIT_OPERATION,
  removeRegions: EDIT_OPERATION,
  address: ADDRESS_DUPLICATE,
  transportInfo: ADDRESS_DUPLICATE,
};

/**
 * Поля карточки (пути правки), которые показывает файл: столбцы листа «Карточки» (с блоком
 * «Оценка поставщика»), столбцы листа «Контакты» и руководитель из реквизитов (контактом с ролью).
 */
export function shortlistCardFilePaths(): Set<string> {
  return new Set([
    ...CARDS_SHEET_FIELDS.flatMap((field) => field.paths),
    'contacts',
    ...SHORTLIST_CONTACT_FIELDS.map((field) => field.path),
    'directorName',
  ]);
}

/** Ячейка: не формула и не длиннее предела Excel. */
function fileCell(value: TableCell): TableCell {
  return textCell(typeof value === 'string' ? value.slice(0, CELL_MAX_CHARS) : value);
}

/**
 * Лист «Карточки»: строка на поставщика, столбцы - только белый список и в конце блок «Оценка
 * поставщика». Чистая функция.
 */
export function buildShortlistCardsSheet(cards: readonly SupplierCard[]): TableSheet {
  return {
    name: CARDS_SHEET_NAME,
    columns: CARDS_SHEET_FIELDS.map((field) => field.title),
    rows: cards.map((card) => CARDS_SHEET_FIELDS.map((field) => fileCell(field.read(card)))),
  };
}

/**
 * Лист «Контакты»: строка на человека, поставщики в порядке листа «Карточки», внутри - по ролям
 * (`contactsByRole`). Первый столбец - поставщик: по нему строки сводятся с листом карточек.
 */
export function buildShortlistContactsSheet(cards: readonly SupplierCard[]): TableSheet {
  return {
    name: CONTACTS_SHEET_NAME,
    columns: ['Поставщик', ...SHORTLIST_CONTACT_FIELDS.map((field) => field.title)],
    rows: cards.flatMap((card) =>
      contactsByRole(card).map((contact) => [
        fileCell(card.name),
        ...SHORTLIST_CONTACT_FIELDS.map((field) => fileCell(field.read(contact))),
      ]),
    ),
  };
}

/** Строка файла: карточка базы либо строка показанного списка без карточки (patch-166). */
export type ShortlistFileRow =
  | { kind: 'card'; card: SupplierCard }
  | { kind: 'list'; entry: ShortlistEntry; inBase: boolean };

/** Разрешённые поставщики и строки показанного списка (данные строк без карточки). */
interface AllowedRows {
  ids: string[];
  entries: readonly ShortlistEntry[];
}

/** Последняя колонка листа «Карточки»: откуда строка (patch-166). */
export const FILE_SOURCE_COLUMN = 'Источник';
/** Строка из карточки базы. */
export const FILE_SOURCE_BASE = 'база поставщиков';
/**
 * Колонка после «Источника»: дополнительные сведения по поставщику (например, дозаполнение из
 * интернета по строкам показанного списка). Пусто - сведений нет.
 */
export const FILE_EXTRA_COLUMN = 'Дополнительные сведения';

/** Дополнительные сведения по `supplierId` для колонки `FILE_EXTRA_COLUMN`. */
export type ShortlistFileExtras = ReadonlyMap<string, string>;

/**
 * Дополнительные сведения к файлу по строкам показанного списка: дозаполнение из интернета
 * (порт `supplierListFill`, patch-167), строки одного поставщика - через перенос строки. Нет порта
 * - пусто; сбой источника файла не останавливает (вызывающий ловит и идёт без сведений).
 */
export async function shortlistFileExtras(
  deps: CardsDeps,
  context: ToolContext,
  requestId: string,
  entries: readonly ShortlistEntry[],
): Promise<ShortlistFileExtras> {
  if (deps.supplierListFill === undefined || entries.length === 0) return new Map();
  const lines = await deps.supplierListFill.linesFor(context, requestId, entries);
  return new Map(
    [...lines].flatMap(([id, items]) =>
      items.length === 0 ? [] : [[id, items.join(LINE_SEPARATOR)] as const],
    ),
  );
}

/** Порядок списка: у кого есть карточка - карточка, у остальных - строка списка. */
function fileRowsOf(
  ids: readonly string[],
  cards: readonly SupplierCard[],
  entries: readonly ShortlistEntry[],
): ShortlistFileRow[] {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const entryById = new Map(entries.map((entry) => [entry.supplierId, entry]));
  return ids.flatMap((id): ShortlistFileRow[] => {
    const card = byId.get(id);
    if (card !== undefined) return [{ kind: 'card', card }];
    const entry = entryById.get(id);
    return entry === undefined ? [] : [{ kind: 'list', entry, inBase: isBaseId(id) }];
  });
}

/** Пометка строки без карточки: почему нет карточки и откуда сведения. */
function listSourceText(entry: ShortlistEntry, inBase: boolean): string {
  const sources = [...new Set(entry.sources.map((source) => SOURCE_LABELS[source]))];
  const where = inBase ? 'карточка в базе не найдена' : 'нет в базе поставщиков';
  return sources.length === 0 ? where : `${where}; источник: ${sources.join(', ')}`;
}

/** Сайт строки списка: страница кандидата из интернета, иначе сайт, найденный при обогащении. */
function listSite(entry: ShortlistEntry): string | undefined {
  const page = entry.references.find((item) => /^https?:\/\//iu.test(item));
  return page ?? entry.website ?? entry.webEnrichment?.site;
}

/** Что известно из списка, по колонкам листа «Карточки»; остальные колонки пусты. */
function listCells(entry: ShortlistEntry): Record<string, TableCell> {
  return {
    Поставщик: entry.name,
    Сайт: text(listSite(entry)),
    'Офисы, склады, производства': joined([entry.city, entry.address]),
    Срок: text(entry.leadTime),
  };
}

/**
 * Листы файла по строкам показанного списка (patch-166): строка карточки - как раньше, строка
 * без карточки - тем, что есть в списке; в последней колонке «Источник» - откуда строка.
 */
export function buildShortlistFileSheets(
  rows: readonly ShortlistFileRow[],
  extras: ShortlistFileExtras = new Map(),
): TableSheet[] {
  const cards = rows.flatMap((row) => (row.kind === 'card' ? [row.card] : []));
  const cardsSheet = buildShortlistCardsSheet(cards);
  const contactsSheet = buildShortlistContactsSheet(cards);
  const cardRows = new Map(cards.map((card, index) => [card.id, cardsSheet.rows[index] ?? []]));
  const extraOf = (id: string): TableCell => fileCell(text(extras.get(id)));
  const sheetRows = rows.map((row) => {
    if (row.kind === 'card') {
      return [...(cardRows.get(row.card.id) ?? []), FILE_SOURCE_BASE, extraOf(row.card.id)];
    }
    const cells = listCells(row.entry);
    return [
      ...CARDS_SHEET_FIELDS.map((field) => fileCell(cells[field.title] ?? null)),
      fileCell(listSourceText(row.entry, row.inBase)),
      extraOf(row.entry.supplierId),
    ];
  });
  const listContacts = rows.flatMap((row) => {
    if (row.kind !== 'list') return [];
    const { contacts, email } = row.entry;
    if ((contacts ?? '').trim() === '' && (email ?? '').trim() === '') return [];
    const line = contacts !== undefined && email !== undefined && contacts.includes(email);
    const cells: Record<string, TableCell> = {
      ФИО: text(contacts),
      Email: line ? null : text(email),
      'Источник контакта': listSourceText(row.entry, row.inBase),
    };
    return [
      [
        fileCell(row.entry.name),
        ...SHORTLIST_CONTACT_FIELDS.map((field) => fileCell(cells[field.title] ?? null)),
      ],
    ];
  });
  return [
    {
      ...cardsSheet,
      columns: [...cardsSheet.columns, FILE_SOURCE_COLUMN, FILE_EXTRA_COLUMN],
      rows: sheetRows,
    },
    { ...contactsSheet, rows: [...contactsSheet.rows, ...listContacts] },
  ];
}

/** Листы файла карточек: «Карточки» и «Контакты». */
export function buildShortlistCardsSheets(cards: readonly SupplierCard[]): TableSheet[] {
  return [buildShortlistCardsSheet(cards), buildShortlistContactsSheet(cards)];
}

// --- Право и выдача ---

/**
 * Записать право на файл после показа списка сотруднику. Право получает только сотрудник, который
 * ведёт заявку. Нет хода сотрудника или владельца заявки - права нет: чужой список, показанный по
 * названному моделью id, файла не даёт.
 */
export async function grantShortlistCards(
  deps: CardsDeps,
  context: ToolContext,
  proposal: ShortlistProposal,
): Promise<boolean> {
  if (!isEmployeeChatTurn(context)) return false;
  const userId = assertEmployeeChatTurn(context);
  await assertOwnOrder(deps, proposal.requestId, context);
  const grant: CardsGrant = {
    requestId: proposal.requestId,
    version: proposal.version,
    threadId: context.threadId,
    userId,
    supplierIds: listIdsOf(proposal),
    expiresAt: new Date(deps.clock.now().getTime() + SHORTLIST_CARDS_TTL_MS).toISOString(),
  };
  // done: срок права задаёт код, забытую запись уберёт ретенция состояния.
  const key = grantKey(context.threadId, proposal.requestId);
  await writeState(deps.state, SHORTLIST_CARDS_NAMESPACE, key, grant, { done: true });
  return true;
}

/** Заявку ведёт этот сотрудник. Заявка без владельца файла не даёт (`assertOrderOwner` пускает). */
async function assertOwnOrder(
  deps: CardsDeps,
  requestId: string,
  context: ToolContext,
): Promise<void> {
  if ((await loadWorkOwner(deps.state, workSubject.order(requestId))) === null) {
    throw new DomainError('access_denied', NO_GRANT_TEXT);
  }
  await assertOrderOwner(deps, requestId, context);
}

/** Проверить право и вернуть поставщиков, по которым можно отправить карточки. */
async function allowedCardIds(
  deps: CardsDeps,
  requestId: string,
  context: ToolContext,
): Promise<AllowedRows> {
  const userId = assertEmployeeChatTurn(context);
  const grant = await readState(
    deps.state,
    SHORTLIST_CARDS_NAMESPACE,
    grantKey(context.threadId, requestId),
    grantSchema,
  );
  const own =
    grant !== null &&
    grant.userId === userId &&
    grant.threadId === context.threadId &&
    grant.requestId === requestId;
  if (!own) throw new DomainError('access_denied', NO_GRANT_TEXT);
  await assertOwnOrder(deps, requestId, context);
  const expires = Date.parse(grant.expiresAt);
  // Нечитаемый срок - тоже отказ.
  if (!(expires > deps.clock.now().getTime())) {
    throw new DomainError('access_denied', EXPIRED_TEXT);
  }
  const proposal = await loadProposal(deps, requestId);
  if (proposal === null || proposal.version !== grant.version) {
    throw new DomainError('conflict', REBUILT_TEXT);
  }
  const granted = new Set(grant.supplierIds);
  const ids = listIdsOf(proposal).filter((id) => granted.has(id));
  if (ids.length === 0) throw new DomainError('not_found', NO_CARDS_TEXT);
  return { ids, entries: visibleEntries(proposal) };
}

/** Запись аудита без данных карточек; сбой журнала виден в логе, файл уже у сотрудника. */
async function audit(
  deps: CardsDeps,
  context: ToolContext,
  requestId: string,
  fact: { result: string; ids: readonly string[]; key: string },
): Promise<void> {
  const { initiator } = context;
  const actor =
    initiator.kind === 'user' ? `user:${initiator.userId}` : `system:${initiator.kind}`;
  try {
    await requirePort(deps.supplierCards, 'карточки поставщиков').audit.append(
      {
        at: deps.clock.now().toISOString(),
        actor,
        agent: context.agentId,
        action: SHORTLIST_CARDS_AUDIT_ACTION,
        details: `request=${requestId} rows=${fact.ids.length} suppliers=${fact.ids.join(',')}`,
        result: fact.result,
      },
      joinKey(SHORTLIST_CARDS_AUDIT_ACTION, fact.key, fact.result),
    );
  } catch (error) {
    deps.log?.('shortlist_cards_audit_failed', {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
  }
}

/** Что уже известно отложенной отправке: строки показа и итог дозаполнения. */
interface CardsSource {
  rows?: AllowedRows | undefined;
  extras?: ShortlistFileExtras | undefined;
}

/**
 * Сколько ждать дозаполнение перед файлом, мс: общий срок порта (90 с) и запись в карточки.
 * Дольше файл уходит без дополнений - зависший источник его не задерживает.
 */
export const CARDS_FILL_WAIT_MS = 120_000;
const MS_PER_MINUTE = 60_000;
/** Дозаполнение не уложилось в `CARDS_FILL_WAIT_MS`. */
const FILL_TIMEOUT_CODE = 'fill_timeout';

/** Работа порта дозаполнения не дольше предела; не успела - `DomainError`, её итог не ждут. */
async function withinFillWait<T>(deps: CardsDeps, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new DomainError('external_failure', FILL_TIMEOUT_CODE)),
      deps.supplierListFillWaitMs ?? CARDS_FILL_WAIT_MS,
    );
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Отправить файл: единственный путь и для показа, и для инструмента. Возвращает число строк. */
async function sendCards(
  deps: CardsDeps,
  context: ToolContext,
  requestId: string,
  key: string,
  source: CardsSource = {},
): Promise<number> {
  // Без журнала файл не отправляется: каждая выдача должна остаться в аудите.
  requirePort(deps.supplierCards, 'карточки поставщиков');
  const exporter = requirePort(deps.tableExporter, 'выгрузка таблиц');
  let ids: string[] = [];
  try {
    const granted = source.rows ?? (await allowedCardIds(deps, requestId, context));
    // Пометка «название надо уточнить» могла появиться после показа: такие строки не идут.
    const hidden = await unclearSupplierIds(deps.suppliers, granted.ids);
    const allowedRows: AllowedRows = {
      ids: granted.ids.filter((id) => !hidden.has(id)),
      entries: granted.entries.filter((entry) => !hidden.has(entry.supplierId)),
    };
    if (allowedRows.ids.length === 0) throw new DomainError('not_found', NO_CARDS_TEXT);
    ids = allowedRows.ids;
    const allowed = new Set(ids.filter(isBaseId));
    // Репозиторий вернёт только запрошенное, но в файл всё равно идут только разрешённые id.
    const cards = (await deps.suppliers.getCards([...allowed])).filter((card) =>
      allowed.has(card.id),
    );
    const ordered = fileRowsOf(ids, cards, allowedRows.entries);
    // Дополнительные сведения - дополнение: их сбой или зависание файл не останавливают.
    const extras =
      (hidden.size > 0 ? undefined : source.extras) ??
      (await withinFillWait(
        deps,
        shortlistFileExtras(deps, context, requestId, shownRows(allowedRows)),
      ).catch((): ShortlistFileExtras => new Map()));
    const label = await requestLabel(deps, requestId);
    const name = `${CARDS_FILE_PREFIX}${(label ?? '').replace(FILE_NAME_FORBIDDEN, '_')}`;
    const file = await exporter.export(
      buildShortlistFileSheets(ordered, extras),
      SUMMARY_FILE_FORMAT,
      `${name}.${SUMMARY_FILE_FORMAT}`,
    );
    if (file.bytes.length > FILE_MAX_BYTES) {
      throw new DomainError('invalid_input', TOO_LARGE_TEXT);
    }
    await deps.chat.sendFile(
      context.threadId,
      { name: file.fileName, mimeType: file.mimeType, content: file.bytes },
      key,
    );
  } catch (error) {
    const result = isDomainError(error) ? error.code : 'unexpected';
    await audit(deps, context, requestId, { result, ids: [], key });
    throw error;
  }
  // Запись «ok» - после отправки: она говорит о доставленном файле.
  await audit(deps, context, requestId, { result: 'ok', ids, key });
  return ids.length;
}

/**
 * После показа списка: записать право и отправить ОДИН файл (решение владельца 14.12: прежние
 * «сразу» и «ещё раз со сведениями» приходили двумя файлами с одним именем). С дозаполнением файл
 * уходит после него, не задерживая вопрос выбора; без дозаполнения - сразу. Не бросает: файл -
 * дополнение к списку, который сотрудник уже видит. Ключ отправки - версия списка, поэтому повтор
 * хода второго файла не пришлёт. Список пуст или модуль карточек выключен - файла нет.
 */
export async function offerShortlistCards(
  deps: CardsDeps,
  context: ToolContext,
  proposal: ShortlistProposal,
): Promise<void> {
  if (deps.supplierCards === undefined || listIdsOf(proposal).length === 0) return;
  try {
    if (!(await grantShortlistCards(deps, context, proposal))) return;
    const { requestId } = proposal;
    const key = joinKey(SHORTLIST_CARDS_AUDIT_ACTION, requestId, proposal.version);
    if (deps.supplierListFill === undefined) {
      await sendCards(deps, context, requestId, key);
      return;
    }
    // Строки показа берутся сейчас: пересборка списка за время ожидания файл не отменит. Сбой
    // чтения - отправка прочтёт их заново и запишет отказ в аудит, если не сможет.
    const rows = await allowedCardIds(deps, requestId, context).catch(() => undefined);
    sendAfterFill(deps, context, requestId, key, rows, proposal.version);
  } catch (error) {
    deps.log?.('shortlist_cards_failed', { code: codeOf(error) });
  }
}

/**
 * Строка в конце списка: файл с карточками придёт сам. Срок - предел дозаполнения
 * (`CARDS_FILL_WAIT_MS`, 2 минуты); без файла строки нет.
 */
export function cardsFilePromise(waitMs: number): string {
  const minutes = Math.round(waitMs / MS_PER_MINUTE);
  return (
    'Файл с карточками поставщиков соберу и пришлю сюда в течение ' +
    `${minutes} ${minutesWord(minutes)}, писать ничего не нужно.`
  );
}

/** «минуту» после «в течение 1», «минут» после 2, 5 («в течение 2 минут»: родительный). */
export function minutesWord(count: number): string {
  const tail = count % MOD_HUNDRED;
  if (tail >= TEEN_FROM && tail <= TEEN_TO) return 'минут';
  return count % MOD_TEN === 1 ? 'минуты' : 'минут';
}
const MOD_TEN = 10;
const MOD_HUNDRED = 100;
const TEEN_FROM = 11;
const TEEN_TO = 14;

export const CARDS_FILE_PROMISE = cardsFilePromise(CARDS_FILL_WAIT_MS);

/**
 * Файл будет отправлен после этого показа: модуль карточек включён, ход - сотрудника из чата,
 * в списке есть поставщики. Обещание в списке даётся только при этом условии.
 */
export function isCardsFilePlanned(
  deps: CardsDeps,
  context: ToolContext,
  proposal: ShortlistProposal,
): boolean {
  return (
    deps.supplierCards !== undefined &&
    isEmployeeChatTurn(context) &&
    listIdsOf(proposal).length > 0
  );
}

/** Код ошибки для журнала: без текста и данных. */
function codeOf(error: unknown): string {
  return isDomainError(error) ? error.code : 'unexpected';
}

/** Показанные строки списка (дозаполняются только они). */
function shownRows(allowedRows: AllowedRows): ShortlistEntry[] {
  const shown = new Set(allowedRows.ids);
  return allowedRows.entries.filter((entry) => shown.has(entry.supplierId));
}

/** Фоновые дозаполнения после показа: тесты дожидаются их через `settleShortlistFills`. */
const pendingFills = new Set<Promise<void>>();

/** Дождаться фоновых дозаполнений (для тестов и остановки процесса). */
export async function settleShortlistFills(): Promise<void> {
  while (pendingFills.size > 0) await Promise.all([...pendingFills]);
}

/**
 * Один файл после дозаполнения (patch-167), вне хода: шорт-лист и вопрос выбора его не ждут. Ход
 * к этому времени закончен, поэтому сигнал хода не передаётся. Дозаполнение пусто, упало или не
 * уложилось в `CARDS_FILL_WAIT_MS` - уходит тот же файл без дополнений.
 */
function sendAfterFill(
  deps: CardsDeps,
  context: ToolContext,
  requestId: string,
  key: string,
  rows: AllowedRows | undefined,
  version: string,
): void {
  const { signal: _turnSignal, ...detached } = context;
  // Список пересобрали, пока шло дозаполнение: сводка прежней версии устарела (.76, жалоба 10:
  // строка про 2 поставщиков пришла под списком из 10). Файл показанного списка остаётся.
  const superseded = async (): Promise<boolean> =>
    (await loadProposal(deps, requestId).catch(() => null))?.version !== version;
  const run = async (): Promise<void> => {
    const shown = rows === undefined ? [] : shownRows(rows);
    const extras = await withinFillWait(
      deps,
      shortlistFileExtras(deps, detached, requestId, shown),
    ).catch((error: unknown): ShortlistFileExtras => {
      deps.log?.('shortlist_cards_fill_failed', { code: codeOf(error) });
      return new Map();
    });
    try {
      await sendCards(deps, detached, requestId, key, { rows, extras });
    } catch (error) {
      if (extras.size === 0) throw error;
      // Файл со сведениями не собрался или не ушёл: сам файл важнее сведений.
      deps.log?.('shortlist_cards_fill_failed', { code: codeOf(error) });
      await sendCards(deps, detached, requestId, key, { rows, extras: new Map() });
      return;
    }
    if (extras.size === 0) return;
    if (await superseded()) {
      deps.log?.('shortlist_cards_superseded', { stage: 'summary' });
      return;
    }
    // patch-172: одна строка в чат - у скольких поставщиков что записано в карточки и у скольких
    // нет; она ссылается на файл со сведениями, поэтому идёт только после него.
    const summary = await deps.supplierListFill
      ?.summaryFor?.(detached, requestId, shown)
      .catch(() => undefined);
    if (summary !== undefined) {
      await deps.chat.reply(detached.threadId, { text: summary }, joinKey(key, 'summary'));
    }
  };
  const job = run().catch((error: unknown) => {
    deps.log?.('shortlist_cards_failed', { code: codeOf(error) });
  });
  pendingFills.add(job);
  void job.finally(() => pendingFills.delete(job));
}

interface SendCardsInput {
  requestId: string;
}
interface SendCardsOutput {
  status: 'sent';
  suppliers: number;
  message: string;
}

/** Прислать карточки поставщиков показанного шорт-листа ещё раз. */
export const sendShortlistCards = defineTool<SendCardsInput, SendCardsOutput, OrderCalcDeps>({
  name: SHORTLIST_CARDS_TOOL,
  description:
    'Ещё раз прислать сотруднику файл с карточками поставщиков шорт-листа по заявке requestId. ' +
    'Первый раз файл отправляет код сам после показа списка. Поставщиков назвать нельзя: в файл ' +
    'войдут все поставщики, показанные этому сотруднику в этом чате (без карточки - строка из ' +
    'списка с пометкой источника). Значений карточек ' +
    'в ответе нет.',
  sideEffect: true,
  inputSchema: z.object({ requestId: z.string().min(1) }),
  outputSchema: z.object({
    status: z.literal('sent'),
    suppliers: z.number().int().positive(),
    message: z.string(),
  }),
  idempotencyKey: (input) => `shortlist-cards:${input.requestId}`,
  // Ключ «на ход»: повтор хода второго файла не пришлёт, новая просьба - новый файл.
  idempotencyPredecessor: async (_input, _deps, threadId, turnNumber) =>
    turnPredecessor(threadId, turnNumber),
  async execute(input, deps, context) {
    const key = joinKey(SHORTLIST_CARDS_AUDIT_ACTION, context.operationId);
    const suppliers = await sendCards(deps, context, input.requestId, key);
    return {
      status: 'sent',
      suppliers,
      message: 'Файл с карточками отправлен в чат. Скажи об этом коротко, данные не пересказывай.',
    };
  },
});

/** Абзац промпта: когда вызывать `sendShortlistCards`. */
export const SHORTLIST_CARDS_PROMPT =
  '\n\n## Карточки поставщиков шорт-листа\n' +
  '- Файл с карточками всех поставщиков списка (без карточки - строка из списка) код ' +
  'отправляет сам после показа списка и после «ещё»; он может прийти на пару минут позже ' +
  'списка, поэтому не пиши, что файл уже отправлен. ' +
  `Если сотрудник просит карточки ещё раз, вызови ${SHORTLIST_CARDS_TOOL} с requestId этой ` +
  'заявки. Права на выгрузку базы для этого не нужны.\n' +
  '- Отказ объясни своими словами. exportSuppliers и createFile вместо этого инструмента не ' +
  'используй.\n';
