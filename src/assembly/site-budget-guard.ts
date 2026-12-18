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
  /** Итоги отдельных вызовов (последние), по ним сверяется числа итогового текста. */
  calls?: TransferCall[];
  /** Причины пропуска (строк и ячеек), которые назвал код, - без счётчиков. */
  reasons?: string[];
}

/** Итог одного вызова переноса; `seq` растёт по процессу (ход видит только свои вызовы). */
export interface TransferCall {
  seq: number;
  rowsRead: number;
  transferred: number;
  notTransferred: number;
  /** Причины, по которым строки вызова не перенесены (коды кода переноса). */
  reasons?: string[];
  /**
   * Не перенесено по-настоящему: без строк, которые уже лежат в книге (`already_written`) и
   * дублей запроса (`duplicate_in_request`): их в книге нет «пропущенными», итог честен.
   */
  pending?: number;
  /** Диапазон строк источника вызова (если инструмент его вернул). */
  from?: number;
  to?: number;
  /** Перенос не дошёл до конца (есть `nextRow` или статус incomplete): знаменатель неполный. */
  open: boolean;
}

/** Сколько вызовов и причин помним по книге. */
const MAX_CALLS_KEPT = 200;
const MAX_REASONS_KEPT = 100;
let callSeq = 0;
/** Причины, после которых строки в книге есть или не нужны: к «не перенесено» не относятся. */
const BENIGN_REASONS: ReadonlySet<string> = new Set(['already_written', 'duplicate_in_request']);

function pendingOf(row: Record<string, unknown>, notTransferred: number): number {
  const list = row['notTransferredByReason'];
  if (!Array.isArray(list)) return notTransferred;
  let benign = 0;
  for (const entry of list) {
    const item = entry as { reason?: unknown; count?: unknown } | null;
    if (typeof item?.reason === 'string' && BENIGN_REASONS.has(item.reason)) {
      benign += numberOf(item.count);
    }
  }
  return Math.max(0, notTransferred - benign);
}

function rangeOf(row: Record<string, unknown>): { from?: number; to?: number } {
  const source = row['source'] as { firstRow?: unknown; lastRow?: unknown } | null | undefined;
  const from = source?.firstRow;
  const to = source?.lastRow;
  return typeof from === 'number' && typeof to === 'number' ? { from, to } : {};
}

/** Номер последнего учтённого вызова переноса (начало хода запоминает его). */
export function transferSeq(): number {
  return callSeq;
}

function reasonsOf(
  row: Record<string, unknown>,
  keys: readonly string[] = ['notTransferredByReason', 'skippedByReason'],
): string[] {
  const found: string[] = [];
  for (const key of keys) {
    const list = row[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const reason = (entry as { reason?: unknown } | null)?.reason;
      if (typeof reason === 'string' && reason.trim() !== '') found.push(reason);
    }
  }
  return found;
}

const tallyByBook = new Map<string, TransferTally>();
/** Сколько книг помним: старые вытесняются первыми. */
const MAX_TRACKED_BOOKS = 1_000;

/** Выдача книги сотруднику в этом процессе: предупреждения последнего sendTemplateFile. */
export interface SendNote {
  seq: number;
  warnings: string[];
}
const sendByBook = new Map<string, SendNote>();

/** Последняя состоявшаяся выдача книги (после `since` - выдача этого хода). */
export function lastSendOf(workbookId: string, since = 0): SendNote | undefined {
  const note = sendByBook.get(workbookId);
  return note !== undefined && note.seq > since ? note : undefined;
}

/** Учесть итог sendTemplateFile: только состоявшаяся выдача (`delivered`). */
export function noteSend(workbookId: string, result: unknown): void {
  if (typeof result !== 'object' || result === null) return;
  const row = result as Record<string, unknown>;
  if (row['delivered'] !== true) return;
  callSeq += 1;
  const warnings = Array.isArray(row['warnings'])
    ? row['warnings'].filter((item): item is string => typeof item === 'string')
    : [];
  sendByBook.delete(workbookId);
  sendByBook.set(workbookId, { seq: callSeq, warnings });
  if (sendByBook.size > MAX_TRACKED_BOOKS) {
    const oldest = sendByBook.keys().next().value;
    if (oldest !== undefined) sendByBook.delete(oldest);
  }
}

