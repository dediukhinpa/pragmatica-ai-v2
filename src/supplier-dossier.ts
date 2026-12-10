import { z } from 'zod';
import {
  DomainError,
  assertEmployeeChatTurn,
  defineTool,
  isDomainError,
  joinKey,
  readState,
  requirePort,
  turnPredecessor,
} from '@business-ai/core';
import type {
  AgentDeclaration,
  AnyToolDefinition,
  TableCell,
  TableSheet,
  ToolContext,
} from '@business-ai/core';
import type { ShortlistEntry, ShortlistProposal } from './kit/domain/shortlist';
import type { SupplierCard } from './kit/domain/supplier-card';
import {
  confirmCardUnavailableError,
  confirmCardVerdict,
} from './agents/suppliers/confirm-card-right';
import { FILE_MAX_BYTES } from './agents/shared/create-file.owned';
import {
  EXTERNAL_SUPPLIER_PREFIX,
  SUMMARY_FILE_FORMAT,
  type OrderCalcDeps,
} from './agents/order-calc/deps';
import { assertOrderOwner } from './agents/order-calc/order-access';
import { requestLabel } from './agents/order-calc/request-title';
import {
  SHORTLIST_CARDS_NAMESPACE,
  SHORTLIST_CARDS_TOOL,
  SHORTLIST_CONTACT_FIELDS,
  buildShortlistCardsSheet,
  contactsByRole,
} from './agents/order-calc/shortlist-cards-file';
import {
  FILE_NAME_FORBIDDEN,
  SHORTLIST_COLUMNS,
  buildShortlistSheets,
  textCell,
} from './agents/order-calc/shortlist-xlsx';
import { loadProposal } from './agents/order-calc/state';

/**
 * Досье на поставщиков показанного списка собирает КОД (patch-165, .29). Бой 08:06-08:07,
 * order/60, «вышли досье на них»: файл писала модель - досье на 7 из 9 (двух только что
 * показанных из базы объявила не найденными), первый файл отбит охраной исходящих (почта не из
 * данных), во втором контактов нет: модель видит маски карточек.
 *
 * Теперь модель передаёт только заявку. Код берёт поставщиков шорт-листа, показанного этому
 * сотруднику в этом треде (право файла карточек, `grantShortlistCards`), читает карточки по id и
 * отправляет файл сам. Модели возвращаются только числа, значений нет.
 *
 * Листы: «Состав» (все поставщики показанного списка и есть ли карточка), «Карточки» (реквизиты,
 * сайт, условия - белый список файла карточек), «Контакты» (все люди: ФИО полностью, телефон,
 * почта, мессенджер, источник), «Шорт-лист» (цены и сроки, как в показанном списке), «Из
 * интернета» (недостающее, с адресом страницы; заполняет `configureSupplierDossier`).
 *
 * Право на контакты - как у `showSupplierContacts` (`suppliers.confirm_card`). Без него досье
 * уходит без контактов людей: нет листа «Контакты», столбец контактов шорт-листа и контактные
 * строки из интернета пусты, в файле и в ответе - пометка. Выбор «без контактов, а не отказ» -
 * вариант исполнителя, решение за владельцем.
 */

export const SUPPLIER_DOSSIER_TOOL = 'sendSupplierDossier';
/** Действие в журнале аудита: заявка, режим и id поставщиков, без значений. */
export const SUPPLIER_DOSSIER_AUDIT_ACTION = 'suppliers.dossier';
/** Событие журнала: запись аудита не удалась (файл уже у сотрудника). */
export const SUPPLIER_DOSSIER_AUDIT_FAILED_EVENT = 'supplier_dossier_audit_failed';
/** Событие журнала: дозаполнение из интернета упало, досье ушло без него. */
export const SUPPLIER_DOSSIER_WEB_FAILED_EVENT = 'supplier_dossier_web_failed';

export const DOSSIER_COMPOSITION_SHEET = 'Состав';
export const DOSSIER_CONTACTS_SHEET = 'Контакты';
export const DOSSIER_WEB_SHEET = 'Из интернета';
const FILE_PREFIX = 'Досье_';
const MODULE_NAME = 'карточки поставщиков';

