import { basename } from 'node:path';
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
import {
  fillSheet, findColumns, gridOf, normalize, priceColumnLetters, titlesOf,
  type FillOutcome, type FillSpec,
} from './price-sheet/fill';
import { parseStep, parseVatTarget, type PriceStep } from './price-sheet/steps';
import { headerLines, insertHeader, type PriceHeader } from './price-sheet/header';
import {
  MAX_NAMES, pickRows, planRows, viewOf, type AddRequest, type DeleteRequest, type RowPick,
  type RowPlan,
} from './price-sheet/select-rows';
import { PriceWorkbook } from './price-sheet/workbook';
import {
  addPrint, applyReply, bareMatch, carriesCondition, closeQuestion, deletePrint, dropRowQuestion,
  needsHint, openQuestion,
  questionOf, rearmQuestion, saveQuestion, type OpenQuestion,
} from './price-sheet-question';
import { withEmployeeReason } from './employee-reason';
import {
  botAsked, confirmQuestion, employeeSaid, noteBotReply, noteEmployeeSaid, repeatedAction, restNote,
  roundKey, saidChoice, saidDelete, saidNumber, namesAmount, sameWord, saidSection, saysWholeColumn,
  excludesRows, keepsNamed, partQuestion, unclearFill, unsaidAmount, unsaidColumns,
  WHOLE_ROUBLES, wordsOf,
  type DoneActions, type SheetFacts,
} from './price-sheet-guards';
import { previousActions } from './price-turn-recap';
import { turnAttachments } from './turn-captions';
import { currentTurnFiles, lastTurnFileOf, type TurnFileStore } from './turn-file-buffer';
import type { XlsConverter } from './xls-convert-client';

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
export const LAST_FILE = 'last';

/** Вместо столбца: все столбцы с ценами. */
const ALL_PRICES = '*';

const XLSX_EXTENSION = '.xlsx';
const XLS_EXTENSION = '.xls';
const MAX_STEPS = 10;
const MAX_ROUND_STEP = 100_000;
/** Без просьбы об округлении - до копейки. */
const KOPECK = 0.01;
const MAX_RULES = 20;
const MAX_NAME_CHARS = 200;
const MAX_LINE_CHARS = 2000;
const MAX_HEADER_LINES = 60;
const MAX_FILLS = 5;
const MAX_COLUMNS = 30;
const MAX_ROWS = 300;
const KEY_HASH_CHARS = 16;
const MAX_ROW_EDITS = 10;
const MAX_ITEMS = 100;
const MAX_ROW_NUMBERS = 500;
const MAX_ADDED_ROWS = 30;
const PRICE_TITLE = /цен|стоим|ррц|руб|₽/iu;
const PLAIN_PRICE = /^[\d\s.,]+(?:₽|руб(?:\.|лей)?|р\.?)?\s*$/iu;

/** Абзац промпта: какой инструмент брать и чего не требовать от сотрудника. */
export const PRICE_SHEET_PROMPT = `

Расчёт столбца и шапка прайса в xlsx (сильнее правил выше о структуре файла, createFile и
xlsx-копии, в том числе для xls). Просьба «заполни столбец», «посчитай РРЦ», «в случае НДС 10%
умножь на 1,92, при 22% на 1,71», «пересчитай цену», «умножь», «подними на N%», «добавь колонку»,
«добавь в шапку описание и условия» по xlsx или xls, присланному в чат, - это
${PRICE_SHEET_TOOL}, а не editPricesInSourceFile (он для прайса, который уже загружен в базу
поставщика, и для pptx, pdf, docx). Он правит сам файл сотрудника и возвращает его под тем же
именем: фото, оформление, формулы и остальные ячейки остаются. Копию без фото не присылай.
- Старый .xls - тоже ${PRICE_SHEET_TOOL}: код сам переведёт его в .xlsx с фото и оформлением. Не
  проси сотрудника пересохранить файл; скажи одной фразой, что файл теперь в формате xlsx.
- «Пересчитай столбец Цена» - source и target одинаковые. Все столбцы цен сразу - source и
  target "${ALL_PRICES}".
- Готовить файл сотруднику не нужно: разные ставки НДС, пустые столбцы и подписи внутри таблицы
  разбирает код. Не предлагай вставить или протянуть формулу, скопировать столбец вручную и не
  отвечай, что так нельзя.
- Столбцы передавай словами сотрудника: заголовок («Цена с НДС 22%») или букву Excel («H»). Буквы
  сам не высчитывай: в прочитанном тексте файла пустые столбцы пропущены, и счёт сбивается.
- Все расчёты и шапку одной просьбы передай ОДНИМ вызовом. Правка только что отправленного файла
  («добавь в него шапку») - path="${LAST_FILE}".
- Действия над ценой передавай в steps словами сотрудника и по порядку: процент процентом, рубли
  рублями. Множитель из процента сам не считай: это делает код.
- Просят привести к одной ставке цены с РАЗНЫМ НДС, записанным в столбце файла, - действие
  «к НДС N% по столбцу ИМЯ». Без просьбы не приводи.
- Строки: «удали/убери позиции», «оставь только», «добавь строку/позицию» по xlsx или xls - это
  ${PRICE_SHEET_TOOL}, а не createFile, runDataScript или совет удалить вручную: фото и оформление
  остаются. Условие передавай словами сотрудника (deleteRows: items, text, weight или rows;
  «оставь только» - keep=true; addRows: values и место), строки сам не высчитывай.
  Какие строки удалить, решает сотрудник: «любые», «несколько», «лишние» без названий, веса,
  слова или номеров - сначала спроси какие, сам не выбирай и не вызывай инструмент.
- status=need_choice: задай сотруднику вопрос из поля question и закончи ход, а его ответ передай
  вызовом с match из choices, файл заново не читай.
- После удаления и добавления назови число и названия из rows, сколько позиций осталось (left),
  пустые столбцы (emptyColumns) и notes.
- Просьба без вложения после отправленного тобой файла относится к нему: path="${LAST_FILE}",
  прислать файл не проси. Ответ no_last_file - возьми самый свежий xlsx/xls из listIntakeFiles.
- «Как изменить без потери фото?» - скажи, что сделаешь это сам, и спроси, что убрать или добавить.
- status=need_column: покажи сотруднику столбцы из columns (буква и заголовок) и задай один вопрос.
- В ответе назови «рассчитано N из M строк», столбец и примеры из samples; строки из noRuleRows и
  textPriceRows перечисли, их число - в noRuleCount и textPriceCount. Если в message названы
  нетронутые листы, заменённые значения или формулы, скажи об этом. Числа бери только из ответа.
Прайс из текста сообщения («оформи в таблицу», «с шапкой») - ${PRICE_TABLE_TOOL}: шапка с описанием
и условиями встаёт над таблицей в том же xlsx. Word вместо Excel не предлагай. Описание и условия
переноси словами сотрудника полностью, ничего не добавляй.
`;

const headerSchema = z.object({
  title: z.string().trim().max(MAX_LINE_CHARS).optional(),
  description: z.array(z.string().max(MAX_LINE_CHARS)).max(MAX_HEADER_LINES).default([]),
  terms: z.array(z.string().max(MAX_LINE_CHARS)).max(MAX_HEADER_LINES).default([]),
});

/** Формы записи действия: одни и те же в схеме, отказе и разборе (`price-sheet/steps.ts`). */
const STEP_FORMS =
  '«+N%», «-N%», «*N», «/N», «+N руб», «-N руб», «+N% НДС», «без НДС N%», «=N» (только с only)';
/** Отдельного поля у ставки нет: числовое поле модель заполняла на «подними на N%» (27.12). */
const VAT_FORM = '«к НДС N% по столбцу ИМЯ»';
const RATES = `разные ставки НДС в столбце к одной - ${VAT_FORM}`;
const columnName = z.string().trim().min(1).max(MAX_NAME_CHARS);
// Число вместо строки тоже доходит до разбора: он отвечает, какой формы ждёт
const stepList = z.array(z.coerce.string().max(MAX_NAME_CHARS)).max(MAX_STEPS);

/** Какие номера годятся в rows: чтение файла считает строки иначе, чем Excel. */
const ROW_NUMBERS =
  'rows - номера строк Excel, названные сотрудником; номера из readPriceFile не годятся';

/** Отбор строк расчёта: те же условия, что у удаления. */
const onlySchema = z.object({
  items: z.array(z.string().trim().min(1).max(MAX_LINE_CHARS)).min(1).max(MAX_ITEMS).optional()
    .describe('Названия или артикулы, каждое - одна строка'),
  text: z.string().trim().min(1).max(MAX_NAME_CHARS).optional()
    .describe('Слово в названии или разделе'),
  weight: z.string().trim().min(1).max(MAX_NAME_CHARS).optional().describe('Вес из просьбы'),
  rows: z.array(z.number().int().positive()).min(1).max(MAX_ROW_NUMBERS).optional()
    .describe(ROW_NUMBERS),
  match: z.string().trim().max(MAX_NAME_CHARS).optional()
    .describe('Выбор варианта, названный сотрудником в реплике'),
}).strict();

const fillSchema = z.object({
  sheet: z.string().min(1).optional(),
  source: columnName.describe('Столбец исходной цены: заголовок или буква, как сказал сотрудник'),
  target: columnName.describe('Куда писать: тот же столбец, другой имеющийся или название нового'),
  steps: stepList.default([]).describe(
    `Что сделать с ценой, по порядку. Формы: ${STEP_FORMS}. N - число из просьбы сотрудника. ` +
      `Если у строк файла разные ставки НДС и просят одну: ${VAT_FORM}`,
  ),
  byColumn: z.object({
    column: columnName.describe('Столбец, от значения которого зависит действие'),
    rules: z.array(z.object({
      equals: z.string().trim().min(1).max(MAX_NAME_CHARS).describe('Значение в этом столбце'),
      steps: stepList.min(1)
        .describe('Действия для таких строк, формы те же; оставить как есть - «*1»'),
    })).min(1).max(MAX_RULES),
  }).optional().describe('Только если для разных строк действия разные («если НДС такой - ...»)'),
  only: onlySchema.optional().describe(
    'Цена не всем строкам: одно из items, text, weight, rows словами сотрудника, смысл как в ' +
      'deleteRows; остальные строки не меняются',
  ),
  round: z.object({
    to: z.number().min(KOPECK).max(MAX_ROUND_STEP).describe('Кратно чему: до целых - 1'),
    mode: z.enum(['up', 'down', 'nearest']).default('nearest')
      .describe('up - в большую сторону, down - в меньшую'),
  }).optional().describe('Только если сотрудник просит округлить; иначе код считает до копейки'),
  // Лишнее поле не отбрасывается молча: файл ушёл бы без части просьбы
}).strict(`Лишнее поле в fills. Действия над ценой передавай в steps: ${STEP_FORMS}; ${RATES}.`);

