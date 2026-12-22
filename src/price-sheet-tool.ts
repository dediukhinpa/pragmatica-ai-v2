import { z } from 'zod';
import {
  chatThreadOf,
  defineTool,
  DomainError,
  extensionOf,
  requirePort,
  stableHash,
  turnPredecessor,
} from '@business-ai/core';
import type { TableCell, ToolContext } from '@business-ai/core';
import type { PricesDeps } from './agents/prices/deps';
import { openPriceSource } from './agents/prices/price-sources';
import { parsePriceCell } from './agents/prices/table-rows';
import { XLSX_MIME } from './adapters/xlsx-core';
import { fillSheet, type FillOutcome, type FillSpec } from './price-sheet/fill';
import { headerLines, insertHeader, type PriceHeader } from './price-sheet/header';
import { PriceWorkbook } from './price-sheet/workbook';
import { lastTurnFileOf } from './turn-file-buffer';

/**
 * Пересчёт и шапка прайса прямо в xlsx сотрудника (жалоба 21.12). Раньше бот не умел «множитель
 * зависит от ставки НДС» и «запиши в мой столбец», терял фото и сообщал о шапке, которой нет.
 * Столбцы, числа и строки находит и пишет код; модель передаёт только слова сотрудника.
 */

/** Пересчёт столбца и шапка в присланном xlsx. */
export const PRICE_SHEET_TOOL = 'updatePriceSheet';
/** Новый прайс с шапкой из текста сотрудника. */
export const PRICE_TABLE_TOOL = 'createPriceTable';
/** Вместо пути: последний файл, который бот отправил в этот чат. */
const LAST_FILE = 'last';

const XLSX_EXTENSION = '.xlsx';
const MAX_FACTOR = 100;
const MAX_FACTORS = 10;
const MAX_RULES = 20;
const MAX_NAME_CHARS = 200;
const MAX_LINE_CHARS = 2000;
const MAX_HEADER_LINES = 60;
const MAX_FILLS = 5;
const MAX_COLUMNS = 30;
const MAX_ROWS = 300;
const MAX_VAT = 99;
const MAX_DECIMALS = 2;
const KEY_HASH_CHARS = 16;
const PRICE_TITLE = /цен|стоим|ррц|руб|₽/iu;

/** Абзац промпта: какой инструмент брать и чего не требовать от сотрудника. */
export const PRICE_SHEET_PROMPT = `

Расчёт столбца и шапка прайса в xlsx (сильнее правил выше о структуре файла, createFile и
xlsx-копии). Просьба «заполни столбец», «посчитай РРЦ», «в случае НДС 10% умножь на 1,92, при 22%
на 1,71», «добавь колонку», «добавь в шапку описание и условия» - это ${PRICE_SHEET_TOOL}. Он
правит сам файл сотрудника: фото, оформление и остальные ячейки остаются.
- Готовить файл сотруднику не нужно: разные ставки НДС, пустые столбцы и подписи внутри таблицы
  разбирает код. Не предлагай вставить или протянуть формулу и не отвечай, что так нельзя.
- Столбцы передавай словами сотрудника: заголовок («Цена с НДС 22%») или букву Excel («H»). Буквы
  сам не высчитывай: в прочитанном тексте файла пустые столбцы пропущены, и счёт сбивается.
- Все расчёты и шапку одной просьбы передай ОДНИМ вызовом. Правка только что отправленного файла
  («добавь в него шапку») - path="${LAST_FILE}".
- Одна цена при разных ставках НДС («приведи к НДС 22%») - vatTo. Без просьбы не приводи.
- status=need_column: покажи сотруднику столбцы из columns (буква и заголовок) и задай один вопрос.
- В ответе назови «рассчитано N из M строк», столбец и примеры из samples; строки из noRuleRows и
  textPriceRows перечисли. Число строк бери только из ответа инструмента.
Прайс из текста сообщения («оформи в таблицу», «с шапкой») - ${PRICE_TABLE_TOOL}: шапка с описанием
и условиями встаёт над таблицей в том же xlsx. Word вместо Excel не предлагай. Описание и условия
переноси словами сотрудника полностью, ничего не добавляй.
`;

const headerSchema = z.object({
  title: z.string().trim().max(MAX_LINE_CHARS).optional(),
  description: z.array(z.string().max(MAX_LINE_CHARS)).max(MAX_HEADER_LINES).default([]),
  terms: z.array(z.string().max(MAX_LINE_CHARS)).max(MAX_HEADER_LINES).default([]),
});

