import type { ChatBlock, ChatBlockRow, ChatMessage } from '@business-ai/core';

/**
 * Общий вид выдачи списка поставщиков в чате (владелец 11.12: «поставщики для базы»
 * нечитаемы - нужны разделение между поставщиками, жирные названия и подписи полей; одно
 * сообщение вместо двух). Тот же вид, что у карточек шорт-листа (`entryCardBlocks`): строка
 * `[B]N. Название[/B] · пометка`, под ней поля «Подпись: значение», между поставщиками -
 * разделитель.
 *
 * Как это доходит до каналов:
 * - Битрикс24 с вложениями: блоки-карточки; портал сам делит длинный список на сообщения по
 *   разделителям (`buildAttachGroups`), карточка не рвётся. Текст сообщения - откат.
 * - Битрикс24 без вложений (`SHORTLIST_ATTACH_ENABLED=false`): текст, жирное - `**…**` (канал
 *   переводит в `[B]`). Длинный список режется здесь же по границам карточек, не больше
 *   {@link LIST_TEXT_MAX_CHARS} знаков на сообщение: портал резал бы по 4000 знаков посреди
 *   карточки.
 * - MAX (у Прагматики не включён): канал берёт только текст, без разметки и без блоков, и
 *   обрезает после 4000 знаков; деление по карточкам здесь держит и этот предел.
 */

/** Предел текста одного сообщения: меньше 4000 знаков портала и MAX, с запасом на перенос. */
export const LIST_TEXT_MAX_CHARS = 3_800;

/** Поле поставщика: подпись и значение; ссылка делает значение кликабельным. */
export interface SupplierListField {
  label: string;
  value: string;
  link?: string | undefined;
  /** Предупреждение (красным в карточке). */
  alert?: boolean | undefined;
}

/** Поставщик списка: номер показа, название, пометка источника и поля по порядку. */
export interface SupplierListItem {
  number: number;
  name: string;
  /** После названия через «·»: источник, «есть в базе» и т.п. */
  note?: string | undefined;
  fields: readonly SupplierListField[];
  /**
   * Строка над карточкой: начало группы списка («Подтверждено в Челябинске:»). Жирным, до
   * карточки; у остальных карточек группы её нет.
   */
  heading?: string | undefined;
}

/** Список целиком: строка над списком, поставщики, строки под списком. */
export interface SupplierList {
  lead: string;
  items: readonly SupplierListItem[];
  tail?: readonly string[] | undefined;
}

/** Похоже на BB-код портала: «[B]», «[/URL]», «[URL=…]», «[*]». Сноски «[1]» - не код. */
const BB_TAG = /\[(\/?[A-Za-z*][^\]]*)\]/gu;

/** BB-коды и «**» из внешнего текста не должны стать разметкой канала; сноски «[1]» остаются. */
export function plainValue(text: string): string {
  return text.replace(BB_TAG, '($1)').replaceAll('**', '');
}

const filled = (field: SupplierListField): boolean => field.value.trim() !== '';

/** Длиннее этого адрес показывается с «…»: строка карточки читается, ссылка остаётся целой. */
export const SHORT_URL_MAX_CHARS = 60;

/**
 * Адрес для глаз (11.12): без схемы и «www.», путь раскодирован (`%D0%BA…` -> «к…»), без
 * параметров; длиннее {@link SHORT_URL_MAX_CHARS} - обрезан с «…». Ссылка поля остаётся
 * полной. Не разбирается - адрес как есть.
 */
export function shortUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  let path = parsed.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Битая кодировка - путь как есть.
  }
  const host = parsed.hostname.replace(/^www\./u, '');
  const shown = `${host}${path === '/' ? '' : path}`;
  const chars = Array.from(shown);
  return chars.length <= SHORT_URL_MAX_CHARS
    ? shown
    : `${chars.slice(0, SHORT_URL_MAX_CHARS - 1).join('')}…`;
}

/** Адрес нечитаем как есть: с кодировкой `%..` или длиннее предела. */
const unreadableUrl = (url: string): boolean =>
  url.includes('%') || Array.from(url).length > SHORT_URL_MAX_CHARS;

