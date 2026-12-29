import { readState, stableHash, writeState } from '@business-ai/core';
import type { Clock, IntakeStore, WorkflowStateStore } from '@business-ai/core';
import { z } from 'zod';
import { normalize } from './price-sheet/fill';
import {
  isAssent, isLater, isNudge, isRefusal, limitsPart, namesAmount,
} from './price-sheet-guards';
import { turnAttachments } from './turn-captions';
import { lastTurnFileOf, restoreLastFile, type LastTurnFile } from './turn-file-buffer';

/**
 * Невыполненная просьба о прайсе и текущий файл чата (жалоба 29.12). Сотрудник пишет просьбу, файл
 * и ответ на вопрос в любом порядке и отдельными сообщениями, а код смотрел на одну реплику:
 * «подтверждаю» не содержит ни процента, ни файла. Здесь ход приводится к виду «просьба и файл в
 * одном сообщении»: по нему выбирается режим и сверяются вызовы. Слова сотрудника в истории
 * остаются первыми, добавка кода идёт после них.
 */

/** Пространство состояния; ключ записи - тред чата сотрудника. */
export const PRICE_SHEET_TASK_NAMESPACE = 'prices:sheet-task';

const MS_PER_HOUR = 3_600_000;
/** Сколько часов ждёт невыполненная просьба: файл могут прислать на следующий день. */
export const TASK_REQUEST_TTL_HOURS = 24;
/** Сколько часов помним текущий файл чата: выходные между правкой и продолжением. */
export const TASK_FILE_TTL_HOURS = 72;
const PRINT_CHARS = 16;
const DATE_CHARS = 10;
/** Уточнение к просьбе короче этого числа слов. */
const MAX_DETAIL_WORDS = 14;
/** Название без слова «только» годится как уточнение не длиннее этого. */
const MAX_BARE_WORDS = 2;
const SHEET_FILE = /\.xlsx?$/iu;
const REJECTED_FILE = /^Файл «.*» не принят: /mu;

const recordSchema = z.object({
  /** Просьба о листе, которую ещё не выполнили. */
  request: z.object({
    text: z.string(),
    at: z.string(),
    /** Бот ответил на неё вопросом. */
    asked: z.boolean(),
    /** В вопросе предлагали весь столбец: согласие относится к нему. */
    whole: z.boolean().optional(),
    /** В вопросе названа часть строк («все новинки»): «да, все» - о ней. */
    part: z.boolean().optional(),
    /** На вопрос ответили «нет»: ждём, что назовут вместо; файл и «да» её не запускают. */
    denied: z.boolean().optional(),
    /** Разговор ушёл к другой задаче: просьба ждёт, пока бот сам не переспросит о цене. */
    parked: z.boolean().optional(),
  }).optional(),
  /** Последний файл чата: присланный, отправленный ботом или не таблица. */
  file: z.object({
    kind: z.enum(['upload', 'sent', 'other']),
    name: z.string(),
    path: z.string().optional(),
    mimeType: z.string().optional(),
    /** Хранилище отправленных файлов дня: тред приёма, под которым лежит копия. */
    store: z.string().optional(),
    at: z.string(),
  }).optional(),
  /** Идущий ход: повтор после сбоя обязан дать модели тот же текст. */
  turn: z.object({
    said: z.string(), input: z.string(), heard: z.string(), settled: z.boolean(),
    at: z.string(),
  }).optional(),
  expiresAt: z.string(),
});
export type SheetTask = z.infer<typeof recordSchema>;

/** Ход, приведённый к просьбе целиком. */
export interface SheetTurn {
  /** Что видит модель: слова сотрудника, затем строки кода. */
  input: string;
  /** Просьба и файл одним сообщением: по ним выбирается режим и сверяются вызовы. */
  heard: string;
  /** Сотрудник согласился с вопросом бота: незнакомые слова больше не повод спрашивать. */
  settled: boolean;
  /** В чате есть таблица, к которой относится просьба без вложения. */
  knownFile: boolean;
}

export interface SheetTaskDeps {
  state: WorkflowStateStore;
  clock: Clock;
  intake?: IntakeStore | undefined;
}

/** Просьба ли это о листе, если бы файл был приложен. */
export type RequestTest = (text: string) => boolean;

const fileLine = (name: string, path: string): string =>
  `Сотрудник прислал файл «${name}», путь ${path}`;
