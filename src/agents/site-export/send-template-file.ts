import { z } from 'zod';
import { localDateKey } from '@business-ai/core';
import { DEFAULT_BUSINESS_TIMEZONE } from '../../kit/domain/monitoring';
import { defineTool, turnPredecessor } from '@business-ai/core';
import { assertEmployeeChatTurn } from '@business-ai/core';
import type { TemplateStructure } from '@business-ai/core';
import type { SiteExportDeps } from './deps';
import { indexSheet } from './fill-plan';
import { readFillAttempt, readTransferAttempt } from './photo-rows';
import { readTurnSends, recordSend } from './send-ledger';
import { sizeUnresolvedLabels, sizeUnresolvedWarning } from './size-unresolved';
import { loadWorkbook, requireWorkbook, WORKBOOK_MIME } from './template-store';
import { autoCatalogPhotos } from './catalog-photos-auto';

/** Предел длины имени файла без расширения. */
export const SEND_FILE_NAME_MAX_CHARS = 80;
/** Предел текста сопроводительной подписи. */
const COMMENT_MAX_CHARS = 500;
const XLSX_EXTENSION = /\.xlsx$/i;
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u001F\u007F<>:"|?*\\/]/g;

const inputSchema = z.object({
  workbookId: z.string().min(1),
  /** Имя файла для сотрудника, можно без расширения. Не задано - осмысленное имя по умолчанию. */
  fileName: z.string().optional(),
  /** Короткая подпись к файлу (необязательно). */
  comment: z.string().max(COMMENT_MAX_CHARS).optional(),
});

const outputSchema = z.object({
  /** true только после того, как чат принял файл. */
  delivered: z.boolean(),
  fileName: z.string(),
  revision: z.number().int(),
  sizeBytes: z.number().int(),
  /** Листов в отданном файле: должны остаться все. */
  sheets: z.number().int(),
  /** true: эта версия уже выдана в этом ходе, файл повторно НЕ отправлен. */
  alreadySent: z.boolean(),
  /** Сколько файлов выдано в этом ходе сотрудника (с этой выдачей): видно повтор. */
  sendsThisRequest: z.number().int(),
  /**
   * Позиции, у которых размер упаковки не записан (порядок Ш×В×Г неясен или запись не разобрана),
   * по всем вызовам fillTemplateRows этой книги. Есть только когда такие позиции есть.
   */
  sizeUnresolved: z.array(z.string()).optional(),
  /** Готовые предупреждения для итогового сообщения: перенеси их в «Предупреждения» как есть. */
  warnings: z.array(z.string()).optional(),
  /** Причина, по которой файл не отправлен (delivered=false): передай сотруднику как есть. */
  message: z.string().optional(),
  /** Итог по самой книге: строки с названием, диапазон и строки не из последней попытки. */
  book: z
    .object({
      filledRows: z.number().int(),
      firstRow: z.number().int(),
      lastRow: z.number().int(),
      extraRows: z.array(z.number().int()),
      summary: z.string(),
    })
    .optional(),
  /**
   * Фото из PDF-каталога, выданные кодом вместе с файлом (колонки фото в шаблоне, каталог в чате):
   * сколько позиций с фото, какие без, отправлен ли архив. Только когда шаг выполнялся.
   */
  photos: z
    .object({
      status: z.enum(['sent', 'none_found', 'failed']),
      requested: z.number().int(),
      found: z.number().int(),
      notFound: z.array(z.string()),
      zipFiles: z.array(z.string()),
      message: z.string(),
    })
    .optional(),
});

/** Причина отказа отправить книгу, в которую после попытки заполнения ничего не записано. */
export const UNFILLED_SEND_MESSAGE =
  'Файл не отправлен: в этом запросе пытались заполнить книгу, но в неё ничего не записано. ' +
  'Проверь ответы переноса или записи (причины отказа) и повтори с исправленными ' +
  'параметрами; если заполнить не получилось, скажи сотруднику об этом и о причине. Чистый ' +
  'шаблон без заполнения отправляется по просьбе сотрудника.';

