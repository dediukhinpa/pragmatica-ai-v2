import { z } from 'zod';
import { CancelledError, DomainError, ExternalAccessDeniedError } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import type { AttachmentBundle } from '@business-ai/core';
import {
  purchaseRequestSchema,
  type PurchaseRequest,
  type RequestItem,
} from '../../kit/domain/models';
import { defineTool } from '@business-ai/core';
import { predecessorOf, recordWorkOwner, stableHash, turnPredecessor } from '@business-ai/core';
import { releaseAttachments } from '../shared/attachment-release';
import { workSubject } from '../shared/work-owner.owned';
import { SERVICE_REQUEST_REFUSAL, isServiceRequestText } from './digest-switch';
import { groundedFragments, groundedName, replyGrounding } from '../../reply-grounding';
import {
  readEmployeeReadings,
  readEmployeeText,
  readRecentEmployeeMessages,
} from '../documents/employee-messages';
import { readAttachmentText } from '../suppliers/document-source-text';
import {
  EMPLOYEE_MESSAGES_FOR_CRITERIA,
  authorTextKey,
  criteriaForItem,
  hasOtherAuthors,
  currentRequestMessages,
  employeeGroundedText,
  makerAskForItem,
  withoutUnsaidQuantity,
  kindGroundedName,
  kindGroundedText,
} from '../../request-intake-grounding';
import { assertNoPendingAsk } from '../../ask-guard';
import { verifySavedRequest } from '../../intake-verify-run';
import { setActiveRequest } from './active-request';
import { loadCompleteness, saveCompleteness } from './state';
import { guessRequestKind } from '../../kit/domain/request-forms';
import { appendClarification, rejectByNumbers } from './request-clarifications';
import { assertOrderOwner } from './order-access';
import { attachmentsSignal, buildAttachmentContext } from './attachment-context';
import { chooseRequestTitle, saveRequestTitle, titledRequest } from './request-title';
import { DEFAULT_ATTACHMENT_CONTEXT_MAX_CHARS, type OrderCalcDeps } from './deps';
import {
  INTAKE_COMMENT_MAX_CHARS,
  INTAKE_ITEMS_FROM,
  INTAKE_LINK_MAX_CHARS,
  INTAKE_REQUEST_ID_PREFIX,
  INTAKE_REQUEST_ID_VERSION,
  INTAKE_SOURCES,
  INTAKE_TASK_DEAL_PREFIX,
  INTAKE_TEXT_DEAL_PREFIX,
  withManagerText,
  fetchDealRequest,
  fetchTask,
  normalizeIntake,
  missingItemNumbers,
  requireItemsInTask,
  resolvePortalRef,
  type IntakeItemsFrom,
  type RawIntakeItem,
  type IntakeSource,
} from './intake';

/** Имя инструмента сохранения заявки. */
const SAVE_INTAKE_REQUEST_TOOL = 'saveIntakeRequest';

/**
 * Позиции от модели: форма проверяется тут, смысл (число, единица, предел) - кодом в
 * `normalizeIntakeItems`, чтобы отказ был понятным списком, а не общей ошибкой схемы.
 */
const itemsSchema = z.array(
  z.object({
    name: z.string(),
    // Нет количества в источнике - не передавай поле: позиция примется как «не указано».
    quantity: z.number().optional(),
    // Нет единицы - код поставит «не указана», отказа приёму нет.
    unit: z.string().optional(),
    sku: z.string().optional(),
    // Подсказка поиску по базе цен; длину и число код приводит к пределу сам (без отказа).
    searchQueries: z.array(z.string()).optional(),
    // Длину (500 знаков) код приводит к пределу сам, без отказа заявке.
    requirements: z.string().optional(),
  }),
);
/** Сколько путей полей называем в тексте ошибки сборки заявки. */
const MAX_ISSUE_FIELDS = 5;
const linkSchema = z.string().trim().min(1).max(INTAKE_LINK_MAX_CHARS);

/** Ввод по видам источника: сочетания полей проверяет код ({@link intakeInputOf}). */
const intakeInputSchema = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('text'),
    items: itemsSchema,
    comment: z.string().optional(),
  }),
  z.object({
    source: z.literal('task'),
    link: linkSchema,
    items: itemsSchema,
    comment: z.string().optional(),
  }),
  z.object({ source: z.literal('deal'), link: linkSchema }),
]);
type SaveIntakeInput = z.infer<typeof intakeInputSchema>;

/**
 * Схема для модели - плоский объект. Объединение по `source` превращается в JSON Schema без
 * `type: object` на верхнем уровне, и Anthropic отклоняет весь запрос (400 «input_schema.type:
 * Field required»): каждый ход «Поиска поставщика» с включённым приёмом заявок падал (27.10.2026).
 */
