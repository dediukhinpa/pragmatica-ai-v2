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
  CONTACT_ROLE_LABELS,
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
 * Поля файла заданы белым списком: новое поле карточки в файл само не попадёт.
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

/** Роли контакта словами: «генеральный директор, владелец»; ролей нет - undefined. */
function rolesText(contact: SupplierContact): string | undefined {
  const roles = (contact.roles ?? []).map((role) => CONTACT_ROLE_LABELS[role]);
  return roles.length === 0 ? undefined : roles.join(ROLES_SEPARATOR);
}

/**
 * Контакт одной строкой: ФИО с ролями, должность, телефон, почта, мессенджер. Решение владельца
 * 02.12 (ответ 3а): файл заменяет карточку (п.9), поэтому в нём есть и ФИО, которые код нашёл и
 * записал сам (директор и владельцы из реестров), и их роли - без них такое ФИО ни о чём не
 * говорит. В шорт-листе, документах и у модели эти ФИО по-прежнему скрыты
 * (`contactNameForUse`). Источник контакта - служебное поле, в файл не идёт.
 */
function contactLine(contact: SupplierContact): string | undefined {
  const name = contact.fullName?.trim() === '' ? undefined : contact.fullName;
  const roles = rolesText(contact);
  const who = name === undefined || roles === undefined ? (name ?? roles) : `${name} (${roles})`;
  const line = joined(
    [
      who,
      contact.position,
      contact.phone,
      contact.email,
      contact.messenger,
    ],
    ', ',
  );
  return typeof line === 'string' ? line : undefined;
}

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

/** Столбец файла: заголовок и значение по карточке. */
interface CardFileField {
  title: string;
  read: (card: SupplierCard) => TableCell;
}

/**
 * Белый список: поля разделов 10.1-10.8 ТЗ и доработок (решения владельца 01.12, ответ 2: без
 * банковских реквизитов и внутренних оценок; 02.12, ответ 3б: тип, сводка, логотип,
 * руководитель, год основания, примечания к оплате и договору, материалы, сервис - добавить).
 * Сюда намеренно не входят: банк, БИК и счета; раздел 10.9 «Оценка поставщика» (сильные и
 * слабые стороны, брак, рекламации, преимущества, заказчики, оборот, ОКВЭД, численность),
 * рейтинг и заметки; служебные поля (кто и когда менял, источники). Новое поле карточки в файл
 * не попадёт, пока его не добавят сюда.
 */
