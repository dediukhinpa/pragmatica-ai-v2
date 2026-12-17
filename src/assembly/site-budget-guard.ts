import type { AgentDeclaration, AnyToolDefinition } from '@business-ai/core';

/**
 * Бюджет результатов инструментов за ход и агент «Актуализация сайта» (бой 16.12, 214 строк):
 * код перенёс все строки, но модель ещё несколько раз вызвала fillTemplateRows, бюджет
 * исчерпался, файл не ушёл, а текст сотруднице обещал «200 из 214». Платформа не меняется:
 * здесь (1) инструменты записи и выдачи файла выходят из бюджета чтений, (2) ответ
 * fillTemplateRows сжимается до счётчиков, (3) итоги переноса копятся по книге для честного
 * текста, (4) промпт запрещает писать дополнительные колонки 50-строчными порциями.
 */

/** Признак отказа по бюджету в итоге инструмента (код платформы `tool_results_budget`). */
export const BUDGET_REFUSAL_MARK = 'tool_results_budget';

/** Событие журнала: бюджет исчерпан, код сам закрыл ход файлом и честными числами. */
export const BUDGET_FINALIZED_EVENT = 'site_budget_finalized';

/** Инструменты записи и выдачи: отказ им по бюджету оставлял файл без итога. */
const EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  'fillTemplateRows',
  'transferTemplateRows',
  'sendTemplateFile',
]);

/** Сколько пропусков, значений списка и затёртых ячеек оставляем в сжатом ответе. */
const SKIPPED_LISTED = 10;
const OPTIONS_LISTED = 5;
const OVERWRITTEN_LISTED = 20;

/** Счётчики переноса по рабочей книге (из итогов transferTemplateRows). */
export interface TransferTally {
  rowsRead: number;
  transferred: number;
  notTransferred: number;
  /** Строка источника, с которой продолжить перенос (последний ответ); нет - дошли до конца. */
  nextRow?: number | undefined;
  /** Строк данных в таблице источника (из ответа переноса). */
  dataRows?: number | undefined;
}

const tallyByBook = new Map<string, TransferTally>();
/** Сколько книг помним: старые вытесняются первыми. */
const MAX_TRACKED_BOOKS = 1_000;

/** Журнал переноса книги; `undefined`, если перенос из файла в ней не шёл. */
export function transferTallyOf(workbookId: string): TransferTally | undefined {
  return tallyByBook.get(workbookId);
}

/** Сбросить журнал (тесты). */
export function resetTransferTally(): void {
  tallyByBook.clear();
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Учесть итог transferTemplateRows: строки продолжения (firstRow) складываются. */
export function noteTransfer(workbookId: string, result: unknown): void {
  if (typeof result !== 'object' || result === null) return;
  const row = result as Record<string, unknown>;
  if (row['status'] === 'refused') return;
  const tally = tallyByBook.get(workbookId) ?? { rowsRead: 0, transferred: 0, notTransferred: 0 };
  tally.rowsRead += numberOf(row['rowsRead']);
  tally.transferred += numberOf(row['rowsTransferred']);
  tally.notTransferred += numberOf(row['rowsNotTransferred']);
  const next = numberOf(row['nextRow']);
  tally.nextRow = next > 0 ? next : undefined;
  const source = row['source'];
  if (typeof source === 'object' && source !== null) {
    const total = numberOf((source as { dataRows?: unknown }).dataRows);
    if (total > 0) tally.dataRows = total;
  }
  tallyByBook.delete(workbookId);
  tallyByBook.set(workbookId, tally);
  if (tallyByBook.size > MAX_TRACKED_BOOKS) {
    const oldest = tallyByBook.keys().next().value;
    if (oldest !== undefined) tallyByBook.delete(oldest);
  }
}

/** Сжатый ответ fillTemplateRows: счётчики и короткие примеры, без эха строк. */
export function compactFillResult(result: unknown): unknown {
  if (typeof result !== 'object' || result === null) return result;
  const row = result as Record<string, unknown>;
  const next: Record<string, unknown> = { ...row };
  const skipped = row['skipped'];
  if (Array.isArray(skipped) && skipped.length > SKIPPED_LISTED) {
    next['skipped'] = skipped.slice(0, SKIPPED_LISTED);
  }
  const overwritten = row['overwrittenCells'];
  if (Array.isArray(overwritten) && overwritten.length > OVERWRITTEN_LISTED) {
    next['overwrittenCells'] = overwritten.slice(0, OVERWRITTEN_LISTED);
  }
  const missing = row['missingListValues'];
  if (Array.isArray(missing)) {
    next['missingListValues'] = missing.slice(0, SKIPPED_LISTED).map((entry: unknown) => {
      if (typeof entry !== 'object' || entry === null) return entry;
      const item = entry as { columns?: unknown };
      if (!Array.isArray(item.columns)) return entry;
      const columns = item.columns.map((column: unknown) => {
        if (typeof column !== 'object' || column === null) return column;
        const info = column as { options?: unknown };
        return Array.isArray(info.options)
          ? { ...column, options: info.options.slice(0, OPTIONS_LISTED) }
          : column;
      });
      return { ...entry, columns };
    });
  }
  return next;
}

function workbookIdOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const id = (value as { workbookId?: unknown }).workbookId;
  return typeof id === 'string' ? id : undefined;
}