const deleteSchema = z.object({
  sheet: z.string().min(1).optional(),
  items: z.array(z.string().trim().min(1).max(MAX_LINE_CHARS)).min(1).max(MAX_ITEMS).optional(),
  text: z.string().trim().min(1).max(MAX_NAME_CHARS).optional(),
  weight: z.string().trim().min(1).max(MAX_NAME_CHARS).optional(),
  rows: z.array(z.number().int().positive()).min(1).max(MAX_ROW_NUMBERS).optional()
    .describe(ROW_NUMBERS),
  match: z.string().trim().max(MAX_NAME_CHARS).optional()
    .describe('Ответ сотрудника на need_choice: match выбранного варианта из choices'),
  expected: z.number().int().positive().optional()
    .describe('Число строк, если его назвал сотрудник'),
  keep: z.boolean().optional().describe('true - «оставь только эти»'),
});

const place = z.union([z.string().trim().min(1).max(MAX_LINE_CHARS), z.number().int().positive()]);
const addSchema = z.object({
  sheet: z.string().min(1).optional(),
  after: place.optional(),
  before: place.optional(),
  section: z.string().trim().min(1).max(MAX_LINE_CHARS).optional(),
  values: z.array(z.object({
    column: z.string().trim().min(1).max(MAX_NAME_CHARS),
    value: z.union([z.string().max(MAX_LINE_CHARS), z.number()]),
  })).min(1).max(MAX_COLUMNS),
});

const sheetInput = z.object({
  path: z.string().min(1),
  deleteRows: z.array(deleteSchema).max(MAX_ROW_EDITS).default([]),
  addRows: z.array(addSchema).max(MAX_ADDED_ROWS).default([]),
  fills: z.array(fillSchema).max(MAX_FILLS).default([]),
  header: headerSchema.optional(),
  headerSheet: z.string().min(1).optional(),
});
type SheetInput = z.infer<typeof sheetInput>;

const rowNumbers = z.array(z.number().int());
const sheetOutput = z.object({
  status: z.enum([
    'sent', 'need_column', 'need_choice', 'no_rows', 'refused', 'nothing_to_do', 'not_xlsx',
    'not_converted', 'no_last_file',
  ]),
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
    noRuleCount: z.number().int(),
    textPriceRows: rowNumbers,
    textPriceCount: z.number().int(),
    totalRows: rowNumbers,
    replaced: z.number().int(),
    replacedFormulas: z.number().int(),
    samples: z.array(z.object({
      row: z.number().int(), price: z.number(), how: z.string(), result: z.number(),
    })),
    problem: z.string(),
    /** Округление «шаг:вид»: по нему узнаётся повтор в следующей реплике. */
    round: z.string().optional(),
  })),
  columns: z.array(z.object({
    sheet: z.string(), letter: z.string(), title: z.string(), prices: z.number().int(),
  })),
  headerRows: z.number().int(),
  rows: z.object({
    removed: z.array(z.object({ row: z.number().int(), name: z.string() })),
    removedCount: z.number().int(),
    added: z.array(z.object({ row: z.number().int(), name: z.string() })),
    addedCount: z.number().int(),
    left: z.number().int(),
    picturesRemoved: z.number().int(),
    emptyColumns: z.array(z.string()),
    notes: z.array(z.string()),
  }).optional(),
  choices: z.array(z.object({
    sheet: z.string(), label: z.string(), match: z.string(), count: z.number().int(),
    names: z.array(z.string()),
  })),
  /** Готовый вопрос сотруднику для `need_choice`. */
  question: z.string().optional(),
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

type SheetEdits = Pick<SheetInput, 'deleteRows' | 'addRows' | 'fills' | 'header' | 'headerSheet'>;

/** Источник книги: имя файла и способ его прочитать. */
interface BookSource {
  name: string;
  bytes: () => Promise<Uint8Array>;
}

/** Что по этому файлу уже сделано в текущем ходе. */
interface TurnSheet {
  source: BookSource;
  edits: SheetEdits;
}

/**
 * Правки хода. За ход одно имя файла уходит один раз, поэтому второй вызов («теперь шапку»)
 * собирает файл заново со всеми правками, иначе расчёт первого вызова терялся бы молча.
 */
interface TurnSheets {
  byPath: Map<string, TurnSheet>;
  last?: { path: string | undefined; name: string; content: Uint8Array };
  /** Вопросы о строках этого хода по имени файла: ответа сотрудника до нового хода нет. */
  asked: Map<string, { choices: SheetOutput['choices']; question: string }>;
  /** Файлы, по которым в этом ходе названы отсутствующие названия. */
  absent: Set<string>;
  /** Сами эти названия: сотрудник их говорил, лишними словами они не считаются. */
  missed: string[];
  /** Вопрос прошлого хода с ответом сотрудника: повтор вызова в том же ходе берёт его же. */
  answered?: OpenQuestion;
  /** Подсказка «ответ уже есть» даётся за ход один раз. */
  hinted?: boolean;
  /** Модели уже подсказано, как исполнить исключение строк. */
  paired?: boolean;
  /** Файл, уже собранный в этом ходе: он уйдёт, что бы ни ответил следующий вызов. */
  done?: { name: string; summary: string };
}

const turnSheets = new WeakMap<TurnFileStore, TurnSheets>();

/** Файлов тредов, для которых помним удалённые номера строк. */
const MAX_REMEMBERED_FILES = 500;
/** Номера, по которым удаляли в файле треда: ключ - тред и имя файла. */
const removedNumbers = new Map<string, ReadonlySet<number>>();

function sheetsOfTurn(): TurnSheets | undefined {
  const store = currentTurnFiles();
  if (store === undefined || store.closed) return undefined;
  const known = turnSheets.get(store) ?? {
    byPath: new Map<string, TurnSheet>(), asked: new Map(), absent: new Set<string>(), missed: [],
  };
  turnSheets.set(store, known);
  return known;
}

/** Правки хода вместе с новыми: расчёт того же столбца заменяет прежний, остальное остаётся. */
function mergeEdits(before: SheetEdits | undefined, next: SheetEdits): SheetEdits {
  if (before === undefined) return next;
  const place = ({ sheet, target, only }: SheetInput['fills'][number]): string =>
    `${sheet ?? ''}!${target.toLowerCase()}!${only === undefined ? '' : stableHash(only)}`;
  // Расчёт и округление того же столбца, переданные порознь, складываются: иначе часть терялась бы
  const fills = next.fills.map((fill) => {
    const known = before.fills.find((item) => place(item) === place(fill));
    const onlyRound = fill.steps.length === 0 && fill.byColumn === undefined;
    if (known === undefined) return fill;
    return onlyRound
      ? { ...known, round: fill.round } : { ...fill, round: fill.round ?? known.round };
  });
  const replaced = new Set(fills.map(place));
  // Одинаковое удаление или добавление того же хода считается одним: повтор не удваивает
  const unique = <T>(items: readonly T[]): T[] =>
    [...new Map(items.map((item) => [stableHash(item), item])).values()];
  return {
    deleteRows: unique([...before.deleteRows, ...next.deleteRows]),
    addRows: unique([...before.addRows, ...next.addRows]),
    fills: [...before.fills.filter((fill) => !replaced.has(place(fill))), ...fills],
    header: next.header ?? before.header,
    headerSheet: next.headerSheet ?? before.headerSheet,
  };
}

/**
 * Ключ правок хода. «Последний файл», отправленный в этом же ходе, - это тот же исходник: правки
 * собираются с ним заново, и повторный вызов с path="last" не удаляет строки второй раз.
 */
const turnKey = (path: string): string =>
  path === LAST_FILE ? (sheetsOfTurn()?.last?.path ?? LAST_FILE) : path;

/** Запомнить отправленное: следующий вызов этого хода продолжит с этого места. */
function rememberTurn(
  path: string,
  source: BookSource,
  name: string,
  edits: SheetEdits,
  content: Uint8Array,
): void {
  const turn = sheetsOfTurn();
  if (turn === undefined) return;
  turn.last = { path, name, content };
  turn.byPath.set(path, { source, edits });
}

/** Файл, отправленный в этом ходе и ещё лежащий в буфере: для проверки повтора прайса. */
export function turnSheetFile(): { name: string; content: Uint8Array } | undefined {
  return sheetsOfTurn()?.last;
}

/** Исходный файл: присланный сотрудником или последний отправленный ботом. */
async function readSource(
  deps: PricesDeps,
  path: string,
  context: ToolContext,
): Promise<BookSource | null> {
  if (path !== LAST_FILE) {
    const source = await openPriceSource(deps, path, context);
    // У файла с диска имя - путь в папке: сотруднику уходит только имя файла
    return { name: basename(source.name), bytes: () => source.read() };
  }
  const fresh = sheetsOfTurn()?.last;
  if (fresh !== undefined) return { name: fresh.name, bytes: async () => fresh.content };
  const thread = deps.state === undefined ? null : await chatThreadOf(deps.state, context);
  const last = lastTurnFileOf(thread ?? context.threadId);
  return last === undefined ? null : { name: last.name, bytes: async () => last.content };
}

/**
 * Посчитать одну просьбу на листах книги. Лист не назван - берутся все, где нашлись столбцы; при
 * букве столбца только первый: на другом листе под той же буквой другие данные.
 */
