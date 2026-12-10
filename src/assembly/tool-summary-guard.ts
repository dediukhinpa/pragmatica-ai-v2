import { MastraAgentRuntime } from '@business-ai/adapters';
import type {
  AgentDeclaration,
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
  AnyToolDefinition,
  SystemContextBlock,
} from '@business-ai/core';

/**
 * Страховка от итога инструмента без вызова инструмента (patch-154), для всех агентов.
 *
 * Бой: «найди поставщиков по кружкам с логотипом, 300шт для базы» - модель за один шаг без
 * вызова `findSuppliersForBase` переписала концовку прошлого ответа из истории треда («Показала
 * 4 новых кандидата; 15 компаний уже есть в базе…») с выдуманными числами. Выбора инструмента
 * (`tool_choice`) в платформе нет, а node_modules не правим, поэтому:
 * 1. обёртки инструментов (`wrapDeclaration`) отмечают, какие инструменты звались в ходе треда;
 * 2. обёртка рантайма (прототип `MastraAgentRuntime`, как `empty-reply-guard.ts`) в конце хода
 *    сотрудника сверяет итог: текст похож на итог семейства инструментов, а ни один из них в
 *    ходе не звался - итог не отдаётся; ход повторяется ОДИН раз с системным блоком-принуждением
 *    («вызови инструмент, прошлые ответы не пересказывай»); повтор снова без вызова - сотруднику
 *    честное «не получилось», а не выдуманные числа.
 * Признаки - утверждения с числами о сделанной работе («показала 4 новых кандидата», «из 21
 * сравнённого кандидата»), а не слова темы: справка «как завести поставщика» не срабатывает.
 * Не трогаются: дочерние ходы, плановые запуски, приостановка, ход, законченный инструментом.
 * Ограничение: повтор пишет в историю треда реплику сотрудника второй раз (платформа хранит
 * историю сама); первый, выдуманный ответ сотруднику не уходит.
 */

/** Событие журнала: итог без вызова инструмента пойман (семейство и попытка). */
export const TOOL_SUMMARY_FAKE_EVENT = 'tool_summary_without_call';

/** Семейство инструментов и признаки его итога в тексте модели. */
export interface ToolSummaryFamily {
  /** Короткое имя для журнала. */
  id: string;
  /**
   * Инструменты, вызов любого из которых оправдывает такой итог; `any` - любой инструмент хода
   * (общие утверждения «файл отправлен», «письмо ушло»: их дают разные инструменты).
   */
  tools: readonly string[] | 'any';
  /** Признаки итога (по тексту в нижнем регистре, «ё» -> «е»). */
  patterns: readonly RegExp[];
  /** Системный блок повтора: что вызвать. */
  forceText: string;
  /** Сотруднику, если и повтор без вызова. */
  failText: string;
}

/** Число словами не ловим: модель пишет итоги инструментов цифрами (как в их ответах). */
const COUNT = String.raw`\d+`;
/**
 * «Я отправила / отправлял»: первое лицо прошедшего времени. «Вы отправили / прислали» - действие
 * сотрудника, его не ловим (окончание «-ли» отсечено).
 */
const SENT_BY_ME = String.raw`(?:(?:отправ|высл|направ)ила?|(?:отправля|высыла)ла?)(?!\p{L})`;