const inputSchema = z.object({
  source: z.enum(INTAKE_SOURCES),
  items: itemsSchema.optional(),
  link: linkSchema.optional(),
  // Длину не проверяем схемой (этап 177): слишком длинный текст код обрежет с предупреждением.
  comment: z.string().optional(),
  // Длину не проверяем схемой: слишком длинное название код обрежет сам (`sanitizeRequestTitle`).
  title: z.string().optional(),
  // patch-152: минимальная заявка «товар + тираж» плоско (name, quantity без items) - одна
  // позиция source=text. Модель так и звала («мёд, 200 шт»), получала отказ и повторяла его 60 раз.
  name: z.string().describe('Одна позиция без items: товар, например «мёд»').optional(),
  // Уточнение к уже принятой заявке: requestId активной заявки и comment - слова сотрудника.
  requestId: z.string().min(1).optional(),
  // Отказ сотрудника («1, 3, 5 - нет вязаных»): номера строк показанного шорт-листа. Только
  // вместе с requestId. Код сам сопоставляет номера поставщикам и исключит их из подбора.
  rejectedNumbers: z.array(z.number().int().positive()).max(50).optional(),
  quantity: z.number().describe('Одна позиция без items: количество, например 200').optional(),
});
type SaveIntakeRawInput = z.infer<typeof inputSchema>;

/** Что нужно каждому источнику: подсказка модели при неверном сочетании полей. */
const INTAKE_FIELDS_HINT =
  'source=text: items (и comment по желанию, ссылка не нужна); source=task: link, items ' +
  '(и comment - текст менеджера); source=deal: только link. items - список позиций, пример: ' +
  '{"source":"text","items":[{"name":"мёд","quantity":200}]}; товар не назван - спросите ' +
  'сотрудника, какой товар нужен.';

/**
 * Плоские name/quantity при source=text без items - одна позиция (patch-152). Пустое название
 * позицией не считается: отказ с формой items, а не заявка без товара.
 */
function withFlatItem(raw: SaveIntakeRawInput): SaveIntakeRawInput {
  if (raw.source !== 'text' || raw.items !== undefined) return raw;
  const name = raw.name?.trim() ?? '';
  if (name === '') return raw;
  const item = raw.quantity === undefined ? { name } : { name, quantity: raw.quantity };
  return { ...raw, items: [item] };
}

/** Все слова сотрудника во входе: названия позиций, плоское название, комментарий, заголовок. */
function isServiceIntake(raw: SaveIntakeRawInput): boolean {
  const texts = [raw.name, raw.comment, raw.title, ...(raw.items ?? []).map((item) => item.name)];
  return texts.some((text) => text !== undefined && isServiceRequestText(text));
}

/**
 * Вызов - уточнение к принятой заявке: есть `requestId` и нет позиций, названия и ссылки.
 * Позиции вместе с `requestId` - самостоятельный запрос, который модель ошибочно привязала к
 * прежней заявке: он принимается как новая заявка, условия и отказы прежней не переносятся.
 */
function continuesRequest(raw: SaveIntakeRawInput): boolean {
  return (
    raw.requestId !== undefined &&
    // Отказы по номерам относятся к показанному шорт-листу этой заявки: не теряем их, даже
    // если модель приложила позиции или название.
    ((raw.rejectedNumbers ?? []).length > 0 ||
      ((raw.items === undefined || raw.items.length === 0) &&
        raw.name === undefined &&
        raw.link === undefined))
  );
}

/** В вызове есть поля новой заявки (позиции, название, ссылка). */
function hasNewRequestFields(raw: SaveIntakeRawInput): boolean {
  return (raw.items?.length ?? 0) > 0 || raw.name !== undefined || raw.link !== undefined;
}

/** Проверить сочетание полей под источник; неверное - понятная ошибка для модели. */
function intakeInputOf(raw: SaveIntakeRawInput): SaveIntakeInput {
  const parsed = intakeInputSchema.safeParse(withFlatItem(raw));
  if (!parsed.success) {
    throw new DomainError('invalid_input', `Не хватает полей заявки. ${INTAKE_FIELDS_HINT}`);
  }
  return parsed.data;
}

