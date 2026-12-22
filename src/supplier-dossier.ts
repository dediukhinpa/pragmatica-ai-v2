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
import { FILE_MAX_BYTES } from './agents/shared/create-file.owned';
import {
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
  fileCardsOf,
} from './agents/order-calc/shortlist-cards-file';
import {
  FILE_NAME_FORBIDDEN,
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
 * отправляет файл сам. Модели возвращаются только числа, значений нет. На всех листах - только
 * поставщики из нашей базы (R9, `fileCardsOf`); номера строк - как в показанном списке.
 *
 * Листы: «Состав» (поставщики списка из базы), «Карточки» (реквизиты,
 * сайт, условия - белый список файла карточек), «Контакты» (все люди: ФИО полностью, телефон,
 * почта, мессенджер, источник), «Шорт-лист» (цены и сроки, как в показанном списке), «Из
 * интернета» (недостающее, с адресом страницы; порт `supplierListFill`).
 *
 * patch-166, решение владельца: контакты видят все сотрудники с доступом к боту (доступ к боту
 * платформа проверяет до хода). Отдельного права на досье нет; остаётся ход сотрудника в чате и
 * право показа списка.
 */

export const SUPPLIER_DOSSIER_TOOL = 'sendSupplierDossier';
/** Действие в журнале аудита: заявка и id поставщиков, без значений. */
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

export const CARD_PRESENT_TEXT = 'есть в базе';
/** Строка «Из интернета», пока дозаполнение не подключено или по поставщику ничего нет. */
export const WEB_NOT_COLLECTED_TEXT = 'не собиралось';
export const WEB_NOT_FOUND_TEXT = 'не найдено';

export const NO_GRANT_TEXT =
  'Досье собирается по шорт-листу, который показан вам в этом чате. Файл не создан; покажите ' +
  'шорт-лист по заявке.';
export const EXPIRED_TEXT =
  'Шорт-лист показан больше суток назад. Досье не создано; покажите шорт-лист заново.';
export const REBUILT_TEXT =
  'Шорт-лист пересобран после показа. Досье не создано; сначала покажите новый список.';
const TOO_LARGE_TEXT = 'Файл досье больше допустимого размера и не создан.';
export const DOSSIER_NO_BASE_TEXT =
  'В показанном списке нет поставщиков из нашей базы. Досье не создано.';

/** Строки дозаполнения по `supplierId` (порт `supplierListFill`, `supplier-list-fill.ts`). */
export type DossierWebLines = ReadonlyMap<string, readonly string[]>;

/** Право, записанное кодом при показе шорт-листа (та же запись, что у файла карточек). */
const grantSchema = z.object({
  requestId: z.string().min(1),
  version: z.string().min(1),
  threadId: z.string().min(1),
  userId: z.string().min(1),
  supplierIds: z.array(z.string().min(1)),
  expiresAt: z.string(),
});

/** Показанный список и id поставщиков, по которым у сотрудника есть право. */
interface ShownList {
  proposal: ShortlistProposal;
  granted: readonly string[];
}

/** Показанный этому сотруднику список; иначе отказ с причиной. */
async function shownProposal(
  deps: OrderCalcDeps,
  requestId: string,
  context: ToolContext,
  userId: string,
): Promise<ShownList> {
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
  return { proposal, granted: grant.supplierIds };
}

/** Лист «Состав»: поставщики файла с номерами показанного списка. */
export function buildCompositionSheet(
  entries: readonly ShortlistEntry[],
  cards: ReadonlyMap<string, SupplierCard>,
): TableSheet {
  const rows: TableCell[][] = entries.flatMap((entry, index) => {
    const card = cards.get(entry.supplierId);
    if (card === undefined) return [];
    return [[index + 1, textCell(card.name), entry.supplierId, CARD_PRESENT_TEXT]];
  });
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

/**
 * Лист «Из интернета»: по каждому поставщику списка - строки дозаполнения (в строке сведение,
 * значение, пометка «из интернета, не проверено», адрес страницы и дата - `filledValueLine`);
 * нет строк - «не найдено» (дозаполнение подключено) или «не собиралось» (не подключено).
 */
export function buildWebSheet(
  entries: readonly ShortlistEntry[],
  lines: DossierWebLines | undefined,
): TableSheet {
  const rows: TableCell[][] = entries.flatMap((entry) => {
    const own = (lines?.get(entry.supplierId) ?? []).filter((line) => line.trim() !== '');
    const name = textCell(entry.name);
    if (own.length === 0) {
      const empty = lines === undefined ? WEB_NOT_COLLECTED_TEXT : WEB_NOT_FOUND_TEXT;
      return [[name, entry.supplierId, empty]];
    }
    return own.map((line) => [name, entry.supplierId, textCell(line)]);
  });
  return {
    name: DOSSIER_WEB_SHEET,
    columns: ['Поставщик', 'Код поставщика', 'Сведения из интернета (не проверено)'],
    rows,
  };
}

/**
 * Все листы досье. Чистая функция: данные уже прочитаны. `cards` задают состав файла: строк
 * списка без карточки нет ни на одном листе.
 */
export function buildDossierSheets(input: {
  proposal: ShortlistProposal;
  label: string | null;
  cards: readonly SupplierCard[];
  web: DossierWebLines | undefined;
}): TableSheet[] {
  const { proposal, cards } = input;
  const byId = new Map(cards.map((card) => [card.id, card]));
  const inFile = (entry: ShortlistEntry): boolean => byId.has(entry.supplierId);
  return [
    buildCompositionSheet(proposal.entries, byId),
    buildShortlistCardsSheet(cards),
    buildDossierContactsSheet(cards),
    ...buildShortlistSheets(proposal, input.label ?? undefined, inFile),
    buildWebSheet(proposal.entries.filter(inFile), input.web),
  ];
}

/** Запись аудита без значений; сбой журнала не отменяет отправку. */
async function audit(
  deps: OrderCalcDeps,
  context: ToolContext,
  fact: { requestId: string; ids: readonly string[]; result: string },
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
          `request=${fact.requestId} rows=${fact.ids.length} suppliers=${fact.ids.join(',')}`,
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

/** Строки из интернета (порт заказов); нет порта - undefined; сбой досье не отменяет. */
async function collectWeb(
  deps: OrderCalcDeps,
  context: ToolContext,
  requestId: string,
  entries: readonly ShortlistEntry[],
): Promise<DossierWebLines | undefined> {
  if (deps.supplierListFill === undefined) return undefined;
  try {
    return await deps.supplierListFill.linesFor(context, requestId, entries);
  } catch (error) {
    deps.log?.(SUPPLIER_DOSSIER_WEB_FAILED_EVENT, {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
    return new Map();
  }
}

/**
 * Сводка записи в карточки (patch-172) отдельной строкой в чат: у скольких записано и у
 * скольких нет. Нет записи или сбой - молча: досье уже отправлено.
 */
async function sendWriteSummary(
  deps: OrderCalcDeps,
  context: ToolContext,
  requestId: string,
  entries: readonly ShortlistEntry[],
  key: string,
): Promise<void> {
  try {
    const summary = await deps.supplierListFill?.summaryFor?.(context, requestId, entries);
    if (summary === undefined) return;
    await deps.chat.reply(context.threadId, { text: summary }, joinKey(key, 'summary'));
  } catch (error) {
    deps.log?.(SUPPLIER_DOSSIER_WEB_FAILED_EVENT, {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
  }
}

/** Текст хода для истории: что отправлено, без значений. */
export function dossierNote(suppliers: number): string {
  return `Отправила файлом досье по поставщикам списка из нашей базы: ${suppliers}.`;
}

const inputSchema = z.object({ requestId: z.string().trim().min(1).max(100) });
const outputSchema = z.object({
  status: z.literal('sent'),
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
    'Прислать сотруднику файлом досье на поставщиков из нашей базы в показанном ему шорт-листе ' +
    '(найденных в интернете и в Telegram-канале и не заведённых в базу в нём нет) по заявке ' +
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
    // Без журнала досье не отправляется: каждая выдача должна остаться в аудите.
    requirePort(deps.supplierCards, MODULE_NAME);
    const exporter = requirePort(deps.tableExporter, 'выгрузка таблиц');
    const { requestId } = input;
    let ids: string[] = [];
    try {
      const { proposal, granted } = await shownProposal(deps, requestId, context, userId);
      const allowed = new Set(granted);
      const listed = proposal.entries.map((entry) => entry.supplierId);
      const wanted = listed.filter((id) => allowed.has(id));
      const inBase = new Set((await fileCardsOf(deps.suppliers, wanted)).map((card) => card.id));
      const entries = proposal.entries.filter((entry) => inBase.has(entry.supplierId));
      if (entries.length === 0) throw new DomainError('not_found', DOSSIER_NO_BASE_TEXT);
      // patch-172: сначала дозаполнение (оно пишет в пустые поля карточек), затем карточки -
      // в файле они уже с записанным и его пометками.
      const web = await collectWeb(deps, context, requestId, entries);
      const ordered = await fileCardsOf(deps.suppliers, [...inBase]);
      ids = ordered.map((card) => card.id);
      const label = await requestLabel(deps, requestId);
      const sheets = buildDossierSheets({ proposal, label, cards: ordered, web });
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
      await sendWriteSummary(deps, context, requestId, entries, key);
      const suppliers = ordered.length;
      // В историю треда - запись об отправке без значений.
      context.noteShown?.(dossierNote(suppliers));
      await audit(deps, context, { requestId, ids, result: 'ok' });
      return {
        status: 'sent',
        suppliers,
        cards: ordered.length,
        message: SENT_TEXT,
      };
    } catch (error) {
      const result = isDomainError(error) ? error.code : 'unexpected';
      await audit(deps, context, { requestId, ids: [], result });
      throw error;
    }
  },
});

/** Правило промпта: досье - только инструментом. */
export const SUPPLIER_DOSSIER_PROMPT =
  '\n\nДосье на поставщиков списка из нашей базы («досье», «всё по ним файлом»): вызови ' +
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