const FILE_PATH = /^Сотрудник прислал файл «.*», путь (.+?)(?: \(тот же файл[^\n]*\))?$/mu;
const requestLine = (text: string): string =>
  `Просьба сотрудника целиком, ещё не выполнена: «${text}»`;

/** Слова, с которыми присылают файл без просьбы: «вот прайс», «держи». */
const HANDING = new RegExp(
  '^(?:вот|держи|держите|лови|ловите|прикладываю|прикрепляю|прикрепил|прикрепила|приложил|' +
  'приложила|отправляю|высылаю|присылаю|шлю|это|этот|эта|он|она|ну|сам|файл|файлик|прайс|' +
  'таблица|таблицу|документ|пожалуйста|добрый|день|здравствуйте|забыл|забыла|теперь)$',
  'u',
);
/** Глагол новой просьбы: такая реплика - не уточнение прежней. */
const TASK_VERB = new RegExp(
  '(?<!\\p{L})(?:удал|убер|убра|убир|остав|добав|умнож|подним|подня|повыс|сниз|сниж|округл|' +
  'пересчит|пересчет|заполн|исключ|выкин|вычерк|увелич|уменьш|посчит|рассчит|вычт|прибав|' +
  'накин|покаж|скаж|скажи|расскаж|найд|найт|провер|посмотр|сравн|пришли|вышли|отправ|напиш|' +
  'шорт|заказ|нуж(?:ен|на|ны)|сделай|открой|прочит|выгруз|загруз|сохран)',
  'u',
);
/** Уточнение называет, какую часть листа менять. */
const SCOPE_WORD =
  /(?<![\p{L}-])(?:только|кроме|весь|всем|все|раздел|позици|строк|столб|колон|лист|остальн)/u;
/** Вежливость и согласие части листа не называют. */
const EMPTY_WORDS = /спасибо|благодар|^\s*(?:да|нет|ок|хорошо|понятно|привет)[\s.!,]*$/u;
/** Бот ждёт ответа: вопрос или просьба подтвердить и уточнить. */
const ASKS = /\?|подтверд|уточн|(?:напиш|назов|укаж|пришл)ите/iu;
/** Вопрос о другой задаче: «да» на него - не согласие с правкой листа. */
const ASKS_OTHER = new RegExp(
  '(?<!\\p{L})(?:баз(?:а|ы|е|у|ой)(?!\\p{L})|диск(?:а|е|у|ом)?(?!\\p{L})|поставщик|что-то ещ|' +
  'чем(?:-то)? ещ|помочь)', 'iu',
);
/** Вопрос повторяет просьбу о цене: после отступления «да» - согласие только на такой. */
const ASKS_CHANGE = new RegExp(
  '(?<!\\p{L})(?:(?:подн|повы|сни[зж]|увелич|уменьш)\\p{L}*|(?:измен|пересчит|меня)\\p{L}* ' +
  '(?:\\p{L}+ ){0,3}?(?:цен|столб|процент))', 'iu',
);
/** Тот же вопрос без глагола: «Для всех 103?», «Подтвердите: все позиции?», «Выполнять?». */
const ASKS_WHOLE = new RegExp(
  '^(?:(?:подтвердите|уточните)[\\p{L} ]*[,:]? *(?:что )?)?(?:для всех|все|весь|во вс[её]м столб|' +
  'меня(?:ем|ю|ть)|выполня(?:ем|ю|ть)|верно|правильно)(?!\\p{L})', 'iu',
);
/** Ответ «да, все 115» снимает вопрос о части, даже если в просьбе есть непонятное слово. */
const WHOLE_WORD = /(?<!\p{L})(?:все|всем|всех|весь|целиком|полностью)(?!\p{L})/u;
/** Весь столбец или прайс назван прямо. */
const WHOLE_COLUMN =
  /(?<!\p{L})(?:весь|всем|всему|всего) (?:столб|прайс|файл|лист|ассортимент|колонк)/u;
/** «Для всех 115 позиций?», «все строки?»: часть после «все» не названа. */
const ALL_ROWS = new RegExp(
  '^ *(?:\\d+ *)?' +
  '(?:(?:строк|позици|товар|цен|столб|прайс|файл|лист|ассортимент|колонк)\\p{L}*)? *' +
  '(?:[?.!,:;()-]|$|(?:или|на|прайс\\p{L}*|файл\\p{L}*|столб\\p{L}*)(?!\\p{L}))', 'u',
);
/** Спрашивает ли бот о названной части: «поднять все новинки?», «все 4 позиции мармелада?». */
const asksPart = (question: string): boolean =>
  question.split(/(?<!\p{L})(?:все|всех|всем)(?!\p{L})/u).slice(1)
    .some((rest) => !ALL_ROWS.test(rest));