interface SaveIntakeOutput {
  requestId: string;
  /** Название заявки, как его видит сотрудник (id ему не показывается). */
  title: string;
  dealRef: string;
  itemCount: number;
  source: IntakeSource;
  /** Откуда позиции: `deal` - код взял их из сделки CRM (даже при source=task). */
  itemsFrom: IntakeItemsFrom;
  duplicate: boolean;
  /** Одна фраза для менеджера, если задачу прочитать не удалось и заявка принята по тексту. */
  notice?: string | undefined;
  /** Предупреждения приёма: что обрезано, пропущено или не принято. Заявка при этом сохранена. */
  warnings?: string[] | undefined;
  /** Названия поставщиков, исключённых из подбора по заявке (отказы сотрудника). */
  excluded?: string[] | undefined;
}

/** Уточнение принято к заявке `requestId`: слова сотрудника записаны, заявка та же. */
const CLARIFICATION_NOTICE =
  'Уточнение сотрудника добавлено к заявке: вид подбора и источник пересчитает buildShortlist.';

/** Заявка без id: id считается по источнику и позициям. */
interface DraftRequest {
  /** Что идентифицирует источник: тред, id задачи или сделки. */
  origin: string;
  /** Вид источника для отпечатка: заявка по сделке одна, хоть ссылка на сделку, хоть на задачу. */
  identity: IntakeSource;
  dealRef: string;
  items: RequestItem[];
  itemsFrom: IntakeItemsFrom;
  /** Заявка принята по тексту менеджера вместо недоступной задачи: фраза для ответа. */
  notice?: string | undefined;
  /** Предупреждения приёма позиций и текста менеджера. */
  warnings: string[];
  /** Время создания из CRM; нет - «сейчас». */
  createdAt?: string;
}

/** Канонические позиции для отпечатка: порядок строк в заявке на id не влияет. */
function canonicalItems(items: readonly RequestItem[]): RequestItem[] {
  return [...items].sort((left, right) =>
    JSON.stringify([left.name, left.unit, left.sku ?? '']).localeCompare(
      JSON.stringify([right.name, right.unit, right.sku ?? '']),
    ),
  );
}

/** Отпечаток источника заявки: что и откуда, с каноническими позициями. */
function fingerprintOf(draft: DraftRequest, fresh?: string): unknown {
  // Короткие запросы - подсказка поиску, а не часть заявки: если модель на повторе сформулирует
  // их иначе, это не должно давать другой requestId и вторую заявку.
  // Требования - тоже формулировка модели: на повторе она перепишет их иначе, а заявка та же.
  const items = canonicalItems(draft.items).map(
    ({ searchQueries: _hint, requirements: _requirements, ...rest }): RequestItem => rest,
  );
  return {
    version: INTAKE_REQUEST_ID_VERSION,
    identity: draft.identity,
    origin: draft.origin,
    dealRef: draft.dealRef,
    itemsFrom: draft.itemsFrom,
    count: items.length,
    // Длина записи позиций: дополнительная защита 64-битного отпечатка от случайного совпадения.
    size: JSON.stringify(items).length,
    items,
    // Самостоятельный запрос по тексту - всегда новая заявка: реплика и день входят в id, тот же
    // товар в другой реплике или на следующий день не возвращает старую заявку с её условиями.
    ...(fresh === undefined ? {} : { fresh }),
  };
}

/** Метка новой заявки по тексту: номер реплики и день (UTC); иные источники - без метки. */
function freshMarkOf(source: IntakeSource, turnNumber: number, now: Date): string | undefined {
  return source === 'text' ? `${turnNumber}@${now.toISOString().slice(0, 10)}` : undefined;
}

/**
 * Своя последняя заявка автора в треде (R37): в общем чате уточнение автора идёт в его заявку, а
 * не в чужую, ставшую активной позже. Запись лежит рядом с активной заявкой, ключом автора.
 */
async function setAuthorRequest(
  deps: OrderCalcDeps,
  context: ToolContext,
  requestId: string,
): Promise<void> {
  if (context.initiator.kind !== 'user') return;
  await setActiveRequest(
    deps,
    authorTextKey(context.threadId, context.initiator.userId),
    requestId,
  );
}

