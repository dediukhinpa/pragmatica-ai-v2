import type { ChatBlock, ChatChannel, ChatMessage } from '@business-ai/core';

/**
 * Пути и имена файлов не превращаются в курсив (жалобы 5, 18.12).
 *
 * Форматтер ответов платформы (`adapters/bitrix24/reply-format.ts`) читает `_текст_` как курсив
 * и проверяет соседние знаки через `\w` БЕЗ флага `u`: кириллическая буква «словом» не считается.
 * Поэтому в `K:/produkciya/2_Контрактная продукция/7 ПромоСувениры_Болотин/…` пара подчёркиваний
 * открывает курсив, и сотрудник видит `[i]…[/i]` посреди пути. Платформу не правим: перед
 * отправкой находим ровно те пары, которые платформа сочтёт курсивом, а по смыслу это не курсив
 * (рядом с подчёркиванием буква или цифра), и берём весь путь или имя в `[code]…[/code]`:
 * готовые блоки кода форматтер пропускает без преобразований. Настоящий курсив (`_слово_` с
 * пробелом или знаком снаружи) не трогается; блоки кода и заборы не меняются (повтор безвреден).
 */

/** Курсив с подчёркиваниями ровно в том виде, как его читает платформа (флаг `u` не ставить). */
const PLATFORM_ITALIC = /(?<![\w_])_(?=[^\s_])([^_\n]+?)(?<=[^\s_])_(?![\w_])/g;
/** Буква, цифра или подчёркивание (в смысле Юникода). */
const WORD_CHAR = /[\p{L}\p{N}_]/u;
/** Уже готовый блок кода платформы и забор. */
const CODE_REGION = /\[code\][\s\S]*?\[\/code\]|```[\s\S]*?```/giu;
/** Начало пути с диском: `K:/`, `C:\`. */
const DRIVE_START = /(?<![\p{L}\p{N}])[A-Za-z]:[\\/]/u;
/** Сколько проходов по строке (каждый защищает один путь; предел от зацикливания). */
const MAX_PASSES = 20;
/** Метки готовых блоков платформы: служебные знаки, в тексте их быть не должно. */
/** Знак маски (не буква, не цифра, не граница слова платформы). */
const MASK_CHAR = '\u0001';
const TAG_OPEN = '[code]';
const TAG_CLOSE = '[/code]';

/** Окружение строки: что вокруг пути стоит вплотную (обратные кавычки, `**`) и уйдёт с ним. */
function hugged(line: string, start: number, end: number): [number, number] {
  let from = start;
  let to = end;
  for (const mark of ['`', '**']) {
    const left = line.slice(from - mark.length, from);
    if (left === mark && line.slice(to, to + mark.length) === mark) {
      from -= mark.length;
      to += mark.length;
    }
  }
  return [from, to];
}

