import { z } from 'zod';
import { readState, writeState } from '@business-ai/core';
import type { SystemContextBlock, WorkflowStateStore } from '@business-ai/core';
import { activeRequestId } from './agents/order-calc/active-request';
import { authorTextKey, requestOwnedByOtherAuthor } from './request-intake-grounding';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import { appendClarification } from './agents/order-calc/request-clarifications';
import { kindMarkerFamilies, makerAskObjects } from './kit/domain/request-supply-kind';
import { bareBudgetIn, extractRequestCriteria } from './request-criteria';
import { asksAboutShownList, type IncomingReading } from './incoming-reading';

export { asksAboutShownList };
import type { ReadingDirective } from './reading-directive';
import { rulesModeOf, searchModeOf } from './search-mode';
import type { IncomingOutcome } from './task-switch-state';

/**
 * Уточнение и команда поиска к текущей заявке (.82, R5, R6). Реплика без нового предмета, но с
 * критерием или режимом («мне нужно в Екатеринбурге», «нет, до 800», «ищи через интернет»)
 * меняет ТЕКУЩУЮ заявку: код дописывает её слова в уточнения заявки сам (модель их теряла и
 * переспрашивала) и ставит блок-принуждение хода: сразу новый подбор, без вопросов и без
 * строки «Новая задача». Реплика с новым предметом сюда не попадает: это новая заявка.
 */

/** Пространство записи ожидающего уточнения (одна запись на тред). */
export const SEARCH_MODE_NAMESPACE = 'search-mode:pending';
/** Идентификатор блока хода для журнала счётчиков. */
export const SEARCH_MODE_BLOCK_ID = 'search_mode';
/** Сколько живёт непринятое уточнение: дольше хода оно уже не относится к реплике. */
const SEARCH_MODE_MAX_AGE_MS = 30 * 60_000;

const pendingSchema = z.object({
  requestId: z.string().min(1),
  kind: z.enum(['web', 'base', 'refine', 'ask']),
  oneC: z.boolean().optional(),
  /** Реплика назвала только источник «база»: условия подбора она не меняла. */
  sourceOnly: z.literal(true).optional(),
  at: z.string().min(1),
});
export type Pending = z.infer<typeof pendingSchema>;

/** Снять запись: новая реплика отменяет прежнее принуждение. */
async function clearPending(store: WorkflowStateStore, threadId: string): Promise<void> {
  await writeState(store, SEARCH_MODE_NAMESPACE, threadId, { cleared: true });
}

/**
 * Хук входящих: реплика-уточнение к текущей заявке. `deps` - заказы (нет - ничего не делаем);
 * `outcome` - итог классификации смены задачи этой же реплики. Сбой уточнения не ломает ход.
 */