/** Режим досье: с контактами людей или без них (нет права карточек). */
export type DossierMode = 'full' | 'no_contacts';

export const CARD_PRESENT_TEXT = 'есть в базе';
export const CARD_EXTERNAL_TEXT = 'нет: кандидат из интернета';
export const CARD_MISSING_TEXT = 'не прочитана: карточки с этим кодом в базе нет';
export const NO_CONTACTS_NOTE =
  'Контакты людей в досье не включены: они выдаются руководителям отделов и менеджерам закупок ' +
  'с доступом.';
/** Строка «Из интернета», пока дозаполнение не подключено или по поставщику ничего нет. */
export const WEB_NOT_COLLECTED_TEXT = 'не собиралось';
export const WEB_NOT_FOUND_TEXT = 'не найдено';
export const WEB_SOURCE_NONE = 'интернет: дозаполнение не подключено';

export const NO_GRANT_TEXT =
  'Досье собирается по шорт-листу, который показан вам в этом чате. Файл не создан; покажите ' +
  'шорт-лист по заявке.';
export const EXPIRED_TEXT =
  'Шорт-лист показан больше суток назад. Досье не создано; покажите шорт-лист заново.';
export const REBUILT_TEXT =
  'Шорт-лист пересобран после показа. Досье не создано; сначала покажите новый список.';
const TOO_LARGE_TEXT = 'Файл досье больше допустимого размера и не создан.';

/**
 * Строка недостающего из интернета. Её даёт дозаполнение (`supplier-list-fill.ts`, другой
 * исполнитель): по поставщику - сведение, значение и адрес страницы. `contact` - значение
 * контактное (телефон, почта, человек): в досье без права такие строки не попадают.
 */
export interface DossierWebLine {
  supplierId: string;
  field: string;
  value: string;
  /** Адрес страницы, откуда взято значение. Без адреса строка в досье не попадает. */
  source: string;
  contact: boolean;
}

/** Дозаполнение из интернета: по строкам показанного списка - строки досье. */
export type DossierWebLines = (
  deps: OrderCalcDeps,
  context: ToolContext,
  entries: readonly ShortlistEntry[],
) => Promise<readonly DossierWebLine[]>;

let webLines: DossierWebLines | undefined;

/** Подключить дозаполнение из интернета; без него лист с пометкой «не собиралось». */
export function configureSupplierDossier(options: {
  webLines?: DossierWebLines | undefined;
}): void {
  webLines = options.webLines;
}

/** Право, записанное кодом при показе шорт-листа (та же запись, что у файла карточек). */
const grantSchema = z.object({
  requestId: z.string().min(1),
  version: z.string().min(1),
  threadId: z.string().min(1),
  userId: z.string().min(1),
  supplierIds: z.array(z.string().min(1)),
  expiresAt: z.string(),
});

const isCardId = (id: string): boolean => !id.startsWith(EXTERNAL_SUPPLIER_PREFIX);

/** Показанный этому сотруднику список (только показанные строки); иначе отказ с причиной. */
async function shownProposal(
  deps: OrderCalcDeps,
  requestId: string,
  context: ToolContext,
  userId: string,
): Promise<ShortlistProposal> {
  const grant = await readState(
    deps.state,
    SHORTLIST_CARDS_NAMESPACE,
    joinKey(context.threadId, requestId),
    grantSchema,
  );
  const own =
    grant !== null &&
    grant.userId === userId &&
    grant.threadId === context.threadId &&
    grant.requestId === requestId;
  if (!own) throw new DomainError('access_denied', NO_GRANT_TEXT);
  await assertOrderOwner(deps, requestId, context);
  // Нечитаемый срок - тоже отказ.
  if (!(Date.parse(grant.expiresAt) > deps.clock.now().getTime())) {
    throw new DomainError('access_denied', EXPIRED_TEXT);
  }
  const proposal = await loadProposal(deps, requestId);
  if (proposal === null || proposal.version !== grant.version) {
    throw new DomainError('conflict', REBUILT_TEXT);
  }
  // Поставщики базы - только показанные (право пишет каждая показанная страница списка).
  const granted = new Set(grant.supplierIds);
  const entries = proposal.entries.filter(
    (entry) => !isCardId(entry.supplierId) || granted.has(entry.supplierId),
  );
  return { ...proposal, entries };
}