/** Семейства итогов проекта. Признаки сняты с реальных итогов (сообщения кода и ответы модели). */
export const TOOL_SUMMARY_FAMILIES: readonly ToolSummaryFamily[] = [
  {
    id: 'discovery',
    // patch-155: «ещё в интернете» (showMoreSuppliers, source='web') честно отвечает «нашла N
    // новых поставщиков» тем же оборотом - это итог инструмента, а не подделка.
    tools: ['findSuppliersForBase', 'prepareDiscoveredSupplierCards', 'showMoreSuppliers'],
    patterns: [
      // «Показала 4 новых кандидата», «нашёл 6 кандидатов для базы», «найдено 3 поставщика».
      new RegExp(
        String.raw`(?:показал|нашел|нашла|нашли|найден)\p{L}*\s+${COUNT}\s+(?:нов\p{L}*\s+)?` +
          String.raw`(?:кандидат|поставщик|компани)`,
        'u',
      ),
      // «15 компаний уже есть в базе», «3 поставщика уже были в базе».
      new RegExp(
        String.raw`${COUNT}\s+(?:компани|поставщик|кандидат)\p{L}*\s+` +
          String.raw`(?:уже\s+)?(?:есть|был\p{L}*)\s+в\s+базе`,
        'u',
      ),
    ],
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём итог поиска для базы без вызова ' +
      'findSuppliersForBase. Кандидатов, числа и «заведи N» даёт только инструмент. Сейчас ' +
      'вызови findSuppliersForBase по реплике сотрудника; ответы из истории не пересказывай.',
    failText:
      'Не получилось выполнить поиск поставщиков для базы. Повторите, пожалуйста, запрос.',
  },
  {
    id: 'shortlist',
    tools: ['buildShortlist', 'askManagerToChoose', 'showMoreSuppliers'],
    patterns: [
      // «из 21 сравнённого кандидата», «из 12 сравненных».
      new RegExp(String.raw`из\s+${COUNT}\s+сравненн`, 'u'),
      // «собрала шорт-лист из 5 поставщиков», «подготовил шорт-лист: 4 поставщика».
      new RegExp(
        String.raw`(?:собрал|подготовил|составил)\p{L}*\s+шорт-лист[^.\n]{0,40}?${COUNT}`,
        'u',
      ),
    ],
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём шорт-лист без вызова ' +
      'buildShortlist. Шорт-лист, числа и цены даёт только инструмент. Сейчас вызови нужные ' +
      'инструменты заявки (поиск, buildShortlist); ответы из истории не пересказывай.',
    failText: 'Не получилось собрать шорт-лист. Повторите, пожалуйста, запрос.',
  },
  {
    // Бой 04:26:57: «отправь повторно» -> «Анкета по всей базе отправлена повторно: 1093
    // поставщика, 3 файла…» за один шаг, выгрузка не вызывалась. Итог инструмента:
    // «Анкета поставщиков отправлена: …» (`formSentText`).
    id: 'supplier_form',
    tools: ['issueSupplierUpdateForm'],
    patterns: [
      new RegExp(String.raw`анкет\p{L}*[^.\n]{0,60}?(?:отправлен|выслан|${SENT_BY_ME})`, 'u'),
      new RegExp(String.raw`${SENT_BY_ME}\s+(?:\p{L}+\s+){0,3}?анкет`, 'u'),
    ],
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём сказано, что анкета отправлена, ' +
      'но issueSupplierUpdateForm в этом ходе не вызывался - файла у сотрудника нет. Если ' +
      'сотрудник просит анкету (в том числе повторно) - вызови issueSupplierUpdateForm сейчас; ' +
      'что отправлялось раньше, не важно.',
    failText: 'Не получилось отправить анкету. Повторите, пожалуйста, запрос.',
  },
  {
    // Общие утверждения о сделанном действии без единого вызова инструмента в ходе.
    id: 'action',
    tools: 'any',
    patterns: [
      /(?:файл|письм|документ|запрос)\p{L}*\s+(?:\p{L}+\s+){0,3}?(?:отправлен|выслан|ушл)/u,
      // «отправила вам файл», «выслал письмо»; «вы отправили файл» - действие сотрудника, не ловим.
      new RegExp(String.raw`${SENT_BY_ME}\s+(?:\p{L}+\s+){0,3}?(?:файл|письм|документ)`, 'u'),
    ],
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём сказано, что действие выполнено ' +
      '(файл, письмо, документ отправлены), но ни один инструмент в этом ходе не вызывался. ' +
      'Если сотрудник просит это действие - вызови нужный инструмент сейчас; иначе ответь, не ' +
      'утверждая, что что-то отправлено.',
    failText:
      'Не получилось выполнить действие: ответ был собран без него. Повторите, пожалуйста, ' +
      'запрос.',
  },
];