export const SHORTLIST_CARD_FIELDS: readonly CardFileField[] = [
  { title: 'Поставщик', read: (card) => card.name },
  {
    title: 'Вид',
    read: (card) => joined((card.supplierKinds ?? []).map((kind) => SUPPLIER_KIND_LABELS[kind])),
  },
  { title: 'Тип', read: (card) => text(statusesLabel(card)) },
  { title: 'Краткая сводка', read: (card) => text(card.analytics) },
  { title: 'ИНН', read: (card) => text(card.inn) },
  { title: 'КПП', read: (card) => text(card.kpp) },
  { title: 'ОГРН', read: (card) => text(card.ogrn) },
  { title: 'Юридический адрес', read: (card) => text(card.legalAddress) },
  { title: 'Руководитель', read: (card) => text(card.directorName) },
  { title: 'Год основания', read: (card) => card.foundedYear ?? null },
  {
    title: 'Юридические лица',
    read: (card) =>
      joined(
        (card.legalEntities ?? []).map((item) =>
          item.inn === undefined ? item.name : `${item.name} ${item.inn}`,
        ),
      ),
  },
  { title: 'Сайт', read: (card) => text(card.website) },
  { title: 'Логотип', read: (card) => text(card.logoRef) },
  {
    title: 'Контакты',
    read: (card) => joined(card.contacts.map(contactLine), LINE_SEPARATOR),
  },
  { title: 'Город производства', read: (card) => text(card.productionCity) },
  { title: 'Адрес', read: (card) => text(card.address) },
  { title: 'Офисы, склады, производства', read: locationLines },
  { title: 'Для транспортной компании', read: (card) => text(card.transportInfo) },
  { title: 'Товарные группы', read: (card) => joined(card.supplies.categories) },
  { title: 'Бренды', read: (card) => joined(card.supplies.brands) },
  { title: 'Регионы', read: (card) => joined(card.supplies.regions) },
  { title: 'Контрактная продукция и нанесение', read: offeringLines },
  { title: 'Технологии', read: (card) => joined(card.technologies ?? []) },
  { title: 'Виды персонализации', read: (card) => joined(card.personalizationTypes ?? []) },
  { title: 'Технические требования', read: (card) => text(card.technicalRequirements) },
  { title: 'Презентации', read: (card) => materialRefs(card, 'presentation') },
  { title: 'Портфолио', read: (card) => materialRefs(card, 'portfolio') },
  { title: 'Портфолио заказов в Прагматике', read: (card) => text(card.pragmatikaPortfolio) },
  { title: 'Срок', read: (card) => text(card.terms.leadTime) },
  { title: 'Оплата', read: (card) => text(card.terms.payment) },
  { title: 'Комментарии по оплате', read: (card) => text(card.paymentNotes) },
  { title: 'Доставка', read: (card) => text(card.terms.delivery) },
  { title: 'Бесплатная доставка', read: (card) => text(card.freeDelivery) },
  { title: 'Минимальная партия', read: (card) => text(card.terms.minBatch) },
  { title: 'Минимальная сумма заказа', read: (card) => text(card.minOrderAmount) },
  { title: 'Скидки', read: (card) => text(card.terms.discounts) },
  { title: 'Скидка для агентства, %', read: (card) => card.agencyDiscountPercent ?? null },
  { title: 'НДС', read: (card) => text(vatText(card)) },
  {
    title: 'Образцы',
    read: (card) =>
      joined([
        yesNo(card.samplesAvailable),
        card.samplesQuantity === undefined ? undefined : `${card.samplesQuantity} шт`,
        card.samplesTerms,
      ]),
  },
  {
    title: 'Упаковка',
    read: (card) =>
      joined([
        card.packaging === undefined ? undefined : PACKAGING_KIND_LABELS[card.packaging],
        card.packagingPricing === undefined
          ? undefined
          : PACKAGING_PRICING_LABELS[card.packagingPricing],
      ]),
  },
  {
    title: 'Документооборот',
    read: (card) =>
      card.documentFlow === undefined ? null : DOCUMENT_FLOW_LABELS[card.documentFlow],
  },
  { title: 'Договор и соглашения', read: (card) => text(card.contractNotes) },
  { title: 'Маркетинговая поддержка', read: (card) => text(card.marketingSupport) },
  {
    title: 'Обучение менеджеров',
    read: (card) =>
      joined((card.trainingFormats ?? []).map((format) => TRAINING_FORMAT_LABELS[format])),
  },
  { title: 'Эксклюзивное партнёрство', read: (card) => text(card.exclusivity) },
  {
    title: 'Дизайн',
    read: (card) => joined([yesNo(card.hasOwnDesigners), card.designServices]),
  },
  { title: 'Контроль качества', read: (card) => text(yesNo(card.hasQualityControl)) },
  { title: 'Дополнительные услуги', read: (card) => text(card.additionalServices) },
];

/** Ячейка: не формула и не длиннее предела Excel. */
function fileCell(value: TableCell): TableCell {
  return textCell(typeof value === 'string' ? value.slice(0, CELL_MAX_CHARS) : value);
}

/** Лист файла: строка на поставщика, столбцы - только белый список. Чистая функция. */
export function buildShortlistCardsSheet(cards: readonly SupplierCard[]): TableSheet {
  return {
    name: CARDS_SHEET_NAME,
    columns: SHORTLIST_CARD_FIELDS.map((field) => field.title),
    rows: cards.map((card) => SHORTLIST_CARD_FIELDS.map((field) => fileCell(field.read(card)))),
  };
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
      [buildShortlistCardsSheet(ordered)],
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