/** Служебные строки итогов в книге: это не позиции. */
// Только «Итого»/«Всего» с необязательным двоеточием и числом: «Итого-комплект» - честное название.
const SERVICE_ROW_NAME = /^\s*(?:итого|всего)\s*:?\s*\d*\s*$/iu;

/** Сколько номеров строк называем в причине отказа. */
const PROBLEM_ROWS_SHOWN = 10;

function rowsText(rows: readonly number[]): string {
  const shown = rows.slice(0, PROBLEM_ROWS_SHOWN).join(', ');
  return rows.length > PROBLEM_ROWS_SHOWN ? `${shown} и др.` : shown;
}

/**
 * Сверка книги с учётом переноса этого хода (срочная 71): у одной строки источника ровно одна
 * строка книги; после нескольких попыток переноса в книге нет строк не из последней попытки;
 * служебных строк («Итого») нет. Не сошлось - причина для сотрудника, файл не отправляется.
 */
export function bookIntegrityProblem(
  structure: TemplateStructure,
  attempt: {
    attempt: number;
    rows: readonly number[];
    pairs: ReadonlyArray<readonly [number, number]>;
    startRow?: number | undefined;
  },
  written: ReadonlySet<string>,
): { message: string; rows: number[] } | null {
  const seen = new Map<number, number[]>();
  for (const [source, row] of attempt.pairs) seen.set(source, [...(seen.get(source) ?? []), row]);
  const doubled = [...seen.entries()].filter(([, rows]) => rows.length > 1);
  if (doubled.length > 0) {
    return {
      message:
        `Файл не отправлен: в книге по две строки от одной строки источника (источник ` +
        `${doubled.map(([source]) => source).slice(0, PROBLEM_ROWS_SHOWN).join(', ')}). ` +
        'Перенеси прайс заново одним вызовом и проверь книгу.',
      rows: doubled.flatMap(([, rows]) => rows),
    };
  }
  // Одна строка книги принадлежит одной строке источника.
  const owners = new Map<number, number>();
  const shared: number[] = [];
  for (const [source, row] of attempt.pairs) {
    if (owners.has(row) && owners.get(row) !== source) shared.push(row);
    owners.set(row, source);
  }
  if (shared.length > 0) {
    return {
      message:
        `Файл не отправлен: в строки книги (${rowsText(shared)}) записаны позиции из разных ` +
        'строк источника, часть позиций затёрта. Перенеси прайс заново одним вызовом.',
      rows: shared,
    };
  }
  if (structure.examplesTruncated || structure.nameColumn === null) return null;
  const index = indexSheet(structure, false);
  const service: number[] = [];
  const stale: number[] = [];
  const own = new Set(attempt.rows);
  // Остатками прежних попыток считаются только строки с меткой «записано агентом», не ниже
  // начала переноса: примеры шаблона сотрудника, ручные строки и строки прошлых ходов не в счёт.
  const staleFrom =
    attempt.startRow ?? (attempt.rows.length === 0 ? 0 : Math.min(...attempt.rows));
  for (const ref of index.values.keys()) {
    const match = /^([A-Z]+)(\d+)$/.exec(ref);
    if (match === null || match[1] !== structure.nameColumn) continue;
    const row = Number(match[2]);
    if (row <= structure.headerRow) continue;
    if (SERVICE_ROW_NAME.test(String(index.values.get(ref) ?? ''))) service.push(row);
    else if (
      attempt.attempt > 1 &&
      !own.has(row) &&
      row >= staleFrom &&
      written.has(`${structure.sheet}!${match[1]}${row}`)
    ) {
      stale.push(row);
    }
  }
  if (service.length > 0) {
    return {
      message:
        `Файл не отправлен: в книге служебные строки (${rowsText(service)}), это не позиции.`,
      rows: service,
    };
  }
  if (stale.length > 0) {
    stale.sort((a, b) => a - b);
    return {
      message:
        `Файл не отправлен: в книге строки (${rowsText(stale)}) не из последней попытки ` +
        'переноса: остались от прежних попыток. Перенеси прайс заново.',
      rows: stale,
    };
  }
  return null;
}