/** Пара обратных кавычек или `**`: внутри них путь с пробелами остаётся одним целым. */
const QUOTE_PAIRS: readonly RegExp[] = [/`([^`\n]+)`/gu, /\*\*([^*\n]+)\*\*/gu];
/** Слово, закрывающее имя файла: расширение, за ним допустимы знаки препинания. */
const EXTENSION_TOKEN = /\.[A-Za-z0-9]{2,5}[.,;:!?)»"']*$/u;
/** Конец предложения: путь за ним не продолжается. */
const SENTENCE_END = /[.!?]\s/u;
/** Сколько слов после закрывающего `_` просматривается в поиске расширения файла. */
const MAX_PATH_TOKENS = 15;
/** Знаки по краям слова, которые к пути не относятся. */
const EDGE_OPEN = /^[(«"'\[]+/u;
const EDGE_CLOSE = /[.,;:!?)»"'\]]+$/u;

/** Содержимое пары кавычек или `**`, внутри которого лежат обе границы пары `_`. */
function quotedUnit(line: string, open: number, close: number): [number, number] | undefined {
  for (const pair of QUOTE_PAIRS) {
    for (const match of line.matchAll(pair)) {
      const from = match.index + (match[0].length - (match[1]?.length ?? 0)) / 2;
      const to = from + (match[1]?.length ?? 0);
      if (from <= open && close < to) return [from, to];
    }
  }
  return undefined;
}

/** Начало слова (после пробела) для позиции. */
function tokenStart(line: string, at: number): number {
  let index = at;
  while (index > 0 && !/[\s\u0001]/u.test(line.charAt(index - 1))) index -= 1;
  return index;
}

/** Конец слова (до пробела) для позиции. */
function tokenEnd(line: string, at: number): number {
  let index = at;
  while (index < line.length && !/[\s\u0001]/u.test(line.charAt(index))) index += 1;
  return index;
}

/** Путь с диском слева в той же фразе: начало блока переносится на `K:/`. */
function driveStart(line: string, open: number): number | undefined {
  const head = line.slice(0, open);
  const hits = [...head.matchAll(new RegExp(DRIVE_START.source, 'gu'))];
  const last = hits.at(-1);
  if (last === undefined) return undefined;
  return SENTENCE_END.test(line.slice(last.index, open)) ? undefined : last.index;
}

/** Конец пути с пробелами: слово с расширением файла после закрывающего `_`. */
function extensionEnd(line: string, from: number): number | undefined {
  let end = tokenEnd(line, from);
  for (let step = 0; step < MAX_PATH_TOKENS; step += 1) {
    if (EXTENSION_TOKEN.test(line.slice(tokenStart(line, end - 1), end))) return end;
    let next = end;
    while (next < line.length && /\s/u.test(line.charAt(next))) next += 1;
    if (next >= line.length) return undefined;
    end = tokenEnd(line, next);
  }
  return undefined;
}

/**
 * Единица для защиты вокруг ложного курсива `[open, close]`: содержимое кавычек, иначе слова от
 * открывающего до закрывающего `_` (границы - пробелы, начало и конец строки); путь с диском
 * слева берётся до слова с расширением файла.
 */
function protectedUnit(line: string, open: number, close: number): [number, number] {
  const quoted = quotedUnit(line, open, close);
  if (quoted !== undefined) return quoted;
  let start = tokenStart(line, open);
  let end = tokenEnd(line, close);
  const drive = driveStart(line, open);
  if (drive !== undefined) {
    start = drive;
    end = extensionEnd(line, close) ?? end;
  }
  const body = line.slice(start, end);
  start += EDGE_OPEN.exec(body)?.[0].length ?? 0;
  end -= EDGE_CLOSE.exec(line.slice(start, end))?.[0].length ?? 0;
  return [start, end];
}

/** Первая пара, которую платформа прочтёт как курсив, а по смыслу это часть слова или пути. */
function falseItalic(line: string): [number, number] | undefined {
  for (const match of line.matchAll(PLATFORM_ITALIC)) {
    const open = match.index;
    const close = open + match[0].length - 1;
    const before = line.charAt(open - 1);
    const after = line.charAt(close + 1);
    const inside = open > 0 && WORD_CHAR.test(before);
    const outside = close + 1 < line.length && WORD_CHAR.test(after);
    if (inside || outside) return [open, close];
  }
  return undefined;
}

/** Маска готовых блоков кода: платформа их не разбирает, значит и мы их не ищем. */
function masked(line: string): string {
  return line.replace(CODE_REGION, (region) => MASK_CHAR.repeat(region.length));
}

/** Строка, в которой пути с ложным курсивом взяты в блок кода. */
function protectLine(line: string): string {
  let current = line;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const view = masked(current);
    const hit = falseItalic(view);
    if (hit === undefined) return current;
    const [start, end] = protectedUnit(view, hit[0], hit[1]);
    if (end <= start) return current;
    const [from, to] = hugged(current, start, end);
    // Знаки вокруг пути (`**`, обратные кавычки) уходят: внутри блока кода они были бы видны.
    const path = current.slice(start, end);
    current = `${current.slice(0, from)}${TAG_OPEN}${path}${TAG_CLOSE}${current.slice(to)}`;
  }
  return current;
}

/** Текст, в котором пути и имена файлов с `_` защищены от курсива платформы. */
export function protectPathUnderscores(text: string): string {
  if (!text.includes('_')) return text;
  const parts: string[] = [];
  let last = 0;
  for (const region of text.matchAll(CODE_REGION)) {
    parts.push(protectPlain(text.slice(last, region.index)), region[0]);
    last = region.index + region[0].length;
  }
  parts.push(protectPlain(text.slice(last)));
  return parts.join('');
}

/** Обычный текст между блоками кода: построчно. */
function protectPlain(plain: string): string {
  return plain.includes('_') ? plain.split('\n').map(protectLine).join('\n') : plain;
}

/** Блок сообщения с защищёнными текстами (значения таблиц платформа не размечает). */
function protectBlock(block: ChatBlock): ChatBlock {
  return block.kind === 'message' ? { ...block, text: protectPathUnderscores(block.text) } : block;
}

/** Сообщение с защищёнными путями; без изменений - тот же объект. */
export function protectMessage(message: ChatMessage): ChatMessage {
  const text = protectPathUnderscores(message.text);
  const lead =
    message.blocksLead === undefined ? undefined : protectPathUnderscores(message.blocksLead);
  const blocks = message.blocks?.map(protectBlock);
  const changed =
    text !== message.text ||
    lead !== message.blocksLead ||
    (blocks?.some((block, index) => block !== message.blocks?.[index]) ?? false);
  if (!changed) return message;
  const copy: ChatMessage = { ...message, text };
  if (lead !== undefined) copy.blocksLead = lead;
  if (blocks !== undefined) copy.blocks = blocks;
  return copy;
}

const INSTALLED = Symbol.for('pragmatika.pathItalicGuard.installed');

/**
 * Поставить защиту путей каналу насоса (тот же объект, что `services.chat`; один раз на объект):
 * `reply` и `updateMessage` защищают тексты перед форматтером платформы.
 */
export function applyPathItalicGuard(chat: ChatChannel): void {
  if (Reflect.get(chat, INSTALLED) === true) return;
  const reply = chat.reply.bind(chat);
  chat.reply = (threadId, message, key) => reply(threadId, protectMessage(message), key);
  const update = chat.updateMessage?.bind(chat);
  if (update !== undefined) {
    chat.updateMessage = (threadId, draftId, message, options) =>
      update(threadId, draftId, protectMessage(message), options);
  }
  Reflect.set(chat, INSTALLED, true);
}