/** Собрать черновик из источника: все данные проверяет и берёт код. */
async function draftOf(
  input: SaveIntakeInput,
  deps: OrderCalcDeps,
  threadId: string,
  signal?: AbortSignal,
  userId = '',
): Promise<DraftRequest> {
  if (input.source === 'text') {
    // Атрибуты - только из слов реплик сотрудника: «с логотипом», «под заказ», которых он не
    // говорил, модель могла перенести из прежней заявки или придумать.
    const filter = await replyGrounding(deps.state, threadId, deps.clock.now());
    // Жалобы 1, 2, 10а (18.12): признак вида (изготовить, нанесение) - только из слов
    // сотрудника, а критерии (цвет, объём, бюджет, город) код берёт из его же сообщений.
    // R37: в общем чате критерии берутся из слов автора заявки, слова другого автора их не
    // затирают, не дополняют и не подтверждают. Своих слов у автора нет, а в треде есть другие
    // авторы: критерий не подтверждён. Тред с единственным автором - слова треда, как раньше.
    const shared = await hasOtherAuthors(deps.state, threadId, userId);
    const own = await readRecentEmployeeMessages(
      deps.state,
      authorTextKey(threadId, userId),
      EMPLOYEE_MESSAGES_FOR_CRITERIA,
    );
    const messages =
      own.length > 0 || shared
        ? own
        : await readRecentEmployeeMessages(deps.state, threadId, EMPLOYEE_MESSAGES_FOR_CRITERIA);
    // D19: чтение реплик из тех же записей, что и слова: автор первым, затем тред.
    const authorReadings = await readEmployeeReadings(deps.state, authorTextKey(threadId, userId));
    const threadReadings = await readEmployeeReadings(
      deps.state,
      shared ? undefined : threadId,
    );
    const readingOf = (message: string) => authorReadings(message) ?? threadReadings(message);
    // Основание признака вида - все слова сотрудника в треде и прочитанные им присланные файлы.
    const ownText = await readEmployeeText(deps.state, authorTextKey(threadId, userId));
    const threadText = shared ? ownText : await readEmployeeText(deps.state, threadId);
    const attachmentText = await readAttachmentText(deps.state, threadId);
    const said = [threadText, attachmentText].filter((part) => part !== '').join('\n');
    // Признак вида подтверждают только реплики текущей заявки: «изготовить» из прежней заявки
    // длинного треда вид новой не подтверждает (.82). Количество и прочие значения - по всему тексту.
    const kindText = ownText === '' ? threadText : ownText;
    const kindMessages = currentRequestMessages(
      kindText === '' ? [] : kindText.split('\n'),
      input.items.map((item) => item.name),
    );
    const kindSaid = [...kindMessages, attachmentText]
      .filter((part) => part !== '')
      .join('\n');
    const manager = managerTextOf(
      kindGroundedText(groundedFragments(input.comment ?? '', filter), kindSaid),
    );
    // Дубли от модели объединяем (O24), текст менеджера уходит в требования позиций.
    const taken = normalizeIntake(
      input.items.map((item) => ({
        ...withoutUnsaidQuantity(item, said),
        name: kindGroundedName(groundedName(item.name, filter), kindSaid),
        ...(item.requirements === undefined
          ? {}
          : {
              requirements: employeeGroundedText(
                kindGroundedText(groundedFragments(item.requirements, filter), kindSaid),
                said,
              ),
            }),
      })),
      'merge',
    );
    const names = taken.items.map((item) => item.name);
    const withCriteria = taken.items.map((item): RequestItem => {
      const criteria = criteriaForItem(item.name, names, messages, readingOf);
      const withCriteriaItem = criteria === undefined ? item : { ...item, criteria };
      // Просьба найти изготовителя («кто делает ...») - из реплик текущей заявки, не от модели.
      return makerAskForItem(item.name, names, kindMessages, readingOf)
        ? { ...withCriteriaItem, makerAsk: true as const }
        : withCriteriaItem;
    });
    return {
      origin: threadId,
      identity: 'text',
      dealRef: `${INTAKE_TEXT_DEAL_PREFIX}${stableHash(threadId)}`,
      items: withManagerText(withCriteria, manager.text),
      itemsFrom: 'model',
      warnings: [...taken.warnings, ...manager.warnings],
    };
  }
  if (input.source === 'task') {
    const manager = managerTextOf(input.comment);
    const draft = await taskDraft(input.link, input.items, manager.text, deps, threadId, signal);
    return { ...draft, warnings: [...draft.warnings, ...manager.warnings] };
  }
  const ref = resolvePortalRef(deps, input.link, 'deal');
  const fromCrm = await fetchDealRequest(deps, ref.ref);
  if (fromCrm === null || fromCrm.items.length === 0) {
    throw new DomainError('not_found', 'В сделке нет позиций: пришлите заявку текстом.');
  }
  return dealDraft(ref.ref, fromCrm);
}

/** Черновик по заявке сделки: позиции и время создания берёт код из CRM. */
function dealDraft(dealRef: string, fromCrm: PurchaseRequest): DraftRequest {
  const taken = normalizeIntake(fromCrm.items, 'merge');
  return {
    origin: dealRef,
    identity: 'deal',
    dealRef,
    // Строки CRM: повтор складываем, спросить некого.
    items: taken.items,
    itemsFrom: 'deal',
    warnings: taken.warnings,
    createdAt: fromCrm.createdAt,
  };
}

