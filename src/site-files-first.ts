import { z } from 'zod';
import { readState, writeState } from '@business-ai/core';
import type { AgentRunOptions, AgentRuntime, Clock, WorkflowStateStore } from '@business-ai/core';
import { employeeLineOf } from './turn-captions';

/**
 * Файлы без задания в боте сайта (.70, решение владельца «вариант 1»). Если сотрудник прислал
 * ТОЛЬКО файлы (в запросе хода есть служебная строка насоса о файле и нет текста сотрудника),
 * код отвечает «Файлы получил, что с ними сделать?» и ход модели не запускается. Серия файлов
 * подряд - один вопрос: следующие файлы в окне ожидания получают короткое подтверждение
 * (пустой ответ насос заменяет сообщением об ошибке, поэтому совсем без ответа нельзя). Когда
 * приходит текст, ход запускается один раз, а в его запрос дописывается список файлов, присланных
 * до него. Не вмешиваемся, если задача открыта (у треда есть последняя книга без выдачи файла) или
 * бот сам задал вопрос в прошлой реплике (файл - ответ на него), и если файл пришёл с текстом.
 * Только для агента сайта: другие боты проходят без изменений.
 */

/** Ответ на файлы без задания. */
export const SITE_FILES_QUESTION = 'Файлы получил, что с ними сделать?';
/** Ответ на следующие файлы серии: вопрос уже задан, второй не нужен. */
export const SITE_FILES_MORE = 'Файл добавил. Жду, что с ними сделать.';
/** Состояние «вопрос про файлы задан»: ключ - тред. */
export const SITE_FILES_NAMESPACE = 'site-files-first.v1';
const MS_PER_MINUTE = 60_000;
const ASK_TTL_MINUTES = 30;
/** Сколько ждём ответа на вопрос: дальше новый файл снова получает вопрос. */
export const SITE_FILES_ASK_TTL_MS = ASK_TTL_MINUTES * MS_PER_MINUTE;
/** Сколько имён файлов называется в запросе хода. */
const NAMES_LISTED_MAX = 20;

const askedSchema = z.object({
  at: z.string().min(1),
  files: z.number().int().positive(),
  /** Ключи файлов серии без задания: только они идут в запуск по тексту. */
  series: z.array(z.string()).default([]),
});
/** Файлы, уже отданные ходу: всё, что в реестре на тот момент, к новой серии не относится. */
const baselineSchema = z.object({ keys: z.array(z.string()) });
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

/** Последняя реплика агента в треде - вопрос (оканчивается знаком вопроса). */
async function lastAgentAsked(runtime: AgentRuntime, threadId: string): Promise<boolean> {
  const thread = await runtime.getThread(threadId).catch(() => null);
  const last = [...(thread?.messages ?? [])].reverse().find((item) => item.role === 'agent');
  return last !== undefined && last.text.trim().endsWith('?');
}

async function readAsked(config: SiteFilesFirstConfig, threadId: string) {
  const record = await readState(config.state, SITE_FILES_NAMESPACE, threadId, askedSchema);
  if (record === null) return null;
  const age = config.clock.now().getTime() - Date.parse(record.at);
  return age >= 0 && age <= SITE_FILES_ASK_TTL_MS ? record : null;
}

async function clearAsked(config: SiteFilesFirstConfig, threadId: string): Promise<void> {
  // Запись «снята»: пустой срок в прошлом (хранилище состояния записи не удаляет).
  await writeState(config.state, SITE_FILES_NAMESPACE, threadId, {
    at: new Date(0).toISOString(),
    files: 1,
    series: [],
  });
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
  await writeState(config.state, SITE_FILES_BASELINE_NAMESPACE, threadId, { keys });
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

/** Примечание к запросу: файлы, присланные до этого сообщения; имена как данные. */
function filesNote(names: readonly string[]): string {
  const listed = names
    .slice(-NAMES_LISTED_MAX)
    .map((name) => `«${name.replace(/[«»\n\r]/gu, ' ').trim()}»`)
    .join(', ');
  return (
    'Сотрудник присылал файлы до этого сообщения' +
    `${listed === '' ? '' : `: ${listed}`}. Возьми в работу ВСЕ эти файлы разом и выполни ` +
    'просьбу один раз, а не по файлу.'
  );
}

/**
 * Решение по ходу агента сайта. Файлы без текста: открытая задача или вопрос бота в прошлой
 * реплике - как раньше (модель); иначе первый вопрос или короткое подтверждение серии. Текст
 * после вопроса про файлы: запрос дополняется списком файлов, состояние снимается.
 */
export async function decideSiteTurn(
  runtime: AgentRuntime,
  agentId: string,
  threadId: string,
  input: string,
  options: AgentRunOptions | undefined,
): Promise<SiteTurnDecision> {
  const config = current;
  if (config === undefined || config.agentId !== agentId || !isEmployeeTurn(options)) {
    return { kind: 'pass', input };
  }
  const asked = await readAsked(config, threadId);
  const filesOnly = employeeLineOf(input) === undefined;
  if (!filesOnly) {
    if (asked === null) {
      await markConsumed(config, threadId);
      return { kind: 'pass', input };
    }
    // Только файлы серии: старые файлы прошлых задач треда в запрос не попадают.
    const series = await seriesOf(config, threadId, asked.series);
    await clearAsked(config, threadId);
    await markConsumed(config, threadId);
    return { kind: 'pass', input: `${input}\n\n${filesNote(series.map((file) => file.name))}` };
  }
  if (asked !== null) {
    const series = await seriesOf(config, threadId, asked.series);
    await writeState(config.state, SITE_FILES_NAMESPACE, threadId, {
      at: asked.at,
      files: asked.files + 1,
      series: series.map((file) => file.key),
    });
    return { kind: 'answer', text: SITE_FILES_MORE };
  }
  if ((await config.hasOpenTask(threadId)) || (await lastAgentAsked(runtime, threadId))) {
    await markConsumed(config, threadId);
    return { kind: 'pass', input };
  }
  const series = await seriesOf(config, threadId, []);
  await writeState(config.state, SITE_FILES_NAMESPACE, threadId, {
    at: config.clock.now().toISOString(),
    files: 1,
    series: series.map((file) => file.key),
  });
  return { kind: 'answer', text: SITE_FILES_QUESTION };
}