/** Лист «Состав»: каждый поставщик показанного списка - строка, карточка есть или почему нет. */
export function buildCompositionSheet(
  entries: readonly ShortlistEntry[],
  cards: ReadonlyMap<string, SupplierCard>,
  mode: DossierMode,
): TableSheet {
  const rows: TableCell[][] = entries.map((entry, index) => {
    const card = cards.get(entry.supplierId);
    const status = !isCardId(entry.supplierId)
      ? CARD_EXTERNAL_TEXT
      : card === undefined
        ? CARD_MISSING_TEXT
        : CARD_PRESENT_TEXT;
    return [index + 1, textCell(card?.name ?? entry.name), entry.supplierId, status];
  });
  if (mode === 'no_contacts') rows.push(['', textCell(NO_CONTACTS_NOTE), '', '']);
  return {
    name: DOSSIER_COMPOSITION_SHEET,
    columns: ['№', 'Поставщик', 'Код поставщика', 'Карточка в базе'],
    rows,
  };
}

/** Лист «Контакты»: все люди всех карточек, ФИО полностью, с мессенджером. */
export function buildDossierContactsSheet(cards: readonly SupplierCard[]): TableSheet {
  return {
    name: DOSSIER_CONTACTS_SHEET,
    columns: [
      'Поставщик',
      'Код поставщика',
      ...SHORTLIST_CONTACT_FIELDS.map((field) => field.title),
      'Мессенджер',
    ],
    rows: cards.flatMap((card) =>
      contactsByRole(card).map((contact) => [
        textCell(card.name),
        card.id,
        ...SHORTLIST_CONTACT_FIELDS.map((field) => textCell(field.read(contact))),
        textCell(contact.messenger ?? ''),
      ]),
    ),
  };
}

const CONTACTS_COLUMN = SHORTLIST_COLUMNS.indexOf('Контакты');

/** Лист показанного шорт-листа (цены, сроки); без права столбец контактов пуст. */
function priceSheets(
  proposal: ShortlistProposal,
  label: string | null,
  mode: DossierMode,
): TableSheet[] {
  const sheets = buildShortlistSheets(proposal, label ?? undefined);
  if (mode === 'full') return sheets;
  return sheets.map((sheet, index) =>
    index !== 0
      ? sheet
      : {
          ...sheet,
          rows: sheet.rows.map((row) =>
            row.map((cell, column) => (column === CONTACTS_COLUMN ? '' : cell)),
          ),
        },
  );
}

/**
 * Лист «Из интернета». Место под строки дозаполнения: по каждому поставщику списка - его строки
 * с адресом страницы; нет строк - одна строка «не найдено» (дозаполнение подключено) или «не
 * собиралось» (не подключено). Строки чужих поставщиков и без адреса страницы не берутся.
 */
export function buildWebSheet(
  entries: readonly ShortlistEntry[],
  lines: readonly DossierWebLine[] | undefined,
  mode: DossierMode,
): TableSheet {
  const rows: TableCell[][] = entries.flatMap((entry) => {
    const own = (lines ?? []).filter(
      (line) =>
        line.supplierId === entry.supplierId &&
        line.source.trim() !== '' &&
        (mode === 'full' || !line.contact),
    );
    const name = textCell(entry.name);
    if (own.length === 0) {
      const empty = lines === undefined ? WEB_NOT_COLLECTED_TEXT : WEB_NOT_FOUND_TEXT;
      const source = lines === undefined ? WEB_SOURCE_NONE : '';
      return [[name, entry.supplierId, '', empty, source]];
    }
    return own.map((line) => [
      name,
      entry.supplierId,
      textCell(line.field),
      textCell(line.value),
      textCell(`интернет: ${line.source}`),
    ]);
  });
  return {
    name: DOSSIER_WEB_SHEET,
    columns: ['Поставщик', 'Код поставщика', 'Сведение', 'Значение', 'Источник'],
    rows,
  };
}