/** Результат одного подбора фото (extractCatalogPhotos или автопоиск sendTemplateFile). */
export interface PhotoCall {
  seq: number;
  found: string[];
  notFound: string[];
  /** Позиции, до которых за один проход не дошли (предел страниц и времени сайта). */
  remaining: string[];
}
const photosByThread = new Map<string, PhotoCall[]>();
/** Сколько подборов фото на тред помним. */
const MAX_PHOTO_CALLS_KEPT = 50;

const stringsOf = (value: unknown, pick: (item: unknown) => unknown): string[] =>
  Array.isArray(value)
    ? value.map(pick).filter((item): item is string => typeof item === 'string')
    : [];
const skuOfEntry = (item: unknown): unknown => (item as { sku?: unknown } | null)?.sku;

/** Учесть итог подбора фото: `extractCatalogPhotos` или поле `photos` у `sendTemplateFile`. */
export function notePhotos(
  threadId: string,
  tool: 'extractCatalogPhotos' | 'sendTemplateFile',
  result: unknown,
): void {
  if (typeof result !== 'object' || result === null) return;
  const row = result as Record<string, unknown>;
  let call: Omit<PhotoCall, 'seq'> | undefined;
  if (tool === 'extractCatalogPhotos') {
    if (row['status'] !== 'ok') return;
    call = {
      found: stringsOf(row['found'], skuOfEntry),
      notFound: stringsOf(row['notFound'], skuOfEntry),
      remaining: stringsOf(row['remaining'], (item) => item),
    };
  } else {
    const photos = row['photos'];
    if (typeof photos !== 'object' || photos === null) return;
    const info = photos as Record<string, unknown>;
    if (info['status'] !== 'sent' && info['status'] !== 'none_found') return;
    const count = numberOf(info['found']);
    call = {
      found: Array.from({ length: count }, (_, index) => `автопоиск-${callSeq + 1}-${index}`),
      notFound: stringsOf(info['notFound'], (item) => item),
      remaining: [],
    };
  }
  callSeq += 1;
  const list = [...(photosByThread.get(threadId) ?? []), { seq: callSeq, ...call }];
  photosByThread.delete(threadId);
  photosByThread.set(threadId, list.slice(-MAX_PHOTO_CALLS_KEPT));
  if (photosByThread.size > MAX_TRACKED_BOOKS) {
    const oldest = photosByThread.keys().next().value;
    if (oldest !== undefined) photosByThread.delete(oldest);
  }
}

/** Итог подбора фото за ход (после `since`): позиций с фото, без фото и не доставленных. */
export interface PhotoTally {
  found: number;
  withoutPhoto: number;
  notReached: number;
}

export function photoTallyOf(threadId: string, since = 0): PhotoTally | undefined {
  const calls = (photosByThread.get(threadId) ?? []).filter((call) => call.seq > since);
  const last = calls[calls.length - 1];
  if (last === undefined) return undefined;
  const found = new Set(calls.flatMap((call) => call.found));
  const missing = new Set(calls.flatMap((call) => call.notFound).filter((key) => !found.has(key)));
  const notReached = new Set(last.remaining.filter((key) => !found.has(key)));
  for (const key of notReached) missing.delete(key);
  return { found: found.size, withoutPhoto: missing.size, notReached: notReached.size };
}

/** Журнал переноса книги; `undefined`, если перенос из файла в ней не шёл. */
export function transferTallyOf(workbookId: string): TransferTally | undefined {
  return tallyByBook.get(workbookId);
}