/** Нормализация итога для признаков: регистр и «ё». */
function normalized(text: string): string {
  return text.toLowerCase().replaceAll('ё', 'е');
}

/** Семейство, итог которого в тексте есть, а инструментов этого семейства в ходе не было. */
export function fakeSummaryFamily(
  output: string,
  called: ReadonlySet<string>,
  families: readonly ToolSummaryFamily[] = TOOL_SUMMARY_FAMILIES,
): ToolSummaryFamily | undefined {
  const text = normalized(output);
  return families.find(
    (family) => !justified(family, called) && family.patterns.some((p) => p.test(text)),
  );
}

/** Оправдан ли итог семейства вызовами хода. */
function justified(family: ToolSummaryFamily, called: ReadonlySet<string>): boolean {
  if (family.tools === 'any') return called.size > 0;
  return family.tools.some((tool) => called.has(tool));
}

/**
 * Агенты, чьи инструменты отмечают вызовы (`withToolCallNotes`): ключ - id и промпт спецификации.
 * Страховка проверяет только их ходы: у агента без отметок любой итог выглядел бы «без вызова».
 */
const notedSpecs = new Set<string>();
/** Сколько спецификаций помним (сборки в тестах повторяются). */
const MAX_NOTED_SPECS = 200;

function specKey(spec: Pick<AgentRunSpec, 'id' | 'prompt'>): string {
  return `${spec.id}\u0000${spec.prompt}`;
}

/** Проверяет ли страховка ходы этого агента (его инструменты отмечают вызовы). */
export function summaryGuardCovers(spec: Pick<AgentRunSpec, 'id' | 'prompt'>): boolean {
  return notedSpecs.has(specKey(spec));
}

/** Инструменты, вызванные в текущем ходе треда (ход открывает обёртка рантайма). */
const calledByThread = new Map<string, Set<string>>();
/** Сколько тредов помним: старые вытесняются первыми. */
const MAX_TRACKED_THREADS = 1_000;

/** Отметить вызов инструмента в треде. */
export function noteToolCalled(threadId: string, toolName: string): void {
  let called = calledByThread.get(threadId);
  if (called === undefined) {
    called = new Set<string>();
    calledByThread.set(threadId, called);
    if (calledByThread.size > MAX_TRACKED_THREADS) {
      const oldest = calledByThread.keys().next().value;
      if (oldest !== undefined) calledByThread.delete(oldest);
    }
  }
  called.add(toolName);
}

/** Начать ход треда: прежние отметки не считаются. */
function openTurn(threadId: string): void {
  calledByThread.delete(threadId);
}

/** Инструменты, отмеченные в текущем ходе треда (для проверки итога и тестов сборки). */
export function toolsCalledInTurn(threadId: string): ReadonlySet<string> {
  return calledByThread.get(threadId) ?? new Set<string>();
}

const calledIn = toolsCalledInTurn;

/**
 * Обернуть инструменты декларации: вызов отмечается в `execute` и в `idempotencyPredecessor`
 * (его зовут и для ответа из хранилища ключей). Разметка инструментов (какие поля заданы) не
 * меняется: её сверяет эталон прежней сборки. Поведение инструмента не меняется.
 */
export function withToolCallNotes(declaration: AgentDeclaration): AgentDeclaration {
  notedSpecs.add(specKey(declaration));
  if (notedSpecs.size > MAX_NOTED_SPECS) {
    const oldest = notedSpecs.values().next().value;
    if (oldest !== undefined) notedSpecs.delete(oldest);
  }
  return {
    ...declaration,
    tools: declaration.tools.map((tool): AnyToolDefinition => {
      const predecessor = tool.idempotencyPredecessor;
      const wrapped: AnyToolDefinition = {
        ...tool,
        execute: (input, deps, context) => {
          noteToolCalled(context.threadId, tool.name);
          return tool.execute(input, deps, context);
        },
      };
      if (predecessor !== undefined) {
        wrapped.idempotencyPredecessor = (input, deps, threadId, turnNumber) => {
          noteToolCalled(threadId, tool.name);
          return predecessor.call(tool, input, deps, threadId, turnNumber);
        };
      }
      return wrapped;
    }),
  };
}

