import { DomainError, safeCell } from '@business-ai/core';
import { labelled } from '../../chat-layout';
import { SHORTLIST_ARTICLES_MAX } from '../../kit/domain/shortlist-articles';
import { shortlistReasonText } from '../../kit/domain/shortlist-reason';
import {
  isExcludedEntry,
  type ShortlistEntry,
  type ShortlistProposal,
} from '../../kit/domain/shortlist';
import type { TableCell, TableSheet } from '@business-ai/core';
import type { OrderCalcDeps } from './deps';
import { SUMMARY_FILE_FORMAT } from './deps';
import { requestLabel } from './request-title';
import {
  DEFAULT_REQUEST_LABEL,
  FOUND_LABEL,
  GOODS_UNCHECKED_NOTE,
  OFFERING_LABELS,
  SITE_BLOCKED_NOTES,
  UNCHECKED_NOTES,
  foundOnSites,
  isContractSelection,
  kindsText,
  noArticlesText,
  offeringFields,
  shownArticleText,
  shownArticles,
  siteTermsParts,
} from './shortlist-message';
import {
  comparedCountOf,
  contactsText,
  leadTimeText,
  siteOf,
  sourceLabel,
  webContactsText,
  webMatchWarning,
} from './shortlist-message';

/**
 * Файл Excel с полной таблицей шорт-листа (этап 113; решение владельца 08.12 - файл остаётся):
 * карточки в чате показывают до трёх артикулов, а здесь все артикулы и предложения. Столбцы -
 * те же элементы ТЗ п.9, что и строка в чате: «Стоимость», «Минимальная цена», «Рейтинг» и
 * «Город» убраны (patch-142). Таблицу строит код; контакты поставщиков уходят только менеджеру
 * в чат и в модель не идут. Оформление - общий слой xlsx проекта (экспортёр за портом).
 */

type Entry = ShortlistProposal['entries'][number];