export async function noteSearchMode(
  store: WorkflowStateStore,
  deps: Pick<OrderCalcDeps, 'state' | 'requests'> | undefined,
  threadId: string,
  text: string,
  outcome: IncomingOutcome | null,
  now: Date,
  userId = '',
  reading?: IncomingReading,
  directive?: ReadingDirective,
): Promise<void> {
  const fallback = directive?.fallback === true;
  if (threadId === '') return;
  await clearPending(store, threadId);
  if (deps === undefined || outcome === null) return;
  // Связь неясна: заявка не меняется и не пересобирается, агент спрашивает (F19).
  if (reading?.link === 'unclear') {
    const ownId =
      userId === '' ? null : await activeRequestId(deps, authorTextKey(threadId, userId));
    const requestId = ownId ?? (await activeRequestId(deps, threadId));
    if (requestId === null) return;
    const ask: Pending = { requestId, kind: 'ask', at: now.toISOString() };
    await writeState(store, SEARCH_MODE_NAMESPACE, threadId, ask);
    return;
  }
  // Вопрос о показанном списке и прочее: подбор не запускается, заявка не меняется.
  if (reading !== undefined && (reading.link === 'list_question' || reading.link === 'other')) {
    return;
  }
  // Просьба найти файл на диске (R20): заявка не меняется и не пересобирается; без этого
  // слова о предмете («календарь с постером») словарный путь принял бы за уточнение, а охрана
  // итога потребовала бы пересбор вместо ответа по файлам.
  if (reading?.fileAsk === true) return;
  // Проверенное чтение лежит в реестре по тексту реплики (`noteReading`): режимы, город и
  // бюджет решает оно; слова остаются дословными. `action` и нет чтения - прежние правила (.81).
  const marked = text;
  const used = reading?.link === 'action' ? undefined : directive;
  const read = reading !== undefined && reading.link !== 'action' ? reading : undefined;
  // Без чтения моделью (нет читателя, сбой, действие): вопрос о показанном списке подбор не
  // запускает, сомнение - не запускать. Явная просьба искать вопросом о списке не считается.
  if (read === undefined && asksAboutShownList(text)) return;
  const mode = searchModeOf(marked, extractRequestCriteria(marked, used)?.city !== undefined, used);
  // Просьба искать «в базе» или «в 1С» может нести описание товара текущей заявки («в нашей базе
  // нет производителей календарей с топом?»): это тот же предмет, а не новая заявка.
  const sameSubject =
    outcome.decision.kind === 'continue' &&
    (outcome.decision.reason === 'same_subject' || outcome.decision.reason === 'attribute_only');
  // Новый предмет или смена задачи - это новая заявка, а не уточнение текущей.
  const refinement =
    outcome.change.kind === 'none' &&
    (outcome.decision.kind === 'continue' || outcome.decision.kind === 'answer') &&
    (outcome.decision.subject === null || (mode.base === 'set' && sameSubject));
  if (!refinement) return;
  // Слова о виде поставщика («кто делает по индивидуальному дизайну, а не продаёт готовые»)
  // меняют вид запроса заявки: вид пересчитывается по уточнениям при сборке списка.
  const kindWords =
    read === undefined
      ? kindMarkerFamilies(text).size > 0 || makerAskObjects(text).length > 0
      : read.maker === 'maker';
  const criteria = extractRequestCriteria(marked, used);
  // Уточнение без своего поля («лучше красные», «подешевле») тоже меняет заявку: текст пишется
  // в уточнения и запускает подбор; не запускают его только вопрос о списке и прочее (выше).
  const meaningful =
    criteria !== undefined ||
    bareBudgetIn(text) !== undefined ||
    kindWords ||
    mode.base === 'set' ||
    mode.webOnly !== undefined ||
    (read !== undefined && read.link === 'clarify');
  // Спорная реплика запасного пути (в ней есть режим, но однозначным он не признан) сохраняется
  // в уточнениях, чтобы слова не пропали; режим при этом не меняется.
  const raw = rulesModeOf(text, false);
  const disputed =
    fallback &&
    [raw.cityOnly, raw.webOnly, raw.madeToOrderOnly, raw.base].some((value) => value !== undefined);
  if (!meaningful && !disputed) return;
  // R37: уточнение автора идёт в его последнюю заявку; своей нет - в активную общую.
  const ownId =
    userId === '' ? null : await activeRequestId(deps, authorTextKey(threadId, userId));
  const sharedId = await activeRequestId(deps, threadId);
  // R37: у автора своей заявки нет, а заявку треда ведёт другой автор: его слова в чужую
  // заявку не вписываются (критерии двух авторов не смешиваются), подбор они не запускают.
  if (
    userId !== '' &&
    ownId === null &&
    sharedId !== null &&
    (await requestOwnedByOtherAuthor(store, threadId, userId, sharedId))
  ) {
    return;
  }
  const requestId = ownId ?? sharedId;
  if (requestId === null) return;
  await appendClarification(deps, requestId, marked, used);
  // Запасной путь: спорная реплика сохранена в уточнениях, но подбор она не запускает.
  if (!meaningful) return;
  const kind = mode.webOnly === 'set' ? 'web' : mode.base === 'set' ? 'base' : 'refine';
  // Реплика меняет только источник («начнём с 1С»): условия подбора те же, показанный по ним
  // список «только база» пересобирать не обязательно (`refineRebuildRequired`).
  const sourceOnly =
    kind === 'base' &&
    !Object.values(criteria ?? {}).some((value) => value !== undefined) &&
    bareBudgetIn(text) === undefined &&
    !kindWords &&
    mode.cityOnly === undefined &&
    mode.madeToOrderOnly === undefined;
  const pending: Pending = {
    requestId,
    kind,
    ...(mode.oneC === true ? { oneC: true } : {}),
    ...(sourceOnly ? { sourceOnly: true as const } : {}),
    at: now.toISOString(),
  };
  await writeState(store, SEARCH_MODE_NAMESPACE, threadId, pending);
}

