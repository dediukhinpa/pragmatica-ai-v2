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
 * patch-157: признаков по тексту мало (бой 05:57: «новых подходящих нет» прошло). Если реплика
 * сотрудника ПРОСИТ инструмент (`required`: «для базы», «повторно» по списку базы), а он не
 * звался - подделка при любом тексте; после повтора с принуждением без вызова - отказ всегда.
 * Признаки - утверждения с числами о сделанной работе («показала 4 новых кандидата», «из 21
 * сравнённого кандидата»), а не слова темы: справка «как завести поставщика» не срабатывает.
 * Не трогаются: дочерние ходы, плановые запуски, приостановка, ход, законченный инструментом.
 * Ограничение: повтор пишет в историю треда реплику сотрудника второй раз (платформа хранит
 * историю сама); первый, выдуманный ответ сотруднику не уходит.
 */

/** Событие журнала: итог без вызова инструмента пойман (семейство и попытка). */
export const TOOL_SUMMARY_FAKE_EVENT = 'tool_summary_without_call';

/** Событие журнала: не удалось прочитать признаки просьбы до хода (ход идёт без принуждения). */
export const REQUIRED_FAILED_EVENT = 'tool_summary_required_failed';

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

/** Кто в итоге поиска для базы: поставщики, кандидаты, компании. */
const WHO = String.raw`(?:поставщик|кандидат|компани)`;
/** «По-прежнему нет» (дефис может пропасть). */
const STILL_NONE = String.raw`по-?\s?прежнему\s+нет(?!\p{L})`;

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
      // patch-157, бой 05:57: отрицательные итоги без вызова - «новых подходящих поставщиков
      // нет», «по-прежнему нет новых», «все найденные ранее уже показаны», «все уже в базе».
      new RegExp(
        String.raw`нов\p{L}*\s+(?:\p{L}+\s+){0,2}?${WHO}\p{L}*\s+(?:\p{L}+\s+){0,3}?нет` +
          String.raw`(?!\p{L})`,
        'u',
      ),
      new RegExp(
        // «Ответа от поставщика по-прежнему нет» - не итог поиска: только «нет новых/кандидатов».
        String.raw`${STILL_NONE}\s+(?:\p{L}+\s+){0,2}?(?:нов|${WHO})`,
        'u',
      ),
      new RegExp(
        String.raw`${WHO}[^.\n]{0,60}?уже\s+(?:\p{L}+\s+){0,2}?показа[лн]|уже\s+показал` +
          String.raw`\p{L}*\s+(?:\p{L}+\s+){0,3}?${WHO}`,
        'u',
      ),
      /все\s+(?:\p{L}+\s+){0,4}?(?:уже\s+)?(?:есть|был\p{L}*)\s+в\s+(?:нашей\s+)?базе/u,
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
    // patch-163, бой 05:22: контакты поставщика пересказаны масками из карточки для модели
    // («z***@домен (скрыт)», «***2328») и «видны только в CRM» - показывает их только код.
    id: 'contacts',
    tools: ['showSupplierContacts'],
    patterns: [
      // Маска почты «z***@домен» и телефона «тел. ***2328» (ИНН «***1234» сюда не входит).
      /[\p{L}\p{N}]\*{3}@/u,
      /(?:тел|моб|phone)\p{L}*[^\n]{0,20}?\*{3}\d{2,}/u,
      /\(скрыт\p{L}*\)/u,
      /(?:видн|доступн)\p{L}*\s+только\s+в\s+crm/u,
    ],
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём маски контактов из карточки для ' +
      'модели. Настоящие контакты показывает только showSupplierContacts: вызови его с id ' +
      'карточки; маски не пересказывай и не пиши, что контакты скрыты.',
    failText: 'Не получилось показать контакты поставщика. Повторите, пожалуйста, запрос.',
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

/**
 * Семейство, инструмент которого ход ОБЯЗАН позвать по просьбе сотрудника (patch-157), или
 * undefined. Зовётся до хода: признаки реплики пишет хук входящих.
 */
export type RequiredFamilyOf = (threadId: string) => Promise<string | undefined>;