const WHOLE_LINE = 'Сотрудник ответил, что менять нужно все строки столбца: передай расчёт без ' +
  'only и не уточняй, какие позиции он имел в виду.';
/** Вопрос сотрудника о самой правке: «а копейки останутся?», «это сколько позиций?». */
const ABOUT_SHEET = /копе|позици|файл|цен|строк|столб|процент|формул|округл/u;
const OTHER_TASK = new RegExp(
  '(?<!\\p{L})(?:заказ|шорт|кп|счет|письм|описани|баз|диск|поставщик|pdf|пдф|картин|фото|объедин|' +
  'напомин|презентац)', 'u',
);
/** Сотрудник переспрашивает о самом вопросе бота: повтор вопроса относится к просьбе. */
const ABOUT_QUESTION = new RegExp(
  'почему|зачем|не понял|непонятн|не понятн|в смысле|о чем|что именно|какой вопрос|' +
  'что (?:надо|нужно)', 'u',
);
/** Обещание прислать файл: другие слова рядом («новый», «после обеда») его не отменяют. */
const SENDING = new RegExp(
  '(?<!\\p{L})(?:пр[ие]шлю|присылаю|скину|скидываю|кину|кидаю|отправлю|отправляю|приложу|' +
  'прикреплю|прикрепляю|вышлю|высылаю|загружу|загружаю|найду|поищу|открою)(?!\\p{L})', 'u',
);
/** Слова обещания, которые к просьбе ничего не добавляют. */
const SENDING_WRAP = new RegExp(
  '^(?:я|да|ну|и|а|ок|хорошо|ладно|спасибо|сейчас|щас|секунд\\p{L}*|сек|минут\\p{L}*|подожди|' +
  'подождите|погоди|завтра|позже|потом|вечером|утром|чуть|уже|тогда|через|после|обед\\p{L}*|' +
  'полчаса|час\\p{L}*|пару|вам|тебе|его|ее|новый|новую|другой|свежий|актуальный|правильный|' +
  'нужный|этот|сам|файл\\p{L}*|прайс\\p{L}*|таблиц\\p{L}*|excel|xlsx|эксель|документ|компьютер|' +
  'сюда|проверю|\\d+)$', 'u',
);
const NOT_SENDING = /(?<!\p{L})не (?:пр[ие]шлю|скину|кину|отправлю|загружу|найду)/u;
const REFUSAL_WORD = /^(?:не|нет|надо|нужно|стоит|пока|стоп|стой|отмена|буду|будем)$/u;
const CHANGE_VERB = /(?<!\p{L})(?:подн|повы|сни[зж]|увелич|уменьш)/u;

/**
 * Что сказано вместе с обещанием файла: «сейчас скину, зефир не трогай» -> «зефир не трогай».
 * Дописывается к просьбе целиком: перечислить все способы оговорки нельзя. undefined - не обещание.
 */
function promised(text: string): string | undefined {
  const said = normalize(text);
  if (!SENDING.test(said) || NOT_SENDING.test(said) || OTHER_TASK.test(said) ||
    text.includes('?') || (namesAmount(text) && CHANGE_VERB.test(said))) return undefined;
  const words = said.replace(/проверю только/u, 'проверю').split(' ')
    .filter((word) => word !== '' && !SENDING.test(word));
  while (words[0] !== undefined && SENDING_WRAP.test(words[0])) words.shift();
  while (words.length > 0 && SENDING_WRAP.test(words.at(-1) ?? '')) words.pop();
  if (words.length > 0 && words.every((word) => REFUSAL_WORD.test(word) ||
    SENDING_WRAP.test(word))) return undefined;
  return words.join(' ');
}
const THANKS = /^(?:спасибо|благодарю|понятно|понял|поняла|хорошо|ладно|ок)(?: (?:большое|вам))?$/u;
/** Сотрудник уточняет, каким прислать файл: приглашение прислать его относится к просьбе. */
const ABOUT_FILE = /формат|xlsx|excel|эксел|какой файл|куда (?:присл|скин|отправ)/iu;
/** «И ещё на 5%», «и округли»: прибавка к просьбе, а не новая. */
const ADDS_MORE = /^(?:и|еще|плюс|также|а также|потом|затем|округл\p{L}*)(?: |$)/u;
/** Слова правки числа: «нет, лучше на 15%». */
const CORRECTION = new RegExp(
  '^(?:нет|да|лучше|давай|давайте|тогда|а|не|на|все|всем|же|ой|точнее|вернее|пусть|будет|извини|' +
  'извините|ошибка|ошибся|ошиблась|пожалуйста)$', 'u',
);
const PERCENT = /\d+(?:[.,]\d+)?\s*(?:%|проц\p{L}*)/gu;