/** Текст принуждения хода по виду уточнения. */
export function searchModeForceText(
  pending: Pick<Pending, 'requestId' | 'kind' | 'oneC'>,
): string {
  if (pending.kind === 'ask') {
    return (
      '[Справка системы: непонятно, относится ли реплика сотрудника к прежней заявке ' +
      `(requestId: ${pending.requestId}) или это новый запрос.] Ничего не ищи и не пересобирай, ` +
      'saveIntakeRequest не вызывай. Одним коротким вопросом спроси: «По прежней заявке или ' +
      'это новая?», и дождись ответа.'
    );
  }
  const head =
    '[Справка системы: сотрудник уточнил ТЕКУЩУЮ заявку, его слова уже записаны в неё кодом ' +
    `(requestId: ${pending.requestId}).] Это не новая заявка и не новая задача: ` +
    'saveIntakeRequest без requestId не вызывай, строку «Новая задача…» не пиши, встречных ' +
    'вопросов не задавай ' +
    '(«по какой заявке», «уточните товар»). Товар, город и вид запроса остаются прежними, ' +
    'меняется только то, что сказал сотрудник. ';
  if (pending.kind === 'web') {
    return (
      head +
      'Он просит искать ТОЛЬКО в интернете: сразу вызови searchWeb по этой заявке, затем ' +
      `buildShortlist(requestId: ${pending.requestId}, source: 'web') и покажи список. В списке ` +
      'только находки из интернета. Нашлось пусто - скажи честно, что в интернете подходящих ' +
      'не нашли, и предложи поискать в базе.'
    );
  }
  if (pending.kind === 'base') {
    const oneC =
      pending.oneC === true
        ? 'Одной фразой скажи, что «1С» у нас не подключена, поиск идёт по нашей базе ' +
          '(карточки Битрикс24, прайсы и файлы диска); вопросов об этом не задавай. '
        : '';
    return (
      head +
      oneC +
      'Он просит искать в нашей базе: вызови searchKnowledgeSuppliers по этой заявке, затем ' +
      `buildShortlist(requestId: ${pending.requestId}, source: 'base') и покажи список. ` +
      'Интернет и канал в этом подборе не используются.'
    );
  }
  return (
    head +
    'Сразу пересобери подбор по этой заявке (searchKnowledgeSuppliers и searchWeb заново, затем ' +
    `buildShortlist(requestId: ${pending.requestId})) и покажи новый список. Прежний список ` +
    'не пересказывай.'
  );
}

/** Свежее непринятое уточнение треда (тот же срок, что у блока хода) или `null`. */
export async function freshPending(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<Pending | null> {
  const pending = await readState(store, SEARCH_MODE_NAMESPACE, threadId, pendingSchema).catch(
    () => null,
  );
  if (pending === null) return null;
  const at = Date.parse(pending.at);
  if (Number.isNaN(at) || now.getTime() - at > SEARCH_MODE_MAX_AGE_MS) return null;
  return pending;
}

/** Блок хода, пока уточнение свежее и не заменено новой репликой; иначе `null`. */
export async function searchModeBlock(
  store: WorkflowStateStore,
  threadId: string,
  now: Date,
): Promise<SystemContextBlock | null> {
  const pending = await readState(store, SEARCH_MODE_NAMESPACE, threadId, pendingSchema).catch(
    () => null,
  );
  if (pending === null) return null;
  const at = Date.parse(pending.at);
  if (Number.isNaN(at) || now.getTime() - at > SEARCH_MODE_MAX_AGE_MS) return null;
  return { id: SEARCH_MODE_BLOCK_ID, text: searchModeForceText(pending) };
}
