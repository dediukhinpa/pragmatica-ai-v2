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
import type { ShortlistProposal } from '../../kit/domain/shortlist';
import {
  CONTACT_ROLES,
  CONTACT_ROLE_LABELS,
  contactHasRole,
  directorFieldContact,
  statusesLabel,
  type SupplierCard,
  type SupplierContact,
} from '../../kit/domain/supplier-card';
import { LOCATION_KIND_LABELS, OFFERING_KIND_LABELS } from '../../kit/domain/supplier-card-extra';
import {
  DOCUMENT_FLOW_LABELS,
  PACKAGING_KIND_LABELS,
  PACKAGING_PRICING_LABELS,
  SUPPLIER_KIND_LABELS,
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
const NO_CARDS_TEXT =
  'В шорт-листе нет поставщиков с карточкой в базе: кандидаты из интернета карточки не имеют. ' +
  'Файл не создан.';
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

/** Поставщики списка, у которых есть карточка базы (кандидаты из интернета - без карточки). */
function cardIdsOf(proposal: ShortlistProposal): string[] {
  return [...new Set(proposal.entries.map((entry) => entry.supplierId))].filter(
    (id) => !id.startsWith(EXTERNAL_SUPPLIER_PREFIX),
  );
}

// --- Белый список полей ---

const text = (value: string | undefined): TableCell =>
  value === undefined || value.trim() === '' ? null : value;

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
  { title: 'Мессенджер', path: 'contacts.messenger', read: (contact) => text(contact.messenger) },
  {
    title: 'Основной контакт',
    path: 'contacts.isPrimary',
    read: (contact) => (contact.isPrimary ? 'да' : null),
  },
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
 * скидка для агентства, эксклюзивность, мессенджер, руководитель), с patch-142 снова в файле
 * (решение 7: «поля добавляй»); руководитель - контактом с ролью на листе «Контакты».
 */
export const SHORTLIST_CARD_FIELDS: readonly CardFileField[] = [
  // Раздел 1. О компании.
  { title: 'Поставщик', paths: ['name'], read: (card) => card.name },
  { title: 'Тип', paths: ['statuses', 'status'], read: (card) => text(statusesLabel(card)) },
  {
    title: 'Вид поставщика',
    paths: ['supplierKinds'],
    read: (card) => joined((card.supplierKinds ?? []).map((kind) => SUPPLIER_KIND_LABELS[kind])),
  },
  { title: 'Краткая сводка', paths: ['analytics'], read: (card) => text(card.analytics) },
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
  { title: 'Сайт', paths: ['website'], read: (card) => text(card.website) },
  { title: 'Логотип', paths: ['logoRef'], read: (card) => text(card.logoRef) },
  // Раздел 7. Расположение.
  { title: 'Адрес', paths: ['address'], read: (card) => text(card.address) },
  {
    title: 'Город производства',
    paths: ['productionCity'],
    read: (card) => text(card.productionCity),
  },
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
  {
    title: 'Для транспортной компании',
    paths: ['transportInfo'],
    read: (card) => text(card.transportInfo),
  },
  // Раздел 6. О продукции.
  {
    title: 'Товарные группы',
    paths: ['categories'],
    read: (card) => joined(card.supplies.categories),
  },
  { title: 'Бренды', paths: ['brands'], read: (card) => joined(card.supplies.brands) },
  { title: 'Регионы', paths: ['regions'], read: (card) => joined(card.supplies.regions) },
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
  { title: 'Срок', paths: ['terms', 'terms.leadTime'], read: (card) => text(card.terms.leadTime) },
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
  {
    title: 'Скидка для агентства, %',
    paths: ['agencyDiscountPercent'],
    read: (card) => card.agencyDiscountPercent ?? null,
  },
  {
    title: 'Эксклюзивное партнёрство',
    paths: ['exclusivity'],
    read: (card) => text(card.exclusivity),
  },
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

/**
 * Поля правки карточки, которых в файле нет, и почему. Остальные файл обязан показать: тест
 * сверки полей (общий с анкетой) сверяет вход правки с белым списком, блоком контактов и этим
 * списком - новое поле без столбца и без причины здесь - красный тест.
 */
export const SHORTLIST_CARD_FILE_EXCLUDED: Readonly<Record<string, string>> = {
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
    supplierIds: cardIdsOf(proposal),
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
): Promise<string[]> {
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
  const ids = cardIdsOf(proposal).filter((id) => granted.has(id));
  if (ids.length === 0) throw new DomainError('not_found', NO_CARDS_TEXT);
  return ids;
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

/** Отправить файл: единственный путь и для показа, и для инструмента. Возвращает число строк. */
async function sendCards(
  deps: CardsDeps,
  context: ToolContext,
  requestId: string,
  key: string,
): Promise<number> {
  // Без журнала файл не отправляется: каждая выдача должна остаться в аудите.
  requirePort(deps.supplierCards, 'карточки поставщиков');
  const exporter = requirePort(deps.tableExporter, 'выгрузка таблиц');
  let ids: string[] = [];
  try {
    ids = await allowedCardIds(deps, requestId, context);
    const allowed = new Set(ids);
    // Репозиторий вернёт только запрошенное, но в файл всё равно идут только разрешённые id.
    const cards = (await deps.suppliers.getCards(ids)).filter((card) => allowed.has(card.id));
    if (cards.length === 0) throw new DomainError('not_found', NO_CARDS_TEXT);
    const byId = new Map(cards.map((card) => [card.id, card]));
    const ordered = ids.flatMap((id) => byId.get(id) ?? []);
    ids = ordered.map((card) => card.id);
    const label = await requestLabel(deps, requestId);
    const name = `${CARDS_FILE_PREFIX}${(label ?? '').replace(FILE_NAME_FORBIDDEN, '_')}`;
    const file = await exporter.export(
      buildShortlistCardsSheets(ordered),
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
 * После показа списка: записать право и сразу отправить файл. Не бросает: файл - дополнение к
 * списку, который сотрудник уже видит. Ключ отправки - версия списка, поэтому повтор хода второго
 * файла не пришлёт. В списке нет карточек базы или модуль карточек выключен - файла нет.
 */
export async function offerShortlistCards(
  deps: CardsDeps,
  context: ToolContext,
  proposal: ShortlistProposal,
): Promise<void> {
  if (deps.supplierCards === undefined || cardIdsOf(proposal).length === 0) return;
  try {
    if (!(await grantShortlistCards(deps, context, proposal))) return;
    const key = joinKey(SHORTLIST_CARDS_AUDIT_ACTION, proposal.requestId, proposal.version);
    await sendCards(deps, context, proposal.requestId, key);
  } catch (error) {
    deps.log?.('shortlist_cards_failed', {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
  }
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
    'Первый раз файл отправляет код вместе со списком. Поставщиков назвать нельзя: в файл ' +
    'войдут все поставщики из базы, показанные этому сотруднику в этом чате. Значений карточек ' +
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
  '- Файл с карточками поставщиков из базы код отправляет сам вместе со списком и после «ещё». ' +
  `Если сотрудник просит карточки ещё раз, вызови ${SHORTLIST_CARDS_TOOL} с requestId этой ` +
  'заявки. Права на выгрузку базы для этого не нужны.\n' +
  '- Отказ объясни своими словами. exportSuppliers и createFile вместо этого инструмента не ' +
  'используй.\n';
