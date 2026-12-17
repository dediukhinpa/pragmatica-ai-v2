import { z } from 'zod';
import { readState, writeState } from '@business-ai/core';
import type {
  AgentRunOptions,
  AgentRuntime,
  ChatChannel,
  ChatEvent,
  Clock,
  WorkflowStateStore,
} from '@business-ai/core';
import { employeeLineOf } from './turn-captions';

/**
 * Файлы без задания в боте сайта (.70, решение владельца «вариант 1»). Если сотрудник прислал
 * ТОЛЬКО файлы (в запросе хода есть служебная строка насоса о файле и нет текста сотрудника),
 * код отвечает «Файлы получил, что с ними сделать?» и ход модели не запускается. Серия файлов
 * подряд - один вопрос: следующие файлы в окне ожидания получают короткое подтверждение
 * (пустой ответ насос заменяет сообщением об ошибке, поэтому совсем без ответа нельзя). Когда
 * приходит текст, ход запускается один раз, а в его запрос дописывается список файлов, присланных
 * до него. Не вмешиваемся, если задача открыта (у треда есть последняя книга без выдачи файла) или
 * модель ждёт файлы (недавний ход без выдачи после него), и если файл пришёл с текстом.
 * Только для агента сайта: другие боты проходят без изменений.
 */

/** Ответ на файлы без задания. */
export const SITE_FILES_QUESTION = 'Файлы получил, что с ними сделать?';
/** Ответ на следующие файлы серии: вопрос уже задан, второй не нужен. */
export const SITE_FILES_MORE = 'Файл добавил. Жду, что с ними сделать.';
/**
 * Ответ на файлы, за которыми сразу идёт подпись: вопрос не нужен, задание придёт текстом.
 * Без обещаний про задание: ход по подписи может не запуститься (повтор, отказ доступа, очередь
 * полна), тогда сотрудник видит только это подтверждение и пришлёт задание снова; файлы серии
 * при этом записаны и не теряются.
 */
export const SITE_FILES_ACK = 'Файлы получил.';
/** Состояние «вопрос про файлы задан»: ключ - тред. */
export const SITE_FILES_NAMESPACE = 'site-files-first.v1';
const MS_PER_MINUTE = 60_000;
const ASK_TTL_MINUTES = 30;
/** Сколько ждём ответа на вопрос: дальше новый файл снова получает вопрос. */
export const SITE_FILES_ASK_TTL_MS = ASK_TTL_MINUTES * MS_PER_MINUTE;
/**
 * Сколько ждём подпись того же сообщения перед вопросом. Платформа склеивает не больше трёх
 * событий в ход, поэтому «3 файла + подпись» приходит ходом из одних файлов, а подпись - уже
 * следующим ходом; адаптер портала отдаёт подпись сразу за файлами.
 */
export const SITE_CAPTION_WAIT_MS = 2_000;
/** Каждый новый файл сотрудника продлевает ожидание, но не дольше этого срока от начала. */
export const SITE_CAPTION_CEILING_MS = 15_000;
const CAPTION_POLL_MS = 50;
/** Сколько пар «тред и сотрудник» помним для замера прихода подписи. */
const INCOMING_TRACKED_MAX = 500;
/** Сколько имён файлов называется в запросе хода. */
const NAMES_LISTED_MAX = 20;

const askedSchema = z.object({
  at: z.string().min(1),
  files: z.number().int().positive(),
  /** Вопрос закрыт (текст получен): запись остаётся, удалять хранилище не умеет. */
  closed: z.boolean().default(false),
  /** Ключи файлов серии без задания: только они идут в запуск по тексту. */
  series: z.array(z.string()).default([]),
});
/** Файлы, уже отданные ходу: всё, что в реестре на тот момент, к новой серии не относится. */
const baselineSchema = z.object({ keys: z.array(z.string()) });
/** Последний ход модели в треде: когда и какой была выдача файла на его начало. */
const activitySchema = z.object({
  at: z.string().min(1),
  signature: z.string(),
  /** Дело не закрыто выдачей: модель может ждать файлы. Старые записи - открыты. */
  open: z.boolean().default(true),
});
export const SITE_FILES_ACTIVITY_NAMESPACE = 'site-files-activity.v1';
const OPEN_TASK_HOURS = 6;
const MS_PER_HOUR = 3_600_000;
/** Открытая задача без движения дольше этого окна открытой не считается. */
export const SITE_OPEN_TASK_WINDOW_MS = OPEN_TASK_HOURS * MS_PER_HOUR;
/** Ключ состояния базы файлов треда. */
export const SITE_FILES_BASELINE_NAMESPACE = 'site-files-baseline.v1';

/** Файл реестра треда: устойчивый ключ и имя. */
export interface SiteChatFile {
  key: string;
  name: string;
}