/** Тексты вложений задачи (и привязанной сделки); сбой чтения = нет текста, не ошибка. */
async function attachmentTextsOf(
  deps: OrderCalcDeps,
  taskRef: string,
  dealRef: string,
  signal?: AbortSignal,
): Promise<string[]> {
  if (deps.attachments === undefined) return [];
  let bundle: AttachmentBundle | undefined;
  try {
    bundle = await deps.attachments.fetchAttachments({
      taskRef,
      ...(dealRef === '' ? {} : { dealRef }),
      signal: attachmentsSignal(signal, deps.attachmentMaxFileBytes),
    });
    const context = await buildAttachmentContext(bundle, deps.parser, {
      maxChars: deps.attachmentMaxChars ?? DEFAULT_ATTACHMENT_CONTEXT_MAX_CHARS,
    });
    // Файлы чата задачи может положить любой участник: как и сообщения чата, они не
    // обосновывают позицию. Доверяем только вложениям самой задачи и сделки.
    return context.sections
      .filter((section) => section.source === 'task' || section.source === 'deal')
      .map((section) => section.text);
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    return [];
  } finally {
    // Бюджет скачиваний возвращается после разбора: дальше нужны только тексты, не байты.
    releaseAttachments(bundle);
  }
}

/**
 * Текст менеджера: слишком длинный не отказ, а обрезка с предупреждением (этап 177). Предел
 * большой, обычный текст в него не упирается.
 */
function managerTextOf(comment: string | undefined): { text: string; warnings: string[] } {
  const text = comment ?? '';
  if (text.length <= INTAKE_COMMENT_MAX_CHARS) return { text, warnings: [] };
  return {
    text: text.slice(0, INTAKE_COMMENT_MAX_CHARS),
    warnings: [
      `текст менеджера длиннее ${INTAKE_COMMENT_MAX_CHARS} знаков, учтено начало: проверьте конец`,
    ],
  };
}

/** Фраза для менеджера, когда задача не прочиталась и заявка принята по его тексту. */
const TASK_UNREADABLE_NOTICE = 'Задачу прочитать не удалось, заявка принята по вашему тексту.';

/** Режим «только по тексту» вместо недоступной задачи: ссылка не нужна, `dealRef` = text-<id>. */
function unreadableTaskDraft(
  modelItems: readonly RawIntakeItem[],
  managerText: string,
  threadId: string,
): DraftRequest {
  const taken = normalizeIntake(modelItems, 'merge');
  return {
    origin: threadId,
    identity: 'text',
    dealRef: `${INTAKE_TEXT_DEAL_PREFIX}${stableHash(threadId)}`,
    items: withManagerText(taken.items, managerText),
    itemsFrom: 'model',
    notice: TASK_UNREADABLE_NOTICE,
    warnings: taken.warnings,
  };
}

/**
 * Заявка из задачи. Задача привязана к сделке, и CRM отдаёт по ней позиции: берутся позиции
 * СДЕЛКИ (код), позиции модели игнорируются, заявка та же, что по ссылке на сделку. Сделки в
 * CRM нет (нет прав, нет позиций, CRM не подключена): привязка не используется, `dealRef` =
 * `task-<id>` (заметки не уходят в чужую сделку), позиции от модели с опорой в тексте задачи.
 */
async function taskDraft(
  link: string,
  modelItems: readonly RawIntakeItem[],
  managerText: string,
  deps: OrderCalcDeps,
  threadId: string,
  signal?: AbortSignal,
): Promise<DraftRequest> {
  const hasManagerText = managerText.trim() !== '';
  let ref: ReturnType<typeof resolvePortalRef>;
  let task: Awaited<ReturnType<typeof fetchTask>>;
  try {
    ref = resolvePortalRef(deps, link, 'task');
    // Задачу перечитываем: ссылка должна вести на существующую задачу, а не на выдумку.
    task = await fetchTask(deps, ref.ref);
  } catch (error) {
    // Задача не читается, но менеджер дал свой текст: это режим «только по тексту», а не отказ
    // (O27). Отмену и не-доменные сбои не глотаем.
    if (hasManagerText && error instanceof DomainError) {
      return unreadableTaskDraft(modelItems, managerText, threadId);
    }
    throw error;
  }
  if (task === null) {
    if (hasManagerText) return unreadableTaskDraft(modelItems, managerText, threadId);
    throw new DomainError(
      'not_found',
      'Задача не найдена или недоступна: проверьте ссылку или пришлите заявку текстом.',
    );
  }
  const linked = task.dealRef?.trim() ?? '';
  if (linked !== '' && deps.crm !== undefined) {
    // Нет прав на crm - откат на позиции модели. Прочий сбой CRM - ошибка (повторяемая), а не
    // молчаливый откат.
    const fromCrm = await fetchDealRequest(deps, linked).catch((error: unknown) => {
      if (error instanceof ExternalAccessDeniedError) return null;
      throw error;
    });
    if (fromCrm !== null && fromCrm.items.length > 0) {
      const draft = dealDraft(linked, fromCrm);
      return { ...draft, items: withManagerText(draft.items, managerText) };
    }
  }
  const taken = normalizeIntake(modelItems, 'merge');
  const items = taken.items;
  // Вложения читаем только если по тексту задачи опоры нет: лишних скачиваний не делаем. Текст
  // берёт код заново из Битрикс24, а не модель, поэтому выдуманную позицию он не оправдает.
  const attachmentTexts =
    missingItemNumbers(items, task, [], managerText).length === 0
      ? []
      : await attachmentTextsOf(deps, ref.ref, linked, signal);
  // Название заявлено, если оно в задаче или в тексте менеджера этого хода; реплики других
  // участников чата опорой не служат (защита от инъекций).
  requireItemsInTask(items, task, attachmentTexts, managerText);
  return {
    origin: ref.ref,
    identity: 'task',
    dealRef: `${INTAKE_TASK_DEAL_PREFIX}${ref.ref}`,
    items: withManagerText(items, managerText),
    itemsFrom: 'model',
    warnings: taken.warnings,
  };
}