const plainOf = (text: string): string => text.toLowerCase().replaceAll('ё', 'е');
const wordsOf = (text: string): string[] =>
  normalize(text).split(' ').filter((word) => word !== '');

/** «Вот файл»: просьбы в подписи нет. */
const isHanding = (text: string): boolean => wordsOf(text).every((word) => HANDING.test(word));

/** Дополняет ли ответ просьбу, о которой бот спросил: «на 10%», «только зефир». */
function isDetail(text: string): boolean {
  const said = plainOf(text);
  const words = wordsOf(text);
  if (text.includes('?') || isAssent(text) || EMPTY_WORDS.test(said) || TASK_VERB.test(said) ||
    words.length === 0 || words.length > MAX_DETAIL_WORDS) return false;
  return namesAmount(text) || SCOPE_WORD.test(said) || words.length <= MAX_BARE_WORDS;
}

/** Просьба ждёт дальше: «сейчас пришлю новый файл», «спасибо», «завтра». */
function isWaiting(text: string): boolean {
  const said = normalize(text);
  return isLater(text) || THANKS.test(said) || promised(text) !== undefined;
}

/** Просьба отклонена или отложена: файл и «да» её не запускают. */
const isHeld = ({ denied, parked }: NonNullable<SheetTask['request']>): boolean =>
  denied === true || parked === true;

/** Просьба с уточнением; «нет, на 15%» заменяет процент, прочее - прибавляется целиком. */
function withDetail(request: string, detail: string): string {
  const [before, now] = [request.match(PERCENT) ?? [], detail.match(PERCENT) ?? []];
  const [percent] = now;
  const corrects = wordsOf(detail.replace(PERCENT, ' ')).every((word) => CORRECTION.test(word));
  return before.length === 1 && now.length === 1 && percent !== undefined && corrects
    ? request.replace(PERCENT, percent) : `${request}\n${detail}`;
}

/** Действующая запись: просроченные части отброшены. */
function live(task: SheetTask | null, now: Date): SheetTask {
  const fresh = (at: string | undefined, hours: number): boolean =>
    at !== undefined && now.getTime() - Date.parse(at) < hours * MS_PER_HOUR;
  return {
    ...(fresh(task?.request?.at, TASK_REQUEST_TTL_HOURS) ? { request: task?.request } : {}),
    ...(fresh(task?.file?.at, TASK_FILE_TTL_HOURS) ? { file: task?.file } : {}),
    ...(task?.turn === undefined ? {} : { turn: task.turn }),
    expiresAt: new Date(now.getTime() + TASK_FILE_TTL_HOURS * MS_PER_HOUR).toISOString(),
  };
}

/**
 * Разобрать реплику: что теперь за просьба, к какому она файлу и что из этого показать модели.
 * `rowQuestion` - реплика отвечает на вопрос о строках: его ведёт свой код, просьба не трогается.
 */