/** Что нужно перехвату: состояние, часы, реестр файлов чата и проверка открытой задачи. */
export interface SiteFilesFirstConfig {
  /** Агент сайта: только его ходы перехватываются. */
  agentId: string;
  state: WorkflowStateStore;
  clock: Clock;
  /** Файлы чата треда; нет реестра - пустой список. */
  recentFiles(threadId: string): SiteChatFile[];
  /** У треда есть открытая (не завершённая выдачей файла) задача. */
  hasOpenTask(threadId: string): Promise<boolean>;
  /** Отпечаток выдач файла треда: меняется, когда сотруднику ушёл новый файл. */
  sendSignature(threadId: string): Promise<string>;
  /** Сколько ждать подпись перед вопросом, мс; не задано - `SITE_CAPTION_WAIT_MS`. */
  captionWaitMs?: number;
  /** Потолок ожидания от начала, мс; не задано - `SITE_CAPTION_CEILING_MS`. */
  captionCeilingMs?: number;
}

/** Последний файл и последний текст сотрудника в треде: порядковые номера приёма. */
interface IncomingSeen {
  fileSeq: number;
  textSeq: number;
  /** Когда принят последний файл (мс часов процесса): от него продлевается ожидание. */
  fileAt: number;
}
let incomingSeq = 0;
const incomingSeen = new Map<string, IncomingSeen>();
/** Сотрудник, приславший последний файл треда: его подпись ждём, чужой текст не в счёт. */
const lastFileUser = new Map<string, string>();
const seenKey = (threadId: string, userId: string): string => `${threadId}\u0000${userId}`;

function trim(map: Map<string, unknown>): void {
  if (map.size <= INCOMING_TRACKED_MAX) return;
  const oldest = map.keys().next();
  if (!oldest.done) map.delete(oldest.value);
}

/**
 * Событие дошло до канала (до решения насоса о приёме): запоминаем порядок файлов и текста.
 * Отклонённый насосом текст тоже засчитается подписью: тогда ответ «Файлы получил.» вместо
 * вопроса, файлы серии записаны. Тред - сам чат, бот в ключ не входит: ход по треду решает
 * `decideSiteTurn` того же агента сайта.
 */
export function noteSiteIncoming(event: ChatEvent): void {
  if (event.kind !== 'file' && event.kind !== 'message') return;
  const key = seenKey(event.threadId, event.userId);
  const seen = incomingSeen.get(key) ?? { fileSeq: 0, textSeq: 0, fileAt: 0 };
  incomingSeq += 1;
  if (event.kind === 'file') {
    seen.fileSeq = incomingSeq;
    seen.fileAt = Date.now();
    lastFileUser.set(event.threadId, event.userId);
    trim(lastFileUser);
  } else {
    seen.textSeq = incomingSeq;
  }
  incomingSeen.delete(key);
  incomingSeen.set(key, seen);
  trim(incomingSeen);
}

/** Сброс запомненного приёма (тесты): состояние модуля иначе переходит между случаями. */
export function resetSiteIncoming(): void {
  incomingSeq = 0;
  incomingSeen.clear();
  lastFileUser.clear();
}

const observedChannels = new WeakSet<ChatChannel>();

/**
 * Подписка на приём событий канала: ход по тексту стоит в очереди ЗА ходом из одних файлов,
 * поэтому по ходам подпись не увидеть, а по приёму - можно. Платформа не меняется: обёртывается
 * `onEvent` канала проекта до того, как насос подпишется. Повторный вызов ничего не делает.
 */