/** Предел номеров строк в предупреждении об остатках. */
const EXTRA_ROWS_SHOWN = 20;

interface BookSummary {
  filledRows: number;
  firstRow: number;
  lastRow: number;
  extraRows: number[];
  summary: string;
}

/**
 * Итог по самой книге перед отправкой (код, не счётчики попытки): сколько строк с названием
 * заполнено и в каком диапазоне; строки не из последней попытки переноса этого хода (остатки)
 * называются отдельно и записанными не считаются. Список строк обрезан сервисом - итога нет.
 */
export function summarizeBook(
  structure: TemplateStructure,
  attemptRows: readonly number[] | null,
): BookSummary | null {
  if (structure.examplesTruncated || structure.nameColumn === null) return null;
  const index = indexSheet(structure, false);
  const rows = [...index.values.keys()]
    .flatMap((ref) => {
      const match = /^([A-Z]+)(\d+)$/.exec(ref);
      return match !== null && match[1] === structure.nameColumn ? [Number(match[2])] : [];
    })
    .filter((row) => row > structure.headerRow)
    .sort((a, b) => a - b);
  if (rows.length === 0) return null;
  const known = attemptRows === null ? null : new Set(attemptRows);
  const extraRows = known === null ? [] : rows.filter((row) => !known.has(row));
  const first = rows[0] ?? 0;
  const last = rows[rows.length - 1] ?? 0;
  const owned = rows.length - extraRows.length;
  return {
    filledRows: rows.length,
    firstRow: first,
    lastRow: last,
    extraRows,
    summary:
      `В книге заполнено строк с названием: ${rows.length} (строки ${first}-${last})` +
      (extraRows.length === 0 ? '.' : `, из них последней попыткой переноса записано ${owned}.`),
  };
}

/** Имя файла: без запрещённых знаков, с расширением .xlsx. */
export function templateFileName(raw: string | undefined, fallback: string): string {
  const stem = (raw ?? '')
    .replace(XLSX_EXTENSION, '')
    .replace(FORBIDDEN, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SEND_FILE_NAME_MAX_CHARS)
    .trim();
  return `${stem === '' ? fallback : stem}.xlsx`;
}

/** Выдать сотруднику рабочую книгу целым файлом: все листы и колонки как в шаблоне. */
/** Страниц чтения строк книги сверх первой (защита от зацикливания; 50 x предел сервиса). */
const INSPECT_PAGES_MAX = 50;

/**
 * Строки книги читаются до конца: сервис отдаёт за один inspect ограниченное число строк под
 * шапкой (`examplesTruncated`), и проверка готового файла на 214 строках не доходила до
 * конца (бой site/2508, предупреждение «строки прочитаны не целиком»). Следующая порция - тот
 * же inspect с шапкой на последней прочитанной строке: сервис отдаёт строки ниже неё. Шапка и
 * колонки остаются от первого чтения. Не дочитано (предел страниц, нет продвижения) -
 * `examplesTruncated` остаётся, как раньше.
 */