export function readTurn(
  task: SheetTask, input: string,
  { asksSheet, rowQuestion, now }: { asksSheet: RequestTest; rowQuestion: boolean; now: Date },
): { task: SheetTask; turn: Omit<SheetTurn, 'knownFile'> } {
  const at = now.toISOString();
  const { files, text } = turnAttachments(input);
  const { request, file, ...rest } = task;
  const plain = { input, heard: input, settled: false };
  const [name] = files;
  if (name !== undefined || REJECTED_FILE.test(input)) {
    const path = FILE_PATH.exec(input)?.[1];
    if (files.length !== 1 || name === undefined || !SHEET_FILE.test(name) ||
      path === undefined || REJECTED_FILE.test(input)) {
      return { task: { ...rest, file: { kind: 'other', name: name ?? '', at } }, turn: plain };
    }
    const next = { ...rest, file: { kind: 'upload' as const, name, path, at } };
    if (request !== undefined && !isHeld(request) && isHanding(text)) {
      return {
        task: { ...next, request },
        turn: {
          input: `${input}\n\n${requestLine(request.text)}`,
          heard: `${request.text}\n\n${fileLine(name, path)}`,
          settled: false,
        },
      };
    }
    return {
      task: asksSheet(text) ? { ...next, request: { text, at, asked: false } } : next,
      turn: plain,
    };
  }
  const kept = file === undefined ? rest : { ...rest, file };
  const same = request === undefined ? kept : { ...kept, request };
  // К присланному файлу просьба относится, пока бот не отправил свой
  const line = file?.kind === 'upload' && file.path !== undefined
    ? `\n\n${fileLine(file.name, file.path)}` : '';
  if (rowQuestion) {
    return { task: same, turn: { input: `${input}${line}`, heard: input, settled: false } };
  }
  const asIs = plain;
  if (request !== undefined) {
    // Оговорка с обещанием файла раньше отказа: «сейчас пришлю, зефир не надо»
    const extra = promised(text);
    if (extra !== undefined && !isHeld(request)) {
      const whole = extra === '' ? request.text : withDetail(request.text, extra);
      return { task: { ...kept, request: { ...request, text: whole } }, turn: asIs };
    }
    const refusal = isRefusal(text);
    if (refusal === 'all') return { task: kept, turn: asIs };
    if (refusal === 'no') {
      return { task: { ...kept, request: { ...request, denied: true } }, turn: asIs };
    }
    const settled = request.asked && isAssent(text) && !isHeld(request);
    const nudged = isNudge(text) && !isHeld(request);
    if (!settled && !nudged && isWaiting(text)) {
      return { task: same, turn: asIs };
    }
    const more = ADDS_MORE.test(normalize(text)) && (asksSheet(text) || namesAmount(text));
    if (settled || nudged || more || (request.asked && isDetail(text))) {
      const all = settled && !limitsPart(request.text) &&
        (request.whole === true || WHOLE_COLUMN.test(plainOf(text)) ||
          (request.part !== true && WHOLE_WORD.test(plainOf(text))));
      const whole = settled || nudged ? request.text : withDetail(request.text, text);
      return {
        task: { ...kept, request: { text: whole, at: request.at, asked: request.asked } },
        turn: {
          input: `${input}${line}\n\n${requestLine(whole)}${all ? `\n${WHOLE_LINE}` : ''}`,
          heard: `${whole}${line}`, settled,
        },
      };
    }
  }
  if (asksSheet(text)) {
    return {
      task: { ...kept, request: { text, at, asked: false } },
      turn: { input: `${input}${line}`, heard: `${input}${line}`, settled: false },
    };
  }
  // «А почему?» и «да» не о ней просьбу не отменяют, посторонняя реплика - отменяет
  const aside = (text.includes('?') && !ASKS_OTHER.test(text)) || isAssent(text) ||
    ABOUT_FILE.test(text);
  return { task: aside ? same : kept, turn: asIs };
}

/** Последний вопрос ответа: на него и отвечает «да». */
const lastQuestion = (output: string): string =>
  output.split(/(?<=[.!?])\s+|\n+/u).filter((part) => ASKS.test(part)).at(-1) ?? '';

/**
 * Что с просьбой после ответа бота без файла. `heard` - о чём был ход. После посторонней реплики
 * вопрос или приглашение прислать файл относятся к ней: просьба отложена, пока о ней не скажут.
 */
function afterReply(
  request: NonNullable<SheetTask['request']>, heard: string, output: string,
): NonNullable<SheetTask['request']> {
  const question = lastQuestion(output);
  const about = heard === request.text;
  // Обещание или «спасибо» без нового вопроса заданный вопрос не снимают
  if (question === '' && isWaiting(heard)) return request;
  const said = plainOf(heard);
  const other = ASKS_OTHER.test(output);
  const near = ABOUT_QUESTION.test(said) || (ABOUT_SHEET.test(said) && !OTHER_TASK.test(said));
  const asked = question !== '' && !other &&
    (about || ASKS_CHANGE.test(question) ||
      (ASKS_WHOLE.test(question) && near) ||
      isRefusal(heard) !== undefined ||
      (request.denied === true && isAssent(heard)));
  const { parked: held, ...rest } = request;
  const parked = !asked && (held === true ||
    (question !== '' && !about && !near && !isWaiting(heard) && !ABOUT_FILE.test(heard)));
  const text = plainOf(question);
  const part = asked && asksPart(text);
  const whole = asked && !part && (WHOLE_COLUMN.test(text) || WHOLE_WORD.test(text));
  return { ...rest, asked, whole, part, ...(parked ? { parked } : {}) };
}