function runFill(
  book: PriceWorkbook,
  fill: SheetInput['fills'][number],
  picked?: ReadonlyArray<{ sheet: string; row: number }>,
  skip: ReadonlyArray<{ sheet: string; row: number }> = [],
): { done: FillOutcome[]; skipped: string[] } {
  const spec = specOf(fill);
  if (picked !== undefined) {
    return {
      done: [...new Set(picked.map(({ sheet }) => sheet))].map((sheet) => fillSheet(book, sheet, {
        ...spec,
        rows: new Set(picked.filter((item) => item.sheet === sheet).map(({ row }) => row)),
      })),
      skipped: [],
    };
  }
  const on = (sheet: string): FillSpec => ({
    ...spec,
    skip: new Set(skip.filter((item) => item.sheet === sheet).map(({ row }) => row)),
  });
  if (fill.sheet !== undefined) {
    return { done: [fillSheet(book, fill.sheet, on(fill.sheet))], skipped: [] };
  }
  const outcomes: FillOutcome[] = [];
  for (const sheet of book.sheets) {
    const outcome = fillSheet(book, sheet, on(sheet));
    outcomes.push(outcome);
    if (outcome.byLetter && outcome.status === 'filled') break;
  }
  const filled = outcomes.filter(({ status }) => status === 'filled');
  if (filled.length === 0) return { done: outcomes, skipped: [] };
  const reasons = outcomes
    .filter(({ status }) => status !== 'filled')
    .map(({ sheet, problem }) => `«${sheet}» (${problem})`);
  const unseen = book.sheets.slice(outcomes.length)
    .map((sheet) => `«${sheet}» (столбец назван буквой, посчитан только первый лист)`);
  return { done: filled, skipped: [...reasons, ...unseen] };
}

/** Столбцы с числами, которые расчёт «все столбцы цен» не тронул. */
function restColumns(fills: readonly FillOutcome[]): string[] {
  const done = new Set(fills.map(({ sheet, target }) => `${sheet}!${target}`));
  const rest = new Set<string>();
  for (const { sheet, columns } of fills) {
    for (const { letter, title, prices } of columns) {
      if (prices > 0 && !done.has(`${sheet}!${letter}`)) rest.add(`${letter} «${title}»`);
    }
  }
  return [...rest].slice(0, MAX_COLUMNS);
}

/** «Все столбцы цен»: отдельный расчёт на месте для каждого столбца с ценой в подписи. */
function expandAll(book: PriceWorkbook, fills: SheetInput['fills']): SheetInput['fills'] {
  return fills.flatMap((fill) => {
    if (fill.source !== ALL_PRICES) return [fill];
    const sheets = fill.sheet === undefined ? book.sheets : [fill.sheet];
    return sheets.flatMap((sheet) =>
      priceColumnLetters(book, sheet).map((letter) => ({
        ...fill, sheet, source: letter, target: letter,
      })));
  });
}

/** Отказ по полям вызова: модели - что передать, сотруднику (если модель застряла) - вопрос. */
const invalidArgs = (message: string, reason: string): DomainError =>
  withEmployeeReason(new DomainError('invalid_input', message), reason);

const HOW_TO_COUNT =
  'не получилось разобрать, что сделать с ценой. Напишите столбец и действие, например: ' +
  '«столбец Цена, поднять на 10%, потом умножить на 1,22»';
const WHICH_ROWS =
  'не получилось разобрать, какие строки удалить. Назовите позиции, вес или слово из названия';
const WHERE_TO_ADD =
  'не получилось разобрать, куда поставить новую строку. Назовите раздел или соседнюю позицию';

/** Действия из слов сотрудника; непонятная запись - отказ с перечнем форм, а не догадка. */
function stepsFrom(texts: readonly string[]): PriceStep[] {
  return texts.map((text) => {
    const step = parseStep(text);
    if (step !== null) return step;
    throw invalidArgs(
      `Действие «${text}» в steps непонятно. Формы: ${STEP_FORMS}, где N - число из просьбы; ` +
        `${RATES}. ` +
        'Одно действие - один элемент; знак и единица (% или руб) обязательны. Если из просьбы ' +
        'они не ясны, спроси сотрудника.',
      HOW_TO_COUNT,
    );
  });
}

/** Просьба модели как задание расчёту: оба вида условия сводятся к одному столбцу. */
function specOf({ byColumn, round, only: _only, ...fill }: SheetInput['fills'][number]): FillSpec {
  const targets = fill.steps.map(parseVatTarget);
  const at = targets.findIndex((item) => item !== null);
  const vat = targets[at];
  const steps = stepsFrom(fill.steps.filter((_, index) => index !== at));
  // Ставка применяется первой: рубли, прибавленные до неё, дали бы другую цену
  if (vat && (byColumn !== undefined || steps.slice(0, at).some(({ add }) => add !== 0))) {
    throw invalidArgs(
      `Действие ${VAT_FORM} передавай первым в steps и без byColumn.`, HOW_TO_COUNT,
    );
  }
  return {
    source: fill.source,
    target: fill.target,
    steps,
    conditionColumn: vat?.column ?? byColumn?.column,
    rules: (byColumn?.rules ?? []).map(({ equals, steps }) => ({
      equals, steps: stepsFrom(steps),
    })),
    vatTo: vat?.to,
    round: { step: round?.to ?? KOPECK, mode: round?.mode ?? 'nearest' },
  };
}

function checkFills(input: SheetInput): void {
  for (const fill of input.fills) {
    if ((fill.source === ALL_PRICES) !== (fill.target === ALL_PRICES)) {
      throw invalidArgs(
        `Все столбцы цен: и source, и target должны быть "${ALL_PRICES}".`, HOW_TO_COUNT,
      );
    }
    const { steps, rules, vatTo } = specOf(fill);
    const assigns = [...steps, ...rules.flatMap((rule) => rule.steps)]
      .some(({ factor }) => factor === 0);
    if (assigns && (fill.only === undefined || steps.length !== 1 || rules.length > 0 ||
      vatTo !== undefined)) {
      throw invalidArgs(
        'Действие «=N» передаётся единственным в steps и только вместе с only.', HOW_TO_COUNT,
      );
    }
    const { items, text, weight, rows } = fill.only ?? {};
    if (fill.only !== undefined &&
      [items, text, weight, rows].filter((value) => value !== undefined).length !== 1) {
      throw invalidArgs('В only ровно одно из: items, text, weight, rows.', HOW_TO_COUNT);
    }
    if (steps.length + rules.length === 0 && vatTo === undefined && fill.round === undefined) {
      throw invalidArgs(
        `Не передано, что сделать с ценой: steps пуст. Формы: ${STEP_FORMS}; ${RATES}; N - число ` +
          'из просьбы. «Подними на N%» - это steps ["+N%"].',
        HOW_TO_COUNT,
      );
    }
  }
}

const EMPTY: Omit<SheetOutput, 'status' | 'message'> = {
  delivered: false, fills: [], columns: [], headerRows: 0, choices: [],
};

function checkRows({ deleteRows, addRows }: SheetInput): void {
  for (const item of deleteRows) {
    const given = [item.items, item.text, item.weight, item.rows]
      .filter((value) => value !== undefined);
    if (given.length !== 1) {
      throw invalidArgs(
        'В каждом элементе deleteRows ровно одно из: items, text, weight, rows. Возьми то, что ' +
          `назвал сотрудник, остальное убери. ${ROW_NUMBERS}.`,
        WHICH_ROWS,
      );
    }
  }
  if (addRows.some(({ after, before }) => after !== undefined && before !== undefined)) {
    throw invalidArgs('В addRows передаётся after или before, не оба.', WHERE_TO_ADD);
  }
}

/** Один файл под разными путями: имя без расширения («last» приходит уже в xlsx). */
const fileKey = (name: string): string => name.replace(/\.xlsx?$/iu, '').toLowerCase();

/**
 * Повтор после need_choice в том же ходе: сотрудник ещё не отвечал, а match или название модель
 * подобрала бы сама и удалила без спроса.
 */
function stillAsking(input: SheetInput, name: string): SheetOutput | undefined {
  if (input.deleteRows.length === 0 && input.addRows.length === 0) return undefined;
  const pending = sheetsOfTurn()?.asked.get(fileKey(name));
  if (pending === undefined) return undefined;
  return {
    ...EMPTY,
    status: 'need_choice',
    ...pending,
    message:
      'Файл не отправлен, строки не менялись: спроси сотрудника, его ответа ещё не было. Задай ' +
      'ему вопрос из поля question и закончи ход; match передашь после ответа.',
  };
}

async function chatOf(deps: PricesDeps, context: ToolContext): Promise<string> {
  const thread = deps.state === undefined ? null : await chatThreadOf(deps.state, context);
  return thread ?? context.threadId;
}

const chainKey = (thread: string, name: string): string => `${thread}\u0000${fileKey(name)}`;

/**
 * Номера, по которым уже удаляли в этой цепочке правок файла. Пока цепочка идёт, они не
 * забываются: после шапки или добавления под ними тоже другие строки.
 */
function rememberRemoved(
  key: string,
  deletes: SheetEdits['deleteRows'],
  continued: boolean,
): void {
  const rows = new Set([
    ...(continued ? (removedNumbers.get(key) ?? []) : []),
    ...deletes.flatMap((item) => item.rows ?? []),
  ]);
  removedNumbers.delete(key);
  removedNumbers.set(key, rows);
  const [oldest] = removedNumbers.keys();
  if (removedNumbers.size > MAX_REMEMBERED_FILES && oldest !== undefined) {
    removedNumbers.delete(oldest);
  }
}

/** Отказ и вопрос после собранного файла не должны звучать как «ничего не менялось». */
function withEarlierFile(output: SheetOutput): SheetOutput {
  const done = sheetsOfTurn()?.done;
  if (output.status === 'sent' || done === undefined) return output;
  const reason = output.message.replace(/^Файл не отправлен(?:, строки не менялись)?[:.]?\s*/u, '');
  return {
    ...output,
    message:
      `Новая просьба не выполнена: ${reason} Файл «${done.name}» с прежними правками этого ` +
      `хода (${done.summary}) уйдёт сотруднику: так ему и скажи.`,
  };
}

