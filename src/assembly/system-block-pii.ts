import { MastraAgentRuntime } from '@business-ai/adapters';
import type {
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
  Pseudonymizer,
  SystemContextBlock,
} from '@business-ai/core';

/**
 * Системные блоки хода без имён (prices/2508, 17.12). Сводка прошлых сессий, личные заметки
 * связки и блоки состояния уходят в модель системным сообщением, а шлюз платформы такие
 * сообщения после находки второй линии защиты не перемаскирует (только tool, user, assistant):
 * любое имя в сводке давало отказ «есть персональные данные» на каждом ходу, до инструментов
 * дело не доходило. Платформу не меняем: до хода каждый блок проверяется целиком тем же
 * сервисом, что и вторая линия шлюза. Нет находок - блок уходит как есть. Есть - блок
 * псевдонимизируется и проверяется снова; осталось ПДн, сервис не ответил или сбой - блок
 * выбрасывается, а сотрудник получает ответ без него. Проверка перед отправкой в шлюзе остаётся.
 *
 * Блок проверяется отдельно, как шлюз: Mastra кладёт каждый блок отдельным системным сообщением
 * (`addSystem` по одному), `promptToModelMessages` переносит их по одному, а `findPii` шлюза
 * проверяет `content` каждого сообщения. Обёртка ставится ПЕРВОЙ из обёрток рантайма
 * (внутренней): блоки, которые добавляют внешние (сводка инструментов при повторе хода), тоже
 * проходят проверку.
 */

/** Событие журнала: блок заменён маскированным текстом. */
export const SYSTEM_BLOCK_MASKED_EVENT = 'system_block_masked';
/** Событие журнала: блок выброшен (ПДн не снялись или проверка не удалась). */
export const SYSTEM_BLOCK_DROPPED_EVENT = 'system_block_dropped';

/** Сколько чистых блоков помнить, чтобы не проверять сводку заново на каждом ходе. */
const CLEAN_CACHE_MAX = 200;

type BlockLog = (event: string, fields?: Record<string, string | number>) => void;
type Checker = Pick<Pseudonymizer, 'check' | 'pseudonymize'>;

interface Current {
  pseudonymizer: Checker | undefined;
  log: BlockLog | undefined;
}
const current: Current = { pseudonymizer: undefined, log: undefined };
const cleanBlocks = new Map<string, true>();

function cacheKey(threadId: string, block: SystemContextBlock): string {
  return `${threadId}\u0000${block.id}\u0000${block.text}`;
}

function remember(key: string): void {
  cleanBlocks.delete(key);
  cleanBlocks.set(key, true);
  const [oldest] = cleanBlocks.keys();
  if (cleanBlocks.size > CLEAN_CACHE_MAX && oldest !== undefined) cleanBlocks.delete(oldest);
}

/**
 * Постоянные блоки приложения (force_*, fresh_request): наш текст без данных сотрудника. Если
 * проверка не удалась, они остаются как есть: решает шлюз, а ход не теряет обязательное правило.
 * Сводка, заметки связки, состояние проекта и retry_facts при неудаче по-прежнему выбрасываются.
 */
const PERMANENT_BLOCK = /^(?:force_.+|fresh_request)$/u;

/** Событие журнала: постоянный блок не проверен и оставлен как есть. */
export const SYSTEM_BLOCK_KEPT_EVENT = 'system_block_kept_unchecked';

/** Блок без ПДн (как есть или после маскирования); null - блок выбрасывается. */
async function cleanBlock(
  block: SystemContextBlock,
  threadId: string,
  service: Checker,
  log: BlockLog | undefined,
): Promise<SystemContextBlock | null> {
  const permanent = PERMANENT_BLOCK.test(block.id);
  const key = cacheKey(threadId, block);
  if (cleanBlocks.has(key)) return block;
  try {
    // Тот же вызов, что у второй линии шлюза: check(text) без треда; допустимых видов у шлюза
    // агентов нет (ignoredPiiTypes пуст), допустимое решает сам сервис по своему списку слов.
    const found = await service.check(block.text);
    if (!found.hasPii) {
      remember(key);
      return block;
    }
    const masked = await service.pseudonymize(threadId, block.text);
    const again = await service.check(masked);
    if (!again.hasPii) {
      log?.(SYSTEM_BLOCK_MASKED_EVENT, { block: block.id, types: found.types.join(',') });
      return { ...block, text: masked };
    }
  } catch {
    // Проверить не удалось - непроверенным блок не отправляется.
  }
  if (permanent) {
    log?.(SYSTEM_BLOCK_KEPT_EVENT, { block: block.id });
    return block;
  }
  log?.(SYSTEM_BLOCK_DROPPED_EVENT, { block: block.id });
  return null;
}

/** Системные блоки хода без ПДн: в журнал идёт только имя блока и виды ПДн, текста нет. */
export async function cleanSystemBlocks(
  blocks: readonly SystemContextBlock[],
  threadId: string,
  service: Checker,
  log?: BlockLog,
): Promise<SystemContextBlock[]> {
  const cleaned = await Promise.all(
    blocks.map((block) => cleanBlock(block, threadId, service, log)),
  );
  return cleaned.filter((block): block is SystemContextBlock => block !== null);
}

async function withCleanBlocks(
  threadId: string,
  options: AgentRunOptions | undefined,
): Promise<AgentRunOptions | undefined> {
  const service = current.pseudonymizer;
  const blocks = options?.context?.systemContext;
  if (service === undefined || options === undefined || blocks === undefined) return options;
  if (blocks.length === 0) return options;
  const cleaned = await cleanSystemBlocks(blocks, threadId, service, current.log);
  const { systemContext: _before, ...context } = options.context ?? {};
  return {
    ...options,
    context: { ...context, ...(cleaned.length === 0 ? {} : { systemContext: cleaned }) },
  } as AgentRunOptions;
}

type GuardedMethods = Pick<AgentRuntime, 'run' | 'stream' | 'resume' | 'streamResume'>;
const INSTALLED = Symbol.for('pragmatika.systemBlockPii.installed');

function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as GuardedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream, resume, streamResume } = proto;
  proto.run = async function cleanRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    return run.call(this, spec, threadId, input, await withCleanBlocks(threadId, options));
  };
  proto.stream = async function* cleanStream(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncGenerator<AgentEvent> {
    yield* stream.call(this, spec, threadId, input, await withCleanBlocks(threadId, options));
  };
  proto.resume = async function cleanResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    return resume.call(this, threadId, input, await withCleanBlocks(threadId, options));
  };
  proto.streamResume = async function* cleanStreamResume(
    this: AgentRuntime,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncGenerator<AgentEvent> {
    yield* streamResume.call(this, threadId, input, await withCleanBlocks(threadId, options));
  };
  proto[INSTALLED] = true;
}

/** Включить очистку системных блоков (сборка; сервис проверки - тот же, что у шлюза). */
export function configureSystemBlockPii(options: { pseudonymizer: Checker; log?: BlockLog }): void {
  current.pseudonymizer = options.pseudonymizer;
  current.log = options.log;
  install();
}

/** Сбросить настройку и кэш (тесты). */
export function resetSystemBlockPii(): void {
  current.pseudonymizer = undefined;
  current.log = undefined;
  cleanBlocks.clear();
}