/**
 * Уточнение сотрудника к уже принятой заявке (жалоба order/60). Репозиторий заявок запись не
 * обновляет, а id заявки не должен меняться, поэтому слова сотрудника дописываются в её
 * уточнения (дубли и ПДн отбрасываются), а вид подбора и источник код пересчитывает при сборке
 * шорт-листа. Чужую заявку менять нельзя (`assertOrderOwner`).
 */
async function clarifyRequest(
  raw: SaveIntakeRawInput,
  deps: OrderCalcDeps,
  context: ToolContext,
): Promise<SaveIntakeOutput> {
  const requestId = raw.requestId ?? '';
  const request = await deps.requests.get(requestId);
  if (request === null) {
    throw new DomainError('not_found', 'Заявка не найдена: проверьте requestId активной заявки.');
  }
  await assertOrderOwner(deps, requestId, context);
  const filter = await replyGrounding(deps.state, context.threadId, deps.clock.now());
  const text = managerTextOf(groundedFragments(raw.comment ?? '', filter));
  const hasComment = text.text.trim() !== '';
  const result = hasComment
    ? await appendClarification(deps, requestId, text.text)
    : { added: false, count: 0 };
  // Отказ по номерам: строки показанного шорт-листа; вне списка - предупреждение, не отказ.
  const { rejected, unmatched } = await rejectByNumbers(deps, requestId, raw.rejectedNumbers ?? []);
  const warnings = [
    ...text.warnings,
    ...(hasComment && !result.added
      ? ['уточнение не добавлено: пусто, повтор или в тексте личные данные']
      : []),
    ...(unmatched > 0
      ? ['часть номеров не найдена в показанном шорт-листе: проверьте номера']
      : []),
    // Позиции, название или ссылка вместе с отказами не приняты: отказ записан, а новая заявка
    // создаётся отдельным вызовом без requestId (молча терять позиции нельзя).
    ...(hasNewRequestFields(raw)
      ? ['позиции из вызова не приняты: отказы записаны, новую заявку передай отдельным вызовом']
      : []),
  ];
  const excluded = rejected.map((item) => item.name);
  await setActiveRequest(deps, context.threadId, requestId);
  await setAuthorRequest(deps, context, requestId);
  // F21: проверяющий вызов по сохранённой заявке; ответ сотруднику ждёт его не дольше предела.
  await verifySavedRequest(deps, context, requestId, 'clarify');
  return {
    requestId,
    title: (await titledRequest(deps, requestId))?.title ?? requestId,
    dealRef: request.dealRef,
    itemCount: request.items.length,
    source: raw.source,
    itemsFrom: 'model',
    duplicate: true,
    notice: CLARIFICATION_NOTICE,
    ...(excluded.length === 0 ? {} : { excluded }),
    ...(warnings.length === 0 ? {} : { warnings }),
  };
}

/** Поставить форму заявки по каталогу, если её ещё нет и совпадение однозначное. */
async function presetRequestForm(
  deps: OrderCalcDeps,
  requestId: string,
  names: readonly string[],
): Promise<void> {
  if ((await loadCompleteness(deps, requestId)) !== null) return;
  const kind = guessRequestKind(names);
  if (kind === null) return;
  await saveCompleteness(deps, {
    requestId,
    kind,
    values: {},
    declined: false,
    deferred: [],
    source: 'code_guess',
    updatedAt: deps.clock.now().toISOString(),
  });
}