/** Журнал: только коды. */
type GuardLog = (event: string, fields?: Record<string, string | number>) => void;

interface GuardOptions {
  enabled: boolean;
  log?: GuardLog | undefined;
}

const current: GuardOptions = { enabled: false, log: undefined };

/** Ход сотрудника (то же правило, что у защиты от пустого ответа). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call') return false;
  if ((context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/** Итог, который надо проверить: законченный моделью ход сотрудника. */
function fakeOf(result: AgentRunResult, threadId: string): ToolSummaryFamily | undefined {
  if (result.status !== 'completed' || result.turnEndedByTool === true) return undefined;
  return fakeSummaryFamily(result.output, calledIn(threadId));
}

/** Параметры повтора: системный блок-принуждение первым (важнейшим). */
function forcedOptions(
  options: AgentRunOptions | undefined,
  family: ToolSummaryFamily,
): AgentRunOptions {
  const block: SystemContextBlock = { id: `force_${family.id}`, text: family.forceText };
  const context = options?.context ?? {};
  return {
    ...options,
    context: { ...context, systemContext: [block, ...(context.systemContext ?? [])] },
  };
}

function emit(family: ToolSummaryFamily, attempt: number): void {
  try {
    current.log?.(TOOL_SUMMARY_FAKE_EVENT, { family: family.id, attempt });
  } catch {
    // Журнал вторичен.
  }
}

type WrappedMethods = Pick<AgentRuntime, 'run' | 'stream'>;
const INSTALLED = Symbol.for('pragmatika.toolSummaryGuard.installed');

/** Поток с проверкой итога: при подделке - повтор с принуждением, затем честный отказ. */
async function* guardedStream(
  threadId: string,
  options: AgentRunOptions | undefined,
  open: (runOptions: AgentRunOptions | undefined) => AsyncIterable<AgentEvent>,
): AsyncGenerator<AgentEvent> {
  openTurn(threadId);
  let family: ToolSummaryFamily | undefined;
  for await (const event of open(options)) {
    if (event.type === 'done' && current.enabled) {
      family = fakeOf(event.result, threadId);
      // Итог-подделка сотруднику не отдаётся: `done` - последнее событие потока.
      if (family !== undefined) break;
    }
    yield event;
  }
  if (family === undefined) return;
  emit(family, 1);
  for await (const event of open(forcedOptions(options, family))) {
    if (event.type === 'done' && fakeOf(event.result, threadId) !== undefined) {
      emit(family, 2);
      yield { type: 'done', result: { ...event.result, output: family.failText } };
      return;
    }
    yield event;
  }
}

/** Установить обёртки на прототип рантайма (один раз за процесс). */
function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as WrappedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream } = proto;
  proto.run = async function summaryGuardedRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    if (!current.enabled || !isEmployeeTurn(options) || !summaryGuardCovers(spec)) {
      return run.call(this, spec, threadId, input, options);
    }
    openTurn(threadId);
    const first = await run.call(this, spec, threadId, input, options);
    const family = fakeOf(first, threadId);
    if (family === undefined) return first;
    emit(family, 1);
    const retry = await run.call(this, spec, threadId, input, forcedOptions(options, family));
    if (fakeOf(retry, threadId) === undefined) return retry;
    emit(family, 2);
    return { ...retry, output: family.failText };
  };
  proto.stream = function summaryGuardedStream(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    if (!current.enabled || !isEmployeeTurn(options) || !summaryGuardCovers(spec)) {
      return stream.call(this, spec, threadId, input, options);
    }
    return guardedStream(threadId, options, (runOptions) =>
      stream.call(this, spec, threadId, input, runOptions),
    );
  };
  proto[INSTALLED] = true;
}

/** Настроить страховку (вызывает сборка агентов); выключатель действует сразу. */
export function configureToolSummaryGuard(options: GuardOptions): void {
  current.enabled = options.enabled;
  current.log = options.log;
  install();
}