async function inspectToEnd(
  workbook: ReturnType<typeof requireWorkbook>,
  bytes: Uint8Array,
  first: TemplateStructure,
  signal: AbortSignal | undefined,
): Promise<TemplateStructure> {
  if (!first.examplesTruncated) return first;
  const rows = [...first.exampleRows];
  let truncated = true;
  for (let page = 0; page < INSPECT_PAGES_MAX && truncated; page += 1) {
    const last = rows[rows.length - 1]?.row;
    if (last === undefined) break;
    let next: TemplateStructure;
    try {
      next = await workbook.inspect({ bytes, headerRow: last, sheet: first.sheet, signal });
    } catch {
      break;
    }
    const added = next.exampleRows.filter((row) => row.row > last);
    if (added.length === 0) {
      truncated = false;
      break;
    }
    rows.push(...added);
    truncated = next.examplesTruncated;
  }
  return { ...first, exampleRows: rows, examplesTruncated: truncated };
}

/** Ответ, когда автопоиск фото ничего не нашёл и файл пока не выдан (один файл за ход). */
const HELD_NO_PHOTOS_MESSAGE =
  'Файл пока НЕ отправлен: фото из каталога автоматически не найдены (0 позиций). Если фото ' +
  'нужны, подбери их (sendCatalogPhotos по позициям из книги) и вызови sendTemplateFile ещё раз; ' +
  'если фото не нужны или их нет в каталоге, вызови sendTemplateFile ещё раз без изменений: файл ' +
  'уйдёт как есть. Сотруднику за ход должен уйти один файл шаблона, а не два.';

export const sendTemplateFile = defineTool<
  z.infer<typeof inputSchema>,
  z.infer<typeof outputSchema>,
  SiteExportDeps