/** Имя листа с таблицей и листа со сведениями о заявке (в Excel имя листа - до 31 знака). */
export const SHORTLIST_SHEET_NAME = 'Шорт-лист';
export const SHORTLIST_INFO_SHEET_NAME = 'Заявка';
/** Префикс имени файла: «Шорт-лист_<номер заявки>.xlsx». */
const FILE_NAME_PREFIX = 'Шорт-лист_';
/** Символы, недопустимые в имени файла на портале и в файловых системах. */
export const FILE_NAME_FORBIDDEN = /[\\/:*?"<>|\s]+/gu;
/** Разделитель нескольких значений в одной ячейке: перенос строки. */
const CELL_SEPARATOR = '\n';
/** Пустое сведение в таблице (решение владельца 28.10: все колонки ТЗ заполнены всегда). */
const NO_DATA = 'нет данных';

/** Столбцы таблицы в порядке показа. */
export const SHORTLIST_COLUMNS = [
  '№',
  'Поставщик',
  'Источник',
  'Срок',
  'Контакты',
  'Сайт',
  'Пометки',
  // Порядок прежних столбцов задан владельцем: новые (п.9, 01.12.2026) стоят после них.
  'Вид',
  'Артикулы',
  OFFERING_LABELS[0][1],
  OFFERING_LABELS[1][1],
  'Почему в списке',
] as const;

/**
 * Пометки строки: «товары не проверены» (patch-142) и предупреждение о совпадении данных из
 * интернета. Пометок «не проверено» и «нет контактов» в шорт-листе нет (решение владельца
 * 28.10), как и в сообщении.
 */
function notesCell(entry: Entry): string {
  const warning = webMatchWarning(entry);
  return [
    ...(entry.goodsUnchecked === true ? [GOODS_UNCHECKED_NOTE] : []),
    ...(warning === undefined ? [] : [warning]),
  ].join(CELL_SEPARATOR);
}

function orNoData(value: string): string {
  return value.trim() === '' ? NO_DATA : value;
}

/**
 * Артикулы (строки прайса или цены со страницы), по одному на строку ячейки - те же, что в чате
 * (`shownArticles`). Строк нет: у готовой продукции - «нет данных», товары не проверены - так и
 * сказано, у других видов ячейка пустая.
 */
function articlesCell(entry: Entry, readyGoods: boolean): string {
  const articles = shownArticles(entry);
  if (articles.length === 0) return noArticlesText(entry) ?? '';
  return articles
    .slice(0, SHORTLIST_ARTICLES_MAX)
    .map((article) =>
      shownArticleText(article, article.price.currency, { description: true, readyGoods }),
    )
    .join(CELL_SEPARATOR);
}

/** Поля предложений вида строками ячейки; у других видов ячейка пустая. */
function offeringsCell(entry: Entry, kind: (typeof OFFERING_LABELS)[number][0]): string {
  if (entry.kinds?.includes(kind) !== true) return '';
  return offeringFields(entry, kind, { description: true })
    .flatMap((field) => labelled(field.label, field.values))
    .join(CELL_SEPARATOR);
}

/** Найденное на сайтах; проверка не закончена или сайт закрыт заглушкой - так и написано. */
function foundCell(entry: Entry): string {
  const note =
    entry.unchecked === undefined ? '' : `не проверено: ${UNCHECKED_NOTES[entry.unchecked]}`;
  // patch-147: сайт отдал заглушку защиты от роботов - сотрудник смотрит сам.
  const blocked = entry.siteBlocked === undefined ? '' : SITE_BLOCKED_NOTES[entry.siteBlocked];
  const terms = siteTermsParts(entry).map((part) => part.text);
  const notes = [note, blocked].filter((text) => text !== '');
  return [...foundOnSites(entry), ...terms, ...notes].join(CELL_SEPARATOR);
}

/** Телефон в начале ячейки («+7 843 …»): это не формула, апостроф ему не нужен. */
const PHONE_START = /^\+\d[\d ()-]{9,}(?=$|[,;\s])/u;

/**
 * Ячейка, которая не станет формулой. Сервис выгрузки сам пишет строки текстом; это второй слой:
 * названия, контакты, сроки и описания в таблице - чужие тексты.
 */
export function textCell(cell: TableCell): TableCell {
  return typeof cell === 'string' && PHONE_START.test(cell) ? cell : safeCell(cell);
}

/** Строка таблицы одного поставщика; пустое сведение колонок ТЗ - «нет данных». */
function entryRow(entry: Entry, index: number, readyGoods: boolean): TableCell[] {
  return [
    index + 1,
    entry.name,
    entry.sources.map((source) => sourceLabel(source)).join(', '),
    orNoData(leadTimeText(entry)),
    orNoData(contactsText(entry) || webContactsText(entry)),
    siteOf(entry)?.text ?? '',
    notesCell(entry),
    kindsText(entry.kinds, entry.kindUndetermined),
    articlesCell(entry, readyGoods),
    offeringsCell(entry, 'contract'),
    offeringsCell(entry, 'branding'),
    entry.reason ?? shortlistReasonText(entry, false),
  ].map(textCell);
}

/** Дата заявки (дд.мм.гггг) из `createdAt`; нечитаемая дата - как есть. */
function dateText(createdAt: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/u.exec(createdAt);
  return match === null ? createdAt : `${match[3]}.${match[2]}.${match[1]}`;
}

/**
 * Листы файла: «Шорт-лист» (по строке на поставщика) и «Заявка» (название, дата, сколько
 * кандидатов сравнено). Чистая функция: время берётся из шорт-листа.
 */
export function buildShortlistSheets(
  proposal: ShortlistProposal,
  label: string = DEFAULT_REQUEST_LABEL,
  include: (entry: ShortlistEntry) => boolean = () => true,
): TableSheet[] {
  // Отклонённые сотрудником («1 и 2 не подходят») в файл не идут; номера остаются как в чате.
  const listed = proposal.entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => !isExcludedEntry(proposal, entry));
  // `include` сужает состав файла (досье берёт только поставщиков из базы), номера прежние.
  const visible = listed.filter(({ entry }) => include(entry));
  const shown = visible.length;
  const info: TableCell[][] = [
    ['Заявка', textCell(label)],
    ['Дата', dateText(proposal.createdAt)],
    ['Поставщиков в списке', shown],
    ...(comparedCountOf(proposal) !== undefined && comparedCountOf(proposal) !== listed.length
      ? [['Сравнено кандидатов', comparedCountOf(proposal) ?? shown]]
      : []),
  ];
  // Столбец найденного на сайтах есть, только когда есть что показать: функция с ним по
  // умолчанию выключена, и пустой столбец выглядел бы как «искали и не нашли».
  const found = visible.map(({ entry }) => foundCell(entry));
  const hasFound = found.some((text) => text !== '');
  return [
    {
      name: SHORTLIST_SHEET_NAME,
      columns: hasFound ? [...SHORTLIST_COLUMNS, FOUND_LABEL] : SHORTLIST_COLUMNS,
      rows: visible.map(({ entry, index }, row) => [
        ...entryRow(entry, index, isContractSelection(proposal.supplyKind?.kind)),
        ...(hasFound ? [textCell(found[row] ?? '')] : []),
      ]),
    },
    { name: SHORTLIST_INFO_SHEET_NAME, columns: ['Параметр', 'Значение'], rows: info },
  ];
}