/** Сбросить журнал (тесты). */
export function resetTransferTally(): void {
  tallyByBook.clear();
  sendByBook.clear();
  photosByThread.clear();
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
  callSeq += 1;
  tally.calls = [
    ...(tally.calls ?? []),
    {
      seq: callSeq,
      rowsRead: numberOf(row['rowsRead']),
      transferred: numberOf(row['rowsTransferred']),
      notTransferred: numberOf(row['rowsNotTransferred']),
      reasons: reasonsOf(row, ['notTransferredByReason']),
      pending: pendingOf(row, numberOf(row['rowsNotTransferred'])),
      ...rangeOf(row),
      open: row['nextRow'] !== undefined || row['status'] === 'incomplete',
    },
  ].slice(-MAX_CALLS_KEPT);
  tally.reasons = [...new Set([...(tally.reasons ?? []), ...reasonsOf(row)])].slice(
    -MAX_REASONS_KEPT,
  );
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
      const exempt = EXEMPT_TOOLS.has(tool.name);
      if (!exempt && tool.name !== 'extractCatalogPhotos') return tool;
      return {
        ...tool,
        ...(exempt ? { budgetExempt: true } : {}),
        execute: async (input, deps, context) => {
          const blocked =
            tool.name === 'transferTemplateRows' ? repeatedRefusal(context) : undefined;
          if (blocked !== undefined) return blocked as never;
          const result = await tool.execute(input, deps, context);
          if (tool.name === 'extractCatalogPhotos') {
            notePhotos(context.threadId, 'extractCatalogPhotos', result);
            return result;
          }
          if (tool.name === 'transferTemplateRows') {
            const id = workbookIdOf(input);
            if (id !== undefined) noteTransfer(id, result);
            noteRefusal(context, result);
            return markRepeatedRefusal(context, result) as typeof result;
          }
          if (tool.name === 'sendTemplateFile') {
            const id = workbookIdOf(input);
            if (id !== undefined) noteSend(id, result);
            notePhotos(context.threadId, 'sendTemplateFile', result);
          }
          if (tool.name !== 'fillTemplateRows') return result;
          return compactFillResult(result) as typeof result;
        },
      };
    }),
  };
}

/**
 * Дополнение промпта: значения, одинаковые для всех строк, передаются в `constantValues`
 * того же вызова transferTemplateRows, а не порциями fillTemplateRows.
 */
export const SITE_EXTRA_COLUMNS_PROMPT =
  '\nДополнительные колонки (поставщик, упаковка, направления, вид набора, тираж и подобные): ' +
  'не заполняй их порциями по 50 строк отдельными вызовами fillTemplateRows. Значение, которое ' +
  'одинаково для всех переносимых строк (поставщик, тираж, направления, упаковка и т.п.), ' +
  'передай в constantValues того же вызова transferTemplateRows: код запишет его во все строки ' +
  'сам, одним вызовом, без порций. Значения бери по прежним правилам (откуда берутся ' +
  'упаковка, направления, вид набора, тираж и прочее - как описано выше), не выдумывай их; ' +
  'колонка должна быть в шаблоне, значение из её списка (иначе код откажет, как ' +
  'fillTemplateRows). ' +
  'Непустые ячейки без overwrite код не трогает. Колонку «по цене» (стоимость при ' +
  'минимальном тираже и подобные) код заполняет сам: из колонки «Стоимость» той же строки либо ' +
  'расчётом от цены с учётом priceIncludesVat; подписи интервалов берёт из списка колонки, ' +
  'значения «по цене» ты не вписываешь и не выдумываешь. Если значение разное у позиций и не ' +
  'лежит в столбце источника, запиши колонку одним вызовом fillTemplateRows на все позиции ' +
  'сразу: table из columns (только нужные колонки) и values по порядку, без повторов. ' +
  'Не вызывай fillTemplateRows повторно только чтобы перепроверить уже записанное: итог ' +
  'переноса и счётчики даёт код.\n';