/** Ответ без файла: вопрос или причина, почему строки не тронуты. */
function rowsRefusal(
  plan: Exclude<RowPlan, { status: 'ok' }>,
  asks: { adds: boolean; keep: boolean },
): SheetOutput {
  const base = { ...EMPTY, status: plan.status };
  if (plan.status === 'need_choice') {
    return {
      ...base,
      choices: plan.choices,
      question: questionOf(plan.choices, asks),
      message:
        `Файл не отправлен, строки не менялись: ${plan.problem}. Задай сотруднику вопрос из поля ` +
        'question и закончи ход; после ответа сотрудника повтори вызов с match из choices.',
    };
  }
  if (plan.status === 'need_column') {
    return {
      ...base,
      columns: plan.columns.map((column) => ({ ...column, prices: 0 })),
      message: `Файл не отправлен: ${plan.problem}. Столбцы файла - в columns.`,
    };
  }
  return { ...base, message: `Файл не отправлен, строки не менялись: ${plan.problem}.` };
}

const UNASKED_REMOVAL =
  'Файл не отправлен, строки не менялись: сотрудник отказался от удаления или просит другое, ' +
  'прежний вопрос снят. Остальное этой просьбы (addRows, fills, header) повтори вызовом без ' +
  'deleteRows.';
const NOT_ANSWERED =
  'Файл не отправлен, строки не менялись: сотрудник ещё не ответил на вопрос: ответь ему и ' +
  'повтори вопрос.';
const ABSENT_PENDING =
  'Файл не отправлен, строки не менялись: названных строк в файле не нашлось, другие не ' +
  'подбирай. Спроси сотрудника и закончи ход.';
/**
 * Один match по чужому файлу: вопрос и ответ остаются для своего файла, поэтому отказ называет
 * его, а не требует поля, которых модель не помнит (ревью 231-1).
 */
const otherFile = (name: string): string =>
  `Файл не отправлен, строки не менялись: вопрос был о другом файле («${name}»). Повтори вызов ` +
  'с его path.';
const ANSWERED_HINT =
  'Файл не отправлен, строки не менялись: сотрудник уже ответил на этот вопрос. Передай match ' +
  '(для добавления - section) по его последней реплике; если по ней выбрать нельзя, задай ' +
  'сотруднику вопрос.';

/**
 * Вопрос прошлого хода для этого файла. Отвеченный вопрос запоминается на ход: вызовы по другим
 * файлам и второй вызов после отправки его не теряют.
 */
async function questionFor(
  deps: PricesDeps, context: ToolContext, name: string,
): Promise<OpenQuestion | null> {
  const turn = sheetsOfTurn();
  // Ответ этого хода по тому же файлу главнее вопроса, заданного уже после него
  const answered = turn?.answered;
  const open = answered?.record.file === fileKey(name)
    ? answered : (await openQuestion(deps, context)) ?? answered ?? null;
  if (open === null) return null;
  if (turn !== undefined && turn.answered === undefined && open.record.reply !== undefined) {
    turn.answered = open;
  }
  return open.record.file === fileKey(name) ? open : null;
}

/**
 * Отправлен другой файл: неразобранный вопрос о прежнем снимается. Однозначный ответ остаётся -
 * его ещё выполнят; запрет после отказа тоже, иначе открылось бы старое удаление.
 */
async function dropOtherQuestion(
  deps: PricesDeps, context: ToolContext, name: string,
): Promise<void> {
  const open = await openQuestion(deps, context);
  if (open === null || open.record.file === fileKey(name)) return;
  const kind = open.record.reply?.kind;
  if (kind === 'unclear' || kind === 'wait') {
    await dropRowQuestion(open.state, open.thread).catch(() => undefined);
  }
}

/** Запомнить вопрос о строках: в этом ходе - для повтора, между репликами - в состоянии треда. */
async function rememberQuestion(
  deps: PricesDeps,
  context: ToolContext,
  asked: {
    book: PriceWorkbook; name: string; edits: SheetEdits; known: ReadonlySet<number>;
    choices: SheetOutput['choices']; keep: boolean; adds: boolean;
    /** Остальное из прошлого вопроса по тому же условию. */
    stored?: unknown;
  },
): Promise<string> {
  const { book, name, edits, known, choices, keep, adds, stored } = asked;
  const deleteRows = edits.deleteRows.flatMap((item) => {
    const plan = planRows(book, [item], [], known);
    if (plan.status !== 'need_choice') return [];
    // Названия, которых в файле нет, в спрошенное условие не входят
    const items = item.items?.filter((one) => !plan.absent.includes(one));
    return [{ ...item, items }];
  });
  const addRows = edits.addRows.filter(
    (item) => planRows(book, [], [item], known).status === 'need_choice');
  const same = deleteRows.length > 0 ? edits.deleteRows : edits.addRows;
  // Добавление, о месте которого спрашивают, уже входит в само условие
  const others = deleteRows.length > 0
    ? edits.addRows : edits.addRows.filter((item) => !addRows.includes(item));
  const rest = restOf(carried({ ...edits, addRows: others }, stored));
  const question = questionOf(choices, { adds, keep }, restNote(rest));
  sheetsOfTurn()?.asked.set(fileKey(name), { choices, question });
  await saveQuestion(deps, context, {
    file: fileKey(name),
    turn: context.turnNumber,
    choices,
    deleteRows,
    addRows,
    sole: same.length === 1,
    rest,
  });
  return question;
}

/**
 * Файл изменился после вопроса: ответ к нему не применяется, по тому же условию спрашивается
 * заново.
 */
async function askAgain(
  deps: PricesDeps,
  context: ToolContext,
  asked: {
    book: PriceWorkbook; name: string; known: ReadonlySet<number>;
    condition: SheetEdits['deleteRows'][number]; choices: SheetOutput['choices'];
    stored: unknown;
  },
): Promise<SheetOutput> {
  const { condition, choices, ...rest } = asked;
  if (choices.length === 0) {
    return {
      ...EMPTY,
      status: 'no_rows',
      message:
        'Файл не отправлен, строки не менялись: файл изменился, по прежнему условию строк в нём ' +
        'нет. Спроси сотрудника, что удалить.',
    };
  }
  // Невозможное expected: условие остаётся спрошенным, даже если теперь оно однозначно
  const edits = {
    deleteRows: [{ ...condition, expected: -1 }], addRows: [], fills: [],
  };
  const question = await rememberQuestion(deps, context, {
    ...rest, edits, choices, adds: false, keep: condition.keep === true,
  });
  return {
    ...EMPTY,
    status: 'need_choice',
    choices,
    question,
    message:
      'Файл не отправлен, строки не менялись: файл изменился после вопроса. Задай сотруднику ' +
      'вопрос из поля question и закончи ход.',
  };
}

/** Удалить и добавить строки по плану; номера в ответе: удалённые - прежние, новые - новые. */
function applyRows(
  book: PriceWorkbook,
  plan: Extract<RowPlan, { status: 'ok' }>,
): NonNullable<SheetOutput['rows']> {
  const added: Array<{ row: number; name: string }> = [];
  const notes = [...plan.notes];
  let picturesRemoved = 0;
  for (const { sheet, edits } of plan.sheets) {
    const names = plan.added.filter((item) => item.sheet === sheet);
    const result = book.editRows(sheet, edits);
    result.inserted.forEach((row, index) => added.push({ row, name: names[index]?.name ?? '' }));
    picturesRemoved += result.picturesRemoved;
    if (result.picturesShrunk > 0) {
      notes.push(`фото разделов уменьшены под оставшуюся высоту: ${result.picturesShrunk}`);
    }
    // Диапазон - убранное правило оформления или проверки, одна ячейка - замороженная формула
    const places = (ranges: boolean): string => result.frozen
      .filter(({ address }) => /[: ]/.test(address) === ranges)
      .slice(0, MAX_COLUMNS)
      .map((item) => `«${item.sheet}»!${item.address}`)
      .join(', ');
    const [cells, areas] = [places(false), places(true)];
    if (cells !== '') {
      notes.push(
        `ссылались на удалённые строки и заменены прежним значением или убраны: ${cells}`,
      );
    }
    if (areas !== '') {
      notes.push(`убраны правила оформления или проверки в диапазонах ${areas}`);
    }
  }
  if (added.length > 0) notes.push('фото к новым позициям не вставлено');
  return {
    removed: plan.removed.slice(0, MAX_NAMES).map(({ row, name }) => ({ row, name })),
    removedCount: plan.removed.length,
    added,
    addedCount: added.length,
    left: plan.left,
    picturesRemoved,
    emptyColumns: plan.emptyColumns.map(({ title }) => title),
    notes,
  };
}

function rowsReport(rows: NonNullable<SheetOutput['rows']>): string {
  return (
    `удалено позиций ${rows.removedCount}, добавлено ${rows.addedCount}, осталось ${rows.left}` +
    (rows.emptyColumns.length > 0
      ? `, в новых строках пустые столбцы: ${rows.emptyColumns.join(', ')}`
      : '') +
    (rows.notes.length > 0 ? `; ${rows.notes.join('; ')}` : '')
  );
}

const MAX_CHANGED_NAMES = 5;

/** Расчёт по отобранным строкам: сколько, какие и пример «было -> стало». */
const ROUND_WORDS: Readonly<Record<string, string>> = { up: ' вверх', down: ' вниз' };

/** Что сделано с ценой словами: «+10%», «округлено до 50 вверх». */
function actionOf({ samples, round }: FillLine): string {
  const steps = [...new Set(samples.map(({ how }) => how).filter((how) => how !== ''))];
  const [to, mode = ''] = round?.split(':') ?? [];
  const parts = [
    ...steps,
    ...(to === undefined
      ? [] : [`округлено до ${to.replace('.', ',')}${ROUND_WORDS[mode] ?? ''}`]),
  ];
  return parts.length === 0 ? '' : ` (${parts.join('; ')})`;
}