interface GuardOptions {
  enabled: boolean;
  log?: GuardLog | undefined;
  required?: RequiredFamilyOf | undefined;
}

const current: GuardOptions = { enabled: false, log: undefined, required: undefined };

/** Ход сотрудника (то же правило, что у защиты от пустого ответа). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call') return false;
  if ((context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/** Итог, который надо проверить: законченный моделью ход сотрудника. */
function checked(result: AgentRunResult): boolean {
  return result.status === 'completed' && result.turnEndedByTool !== true;
}

/**
 * Подделка первого прохода: итог похож на итог семейства без его вызова, либо просьба
 * сотрудника требовала инструмент семейства, а он не звался - при любом тексте (patch-157).
 */
function fakeOf(
  result: AgentRunResult,
  threadId: string,
  required: ToolSummaryFamily | undefined,
): ToolSummaryFamily | undefined {
  if (!checked(result)) return undefined;
  const called = calledIn(threadId);
  if (required !== undefined && !justified(required, called)) return required;
  return fakeSummaryFamily(result.output, called);
}

/**
 * Повтор с принуждением так и не позвал инструмент семейства - честный отказ ВСЕГДА, какими бы
 * словами ни был ответ (patch-157: «новых нет» прошло мимо шаблонов).
 */
function retryFailed(result: AgentRunResult, threadId: string, family: ToolSummaryFamily): boolean {
  return checked(result) && !justified(family, calledIn(threadId));
}

/** Обязательное семейство хода по просьбе сотрудника; сбой чтения - без принуждения. */
async function requiredFamily(
  spec: AgentRunSpec,
  threadId: string,
): Promise<ToolSummaryFamily | undefined> {
  const of = current.required;
  if (of === undefined) return undefined;
  let id: string | undefined;
  try {
    id = await of(threadId);
  } catch {
    current.log?.(REQUIRED_FAILED_EVENT, {});
    return undefined;
  }
  const family = TOOL_SUMMARY_FAMILIES.find((f) => f.id === id);
  // Принуждать можно только агента, у которого инструмент семейства есть.
  if (family === undefined || family.tools === 'any') return undefined;
  const names = new Set(spec.tools.map((tool) => tool.name));
  return family.tools.some((tool) => names.has(tool)) ? family : undefined;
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
  spec: AgentRunSpec,
  threadId: string,
  options: AgentRunOptions | undefined,
  open: (runOptions: AgentRunOptions | undefined) => AsyncIterable<AgentEvent>,
): AsyncGenerator<AgentEvent> {
  openTurn(threadId);
  let family: ToolSummaryFamily | undefined;
  for await (const event of open(options)) {
    if (event.type === 'done' && current.enabled) {
      // Обязательность - после хода (patch-170): прямой вызов мог снять признаки реплики, когда
      // модель не подтвердила просьбу; тогда и принуждать нечего.
      family = fakeOf(event.result, threadId, await requiredFamily(spec, threadId));
      // Итог-подделка сотруднику не отдаётся: `done` - последнее событие потока.
      if (family !== undefined) break;
    }
    yield event;
  }
  if (family === undefined) return;
  emit(family, 1);
  for await (const event of open(forcedOptions(options, family))) {
    if (event.type === 'done' && retryFailed(event.result, threadId, family)) {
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
    // Обязательность - после хода (patch-170, см. `guardedStream`).
    const family = fakeOf(first, threadId, await requiredFamily(spec, threadId));
    if (family === undefined) return first;
    emit(family, 1);
    const retry = await run.call(this, spec, threadId, input, forcedOptions(options, family));
    if (!retryFailed(retry, threadId, family)) return retry;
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
    return guardedStream(spec, threadId, options, (runOptions) =>
      stream.call(this, spec, threadId, input, runOptions),
    );
  };
  proto[INSTALLED] = true;
}

/** Настроить страховку (вызывает сборка агентов); выключатель действует сразу. */
export function configureToolSummaryGuard(options: GuardOptions): void {
  current.enabled = options.enabled;
  current.log = options.log;
  current.required = options.required;
  install();
}