/** Все листы досье. Чистая функция: данные уже прочитаны. */
export function buildDossierSheets(input: {
  proposal: ShortlistProposal;
  label: string | null;
  cards: readonly SupplierCard[];
  web: readonly DossierWebLine[] | undefined;
  mode: DossierMode;
}): TableSheet[] {
  const { proposal, cards, mode } = input;
  const byId = new Map(cards.map((card) => [card.id, card]));
  return [
    buildCompositionSheet(proposal.entries, byId, mode),
    buildShortlistCardsSheet(cards),
    ...(mode === 'full' ? [buildDossierContactsSheet(cards)] : []),
    ...priceSheets(proposal, input.label, mode),
    buildWebSheet(proposal.entries, input.web, mode),
  ];
}

/** Запись аудита без значений; сбой журнала не отменяет отправку. */
async function audit(
  deps: OrderCalcDeps,
  context: ToolContext,
  fact: { requestId: string; mode: DossierMode; ids: readonly string[]; result: string },
): Promise<void> {
  const { initiator } = context;
  const actor =
    initiator.kind === 'user' ? `user:${initiator.userId}` : `system:${initiator.kind}`;
  try {
    await requirePort(deps.supplierCards, MODULE_NAME).audit.append(
      {
        at: deps.clock.now().toISOString(),
        actor,
        agent: context.agentId,
        action: SUPPLIER_DOSSIER_AUDIT_ACTION,
        details:
          `request=${fact.requestId} mode=${fact.mode} rows=${fact.ids.length} ` +
          `suppliers=${fact.ids.join(',')}`,
        result: fact.result,
      },
      joinKey(
        SUPPLIER_DOSSIER_AUDIT_ACTION,
        fact.requestId,
        context.threadId,
        context.turnNumber,
        fact.result,
      ),
    );
  } catch (error) {
    deps.log?.(SUPPLIER_DOSSIER_AUDIT_FAILED_EVENT, {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
  }
}

/** Строки из интернета; сбой дозаполнения досье не отменяет. */
async function collectWeb(
  deps: OrderCalcDeps,
  context: ToolContext,
  entries: readonly ShortlistEntry[],
): Promise<readonly DossierWebLine[] | undefined> {
  if (webLines === undefined) return undefined;
  try {
    return await webLines(deps, context, entries);
  } catch (error) {
    deps.log?.(SUPPLIER_DOSSIER_WEB_FAILED_EVENT, {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
    return [];
  }
}

/** Текст хода для истории: что отправлено, без значений. */
export function dossierNote(suppliers: number, cards: number, mode: DossierMode): string {
  const tail = mode === 'full' ? '' : ' Контакты людей не включены: нет права на них.';
  return (
    `Отправила файлом досье по показанному списку: поставщиков ${suppliers}, ` +
    `с карточкой в базе ${cards}.${tail}`
  );
}

const inputSchema = z.object({ requestId: z.string().trim().min(1).max(100) });
const outputSchema = z.object({
  status: z.literal('sent'),
  mode: z.enum(['full', 'no_contacts']),
  /** Сколько поставщиков в списке и у скольких прочитана карточка; значений здесь нет. */
  suppliers: z.number().int(),
  cards: z.number().int(),
  message: z.string(),
});

const SENT_TEXT =
  'Досье отправлено файлом системой: значения не пересказывайте и не дописывайте, файл сами ' +
  'не создавайте.';

export const sendSupplierDossier = defineTool<
  z.infer<typeof inputSchema>,
  z.infer<typeof outputSchema>,
  OrderCalcDeps
>({
  name: SUPPLIER_DOSSIER_TOOL,
  description:
    'Прислать сотруднику файлом досье на всех поставщиков показанного ему шорт-листа по заявке ' +
    'requestId: реквизиты, сайт, условия, цены, контакты всех людей, недостающее из ' +
    'интернета. Файл собирает и отправляет система; поставщиков называть не нужно, значений ' +
    'в ответе нет. Сами досье (createFile, текстом) не составляйте.',
  sideEffect: true,
  // Файл отправляет код: после отправки модели сказать нечего.
  endsTurn: true,
  endsTurnWhen: (output) => output.status === 'sent',
  inputSchema,
  outputSchema,
  // Повтор в другом ходе - новый файл (свежие карточки), в том же ходе - нет.
  idempotencyPredecessor: async (_input, _deps, threadId, turn) => turnPredecessor(threadId, turn),
  async execute(input, deps, context) {
    const userId = assertEmployeeChatTurn(context);
    const cardsPort = requirePort(deps.supplierCards, MODULE_NAME);
    const exporter = requirePort(deps.tableExporter, 'выгрузка таблиц');
    const verdict = await confirmCardVerdict(cardsPort.access, {
      userId,
      botId: context.agentId,
    });
    if (verdict === 'unavailable') throw confirmCardUnavailableError();
    const mode: DossierMode = verdict === 'allowed' ? 'full' : 'no_contacts';
    const { requestId } = input;
    let ids: string[] = [];
    try {
      const proposal = await shownProposal(deps, requestId, context, userId);
      const wanted = [...new Set(proposal.entries.map((entry) => entry.supplierId))].filter(
        isCardId,
      );
      const cards = wanted.length === 0 ? [] : await deps.suppliers.getCards(wanted);
      const byId = new Map(cards.map((card) => [card.id, card]));
      // В файл - только карточки показанного списка и в его порядке: лишнее из репозитория
      // сюда не попадает, потому что выборка идёт по id списка.
      const ordered = wanted.flatMap((id) => byId.get(id) ?? []);
      ids = ordered.map((card) => card.id);
      const label = await requestLabel(deps, requestId);
      const web = await collectWeb(deps, context, proposal.entries);
      const sheets = buildDossierSheets({ proposal, label, cards: ordered, web, mode });
      const name = `${FILE_PREFIX}${(label ?? requestId).replace(FILE_NAME_FORBIDDEN, '_')}`;
      const fileName = `${name}.${SUMMARY_FILE_FORMAT}`;
      const file = await exporter.export(sheets, SUMMARY_FILE_FORMAT, fileName);
      if (file.bytes.length > FILE_MAX_BYTES) {
        throw new DomainError('invalid_input', TOO_LARGE_TEXT);
      }
      const key = joinKey('supplier-dossier', requestId, context.threadId, context.turnNumber);
      await deps.chat.sendFile(
        context.threadId,
        { name: file.fileName, mimeType: file.mimeType, content: file.bytes },
        key,
      );
      const suppliers = proposal.entries.length;
      // В историю треда - запись об отправке без значений.
      context.noteShown?.(dossierNote(suppliers, ordered.length, mode));
      await audit(deps, context, { requestId, mode, ids, result: 'ok' });
      return {
        status: 'sent',
        mode,
        suppliers,
        cards: ordered.length,
        message: mode === 'full' ? SENT_TEXT : `${SENT_TEXT} ${NO_CONTACTS_NOTE}`,
      };
    } catch (error) {
      const result = isDomainError(error) ? error.code : 'unexpected';
      await audit(deps, context, { requestId, mode, ids: [], result });
      throw error;
    }
  },
});

/** Правило промпта: досье - только инструментом. */
export const SUPPLIER_DOSSIER_PROMPT =
  '\n\nДосье на поставщиков списка («досье», «всё по ним файлом»): вызови ' +
  `${SUPPLIER_DOSSIER_TOOL} с requestId заявки - файл соберёт и отправит система. Досье ` +
  'createFile и текстом не составляй: контакты в карточках для тебя замаскированы.';

/** Добавить инструмент агентам с файлом карточек шорт-листа (агент заказов). */
export function withSupplierDossierTool(declaration: AgentDeclaration): AgentDeclaration {
  const has = (name: string): boolean => declaration.tools.some((tool) => tool.name === name);
  if (!has(SHORTLIST_CARDS_TOOL) || has(SUPPLIER_DOSSIER_TOOL)) return declaration;
  return {
    ...declaration,
    tools: [...declaration.tools, sendSupplierDossier as unknown as AnyToolDefinition],
    prompt: `${declaration.prompt}${SUPPLIER_DOSSIER_PROMPT}`,
  };
}