function changedReport(outcome: FillLine): string {
  const { sheet, target, written, samples, names = [] } = outcome;
  const [sample] = samples;
  const shown = names.slice(0, MAX_CHANGED_NAMES).join('; ');
  return (
    `лист «${sheet}»: в столбце ${target} изменено строк ${written}: ${shown}` +
    (written > MAX_CHANGED_NAMES ? '; …' : '') +
    (sample === undefined
      ? '' : `, например ${sample.price === 0 ? 'пусто' : sample.price} -> ${sample.result}`) +
    `, остальные не менялись${actionOf(outcome)}`
  );
}

type FillLine = FillOutcome & { round?: string; names?: string[] | undefined };

function fillReport(outcome: FillLine): string {
  if (outcome.names !== undefined) return changedReport(outcome);
  return `${plainReport(outcome)}${actionOf(outcome)}`;
}

function plainReport(outcome: FillLine): string {
  const { sheet, source, target, written, priceRows, targetIsNew, replacedFormulas } = outcome;
  return (
    `лист «${sheet}»: столбец ${target}${targetIsNew ? ' (новый)' : ''} рассчитан от столбца ` +
    `${source}, строк ${written} из ${priceRows}` +
    (outcome.replaced > 0 && source !== target
      ? `, прежние значения столбца ${target} заменены в ${outcome.replaced} строках`
      : '') +
    (replacedFormulas > 0 ? `, в ${replacedFormulas} строках вместо формулы теперь число` : '') +
    (outcome.totalRows.length > 0
      ? `, строки итогов не пересчитаны: ${outcome.totalRows.join(', ')}`
      : '')
  );
}

/**
 * Строки расчёта по only, по книге после удаления и добавления. Неоднозначно или пусто - файла
 * нет, а вопрос о цене не хранится: сотрудник повторяет просьбу, назвав позиции точнее.
 */
function pickPriceRows(
  book: PriceWorkbook,
  fill: SheetInput['fills'][number],
  only: NonNullable<SheetInput['fills'][number]['only']>,
  moved: boolean,
  known: ReadonlySet<number>,
): { status: 'ok'; rows: Extract<RowPick, { status: 'ok' }>['rows'] }
  | { status: 'no'; output: SheetOutput } {
  // Номера строк сотрудник видел до удаления и добавления: после них это другие строки
  const pick: RowPick = moved && only.rows !== undefined
    ? { status: 'no_rows', problem: 'номера строк после удаления и добавления сдвигаются' }
    : pickRows(book, { ...only, sheet: fill.sheet }, known);
  if (pick.status === 'ok') return pick;
  const choices = pick.status === 'need_choice' ? pick.choices : [];
  const question = [
    choices.length > 0
      ? questionOf(choices, { adds: false, keep: false, price: true })
      : `Не понял, каким позициям изменить цену: ${pick.problem}.`,
    'Напишите просьбу целиком, назвав позиции точнее.',
  ].join('\n');
  return {
    status: 'no',
    output: {
      ...EMPTY,
      status: pick.status,
      choices,
      question,
      message:
        `Файл не отправлен: ${pick.problem}. Задай сотруднику вопрос из поля question и закончи ` +
        'ход; после ответа передай просьбу заново с уточнённым only.',
    },
  };
}

/** Столбцы, в которые пишет расчёт: по листам, подпись и буква одного столбца совпадают. */
function targetColumns(book: PriceWorkbook, fill: SheetInput['fills'][number]): string[] {
  return (fill.sheet === undefined ? book.sheets : [fill.sheet]).map((sheet) => {
    const [col] = findColumns(gridOf(book, sheet), fill.target).cols;
    return `${sheet}!${col ?? normalize(fill.target)}`;
  });
}

const sameColumn = (
  book: PriceWorkbook, one: SheetInput['fills'][number], other: SheetInput['fills'][number],
): boolean => {
  const columns = new Set(targetColumns(book, one));
  return targetColumns(book, other).some((column) => columns.has(column));
};

/** Отборы расчётов, делящих столбец с расчётом по всему столбцу. */
function mixedParts(book: PriceWorkbook, fills: SheetInput['fills']): DeleteRequest[] {
  const whole = fills.filter((fill) => fill.only === undefined);
  return fills.flatMap((fill) => (fill.only !== undefined &&
    whole.some((other) => sameColumn(book, fill, other)) ? [fill.only] : []));
}

const PAIR_FOR_EXCEPT =
  'Файл не отправлен: сотрудник исключает часть строк, а в вызове этого нет. Не спрашивай: ' +
  'повтори вызов, в fills два расчёта одного столбца - первый с нужным шагом без only, второй ' +
  'с only (исключаемое словами сотрудника) и steps ["*1"].';

const WITHOUT_ONLY =
  'Файл не отправлен: строк с таким отбором нет, а сотрудник уже подтвердил, что менять нужно ' +
  'весь столбец. Не спрашивай: сразу повтори вызов с тем же расчётом без only.';

const ONE_FILL =
  'Файл не отправлен: в одном вызове расчёт всего столбца и расчёт части строк того же ' +
  'столбца, а реплика не говорит о всём столбце прямо. Передай один расчёт; если нужны оба, ' +
  'спроси сотрудника: весь столбец или часть строк?';

type Picks = Map<SheetInput['fills'][number], Extract<RowPick, { status: 'ok' }>['rows']>;

/** Что в отборах расчётов дало бы неверную цену: строка считалась бы дважды или по-разному. */
function clashOf(book: PriceWorkbook, picks: Picks, fills: SheetInput['fills']): string {
  const parts = [...picks];
  for (const [at, [fill, rows]] of parts.entries()) {
    const taken = new Set(rows.map(({ sheet, row }) => `${sheet}!${row}`));
    const twice = parts.slice(at + 1).some(([other, more]) => sameColumn(book, fill, other) &&
      more.some(({ sheet, row }) => taken.has(`${sheet}!${row}`)));
    if (twice) return 'отборы only пересекаются: одни и те же строки посчитались бы дважды';
    const rounded = fills.some((other) => other.only === undefined &&
      sameColumn(book, fill, other) &&
      stableHash(other.round ?? 0) !== stableHash(fill.round ?? 0));
    if (rounded) return 'округление у всего столбца и у части строк разное: передай одинаковое';
  }
  return '';
}

/** Книга для правки: xlsx как есть, старый xls переводит сервис документов. */
type OpenedBook =
  | { book: PriceWorkbook; name: string; note: string }
  | { refusal: Pick<SheetOutput, 'status' | 'message'> };

async function openBook(
  source: BookSource,
  converter: XlsConverter | undefined,
  signal: AbortSignal | undefined,
): Promise<OpenedBook> {
  const extension = extensionOf(source.name);
  if (extension === XLSX_EXTENSION) {
    return { book: new PriceWorkbook(await source.bytes()), name: source.name, note: '' };
  }
  if (extension !== XLS_EXTENSION || converter === undefined) {
    return {
      refusal: { status: 'not_xlsx', message: 'Файл не xlsx и не xls: на месте не правится.' },
    };
  }
  try {
    const converted = await converter.convert({
      fileName: source.name, bytes: await source.bytes(), signal,
    });
    return {
      book: new PriceWorkbook(converted.bytes),
      name: `${source.name.slice(0, -XLS_EXTENSION.length)}${XLSX_EXTENSION}`,
      note:
        ' Файл был в старом формате xls, отправлен в xlsx: скажи об этом одной фразой.' +
        (converted.macrosDropped ? ' Макросы в xlsx не перенеслись: предупреди сотрудника.' : ''),
    };
  } catch (error) {
    // Временный сбой сервиса повторит ход; отказ по самому файлу - честный ответ сотруднику
    if (!(error instanceof DomainError) || error.code !== 'invalid_input') throw error;
    return {
      refusal: {
        status: 'not_converted',
        message:
          `Файл не отправлен: перевести xls в xlsx без потерь не вышло (${error.message}). ` +
          'Скажи это сотруднику прямо и предложи таблицу без фото; только после его согласия ' +
          'вызови createPriceFileCopy с withoutPictures=true.',
      },
    };
  }
}

/** Пересчёт столбцов и шапка в xlsx сотрудника; `converter` переводит старые .xls. */
export const createUpdatePriceSheet = (
  converter?: XlsConverter,
) => defineTool<SheetInput, SheetOutput, PricesDeps>({
  name: PRICE_SHEET_TOOL,
  readsFile: true,
  sideEffect: true,
  description:
    'Удалить или добавить строки, посчитать столбец цены и/или вставить шапку с описанием и ' +
    'условиями прямо в xlsx или xls сотрудника и отправить этот же файл (xls уходит в xlsx). ' +
    'Фото, оформление, формулы и остальные ячейки остаются. path - файл (listIntakeFiles или ' +
    'fileRef) либо ' +
    `"${LAST_FILE}" - последний отправленный тобой файл. deleteRows: в элементе одно из ` +
    'items (названия или артикулы, каждое - одна строка), text (слово в названии или разделе), ' +
    `weight («1 кг»), rows; ${ROW_NUMBERS}; keep=true - «оставь только»; match - ответ на ` +
    'need_choice; expected - число строк, названное сотрудником. addRows: values [{column, ' +
    'value}] и место after/before (название или номер строки) либо section. fills: ' +
    'source - столбец цены, target - куда писать (имеющийся столбец, тот же самый или название ' +
    'нового; "*" в source и target - все столбцы цен), оба заголовком или буквой Excel, как ' +
    'сказал сотрудник; steps - действия над ценой по порядку словами сотрудника ' +
    `(${STEP_FORMS}); byColumn - разные действия для разных строк по значению столбца («если ` +
    'НДС такой - умножь на это, если другой - на то»); round - округление, если ' +
    'просят. header: title, ' +
    'description, terms - строки над таблицей. Считает код, сам числа не считай. Просьбу ' +
    'передавай одним вызовом: второй по тому же path в этом ходе дополняет первый, а расчёт ' +
    'того же столбца заменяет. status=need_column - файл НЕ отправлен, столбцы ' +
    'с настоящими буквами в columns.',
  inputSchema: sheetInput as unknown as z.ZodType<SheetInput>,
  outputSchema: sheetOutput,
  idempotencyKey: (input) => keyOf(PRICE_SHEET_TOOL, input),
  // Ключ «на ход»: повтор хода не шлёт файл дважды, та же просьба в новой реплике - новая отправка
  idempotencyPredecessor: async (_input, _deps, threadId, turnNumber) =>
    turnPredecessor(threadId, turnNumber),
  async execute(input, deps, context) {
    return withEarlierFile(await updateSheet(input, deps, context, converter));
  },
});