>({
  name: 'sendTemplateFile',
  description:
    'Отправить сотруднику (в этот чат) файл рабочей книги workbookId целиком: все 4 листа и ' +
    'все колонки, в том числе незаполненные. Вызывай ОДИН раз за обращение сотрудника, когда ' +
    'всё заполнено и сверено. Та же версия в том же ходе повторно не уходит (alreadySent=true); ' +
    'новая версия после fillTemplateRows уходит, а sendsThisRequest покажет число выдач. ' +
    'Скажи сотруднику «отправил» только если delivered=true; при ошибке файл не доставлен, ' +
    'так и скажи. Если в шаблоне есть колонки фото, а в чате PDF-каталог, код сам отправит ZIP ' +
    'с фото и впишет имена файлов в колонки: счёт найдено/нет придёт в photos и warnings, ' +
    'перенеси его в итог. fileName - осмысленное имя (.xlsx добавится само). Если в ответе есть ' +
    'warnings (например, «Размеры не удалось определить для: ...»), включи их в итоговое ' +
    'сообщение дословно.',
  inputSchema,
  outputSchema,
  // Другое имя или версия - другой файл в чате: после падения процесса повтор только по кнопке.
  replay: 'confirm',
  async execute(input, deps, context) {
    assertEmployeeChatTurn(context);
    const workbook = requireWorkbook(deps);
    const loaded = await loadWorkbook(deps, input.workbookId);
    const previous = await readTurnSends(deps, loaded.id, context.turnNumber);
    // В этом ходе пытались заполнить книгу, а ни одна ячейка не записана: это не результат, а
    // незаполненный шаблон. Чистый шаблон по просьбе (без попытки заполнения) уходит как раньше.
    const fillAttempt = await readFillAttempt(deps, loaded.id);
    if (
      fillAttempt !== null &&
      fillAttempt.turnNumber === context.turnNumber &&
      !fillAttempt.wrote &&
      // Книга заполнена прошлым ходом (есть записанные агентом ячейки): отправка разрешена.
      loaded.record.written.length === 0
    ) {
      deps.fileLog?.('site_template_send_refused_unfilled', {
        revision: loaded.record.revision,
        written: loaded.record.written.length,
      });
      return {
        delivered: false,
        message: UNFILLED_SEND_MESSAGE,
        fileName: loaded.record.fileName,
        revision: loaded.record.revision,
        sizeBytes: loaded.bytes.length,
        sheets: 0,
        alreadySent: false,
        sendsThisRequest: previous?.sends ?? 0,
      };
    }
    const structure = await inspectToEnd(
      workbook,
      loaded.bytes,
      await workbook.inspect({
        bytes: loaded.bytes,
        headerRow: loaded.record.headerRow,
        signal: context.signal,
      }),
      context.signal,
    );
    const today =
      deps.clock === undefined
        ? ''
        : localDateKey(deps.clock.now(), deps.businessTimeZone ?? DEFAULT_BUSINESS_TIMEZONE);
    const originalStem = loaded.record.fileName.replace(XLSX_EXTENSION, '');
    const fallback =
      loaded.record.source === 'chat_file'
        ? `${originalStem} - заполнено`
        : `Шаблон сайта - заполнено${today === '' ? '' : ` ${today}`}`;
    const fileName = templateFileName(input.fileName, fallback);
    // Размеры, которые не удалось записать: предупреждение собирает код по записи книги, а не
    // модель по памяти о прошлых вызовах - итог пишется уже после выдачи файла (решение 15).
    const unresolved = loaded.record.sizeUnresolved ?? [];
    const sizeNotice =
      unresolved.length === 0
        ? {}
        : {
            sizeUnresolved: sizeUnresolvedLabels(unresolved),
            warnings: [sizeUnresolvedWarning(unresolved)],
          };
    const fields = { sizeBytes: loaded.bytes.length, revision: loaded.record.revision };
    // Та же версия уже выдана в этом ходе: второй файл и вторая подпись только засоряют чат.
    if (previous !== null && previous.revision === loaded.record.revision) {
      deps.fileLog?.('site_template_send_skipped', { ...fields, sends: previous.sends });
      return {
        delivered: true,
        fileName,
        revision: loaded.record.revision,
        sizeBytes: loaded.bytes.length,
        sheets: structure.sheets.length,
        alreadySent: true,
        sendsThisRequest: previous.sends,
        ...sizeNotice,
      };
    }
    // Сверка книги с учётом переноса: не сошлось - файл и фото не отправляются.
    const checkedAttempt = await readTransferAttempt(deps, loaded.id);
    if (checkedAttempt !== null && checkedAttempt.turnNumber === context.turnNumber) {
      const problem = bookIntegrityProblem(
        structure,
        checkedAttempt,
        new Set(loaded.record.written),
      );
      if (problem !== null) {
        deps.fileLog?.('site_template_send_refused_integrity', {
          revision: loaded.record.revision,
          attempt: checkedAttempt.attempt,
          rows: problem.rows.slice(0, PROBLEM_ROWS_SHOWN).join(','),
        });
        return {
          delivered: false,
          message: problem.message,
          fileName,
          revision: loaded.record.revision,
          sizeBytes: loaded.bytes.length,
          sheets: structure.sheets.length,
          alreadySent: false,
          sendsThisRequest: previous?.sends ?? 0,
        };
      }
    }
    // Фото из каталога по умолчанию (патч 214): не по слову сотрудника и не по памяти модели.
    // Шаблон с колонками фото и PDF-каталог в чате - ZIP уходит вместе с файлом, имена файлов
    // ложатся в колонки, а счёт найдено/нет попадает в ответ. Сбой фото файл не задерживает.
    const photos = await autoCatalogPhotos(deps, context, loaded, structure);
    // Автопоиск не нашёл ни одного фото: файл без фото не выдаётся первым (потом ушёл бы второй, с
    // фото, и сотрудник получил бы два шаблона за ход, бой site/2508). Модели возвращается
    // причина; повторный вызов в этом же ходе отправит файл как есть (автопоиск ход уже отметил).
    if (photos !== null && photos.status === 'none_found' && photos.requested > 0) {
      deps.fileLog?.('site_template_held_no_photos', { ...fields, requested: photos.requested });
      return {
        delivered: false,
        message: HELD_NO_PHOTOS_MESSAGE,
        fileName,
        revision: loaded.record.revision,
        sizeBytes: loaded.bytes.length,
        sheets: structure.sheets.length,
        alreadySent: false,
        sendsThisRequest: previous?.sends ?? 0,
        photos: {
          status: photos.status,
          requested: photos.requested,
          found: photos.found,
          notFound: photos.notFound,
          zipFiles: photos.zipFiles,
          message: photos.message,
        },
      };
    }
    const current = photos?.workbook ?? loaded;
    const photoNotice =
      photos === null
        ? {}
        : {
            photos: {
              status: photos.status,
              requested: photos.requested,
              found: photos.found,
              notFound: photos.notFound,
              zipFiles: photos.zipFiles,
              message: photos.message,
            },
          };
    const attempt = await readTransferAttempt(deps, loaded.id);
    const transferredNow = attempt !== null && attempt.turnNumber === context.turnNumber;
    const book = summarizeBook(structure, transferredNow ? attempt.rows : null);
    const bookWarnings =
      book === null
        ? []
        : [
            ...(book.extraRows.length === 0
              ? []
              : [
                  `Строки ${book.extraRows.slice(0, EXTRA_ROWS_SHOWN).join(', ')}` +
                    `${book.extraRows.length > EXTRA_ROWS_SHOWN ? ' и др.' : ''} не относятся к ` +
                    'последней попытке переноса прайса (ручная запись, другой источник или ' +
                    'прежняя попытка): записанными переносом их не называй, проверь их.',
                ]),
          ];
    const allWarnings = [
      ...(structure.examplesTruncated && transferredNow
        ? ['Итог по книге не проверен: строки книги прочитаны не целиком (предел разбора).']
        : []),
      ...bookWarnings,
      ...(photos === null ? [] : [photos.message]),
      ...('warnings' in sizeNotice && sizeNotice.warnings !== undefined ? sizeNotice.warnings : []),
    ];
    const notices = {
      ...sizeNotice,
      ...photoNotice,
      ...(book === null ? {} : { book }),
      ...(allWarnings.length === 0 ? {} : { warnings: allWarnings }),
    };
    // Ключ с номером версии, тредом и репликой сотрудника: каждая версия уходит отдельным файлом,
    // новая реплика выдаёт ту же версию снова, а повтор хода (ретрай, возобновление) не задвоит
    // файл. Идентификатор вызова в ключ не входит: рантайм не обязан его давать (без него это
    // «имя + аргументы», одинаковые в каждой реплике), и тогда канал молча отбрасывал повтор.
    const turn = turnPredecessor(context.threadId, context.turnNumber);
    const key = `site-template-file:${loaded.id}:${current.record.revision}:${turn}`;
    try {
      // Подпись кода не добавляем: отчёт о заполнении пишет модель, и два сообщения о том же
      // файле дублировали бы друг друга (автор отчёта один - модель). Подпись есть, только если
      // модель сама передала comment. Ход инструмент не заканчивает (endsTurn нет): итог за
      // моделью.
      const file = { name: fileName, mimeType: WORKBOOK_MIME, content: current.bytes };
      if (input.comment !== undefined) {
        await deps.chat.reply(context.threadId, { text: input.comment }, key);
      }
      await deps.chat.sendFile(context.threadId, file, `${key}:file`);
    } catch (error) {
      deps.fileLog?.('site_template_send_failed', fields);
      throw error;
    }
    const sends = (previous?.sends ?? 0) + 1;
    // Запись после доставки: сбой канала не помечает версию выданной.
    await recordSend(deps, loaded.id, {
      turnNumber: context.turnNumber,
      revision: current.record.revision,
      sends,
    });
    deps.fileLog?.('site_template_sent', { ...fields, sends });
    return {
      delivered: true,
      fileName,
      revision: current.record.revision,
      sizeBytes: current.bytes.length,
      sheets: structure.sheets.length,
      alreadySent: false,
      sendsThisRequest: sends,
      ...notices,
    };
  },
});