const load = async (state: WorkflowStateStore, threadId: string): Promise<SheetTask | null> =>
  readState(state, PRICE_SHEET_TASK_NAMESPACE, threadId, recordSchema);

const save = async (
  state: WorkflowStateStore, threadId: string, task: SheetTask,
): Promise<void> =>
  writeState(state, PRICE_SHEET_TASK_NAMESPACE, threadId, task, { done: true });

/** Снять просьбу и файл: «Новый диалог». */
export async function dropSheetTask(
  state: WorkflowStateStore | undefined, threadId: string,
): Promise<void> {
  await state?.delete(PRICE_SHEET_TASK_NAMESPACE, threadId);
}

/** Вернуть в память отправленный файл: после перезапуска и ночи его там нет. */
async function recall(
  { intake }: SheetTaskDeps, threadId: string, file: SheetTask['file'],
): Promise<void> {
  if (file?.kind !== 'sent' || file.path === undefined || file.store === undefined ||
    intake === undefined || lastTurnFileOf(threadId) !== undefined) return;
  try {
    const content = await intake.read(file.store, file.path);
    restoreLastFile(threadId, {
      name: file.name, mimeType: file.mimeType ?? '', content, sentAt: file.at,
    });
  } catch {
    // Копии нет (убрана по сроку): бот попросит файл, как раньше
  }
}

/** Сохранить копию отправленного файла отдельно от присланных: в их список она не попадает. */
async function keep(
  { intake, clock }: SheetTaskDeps, threadId: string, sent: LastTurnFile,
): Promise<SheetTask['file']> {
  const at = clock.now().toISOString();
  const base = { kind: 'sent' as const, name: sent.name, mimeType: sent.mimeType, at };
  // Свой каталог на день: предел числа файлов треда не копится
  const store = `${threadId}#sent#${at.slice(0, DATE_CHARS)}`;
  try {
    const stored = await intake?.put(store, sent.name, sent.content);
    return stored === undefined ? base : { ...base, path: stored.path, store };
  } catch {
    return base;
  }
}

export interface OpenedTurn extends SheetTurn {
  /** Сотрудник подтвердил весь столбец. */
  whole: boolean;
  /** Конец хода: отправлен ли файл и спросил ли бот. */
  done(output: string): Promise<void>;
}

/** Начать ход сотрудника: прочитать запись, разобрать реплику, вернуть файл в память. */
export async function openSheetTurn(
  deps: SheetTaskDeps, threadId: string, input: string,
  facts: { asksSheet: RequestTest; rowQuestion: boolean },
): Promise<OpenedTurn> {
  const { state, clock } = deps;
  const now = clock.now();
  const known = live(await load(state, threadId), now);
  const said = stableHash(input).slice(0, PRINT_CHARS);
  // Запись хода снимает его конец: если она есть, это повтор той же реплики после сбоя
  const repeat = known.turn?.said === said &&
    now.getTime() - Date.parse(known.turn.at) < TASK_REQUEST_TTL_HOURS * MS_PER_HOUR
    ? known.turn : undefined;
  const read = repeat === undefined
    ? readTurn(known, input, { ...facts, now })
    : { task: known, turn: repeat };
  const task: SheetTask = {
    ...read.task,
    turn: {
      said, input: read.turn.input, heard: read.turn.heard, settled: read.turn.settled,
      at: repeat?.at ?? now.toISOString(),
    },
  };
  await save(state, threadId, task);
  await recall(deps, threadId, task.file);
  const before = lastTurnFileOf(threadId);
  const { file } = task;
  return {
    input: read.turn.input,
    heard: read.turn.heard,
    settled: read.turn.settled,
    whole: read.turn.input.endsWith(WHOLE_LINE),
    knownFile: file?.kind === 'upload' ||
      (file?.kind !== 'other' && before !== undefined && SHEET_FILE.test(before.name)),
    async done(output) {
      const { turn: _turn, request, ...rest } = task;
      const after = lastTurnFileOf(threadId);
      const sent = after !== undefined && after !== before;
      const next: SheetTask = sent
        ? { ...rest, file: await keep(deps, threadId, after) }
        : {
          ...rest,
          ...(request === undefined
            ? {}
            : {
              request: afterReply(
                request, turnAttachments(task.turn?.heard ?? '').text, output),
            }),
        };
      await save(state, threadId, next);
    },
  };
}