const restSchema = sheetInput.pick(
  { addRows: true, fills: true, header: true, headerSheet: true }).partial();
type Rest = z.infer<typeof restSchema>;

/** Части вызова, кроме удаления: их надо исполнить после ответа на вопрос об удалении. */
function restOf({ addRows, fills, header, headerSheet }: SheetEdits): Rest | undefined {
  if (addRows.length === 0 && fills.length === 0 && header === undefined) return undefined;
  return { addRows, fills, header, headerSheet };
}

/** Сохранённое главнее повтора модели: так ничего не теряется и не удваивается. */
function withRest(call: SheetInput, stored: unknown): SheetInput {
  const parsed = restSchema.safeParse(stored);
  if (stored === undefined || !parsed.success) return call;
  const { addRows = [], fills = [], header, headerSheet } = parsed.data;
  return {
    ...call,
    addRows: addRows.length > 0 ? addRows : call.addRows,
    fills: fills.length > 0 ? fills : call.fills,
    header: header ?? call.header,
    headerSheet: headerSheet ?? call.headerSheet,
  };
}

/** Повторный вопрос: новое из вызова, а чего в нём нет - из прежнего вопроса. */
function carried<T extends SheetEdits>(call: T, stored: unknown): T {
  const parsed = restSchema.safeParse(stored);
  if (stored === undefined || !parsed.success) return call;
  const { addRows = [], fills = [], header, headerSheet } = parsed.data;
  return {
    ...call,
    addRows: call.addRows.length > 0 ? call.addRows : addRows,
    fills: call.fills.length > 0 ? call.fills : fills,
    header: call.header ?? header,
    headerSheet: call.headerSheet ?? headerSheet,
  };
}

/** Вызов повторяет то, о чём спрашивали. */
function sameQuestion(record: OpenQuestion['record'] | undefined, call: SheetInput): boolean {
  if (record === undefined) return false;
  const prints = new Set([
    ...record.prints,
    ...(record.asks ?? []).map((ask) => ('values' in ask ? addPrint(ask) : deletePrint(ask))),
  ]);
  const asks = record.deleting
    ? call.deleteRows.map(deletePrint) : call.addRows.map(addPrint);
  return asks.length > 0 && asks.every((print) => prints.has(print));
}

/**
 * Без ответа на вопрос кода выбор берётся только из слов реплики: модель подставляла match,
 * число и раздел из прошлой переписки, и строки удалялись без спроса.
 */
function fromThisReply(call: SheetInput, said: string): SheetInput {
  const { text } = turnAttachments(said);
  return {
    ...call,
    deleteRows: call.deleteRows.map((request) => {
      if (bareMatch(request)) return request;
      const { match, expected } = request;
      return {
        ...request,
        match: match !== undefined && saidChoice(match, text) ? match : undefined,
        expected: expected !== undefined && saidNumber(expected, text) ? expected : undefined,
      };
    }),
    fills: call.fills.map((fill) => {
      const match = fill.only?.match;
      return match === undefined || saidChoice(match, text)
        ? fill : { ...fill, only: { ...fill.only, match: undefined } };
    }),
    addRows: call.addRows.map((add) => (add.section === undefined ||
      saidSection(add.section, text) ? add : { ...add, section: undefined })),
  };
}

/** Отказ от удаления: остальное из той же просьбы предлагается выполнить. */
const blockedMessage = (stored: unknown): string =>
  stored === undefined
    ? UNASKED_REMOVAL
    : `${UNASKED_REMOVAL} В той же просьбе были расчёт, шапка или добавление: предложи ` +
      'сотруднику выполнить это без удаления.';

/**
 * Слова подписей столбцов, объясняющие реплику: нижняя строка шапки каждого (выше бывают
 * реквизиты). Слово, которое есть и в названиях позиций или разделов («МАРМЕЛАД»), объясняет
 * реплику только в обороте «столбец <подпись>»: иначе «на мармелад» меняло бы весь прайс.
 */
function columnTitles(book: PriceWorkbook, said: string): string[] {
  const views = book.sheets.map((sheet) => viewOf(book, sheet));
  const names = wordsOf(views.flatMap((view) => [
    ...view.positions.flatMap((item) => [item.name, ...item.sections]),
    ...view.sectionRows.map((row) => row.text),
  ]));
  const heard = normalize(said);
  return views.flatMap(({ grid }) => Array.from({ length: grid.lastColumn }, (_, index) => {
    const words = wordsOf([titlesOf(grid, index + 1).at(-1)?.text]);
    const column = new RegExp(`(?:столб|колон)\\p{L}* ${words.join(' ')}(?!\\p{L})`, 'u');
    return words.length > 0 && column.test(heard)
      ? words : words.filter((word) => !names.some((name) => sameWord(word, name)));
  }).flat());
}

/** Слова названий и число позиций: по ним видно, назвал ли сотрудник часть столбца. */
function sheetFacts(book: PriceWorkbook, said: string): SheetFacts {
  const views = book.sheets.map((sheet) => viewOf(book, sheet));
  const perSheet = views.map((view) => view.positions.length);
  return {
    titles: columnTitles(book, said),
    names: new Set(wordsOf(views.flatMap((view) => [
      ...view.positions.flatMap((item) => [item.name, ...item.sections]),
      ...view.sectionRows.map((row) => row.text),
    ]))),
    counts: [...perSheet, perSheet.reduce((sum, count) => sum + count, 0)],
    settled: currentTurnFiles()?.settled === true,
  };
}

const MAX_QUOTED_CHARS = 200;
/** Слова сотрудника для отказа модели. */
const quoted = (said: string): string =>
  turnAttachments(said).text.trim().slice(0, MAX_QUOTED_CHARS);

/** Просьба вернуться к исходному файлу. */
const FROM_SOURCE = /исходн|первонач|оригинал|заново|сначала/iu;
const MOVED_NOTE =
  ' Правки внесены в последний отправленный файл, прежние изменения в нём сохранены.';

/** Назван путь исходника того же файла, что уже отправлен, а вложения и такой просьбы нет. */
async function sentInstead(
  deps: PricesDeps, context: ToolContext, path: string, name: string, said: string | undefined,
): Promise<boolean> {
  if (said === undefined || path === LAST_FILE || sheetsOfTurn()?.last !== undefined) {
    return false;
  }
  const { files, text } = turnAttachments(said);
  if (files.length > 0 || FROM_SOURCE.test(text)) return false;
  const last = lastTurnFileOf(await chatOf(deps, context));
  return last !== undefined && last.outdated !== true && fileKey(last.name) === fileKey(name);
}

/** Охраны строк: значения новых позиций и удаление того, чего сотрудник не называл. */
async function guardRows(
  deps: PricesDeps,
  context: ToolContext,
  checked: {
    book: PriceWorkbook; name: string; known: ReadonlySet<number>; call: SheetInput;
    own: 'delete' | 'add' | undefined; said: string; earlier: SheetEdits | undefined;
    open: OpenQuestion['record'] | undefined; reask: boolean;
  },
): Promise<SheetOutput | undefined> {
  const { book, name, known, call, own, said, earlier, open, reask } = checked;
  if (own !== 'add' && call.addRows.length > 0) {
    noteEmployeeSaid(context.threadId, said);
    const columns = unsaidColumns(call.addRows, employeeSaid(context.threadId));
    if (columns.length > 0) {
      return {
        ...EMPTY,
        status: 'refused',
        message:
          `Файл не отправлен, строки не менялись: значения столбцов ${columns.join(', ')} ` +
          'сотрудник не называл, убери их из values; название передай дословно.',
      };
    }
  }
  if (own === 'delete') return undefined;
  const { text } = turnAttachments(said);
  const reply = open?.confirm === true ? undefined : open?.reply?.kind;
  // Повтор спрошенного условия после ответа - это ответ на вопрос кода
  const answering = (request: DeleteRequest): boolean =>
    (reply === 'answer' || reply === 'unclear') &&
    open?.prints.includes(deletePrint(request)) === true;
  const passed = new Set(earlier?.deleteRows.map((item) => stableHash(item)) ?? []);
  const checkedRows = call.deleteRows.filter(
    (request) => !passed.has(stableHash(request)) && !answering(request));
  // Сделанное и не найденное в этом ходе тоже объясняет слова реплики
  const missed = sheetsOfTurn()?.missed ?? [];
  const whole = {
    ...call,
    deleteRows: [...(earlier?.deleteRows ?? []), ...call.deleteRows,
      ...(missed.length > 0 ? [{ items: missed }] : [])],
  };
  const plan = planRows(book, call.deleteRows, [], known);
  const count = plan.status === 'ok' ? plan.removed.length : 0;
  if (!reask && saidDelete(checkedRows, whole, text, count)) return undefined;
  // Отбор и так спросит или откажет
  if (plan.status !== 'ok' || plan.removed.length === 0) return undefined;
  const names = plan.removed.slice(0, MAX_NAMES).map((row) => row.name);
  const keep = call.deleteRows.some((item) => item.keep === true);
  const choices = [{
    sheet: [...new Set(plan.removed.map((row) => row.sheet))].join(', '),
    label: 'подтвердить удаление',
    match: 'да',
    count: plan.removed.length,
    names,
  }];
  const rest = restOf(carried(call, sameQuestion(open, call) ? open?.rest : undefined));
  const question = confirmQuestion(names, plan.removed.length, plan.left, keep, restNote(rest));
  sheetsOfTurn()?.asked.set(fileKey(name), { choices, question });
  await saveQuestion(deps, context, {
    file: fileKey(name), turn: context.turnNumber, choices, deleteRows: call.deleteRows,
    addRows: [], sole: false, confirm: true, rest,
  });
  return {
    ...EMPTY,
    status: 'need_choice',
    choices,
    question,
    message:
      'Файл не отправлен, строки не менялись: этих строк сотрудник не называл. Задай ему вопрос ' +
      `из поля question и закончи ход; после «да» передай match "да". ${ROW_NUMBERS}.`,
  };
}