const fillSchema = z.object({
  sheet: z.string().min(1).optional(),
  source: z.string().trim().min(1).max(MAX_NAME_CHARS),
  target: z.string().trim().min(1).max(MAX_NAME_CHARS),
  factors: z.array(z.number().positive().max(MAX_FACTOR)).max(MAX_FACTORS).default([]),
  conditionColumn: z.string().trim().min(1).max(MAX_NAME_CHARS).optional(),
  rules: z
    .array(z.object({
      equals: z.string().trim().min(1).max(MAX_NAME_CHARS),
      factor: z.number().positive().max(MAX_FACTOR),
    }))
    .max(MAX_RULES)
    .default([]),
  vatTo: z.number().min(0).max(MAX_VAT).optional(),
  decimals: z.number().int().min(0).max(MAX_DECIMALS).default(MAX_DECIMALS),
});

const sheetInput = z.object({
  path: z.string().min(1),
  fills: z.array(fillSchema).max(MAX_FILLS).default([]),
  header: headerSchema.optional(),
  headerSheet: z.string().min(1).optional(),
});
type SheetInput = z.infer<typeof sheetInput>;

const rowNumbers = z.array(z.number().int());
const sheetOutput = z.object({
  status: z.enum(['sent', 'need_column', 'nothing_to_do', 'not_xlsx', 'no_last_file']),
  delivered: z.boolean(),
  fileName: z.string().optional(),
  fills: z.array(z.object({
    sheet: z.string(),
    status: z.string(),
    source: z.string(),
    target: z.string(),
    targetIsNew: z.boolean(),
    priceRows: z.number().int(),
    written: z.number().int(),
    noRuleRows: rowNumbers,
    textPriceRows: rowNumbers,
    replaced: z.number().int(),
    samples: z.array(z.object({
      row: z.number().int(), price: z.number(), factor: z.number(), result: z.number(),
    })),
    problem: z.string(),
  })),
  columns: z.array(z.object({
    sheet: z.string(), letter: z.string(), title: z.string(), prices: z.number().int(),
  })),
  headerRows: z.number().int(),
  message: z.string(),
});
type SheetOutput = z.infer<typeof sheetOutput>;

const tableInput = z.object({
  fileName: z.string().trim().min(1).max(MAX_NAME_CHARS),
  header: headerSchema,
  columns: z.array(z.string().max(MAX_NAME_CHARS)).min(1).max(MAX_COLUMNS),
  rows: z.array(z.array(z.union([z.string(), z.number()])).max(MAX_COLUMNS)).min(1).max(MAX_ROWS),
});
type TableInput = z.infer<typeof tableInput>;

const tableOutput = z.object({
  status: z.enum(['sent', 'empty_header']),
  delivered: z.boolean(),
  fileName: z.string().optional(),
  headerRows: z.number().int(),
  rows: z.number().int(),
  message: z.string(),
});
type TableOutput = z.infer<typeof tableOutput>;

const keyOf = (name: string, input: unknown): string =>
  `${name}:${stableHash(input).slice(0, KEY_HASH_CHARS)}`;