/** Сколько одинаковых отказов переноса подряд допустимо: на втором бот называет причину и стоп. */
const SAME_REFUSAL_LIMIT = 2;
/** Сколько ходов помним для повторов отказов. */
const MAX_TRACKED_TURNS = 1_000;

interface RefusalRun {
  message: string;
  count: number;
}

const refusalByTurn = new Map<string, RefusalRun>();

/** Сбросить журнал отказов (тесты). */
export function resetRefusalRuns(): void {
  refusalByTurn.clear();
}

function turnKey(context: { threadId: string; turnNumber?: number }): string {
  return `${context.threadId}:${context.turnNumber ?? 0}`;
}

/** Текст отказа, если результат - отказ с причиной. */
function refusalOf(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const row = result as { status?: unknown; message?: unknown };
  return row.status === 'refused' && typeof row.message === 'string' ? row.message : undefined;
}

/** Учесть исход переноса хода: отказ с той же причиной подряд считается, иное - сбрасывает. */
function noteRefusal(context: { threadId: string; turnNumber?: number }, result: unknown): void {
  const key = turnKey(context);
  const message = refusalOf(result);
  if (message === undefined) {
    refusalByTurn.delete(key);
    return;
  }
  const prev = refusalByTurn.get(key);
  const count = prev?.message === message ? prev.count + 1 : 1;
  refusalByTurn.delete(key);
  refusalByTurn.set(key, { message, count });
  if (refusalByTurn.size > MAX_TRACKED_TURNS) {
    const oldest = refusalByTurn.keys().next().value;
    if (oldest !== undefined) refusalByTurn.delete(oldest);
  }
}

const STOP_TEXT =
  'СТОП: перенос второй раз отказан по той же причине, повтор не поможет и тратит шаги хода. ' +
  'Не вызывай перенос снова: скажи сотруднику причину своими словами и что нужно изменить; ' +
  'если в книге уже что-то записано, отправь её с пометкой «не дописано».';

/** Второй отказ подряд с той же причиной: к причине добавляется команда остановиться. */
function markRepeatedRefusal(
  context: { threadId: string; turnNumber?: number },
  result: unknown,
): unknown {
  const message = refusalOf(result);
  if (message === undefined) return result;
  const run = refusalByTurn.get(turnKey(context));
  if (run === undefined || run.count < SAME_REFUSAL_LIMIT) return result;
  return { ...(result as object), message: `${message} ${STOP_TEXT}` };
}

/** Третий и далее вызов после остановки: перенос не выполняется, ответ тот же стоп. */
function repeatedRefusal(context: { threadId: string; turnNumber?: number }): unknown {
  const run = refusalByTurn.get(turnKey(context));
  if (run === undefined || run.count < SAME_REFUSAL_LIMIT) return undefined;
  return { status: 'refused', message: `${run.message} ${STOP_TEXT}`, warnings: [] };
}

/** Обернуть инструменты агента сайта: вне бюджета чтений, сжатый ответ, журнал переноса. */
export function withSiteBudgetTools(declaration: AgentDeclaration): AgentDeclaration {
  return {
    ...declaration,
    tools: declaration.tools.map((tool): AnyToolDefinition => {
      if (!EXEMPT_TOOLS.has(tool.name)) return tool;
      return {
        ...tool,
        budgetExempt: true,
        execute: async (input, deps, context) => {
          const blocked =
            tool.name === 'transferTemplateRows' ? repeatedRefusal(context) : undefined;
          if (blocked !== undefined) return blocked as never;
          const result = await tool.execute(input, deps, context);
          if (tool.name === 'transferTemplateRows') {
            const id = workbookIdOf(input);
            if (id !== undefined) noteTransfer(id, result);
            noteRefusal(context, result);
            return markRepeatedRefusal(context, result) as typeof result;
          }
          if (tool.name !== 'fillTemplateRows') return result;
          return compactFillResult(result) as typeof result;
        },
      };
    }),
  };
}

/** Дополнение промпта: дополнительные колонки не пишутся 50-строчными порциями. */
export const SITE_EXTRA_COLUMNS_PROMPT =
  '\nДополнительные колонки (упаковка, направления, вид набора и подобные, значение которых ' +
  'следует из описания позиции по правилу): не заполняй их порциями по 50 строк отдельными ' +
  'вызовами fillTemplateRows. Если значение лежит в столбце источника, включи его в mapping ' +
  'того же вызова transferTemplateRows. Иначе запиши колонку одним вызовом fillTemplateRows ' +
  'на все позиции сразу: table из columns (только нужные колонки) и values по порядку, без ' +
  'повторов. Не вызывай fillTemplateRows повторно только чтобы перепроверить уже записанное: ' +
  'итог переноса и счётчики даёт код.\n';