/**
 * Принять заявку и сохранить её в репозитории заявок. Позиции из текста и задачи проверяет
 * код; из сделки позиции берёт только код (от модели не принимаются). Идентификатор
 * детерминирован: тот же источник и те же позиции - та же заявка, второй не создаётся.
 */
export const saveIntakeRequest = defineTool<
  SaveIntakeRawInput,
  SaveIntakeOutput,
  OrderCalcDeps
>({
  name: SAVE_INTAKE_REQUEST_TOOL,
  description:
    'Сохранить заявку на расчёт. source=text: items из текста менеджера. source=task: link ' +
    'на задачу портала и items, которые ты выделил из её текста (каждое название должно ' +
    'встречаться в тексте задачи, её вложений или в comment - тексте менеджера; ' +
    'если задача привязана к сделке с позициями, код возьмёт позиции из сделки, ' +
    'itemsFrom=deal). source=deal: только link на сделку, позиции код ' +
    'возьмёт из CRM (свои не передавай). Количество не выдумывай: нет в источнике - не ' +
    'передавай quantity, заявка примется, шорт-лист строй сразу; ' +
    'единицы нет в источнике - не передавай её, будет «не указана». Ссылка на задачу не ' +
    'обязательна: без неё используй source=text. Если задача не читается, а comment есть, ' +
    'заявка примется по тексту (notice). У каждой позиции в items заполни ' +
    'searchQueries: 1-3 коротких запроса к базе цен (сам товар одной-тремя словами, без ' +
    'количества, цвета и нанесения), например «чайная пара», «флешка usb металл»; по ним ' +
    'поиск находит поставщиков, которых не видно по длинному названию. Составную позицию ' +
    '(«подарочный набор: чай, мёд, кружка») разбей на отдельные позиции по каждому товару ' +
    'набора, а сам набор целиком тоже оставь отдельной позицией (его ищут как есть); ' +
    'количество у частей набора бери из источника, не выдумывай. У каждой позиции в items ' +
    'name - короткое имя товара («шоперы»), а ВСЕ его характеристики из задачи перенеси в ' +
    'requirements (до 500 знаков): материал, размер, формат, плотность, цвет, способ и место ' +
    'нанесения, комплектация, упаковка, объём, год. Только свойства товара: без имён, ' +
    'контактов, названия заказчика, сроков и цен; не клади их в comment и не теряй. ' +
    'title - короткое название заявки по сути продукции (до 60 знаков, например «мёд с ' +
    'орехами» или «пледы»; без имён людей и номеров): по нему сотрудник ' +
    'узнаёт заявку, id ему не показывай. Вернёт requestId для ' +
    'buildShortlist; ' +
    'повтор того же ввода вернёт ту же заявку (duplicate=true). Уточнение сотрудника к ' +
    'принятой заявке («делают под заказ», «с логотипом», «из Битрикса») сохраняй этим же ' +
    'инструментом: requestId активной заявки и comment - его слова как есть; позиции не ' +
    'передавай, заявка не меняется, текст дописывается, вид подбора и источник пересчитаются. ' +
    'Отказ сотрудника по строкам шорт-листа («1, 3, 5 - нет вязаных») передай тем же вызовом: ' +
    'requestId и rejectedNumbers - номера этих строк; код исключит поставщиков из повторного ' +
    'подбора, в ответе excluded - их названия; затем пересобери buildShortlist.',
  sideEffect: true,
  // Для text и task перефраз позиций на повторе даёт другой requestId и вторую заявку:
  // оборванный ход повторяется только по подтверждению человека.
  replay: 'confirm',
  // Тред входит в ключ у всех источников: тот же ввод от другого сотрудника - другая операция,
  // иначе повтор вернул бы чужой закэшированный результат, `recordWorkOwner` не выполнился бы
  // и заявка в этом треде не появилась бы. Для сделки и задачи в ключ входит ещё отпечаток
  // источника (позиции, прочитанные из CRM или присланные для задачи): сделку изменили - новая
  // операция, а не старый результат. Источник читается и тут, и в `execute` (два чтения).
  idempotencyPredecessor: async (raw, deps, threadId, turnNumber) => {
    // Уточнение к существующей заявке: ключ - тред (позиции не читаются и не пересчитываются).
    if (continuesRequest(raw)) return predecessorOf(threadId);
    const input = intakeInputOf(raw);
    // Текст: операция на реплику (тред + номер), иначе тот же ввод в другой реплике или на
    // следующий день вернул бы закэшированный результат со старой заявкой.
    if (input.source === 'text') return turnPredecessor(threadId, turnNumber);
    const draft = await draftOf(input, deps, threadId);
    return stableHash({ thread: threadId, source: fingerprintOf(draft) });
  },
  inputSchema,
  outputSchema: z.object({
    requestId: z.string().min(1),
    title: z.string().min(1),
    dealRef: z.string().min(1),
    itemCount: z.number().int().positive(),
    source: z.enum(INTAKE_SOURCES),
    itemsFrom: z.enum(INTAKE_ITEMS_FROM),
    duplicate: z.boolean(),
    notice: z.string().optional(),
    warnings: z.array(z.string()).optional(),
    excluded: z.array(z.string()).optional(),
  }),
  async execute(raw, deps, context) {
    // Служебная просьба («не присылай сводку») не заявка: её не записываем ни заявкой, ни
    // уточнением (бой order/1952: «планы каждый день» осели заявкой и задачей на доске).
    // Только новый запрос без requestId: в уточнении («не присылайте нам напоминания по этому
    // поставщику») такие слова - обычный текст заявки, а не просьба про сводку.
    if (raw.requestId === undefined && raw.source === 'text' && isServiceIntake(raw)) {
      throw new DomainError('invalid_input', SERVICE_REQUEST_REFUSAL);
    }
    if (continuesRequest(raw)) return clarifyRequest(raw, deps, context);
    // Ждёт ответа вопрос «по прежней заявке или новая?»: новую заявку не сохраняем.
    await assertNoPendingAsk(deps, context.threadId);
    const draft = await draftOf(
      intakeInputOf(raw),
      deps,
      context.threadId,
      context.signal,
      context.initiator.kind === 'user' ? context.initiator.userId : '',
    );
    const now = deps.clock.now();
    const fresh = freshMarkOf(raw.source, context.turnNumber, now);
    const requestId = `${INTAKE_REQUEST_ID_PREFIX}${stableHash(fingerprintOf(draft, fresh))}`;
    // Заявка по сделке живёт по времени сделки: создание берётся из CRM, не «сейчас».
    const candidate: PurchaseRequest = {
      id: requestId,
      dealRef: draft.dealRef,
      items: draft.items,
      createdAt: draft.createdAt ?? now.toISOString(),
    };
    const parsed = purchaseRequestSchema.safeParse(candidate);
    if (!parsed.success) {
      // Причина по полям (без значений): отказ без объяснения сотруднику не помогает.
      const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))]
        .slice(0, MAX_ISSUE_FIELDS)
        .join(', ');
      throw new DomainError(
        'validation_failed',
        'Заявку собрать не удалось: проверьте позиции в сделке' +
          `${fields === '' ? '' : ` (поля: ${fields})`}.`,
      );
    }
    const existing = await deps.requests.get(requestId);
    if (existing === null) await deps.requests.save(parsed.data);
    // Название: проверенное от модели, иначе из первых позиций (код). Первое название
    // заявки сохраняется, повтор приёма его не меняет.
    const title = chooseRequestTitle(raw.title, existing?.items ?? draft.items);
    await saveRequestTitle(deps, parsed.data, title, context.threadId);
    // Кто принял заявку, тому и пишем по ней (первый владелец сохраняется).
    await recordWorkOwner(deps.state, workSubject.order(requestId), context);
    // Следующие ходы треда подставят эту заявку сами: история requestId не хранит.
    await setActiveRequest(deps, context.threadId, requestId);
    await setAuthorRequest(deps, context, requestId);
    // Предохранитель формы (живой прогон 18.12: модель не вызывала checkRequestCompleteness, и
    // вид в заявке оставался пустым): заявка из текста без формы получает ту, что однозначно
    // следует из названий позиций по каталогу форм. Заявки из Б24 и задач не трогаем.
    if (raw.source === 'text' && existing === null) {
      await presetRequestForm(deps, requestId, draft.items.map((item) => item.name));
    }
    // F21: проверяющий вызов по сохранённой заявке; повтор той же заявки его не запускает.
    if (existing === null) await verifySavedRequest(deps, context, requestId, 'new');
    return {
      requestId,
      title: (await titledRequest(deps, requestId))?.title ?? title,
      dealRef: existing?.dealRef ?? draft.dealRef,
      itemCount: existing?.items.length ?? draft.items.length,
      source: raw.source,
      itemsFrom: draft.itemsFrom,
      duplicate: existing !== null,
      ...(draft.notice === undefined ? {} : { notice: draft.notice }),
      ...(draft.warnings.length === 0 ? {} : { warnings: draft.warnings }),
    };
  },
});