/** Вопрос о числе расчёта, которого сотрудник не называл. Сохранённый расчёт уже проверен. */
function askAmount(
  context: ToolContext, call: SheetInput, said: string, open: OpenQuestion | null,
  done: DoneActions | undefined,
): string | undefined {
  const saved = restSchema.safeParse(open?.record.rest).data?.fills;
  if (call.fills.length === 0 || stableHash(call.fills) === stableHash(saved ?? [])) {
    return undefined;
  }
  const { text } = turnAttachments(said);
  const before = employeeSaid(context.threadId).filter((item) => item !== text);
  noteEmployeeSaid(context.threadId, said);
  return unsaidAmount(call.fills, said, {
    earlier: before, asked: botAsked(context.threadId, said), done, saved: saved ?? [],
  });
}

/** Один вызов `updatePriceSheet`: строки, расчёт, шапка и отправка файла. */
async function updateSheet(
  input: SheetInput,
  deps: PricesDeps,
  context: ToolContext,
  converter: XlsConverter | undefined,
): Promise<SheetOutput> {
  checkFills(input);
  // Реплики хода нет (прочие пути) - охраны молчат
  const said = currentTurnFiles()?.said;
  const done = said === undefined || input.fills.length === 0 || deps.state === undefined
    ? undefined : await previousActions(deps.state, await chatOf(deps, context));
  if (said !== undefined && done !== undefined &&
    repeatedAction(input.fills, done, said, input.addRows)) {
    return {
      ...EMPTY,
      status: 'refused',
      message:
        'Файл не отправлен, строки не менялись: это действие уже сделано в прошлом ходе, убери ' +
        `его из steps и round; в реплике только: «${quoted(said)}». Если повтор всё же нужен, ` +
        'пусть сотрудник напишет «ещё раз» или назовёт число.',
    };
  }
  // Ответ на вопрос выполняется по его условию: тогда поля вызова проверяются после подстановки
  const standing = sheetsOfTurn()?.answered ?? (await openQuestion(deps, context));
  if (!carriesCondition(standing)) checkRows(input);
  let key = turnKey(input.path);
  let earlier = sheetsOfTurn()?.byPath.get(key);
  let source = earlier?.source ?? (await readSource(deps, input.path, context));
  // Путь исходного вместо отправленного: прошлые правки пропали бы
  const moved = earlier === undefined && source !== null &&
    (await sentInstead(deps, context, input.path, source.name, said));
  if (moved) {
    key = turnKey(LAST_FILE);
    earlier = sheetsOfTurn()?.byPath.get(key);
    source = await readSource(deps, LAST_FILE, context);
  }
  if (source === null) {
    return {
      ...EMPTY,
      status: 'no_last_file',
      message: 'Последнего отправленного файла нет: возьми path из listIntakeFiles.',
    };
  }
  const open = await questionFor(deps, context, source.name);
  const foreign = open === null && carriesCondition(standing) ? standing?.record : undefined;
  const replied = foreign?.reply?.kind;
  if (foreign?.deleting === true && (replied === 'answer' || replied === 'unclear') &&
    input.deleteRows.some(bareMatch)) {
    return { ...EMPTY, status: 'refused', message: otherFile(foreign.file) };
  }
  // Без вопроса отказ по повтору не открывает книгу
  const early = open === null ? stillAsking(input, source.name) : undefined;
  if (early !== undefined) return early;
  const opened = await openBook(source, converter, context.signal);
  if ('refusal' in opened) return { ...EMPTY, ...opened.refusal };
  const { book } = opened;
  // Номера по «последнему» файлу могли уже указывать на другие строки. Условия, уже
  // выполненные прошлыми вызовами этого хода, повторно не проверяются
  const known = key === LAST_FILE
    ? new Set(removedNumbers.get(chainKey(await chatOf(deps, context), source.name)))
    : new Set<number>();
  for (const row of earlier?.edits.deleteRows.flatMap((item) => item.rows ?? []) ?? []) {
    known.delete(row);
  }
  let call = input;
  let own: 'delete' | 'add' | undefined;
  let reask = false;
  if (open !== null) {
    const choicesOf = (plan: RowPlan): SheetOutput['choices'] =>
      (plan.status === 'need_choice' ? plan.choices : []);
    const fresh = {
      // Невозможное expected заставляет отбор отдать все варианты условия
      remove: (request: DeleteRequest) =>
        choicesOf(planRows(book, [{ ...request, expected: -1 }], [], known)),
      add: (request: AddRequest) => choicesOf(planRows(
        book, [], [{ ...request, section: undefined, after: undefined, before: undefined }],
        known)),
      count: (requests: readonly DeleteRequest[]) => {
        const plan = planRows(book, requests, [], known);
        return plan.status === 'ok' ? plan.removed.length : -1;
      },
    };
    const gate = applyReply(
      open.record, input.deleteRows, input.addRows, context.turnNumber, fresh);
    if (gate.blocked) {
      return { ...EMPTY, status: 'refused', message: blockedMessage(open.record.rest) };
    }
    if (gate.stale !== undefined) {
      return askAgain(deps, context, {
        book, name: source.name, known, condition: gate.stale,
        choices: fresh.remove(gate.stale) as SheetOutput['choices'], stored: open.record.rest,
      });
    }
    if (gate.waiting !== undefined) {
      await rearmQuestion(open, context.turnNumber);
      const choices = fresh.remove(gate.waiting) as SheetOutput['choices'];
      return {
        ...EMPTY,
        status: 'need_choice',
        choices,
        question: questionOf(
          choices, { adds: false, keep: gate.waiting.keep === true },
          restNote(restSchema.safeParse(open.record.rest).data)),
        message: NOT_ANSWERED,
      };
    }
    call = { ...input, deleteRows: gate.deleteRows, addRows: gate.addRows };
    own = gate.own;
    reask = gate.reask === true;
    // Ответ выполняется вместе с тем, что было в спросившем вызове
    const kind = open.record.reply?.kind;
    const repeats = (kind === 'answer' || kind === 'unclear') &&
      open.record.confirm !== true && sameQuestion(open.record, call);
    if (open.record.deleting && (own === 'delete' || repeats)) {
      call = withRest(call, open.record.rest);
    } else if (!open.record.deleting && (own === 'add' || repeats)) {
      // Само добавление уже в вызове: из записи берётся всё прочее
      const stored = restSchema.safeParse(open.record.rest).data;
      call = withRest(call, stored && { ...stored, addRows: [] });
      call = { ...call, addRows: [...call.addRows, ...(stored?.addRows ?? [])] };
    }
  }
  // Выбор модели берётся как есть, только когда реплика отвечает на этот же вопрос
  const heard = open?.record.reply?.kind;
  const answers = (heard === 'answer' || heard === 'unclear') &&
    (own !== undefined || sameQuestion(open?.record, call));
  if (said !== undefined && !answers) call = fromThisReply(call, said);
  const amountQuestion =
    said === undefined ? undefined : askAmount(context, call, said, open, done);
  // Отказ о расчёте - вопрос сотруднику: следующая реплика отвечает на него
  if (said !== undefined && amountQuestion !== undefined) {
    noteBotReply(context.threadId, amountQuestion, said);
  }
  const unsaidNumbers: SheetOutput | undefined = amountQuestion === undefined ? undefined : {
    ...EMPTY,
    status: 'refused',
    question: amountQuestion,
    message:
      'Файл не отправлен: числа для расчёта сотрудник не называл, сам их не выбирай. Задай ему ' +
      'вопрос из поля question и закончи ход.',
  };
  // Без единого числа или вместе с удалением отказ сразу: «да» на вопрос об удалении выполнило
  // бы и выдуманный процент. Иначе сначала охраны ниже: они называют, что именно непонятно
  if (unsaidNumbers !== undefined &&
    (call.deleteRows.length > 0 || !namesAmount(said ?? ''))) {
    return unsaidNumbers;
  }
  // Выполнению ответа вопрос этого хода не мешает, остальным строкам вызова - мешает
  const answered = open?.record.reply?.kind === 'answer' ? own : undefined;
  const pending = stillAsking({
    ...call,
    ...(answered === 'delete' ? { deleteRows: [] } : {}),
    ...(answered === 'add' ? { addRows: [] } : {}),
  }, source.name);
  if (pending !== undefined) return pending;
  // С репликой хода названное проходит, а остальное спрашивает охрана ниже
  if (said === undefined && own !== 'delete' && call.deleteRows.length > 0 &&
    sheetsOfTurn()?.absent.has(fileKey(source.name)) === true) {
    return { ...EMPTY, status: 'no_rows', message: ABSENT_PENDING };
  }
  checkRows(call);
  if (said !== undefined) {
    const guarded = await guardRows(deps, context, {
      book, name: source.name, known, call, own, said, earlier: earlier?.edits,
      open: open?.record, reask,
    });
    if (guarded !== undefined) return guarded;
  }
  // После охраны строк: её вопрос сам называет расчёт. Сохранённый расчёт повторно не проверяется
  const stored = own !== undefined &&
    (restSchema.safeParse(open?.record.rest).data?.fills?.length ?? 0) > 0;
  if (said !== undefined && call.fills.length > 0 && !stored) {
    const unclear = unclearFill({
      deleteRows: [...(earlier?.edits.deleteRows ?? []), ...call.deleteRows,
        ...(sheetsOfTurn()?.missed.length ? [{ items: sheetsOfTurn()?.missed }] : [])],
      addRows: [...(earlier?.edits.addRows ?? []), ...call.addRows],
      fills: [...(earlier?.edits.fills ?? []), ...call.fills],
      header: call.header ?? earlier?.edits.header,
    }, said, sheetFacts(book, said));
    const parts = mixedParts(
      book, expandAll(book, [...(earlier?.edits.fills ?? []), ...call.fills])
        .filter((fill) => !keepsNamed(fill, said ?? '')));
    if (parts.length > 0 && !saysWholeColumn(said, parts, currentTurnFiles()?.settled)) {
      return { ...EMPTY, status: 'refused', message: ONE_FILL };
    }
    if (unclear.length === 1 && unclear[0] === WHOLE_ROUBLES) {
      return {
        ...EMPTY,
        status: 'refused',
        message: 'Файл не отправлен: просили без копеек. Повтори вызов с round {to:1}.',
      };
    }
    const turnSheets = sheetsOfTurn();
    if (unclear.length > 0 && amountQuestion === undefined && call.fills.length > 0 &&
      turnSheets?.paired !== true && turnSheets !== undefined &&
      excludesRows(said ?? '') &&
      !(call.fills.some((fill) => fill.only === undefined) &&
        call.fills.some((fill) => keepsNamed(fill, said ?? '')))) {
      turnSheets.paired = true;
      return { ...EMPTY, status: 'refused', message: PAIR_FOR_EXCEPT };
    }
    if (unclear.length > 0) {
      if (said !== undefined) noteBotReply(context.threadId, '?', said);
      return {
        ...EMPTY,
        status: 'refused',
        question: amountQuestion ?? partQuestion(unclear),
        message:
          `Файл не отправлен: в реплике названо: ${unclear.join(', ')}. Если цена нужна не всему ` +
          'столбцу, передай в fills only (items, text, weight или rows словами сотрудника); если ' +
          'всему - задай сотруднику вопрос из поля question и закончи ход. Все расчёты реплики ' +
          'передавай одним вызовом.',
      };
    }
  }
  if (unsaidNumbers !== undefined) return unsaidNumbers;
  const edits = mergeEdits(earlier?.edits, call);
  const old = extensionOf(source.name) === XLS_EXTENSION;
  const withRows = edits.deleteRows.length > 0 || edits.addRows.length > 0;
  const hasHeader = edits.header !== undefined && headerLines(edits.header).length > 0;
  if (!withRows && edits.fills.length === 0 && !hasHeader && !old) {
    return {
      ...EMPTY, status: 'nothing_to_do', message: 'Не передано ни строк, ни расчёта, ни шапки.',
    };
  }
  const header: PriceHeader | undefined = edits.header;
  const withHeader = header !== undefined && headerLines(header).length > 0;
  // Порядок правок: строки, затем расчёт (новые строки тоже считаются), затем шапка
  let rows: SheetOutput['rows'];
  let emptied: Extract<RowPlan, { status: 'ok' }>['emptyColumns'] = [];
  if (withRows) {
    const plan = planRows(book, edits.deleteRows, edits.addRows, known);
    const asks = {
      adds: edits.deleteRows.length === 0,
      keep: edits.deleteRows.some(({ keep }) => keep === true),
    };
    if (plan.status === 'need_choice') {
      const turn = sheetsOfTurn();
      if (open !== null && turn !== undefined && turn.hinted !== true &&
        needsHint(open.record, edits.deleteRows, edits.addRows)) {
        turn.hinted = true;
        return { ...rowsRefusal(plan, asks), message: ANSWERED_HINT };
      }
      const question = await rememberQuestion(deps, context, {
        book, name: source.name, edits, known, choices: plan.choices, ...asks,
        stored: sameQuestion(open?.record, edits as SheetInput) ? open?.record.rest : undefined,
      });
      return { ...rowsRefusal(plan, asks), question };
    }
    if (plan.status === 'no_rows' && plan.absent === true) {
      sheetsOfTurn()?.absent.add(fileKey(source.name));
      sheetsOfTurn()?.missed.push(...edits.deleteRows.flatMap((item) => item.items ?? []));
    }
    if (plan.status !== 'ok') return rowsRefusal(plan, asks);
    rows = applyRows(book, plan);
    emptied = plan.emptyColumns;
  }
  const planned = expandAll(book, edits.fills);
  if (planned.length === 0 && edits.fills.length > 0) {
    return {
      ...EMPTY,
      status: 'need_column',
      message: 'Файл не отправлен: столбцов с ценой в подписи нет, спроси, какие считать.',
    };
  }
  const fills: FillLine[] = [];
  const skippedSheets = new Set<string>();
  // Отбор всех частей до расчётов: их строки расчёт всего столбца обходит
  const picks: Picks = new Map();
  for (const fill of planned) {
    if (fill.only === undefined) continue;
    const pick = pickPriceRows(book, fill, fill.only, withRows, known);
    if (pick.status !== 'ok') {
      return pick.output.status === 'no_rows' && currentTurnFiles()?.whole === true
        ? { ...EMPTY, status: 'refused', message: WITHOUT_ONLY } : pick.output;
    }
    picks.set(fill, pick.rows);
  }
  const clash = clashOf(book, picks, planned);
  if (clash !== '') {
    return { ...EMPTY, status: 'refused', message: `Файл не отправлен: ${clash}.` };
  }
  for (const fill of planned) {
    const picked = picks.get(fill);
    const own = picked !== undefined ? [] : [...picks]
      .filter(([other]) => sameColumn(book, fill, other)).flatMap(([, rows]) => rows);
    const { done: ran, skipped } = runFill(book, fill, picked, own);
    const outcomes: FillLine[] = ran.map((item) => (picked === undefined ? item : {
      ...item,
      names: picked.filter(({ sheet, row }) =>
        sheet === item.sheet && item.changedRows?.includes(row) === true).map(({ name }) => name),
    }));
    for (const sheet of skipped) skippedSheets.add(sheet);
    const { round } = fill;
    fills.push(...(round === undefined
      ? outcomes : outcomes.map((item) => ({ ...item, round: roundKey(round) }))));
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
  // Что расчёт этого же вызова заполнил и в новых строках, пустым не называется
  if (rows !== undefined) {
    rows.emptyColumns = emptied
      .filter((column) => !fills.some(
        ({ sheet, target }) => sheet === column.sheet && target === column.letter))
      .map(({ title }) => title);
  }
  if (fills.length > 0) {
    for (const sheet of book.hiddenSheets) skippedSheets.add(`«${sheet}» (скрытый)`);
  }
  const target = edits.headerSheet ?? fills[0]?.sheet ?? book.sheets[0] ?? '';
  const inserted = withHeader ? insertHeader(book, target, header) : undefined;
  const content = book.save();
  await send(deps, context, opened.name, content, keyOf(PRICE_SHEET_TOOL, input));
  rememberRemoved(
    chainKey(await chatOf(deps, context), opened.name), edits.deleteRows,
    key === LAST_FILE || input.path === LAST_FILE || earlier !== undefined,
  );
  rememberTurn(key, source, opened.name, edits, content);
  if (open === null) await dropOtherQuestion(deps, context, opened.name);
  else {
    await closeQuestion(open, edits.deleteRows.length, edits.addRows.length, deps.clock.now());
  }
  const report = [
    ...(rows === undefined ? [] : [rowsReport(rows)]),
    ...fills.map(fillReport),
    ...(inserted === undefined
      ? []
      : [
          `шапка вставлена над таблицей листа «${target}», таблица сдвинута на ` +
            `${inserted.rows} строк (номера строк в fills - до сдвига)` +
            `${inserted.freezeRemoved ? ', закрепление верхних строк снято' : ''}`,
        ]),
  ];
  // «Все столбцы цен» код выбирает по подписям: что с числами осталось, сотрудник должен знать
  const rest = edits.fills.some(({ source: name }) => name === ALL_PRICES)
    ? restColumns(fills)
    : [];
  const untouched = rest.length === 0
    ? ''
    : `Не менялись другие столбцы с числами: ${rest.join('; ')}; назови те, что похожи на цены. `;
  const sheetsNote = skippedSheets.size === 0
    ? ''
    : `Листы без изменений: ${[...skippedSheets].join('; ')}. `;
  const turn = sheetsOfTurn();
  if (turn !== undefined) {
    turn.done = { name: opened.name, summary: report.join('; ') || 'файл переведён в xlsx' };
  }
  return {
    status: 'sent',
    delivered: true,
    fileName: opened.name,
    fills,
    columns: [],
    headerRows: inserted?.rows ?? 0,
    ...(rows === undefined ? {} : { rows }),
    choices: [],
    message:
      `Файл «${opened.name}» уйдёт сотруднику${report.length > 0 ? ': ' : ''}` +
      `${report.join('; ')}. ${sheetsNote}${untouched}Фото и оформление сохранены.${opened.note}` +
      `${moved ? MOVED_NOTE : ''}`,
  };
}

/** Инструмент без перевода .xls: стенд и сборка без сервиса документов. */
export const updatePriceSheet = createUpdatePriceSheet();

/** Цена из текста («128 ₽») становится числом: по ней потом можно считать. */
function tableCell(title: string, value: string | number | undefined): TableCell {
  if (typeof value !== 'string') return value ?? '';
  // «120 ₽/кг» остаётся текстом: единица важнее числа
  if (!PRICE_TITLE.test(title) || !PLAIN_PRICE.test(value)) return value;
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
    const wide = input.rows.findIndex((row) => row.length > input.columns.length);
    if (wide >= 0) {
      throw new DomainError(
        'invalid_input',
        `В строке ${wide + 1} значений больше, чем столбцов в columns: добавь названия столбцов.`,
      );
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
    const content = book.save();
    await send(deps, context, file.fileName, content, keyOf(PRICE_TABLE_TOOL, input));
    const turn = sheetsOfTurn();
    if (turn !== undefined) {
      turn.byPath.delete(LAST_FILE);
      turn.last = { path: undefined, name: file.fileName, content };
    }
    return {
      status: 'sent',
      delivered: true,
      fileName: file.fileName,
      headerRows: inserted.rows,
      rows: rows.length,
      message:
        `Файл «${file.fileName}» уйдёт сотруднику: шапка ${inserted.rows - 1} строк над ` +
        `таблицей, позиций ${rows.length}.`,
    };
  },
});