export function observeSiteIncoming(chat: ChatChannel): void {
  if (observedChannels.has(chat)) return;
  observedChannels.add(chat);
  const original = chat.onEvent.bind(chat);
  chat.onEvent = (handler) =>
    original(async (event) => {
      noteSiteIncoming(event);
      return handler(event);
    });
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** За последним файлом треда принят текст того же сотрудника. */
function captionSeen(threadId: string): boolean {
  const user = lastFileUser.get(threadId);
  const seen = user === undefined ? undefined : incomingSeen.get(seenKey(threadId, user));
  return seen !== undefined && seen.textSeq > seen.fileSeq;
}

/** Когда принят последний файл сотрудника, чья подпись ожидается (0 - неизвестно). */
function lastFileAt(threadId: string): number {
  const user = lastFileUser.get(threadId);
  return (user === undefined ? undefined : incomingSeen.get(seenKey(threadId, user)))?.fileAt ?? 0;
}

/**
 * Подождать подпись того же сообщения: пришла - true; срок вышел - false (вопрос остаётся).
 * Каждый новый файл продлевает срок (файлы портала идут с шагом около секунды), потолок - от
 * начала ожидания.
 */
async function captionComing(config: SiteFilesFirstConfig, threadId: string): Promise<boolean> {
  const waitMs = config.captionWaitMs ?? SITE_CAPTION_WAIT_MS;
  const started = Date.now();
  const ceiling = started + (config.captionCeilingMs ?? SITE_CAPTION_CEILING_MS);
  while (!captionSeen(threadId)) {
    const deadline = Math.min(ceiling, Math.max(started, lastFileAt(threadId)) + waitMs);
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await sleepMs(Math.min(CAPTION_POLL_MS, left));
  }
  return true;
}

let current: SiteFilesFirstConfig | undefined;

/** Включить или выключить перехват (вызывает сборка агентов). */
export function configureSiteFilesFirst(config: SiteFilesFirstConfig | undefined): void {
  current = config;
}

/** Перехват включён для этого агента. */
export function siteFilesFirstActive(agentId: string): boolean {
  return current !== undefined && current.agentId === agentId;
}

/**
 * Ход модели закончился: если за него сотруднику ушёл файл (отпечаток выдач изменился с начала
 * хода), дело закрыто и ожидания файлов нет. Сбой - запись остаётся открытой (как сейчас).
 */
export async function finishSiteTurn(agentId: string, threadId: string): Promise<void> {
  const config = current;
  if (config === undefined || config.agentId !== agentId) return;
  try {
    const activity = await readActivity(config, threadId);
    if (activity === null || !activity.open) return;
    const signature = await config.sendSignature(threadId);
    if (signature === activity.signature) return;
    await touchActivity(config, threadId, signature, false);
  } catch {
    // Состояние вторично: открытое ожидание безопаснее закрытого.
  }
}

/** Решение по ходу: ответить кодом или запустить модель (возможно, с дополненным запросом). */
export type SiteTurnDecision =
  | { kind: 'answer'; text: string }
  | { kind: 'pass'; input: string };

/** Ход сотрудника (не плановый и не вложенный вызов агента). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call' || (context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/** Побочная запись состояния: сбой не должен терять запуск хода. */
async function soft(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch {
    // Состояние вторично: ход идёт как без перехвата.
  }
}

/** Незакрытая запись вопроса про файлы (в том числе просроченная: серия нужна и после срока). */
async function readAsked(config: SiteFilesFirstConfig, threadId: string) {
  const record = await readState(config.state, SITE_FILES_NAMESPACE, threadId, askedSchema);
  return record === null || record.closed ? null : record;
}

/** Вопрос ещё ждёт ответа (срок не вышел). */
function isLive(config: SiteFilesFirstConfig, at: string): boolean {
  const age = config.clock.now().getTime() - Date.parse(at);
  return age >= 0 && age <= SITE_FILES_ASK_TTL_MS;
}

async function writeAsked(
  config: SiteFilesFirstConfig,
  threadId: string,
  record: z.infer<typeof askedSchema>,
): Promise<void> {
  await writeState(config.state, SITE_FILES_NAMESPACE, threadId, record, { done: true });
}

async function readBaseline(config: SiteFilesFirstConfig, threadId: string): Promise<Set<string>> {
  const record = await readState(
    config.state,
    SITE_FILES_BASELINE_NAMESPACE,
    threadId,
    baselineSchema,
  );
  return new Set(record?.keys ?? []);
}

/** Всё, что сейчас в реестре, отдано ходу: к следующей серии оно не относится. */
async function markConsumed(config: SiteFilesFirstConfig, threadId: string): Promise<void> {
  const keys = config.recentFiles(threadId).map((file) => file.key);
  const known = await readBaseline(config, threadId);
  // Набор не изменился - запись не нужна.
  if (keys.length === known.size && keys.every((key) => known.has(key))) return;
  await writeState(config.state, SITE_FILES_BASELINE_NAMESPACE, threadId, { keys }, { done: true });
}

/** Файлы новой серии: присланные после последнего хода плюс уже запомненные серией. */
async function seriesOf(
  config: SiteFilesFirstConfig,
  threadId: string,
  known: readonly string[],
): Promise<SiteChatFile[]> {
  const baseline = await readBaseline(config, threadId);
  return config
    .recentFiles(threadId)
    .filter((file) => known.includes(file.key) || !baseline.has(file.key));
}

/** Ход модели пошёл: запоминаем время, отпечаток выдач и открыто ли дело. */
async function touchActivity(
  config: SiteFilesFirstConfig,
  threadId: string,
  signature: string,
  open: boolean,
): Promise<void> {
  const at = config.clock.now().toISOString();
  await writeState(config.state, SITE_FILES_ACTIVITY_NAMESPACE, threadId, {
    at,
    signature,
    open,
  }, { done: true });
}

async function readActivity(config: SiteFilesFirstConfig, threadId: string) {
  return readState(config.state, SITE_FILES_ACTIVITY_NAMESPACE, threadId, activitySchema);
}

/**
 * Модель ждёт файлы или ведёт открытую задачу: файлы без текста идут к ней, как раньше. Ждём:
 * последний ход открыл дело (после него выдачи не было) не раньше окна задачи назад. Записи нет
 * (тред до этой версии): есть книга - как раньше, в модель; нет - это новая работа.
 */
async function modelOwnsFiles(
  config: SiteFilesFirstConfig,
  threadId: string,
  signature: string,
): Promise<boolean> {
  const activity = await readActivity(config, threadId);
  if (activity === null) return signature !== '';
  const age = config.clock.now().getTime() - Date.parse(activity.at);
  if (!(age >= 0) || age > SITE_OPEN_TASK_WINDOW_MS) return false;
  if (activity.open && activity.signature === signature) return true;
  return config.hasOpenTask(threadId);
}

/** Примечание к запросу: файлы серии; имена как данные. */
function filesNote(names: readonly string[]): string {
  const listed = names
    .slice(-NAMES_LISTED_MAX)
    .map((name) => `«${name.replace(/[«»\n\r]/gu, ' ').trim()}»`)
    .join(', ');
  return (
    `Сотрудник присылал файлы до этого сообщения: ${listed}. Возьми в работу ВСЕ эти файлы ` +
    'разом и выполни просьбу один раз, а не по файлу.'
  );
}

/**
 * Решение по ходу агента сайта. Любой сбой состояния - ход идёт как без перехвата. Файлы без
 * текста: модель ждёт файлы или ведёт открытую задачу - как раньше; иначе первый вопрос или
 * короткое подтверждение серии. Текст после вопроса: запрос дополняется файлами серии.
 */
export async function decideSiteTurn(
  _runtime: AgentRuntime,
  agentId: string,
  threadId: string,
  input: string,
  options: AgentRunOptions | undefined,
): Promise<SiteTurnDecision> {
  const config = current;
  if (config === undefined || config.agentId !== agentId || !isEmployeeTurn(options)) {
    return { kind: 'pass', input };
  }
  try {
    return await decide(config, threadId, input);
  } catch {
    return { kind: 'pass', input };
  }
}

async function decide(
  config: SiteFilesFirstConfig,
  threadId: string,
  input: string,
): Promise<SiteTurnDecision> {
  const asked = await readAsked(config, threadId);
  const signature = await config.sendSignature(threadId);
  if (employeeLineOf(input) !== undefined) {
    let result = input;
    if (asked !== null) {
      // Серия идёт и после срока вопроса (сотрудник мог ответить позже), но не бесконечно.
      const fresh = config.clock.now().getTime() - Date.parse(asked.at) <= SITE_OPEN_TASK_WINDOW_MS;
      const series = fresh ? await seriesOf(config, threadId, asked.series) : [];
      await soft(() => writeAsked(config, threadId, { ...asked, closed: true }));
      // Файл с подписью уже назван в запросе: второй раз его не пишем.
      const names = series.map((file) => file.name).filter((name) => !input.includes(`«${name}»`));
      // Пустая серия (реестр стёрт перезапуском) файлов не обещает.
      if (names.length > 0) result = `${input}\n\n${filesNote(names)}`;
    }
    await soft(() => markConsumed(config, threadId));
    // На старте ход считается открывающим ожидание (безопасно); итог уточняет `finishSiteTurn`.
    await soft(() => touchActivity(config, threadId, signature, true));
    return { kind: 'pass', input: result };
  }
  if (asked !== null && isLive(config, asked.at)) {
    const series = await seriesOf(config, threadId, asked.series);
    await soft(() =>
      writeAsked(config, threadId, {
        ...asked,
        files: asked.files + 1,
        series: series.map((file) => file.key),
      }),
    );
    return { kind: 'answer', text: SITE_FILES_MORE };
  }
  if (await modelOwnsFiles(config, threadId, signature)) {
    await soft(() => markConsumed(config, threadId));
    // Ожидание не продлеваем: время и открытость остаются от хода, открывшего дело.
    const previous = await readActivity(config, threadId);
    if (previous === null) await soft(() => touchActivity(config, threadId, signature, true));
    return { kind: 'pass', input };
  }
  const series = await seriesOf(config, threadId, []);
  // Подпись того же сообщения приходит следом (платформа склеила не больше трёх событий):
  // вопрос не нужен, файлы остаются в серии, а ход по тексту возьмёт их все.
  const captionIsComing = await captionComing(config, threadId);
  await soft(() =>
    writeAsked(config, threadId, {
      at: config.clock.now().toISOString(),
      files: 1,
      closed: false,
      series: series.map((file) => file.key),
    }),
  );
  return { kind: 'answer', text: captionIsComing ? SITE_FILES_ACK : SITE_FILES_QUESTION };
}