/**
 * Значение поля для показа: нечитаемый адрес-ссылка - коротко, читаемый - как есть (канал сам
 * делает его ссылкой), остальное - без разметки.
 */
function shownValue(field: SupplierListField): string {
  const short = field.link !== undefined && field.value === field.link && unreadableUrl(field.link);
  return plainValue(short ? shortUrl(field.value) : field.value);
}

/**
 * Значение поля текстом. Адрес, показанный коротко, - ссылкой `[URL=…]…[/URL]`: Битрикс24
 * делает её кликабельной, адрес целиком. Короткий адрес совпал с полным - как есть.
 */
function textValue(field: SupplierListField): string {
  const shown = shownValue(field);
  if (field.link === undefined || field.value !== field.link || shown === field.link) return shown;
  return `[URL=${field.link}]${shown}[/URL]`;
}

/** Пометка после названия: « · источник»; нет - пусто. */
function noteOf(item: SupplierListItem): string {
  return item.note === undefined || item.note === '' ? '' : ` · ${plainValue(item.note)}`;
}

/** Карточка поставщика блоками: заголовок жирным, поля таблицей, разделитель. */
export function supplierItemBlocks(item: SupplierListItem): ChatBlock[] {
  const rows: ChatBlockRow[] = item.fields.filter(filled).map((field) => ({
    name: field.label,
    value: shownValue(field),
    ...(field.link === undefined ? {} : { link: field.link }),
    ...(field.alert === true ? { tone: 'alert' as const } : {}),
  }));
  return [
    ...headingBlocks(item),
    { kind: 'message', text: `[B]${item.number}. ${plainValue(item.name)}[/B]${noteOf(item)}` },
    ...(rows.length === 0 ? [] : [{ kind: 'grid' as const, rows }]),
    { kind: 'delimiter' },
  ];
}

/** Карточка поставщика текстом: заголовок жирным (`**`), поля строками с подписью. */
export function supplierItemText(item: SupplierListItem): string {
  const lines = item.fields
    .filter(filled)
    .map((field) => `${field.label}: ${textValue(field)}`);
  const card = [`**${item.number}. ${plainValue(item.name)}**${noteOf(item)}`, ...lines];
  return [...headingText(item), card.join('\n')].join('\n\n');
}

/** Строка группы над карточкой блоками: жирным отдельным сообщением. */
function headingBlocks(item: SupplierListItem): ChatBlock[] {
  const heading = item.heading?.trim() ?? '';
  return heading === '' ? [] : [{ kind: 'message', text: `[B]${plainValue(heading)}[/B]` }];
}

/** Строка группы над карточкой текстом. */
function headingText(item: SupplierListItem): string[] {
  const heading = item.heading?.trim() ?? '';
  return heading === '' ? [] : [`**${plainValue(heading)}**`];
}

/** Части текста не длиннее предела, по границам карточек (карточка длиннее - отдельно). */
function textParts(parts: readonly string[]): string[] {
  const out: string[] = [];
  let current = '';
  for (const part of parts) {
    const next = current === '' ? part : `${current}\n\n${part}`;
    if (current !== '' && next.length > LIST_TEXT_MAX_CHARS) {
      out.push(current);
      current = part;
    } else {
      current = next;
    }
  }
  if (current !== '') out.push(current);
  return out;
}

/**
 * Сообщения выдачи. С вложениями - одно сообщение с карточками (портал сам делит по
 * разделителям), без вложений - текст частями по границам карточек.
 */
export function supplierListMessages(list: SupplierList, attach: boolean): ChatMessage[] {
  const tail = (list.tail ?? []).filter((line) => line.trim() !== '');
  const cards = list.items.map(supplierItemText);
  const text = [list.lead, ...cards, ...tail].join('\n\n');
  if (attach && list.items.length > 0) {
    const blocks: ChatBlock[] = [
      ...list.items.flatMap(supplierItemBlocks),
      ...tail.map((line): ChatBlock => ({ kind: 'message', text: line })),
    ];
    return [{ text, blocks, blocksLead: list.lead }];
  }
  return textParts([list.lead, ...cards, ...tail]).map((part) => ({ text: part }));
}