/** Имя файла «Шорт-лист_<название заявки>.xlsx»; недопустимые знаки названия заменены на «_». */
export function shortlistFileName(label: string = DEFAULT_REQUEST_LABEL): string {
  const safe = label.replace(FILE_NAME_FORBIDDEN, '_');
  return `${FILE_NAME_PREFIX}${safe}.${SUMMARY_FILE_FORMAT}`;
}

/** Итог отправки файла; ход от него не зависит. */
export type ShortlistXlsxOutcome = 'sent' | 'disabled' | 'empty' | 'unavailable' | 'failed';

type XlsxDeps = Pick<OrderCalcDeps, 'tableExporter' | 'chat' | 'log' | 'shortlistXlsxEnabled'> &
  Partial<Pick<OrderCalcDeps, 'state' | 'requests'>>;

/** Будет ли отправлен файл: только тогда сообщение может ссылаться на него. */
export function isXlsxPlanned(
  deps: Pick<OrderCalcDeps, 'tableExporter' | 'shortlistXlsxEnabled'>,
): boolean {
  return deps.shortlistXlsxEnabled !== false && deps.tableExporter !== undefined;
}

/** Файл обещан в сообщении, но не отправлен. */
export const XLSX_NOT_SENT_NOTE =
  'Файл Excel с полным списком отправить не удалось: в сообщении выше показано не всё.';

/**
 * Отправить в тред менеджера файл Excel с шорт-листом. Не бросает: выгрузка недоступна или
 * упала - файла нет, в журнал событие, карточки в чате остаются (менеджер не остаётся без
 * шорт-листа из-за вспомогательного файла). Вызывать после сообщения с шорт-листом.
 */
export async function sendShortlistXlsx(
  deps: XlsxDeps,
  threadId: string,
  proposal: ShortlistProposal,
  key: string,
): Promise<ShortlistXlsxOutcome> {
  if (deps.shortlistXlsxEnabled === false) return 'disabled';
  if (proposal.entries.length === 0) return 'empty';
  if (deps.tableExporter === undefined) {
    deps.log?.('shortlist_xlsx_unavailable', { requestId: proposal.requestId });
    return 'unavailable';
  }
  try {
    // Название заявки вместо id и в файле: сотрудник ищет файл по продукции, а не по хэшу.
    const label =
      deps.state === undefined || deps.requests === undefined
        ? undefined
        : await requestLabel({ state: deps.state, requests: deps.requests }, proposal.requestId);
    const file = await deps.tableExporter.export(
      buildShortlistSheets(proposal, label),
      SUMMARY_FILE_FORMAT,
      shortlistFileName(label),
    );
    await deps.chat.sendFile(
      threadId,
      { name: file.fileName, mimeType: file.mimeType, content: file.bytes },
      `${key}:xlsx`,
    );
    return 'sent';
  } catch (error) {
    const code = error instanceof DomainError ? error.code : 'error';
    deps.log?.('shortlist_xlsx_failed', { requestId: proposal.requestId, code });
    return 'failed';
  }
}