/** Отправить файл в чат сотрудника; сбой канала - повторяемая ошибка, а не «отправлено». */
async function send(
  deps: PricesDeps,
  context: ToolContext,
  name: string,
  content: Uint8Array<ArrayBuffer>,
  key: string,
): Promise<void> {
  const thread = deps.state === undefined ? null : await chatThreadOf(deps.state, context);
  try {
    await deps.chat.sendFile(
      thread ?? context.threadId,
      { name, mimeType: XLSX_MIME, content },
      `${key}:${turnPredecessor(context.threadId, context.turnNumber)}:file`,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'неизвестная причина';
    throw new DomainError('external_failure', `Файл не доставлен: ${reason}.`, {
      retryable: true,
    });
  }
}

/** Исходный файл: присланный сотрудником или последний отправленный ботом. */
async function readSource(
  deps: PricesDeps,
  path: string,
  context: ToolContext,
): Promise<{ name: string; bytes: () => Promise<Uint8Array> } | null> {
  if (path !== LAST_FILE) {
    const source = await openPriceSource(deps, path, context);
    return { name: source.name, bytes: () => source.read() };
  }
  const thread = deps.state === undefined ? null : await chatThreadOf(deps.state, context);
  const last = lastTurnFileOf(thread ?? context.threadId);
  return last === undefined ? null : { name: last.name, bytes: async () => last.content };
}

/**
 * Посчитать одну просьбу на листах книги. Лист не назван - берутся все, где нашлись столбцы; при
 * букве столбца только первый: на другом листе под той же буквой другие данные.
 */
function runFill(book: PriceWorkbook, fill: SheetInput['fills'][number]): FillOutcome[] {
  const spec: FillSpec = fill;
  if (fill.sheet !== undefined) return [fillSheet(book, fill.sheet, spec)];
  const byLetter = [fill.source, fill.target].some((name) => /^[A-Za-z]{1,3}$/.test(name));
  const outcomes: FillOutcome[] = [];
  for (const sheet of book.sheets) {
    const outcome = fillSheet(book, sheet, spec);
    outcomes.push(outcome);
    if (byLetter && outcome.status === 'filled') break;
  }
  const filled = outcomes.filter(({ status }) => status === 'filled');
  return filled.length > 0 ? filled : outcomes;
}

function checkFills(input: SheetInput): void {
  for (const { conditionColumn, rules, vatTo, factors } of input.fills) {
    const conditional = rules.length > 0 || vatTo !== undefined;
    if (conditional !== (conditionColumn !== undefined)) {
      throw new DomainError(
        'invalid_input',
        'conditionColumn передаётся вместе с rules или vatTo: это столбец, от которого зависит ' +
          'множитель (например «НДС»).',
      );
    }
    if (!conditional && factors.length === 0) {
      throw new DomainError('invalid_input', 'Нужен множитель: factors, rules или vatTo.');
    }
  }
}

const EMPTY: Omit<SheetOutput, 'status' | 'message'> = {
  delivered: false, fills: [], columns: [], headerRows: 0,
};

function fillReport(outcome: FillOutcome): string {
  const { sheet, source, target, written, priceRows, targetIsNew } = outcome;
  return (
    `лист «${sheet}»: столбец ${target}${targetIsNew ? ' (новый)' : ''} рассчитан от столбца ` +
    `${source}, строк ${written} из ${priceRows}`
  );
}

/** Пересчёт столбцов и шапка в xlsx сотрудника. */
export const updatePriceSheet = defineTool<SheetInput, SheetOutput, PricesDeps>({
  name: PRICE_SHEET_TOOL,
  readsFile: true,
  sideEffect: true,
  description:
    'Посчитать столбец цены и/или вставить шапку с описанием и условиями прямо в xlsx сотрудника ' +
    'и отправить файл. Фото, оформление, формулы и остальные ячейки остаются. path - файл ' +
    `(listIntakeFiles или fileRef) либо "${LAST_FILE}" - последний отправленный тобой файл. fills: ` +
    'source - столбец цены, target - куда писать (имеющийся столбец, тот же самый или название ' +
    'нового), оба заголовком или буквой Excel, как сказал сотрудник; factors - множители подряд ' +
    '(«вычти 10%, добавь 22%, умножь на 1,7» = [0.9, 1.22, 1.7]); conditionColumn и rules - ' +
    'множитель по значению другого столбца («если НДС 10% - 1,92, если 22% - 1,71» = ' +
    'conditionColumn "НДС", rules [{equals:"10%",factor:1.92},{equals:"22%",factor:1.71}]); ' +
    'conditionColumn и vatTo - привести цены с разным НДС к одной ставке (22). header: title, ' +
    'description, terms - строки над таблицей. Считает код, сам числа не считай. Второй вызов с ' +
    'тем же файлом в этом ходе заменяет первый: передавай всё сразу. status=need_column - файл НЕ ' +
    'отправлен, столбцы с настоящими буквами в columns.',
  inputSchema: sheetInput as unknown as z.ZodType<SheetInput>,
  outputSchema: sheetOutput,
  idempotencyKey: (input) => keyOf(PRICE_SHEET_TOOL, input),
  // Ключ «на ход»: повтор хода не шлёт файл дважды, та же просьба в новой реплике - новая отправка
  idempotencyPredecessor: async (_input, _deps, threadId, turnNumber) =>
    turnPredecessor(threadId, turnNumber),
  async execute(input, deps, context) {
    checkFills(input);
    const header: PriceHeader | undefined = input.header;
    const withHeader = header !== undefined && headerLines(header).length > 0;
    if (input.fills.length === 0 && !withHeader) {
      return { ...EMPTY, status: 'nothing_to_do', message: 'Не передано ни расчёта, ни шапки.' };
    }
    const source = await readSource(deps, input.path, context);
    if (source === null) {
      return {
        ...EMPTY,
        status: 'no_last_file',
        message: 'Последнего отправленного файла нет: возьми path из listIntakeFiles.',
      };
    }
    if (extensionOf(source.name) !== XLSX_EXTENSION) {
      return {
        ...EMPTY,
        status: 'not_xlsx',
        message: 'Файл не xlsx, на месте его не поправить. Попросите сохранить его как xlsx.',
      };
    }
    const book = new PriceWorkbook(await source.bytes());
    const fills: FillOutcome[] = [];
    for (const fill of input.fills) {
      const outcomes = runFill(book, fill);
      fills.push(...outcomes);
      if (outcomes.some(({ status }) => status === 'filled')) continue;
      return {
        ...EMPTY,
        status: 'need_column',
        fills,
        columns: outcomes.flatMap(({ sheet, columns }) =>
          columns.map((column) => ({ sheet, ...column }))),
        message:
          `Файл не отправлен. ${outcomes.map((item) => `Лист «${item.sheet}»: ${item.problem}`)
            .join('; ')}. Столбцы файла с буквами Excel - в columns.`,
      };
    }
    const target = input.headerSheet ?? fills[0]?.sheet ?? book.sheets[0] ?? '';
    const inserted = withHeader ? insertHeader(book, target, header) : undefined;
    const content = book.save();
    await send(deps, context, source.name, content, keyOf(PRICE_SHEET_TOOL, input));
    const report = [
      ...fills.map(fillReport),
      ...(inserted === undefined
        ? []
        : [
            `шапка вставлена над таблицей листа «${target}», таблица сдвинута на ${inserted.rows} ` +
              `строк (номера строк в fills - до сдвига)` +
              `${inserted.freezeRemoved ? ', закрепление верхних строк снято' : ''}`,
          ]),
    ];
    return {
      status: 'sent',
      delivered: true,
      fileName: source.name,
      fills,
      columns: [],
      headerRows: inserted?.rows ?? 0,
      message: `Файл уйдёт сотруднику: ${report.join('; ')}. Фото и оформление сохранены.`,
    };
  },
});

/** Цена из текста («128 ₽») становится числом: по ней потом можно считать. */
function tableCell(title: string, value: string | number | undefined): TableCell {
  if (typeof value !== 'string') return value ?? '';
  if (!PRICE_TITLE.test(title)) return value;
  const parsed = parsePriceCell(value);
  const plain = parsed.kind === 'ok' && parsed.qualifier === undefined &&
    parsed.minQuantity === undefined;
  return plain ? parsed.value : value;
}

/** Новый прайс xlsx из текста сотрудника: шапка над таблицей. */
export const createPriceTable = defineTool<TableInput, TableOutput, PricesDeps>({
  name: PRICE_TABLE_TOOL,
  sideEffect: true,
  description:
    'Собрать новый xlsx-прайс из текста сотрудника и отправить его: над таблицей строки шапки ' +
    '(header: title - название, description - описание продукции, terms - условия работы: ' +
    'доставка, оплата, минимальный заказ), ниже columns и rows. Используй вместо createFile, ' +
    'когда нужны описание, условия или «шапка». Все позиции из сообщения - в rows, цены числами. ' +
    'Присланный файл правь через ' + `${PRICE_SHEET_TOOL}.`,
  inputSchema: tableInput as unknown as z.ZodType<TableInput>,
  outputSchema: tableOutput,
  idempotencyKey: (input) => keyOf(PRICE_TABLE_TOOL, input),
  idempotencyPredecessor: async (_input, _deps, threadId, turnNumber) =>
    turnPredecessor(threadId, turnNumber),
  async execute(input, deps, context) {
    if (headerLines(input.header).length === 0) {
      return {
        status: 'empty_header', delivered: false, headerRows: 0, rows: 0,
        message: 'Файл не отправлен: шапка пустая. Передай описание и условия из сообщения.',
      };
    }
    const exporter = requirePort(deps.tableExporter, 'выгрузка таблиц');
    const rows = input.rows.map((row) =>
      input.columns.map((title, index) => tableCell(title, row[index])));
    const file = await exporter.export(
      [{ name: 'Прайс', columns: input.columns, rows }],
      'xlsx',
      input.fileName.replace(/\.xlsx$/iu, ''),
    );
    const book = new PriceWorkbook(file.bytes);
    const inserted = insertHeader(book, book.sheets[0] ?? '', input.header);
    await send(deps, context, file.fileName, book.save(), keyOf(PRICE_TABLE_TOOL, input));
    return {
      status: 'sent',
      delivered: true,
      fileName: file.fileName,
      headerRows: inserted.rows,
      rows: rows.length,
      message:
        `Файл «${file.fileName}» уйдёт сотруднику: шапка ${inserted.rows - 1} строк над таблицей, ` +
        `позиций ${rows.length}.`,
    };
  },
});
