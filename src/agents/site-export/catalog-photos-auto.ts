import { CancelledError } from '@business-ai/core';
import type { TemplateCellEdit, ToolContext } from '@business-ai/core';
import { listChatFiles } from '../order-calc/chat-file-bytes';
import type { SiteExportDeps } from './deps';
import {
  collectCatalogPhotos,
  DUPLICATE_SKU_REASON,
  distinctNames,
  splitDuplicateSkus,
  withoutBarcodeSku,
  itemKey,
  pdfNamesOf,
  sendCatalogZip,
  type CatalogPhotoRun,
} from './extract-catalog-photos';
import {
  markPhotosTurn,
  markRowsAttempted,
  pendingPhotoRows,
  photoColumns,
  photosSentThisTurn,
  type RowItem,
} from './photo-rows';
import { loadWorkbook, requireWorkbook, saveWorkbook, type LoadedWorkbook } from './template-store';

/** Фото за один автоматический шаг: выше - нагрузка на чат и память (см. CATALOG_PHOTOS_MAX). */
export const AUTO_PHOTOS_MAX = 120;
/** Сколько позиций без фото называется в сообщении сотруднику. */
const NOT_FOUND_LISTED_MAX = 100;

/** Итог автоматической выдачи фото каталога вместе с файлом шаблона. */
export interface AutoPhotosOutcome {
  /** sent - архив отправлен; none_found - в каталоге ничего не нашлось; failed - сбой. */
  status: 'sent' | 'none_found' | 'failed';
  requested: number;
  found: number;
  /** Названия или артикулы позиций без фото. */
  notFound: string[];
  zipFiles: string[];
  /** Готовая строка для итога сотруднику (счёт найдено/нет). */
  message: string;
  /** Книга после записи имён файлов в колонки фото (версия выросла); нет - не менялась. */
  workbook?: LoadedWorkbook | undefined;
}

function label(item: RowItem): string {
  return item.sku ?? item.name ?? `строка ${item.row}`;
}

/** Строка итога: сколько позиций с фото и каких нет. */
export function photosSummaryLine(
  requested: number,
  found: number,
  notFound: readonly string[],
  zipFiles: readonly string[],
): string {
  const listed = notFound.slice(0, NOT_FOUND_LISTED_MAX).join(', ');
  const rest = notFound.length - NOT_FOUND_LISTED_MAX;
  const tail =
    notFound.length === 0
      ? ''
      : `; без фото в каталоге: ${listed}${rest > 0 ? ` и ещё ${rest}` : ''}`;
  const archive = zipFiles.length === 0 ? '' : `, архив ${zipFiles.join(', ')} отправлен`;
  return `Фото из каталога: найдено для ${found} из ${requested} позиций${archive}${tail}.`;
}

/**
 * Фото из PDF-каталога чата по умолчанию (патч 214): если у книги есть колонки фото, в чате есть
 * PDF-каталог и фото в этом ходе ещё не отправлялись, код сам подбирает фото позиций, которые
 * агент записал в книгу, отправляет ZIP, кладёт имена файлов в колонки фото и возвращает
 * итог. Колонок фото нет, каталога нет или позиций нет - `null`, ничего не делается. Сбой не
 * мешает выдать сам шаблон.
 */
export async function autoCatalogPhotos(
  deps: SiteExportDeps,
  context: ToolContext,
  loaded: LoadedWorkbook,
  structure: {
    sheet: string;
    headers: Parameters<typeof photoColumns>[0];
  },
): Promise<AutoPhotosOutcome | null> {
  if (deps.catalogImages === undefined) return null;
  const slots = photoColumns(structure.headers);
  if (slots.size === 0) return null;
  // Каталоги берутся по номеру файла от новых к старым: одинаковые имена при повторной отправке
  // не ошибка, а позиции чаще находятся в самом свежем каталоге (.65).
  const chatFiles = listChatFiles(deps, context.threadId);
  const pdfNames = new Set(pdfNamesOf(chatFiles.map((file) => file.name)));
  const catalogFiles = chatFiles.filter((file) => pdfNames.has(file.name)).reverse();
  const catalogs = catalogFiles.map((file) => file.name);
  if (catalogs.length === 0) return null;
  if (await photosSentThisTurn(deps, context)) return null;
  const pending = await pendingPhotoRows(deps, loaded.id);
  if (pending.length === 0) return null;
  // Одна позиция может стоять в нескольких строках: фото ищется один раз, имена - во все строки.
  const rowsOf = new Map<string, number[]>();
  const items: { sku?: string; name?: string }[] = [];
  const itemOfKey = new Map<string, RowItem>();
  // Один артикул у товаров с разными названиями: фото первого чужому не отдаётся (ложная
  // привязка хуже пропуска), остальные строки идут в «не найдено» с причиной.
  const split = splitDuplicateSkus(pending.map(withoutBarcodeSku));
  const duplicates = split.duplicates.map((entry) => entry.label);
  for (const row of split.items) {
    const item = {
      ...(row.sku === undefined ? {} : { sku: row.sku }),
      ...(row.name === undefined ? {} : { name: row.name }),
    };
    const key = itemKey(item);
    if (!rowsOf.has(key)) {
      rowsOf.set(key, []);
      items.push(item);
      itemOfKey.set(key, row);
    } else {
      // Первая строка без названия, следующая с названием: название берётся у той, где оно есть.
      const known = items.find((entry) => itemKey(entry) === key);
      if (known !== undefined && (known.name ?? '').trim() === '' && item.name !== undefined) {
        known.name = item.name;
      }
    }
    rowsOf.get(key)?.push(row.row);
  }
  try {
    const runs: CatalogPhotoRun[] = [];
    let remaining = items;
    let refusal = '';
    for (const catalog of catalogFiles) {
      if (remaining.length === 0) break;
      const run = await collectCatalogPhotos(
        deps,
        context,
        { fileIndex: catalog.index, items: remaining },
        { maxPhotos: AUTO_PHOTOS_MAX },
      );
      if ('status' in run) {
        refusal = run.message;
        continue;
      }
      runs.push(run);
      const got = new Set(run.found.map((entry) => entry.sku));
      remaining = remaining.filter((item) => !got.has(itemKey(item)));
    }
    if (runs.length === 0) {
      const message = `Фото из каталога не подобраны: ${refusal || 'каталог не прочитан'}.`;
      return { status: 'failed', requested: items.length, found: 0, notFound: [], zipFiles: [], message };
    }
    // Объединённый архив: одни и те же имена из разных каталогов получают суффикс.
    const found = runs.flatMap((run) => run.found);
    const files = runs.flatMap((run) => run.files);
    const names = distinctNames(files);
    let cursor = 0;
    for (const entry of found) {
      for (const photo of entry.photos) {
        photo.fileName = names[cursor] ?? photo.fileName;
        cursor += 1;
      }
    }
    const merged = files.map((file, index) => ({ name: names[index] ?? file.name, bytes: file.bytes }));
    const foundKeys = new Set(found.map((entry) => entry.sku));
    const notFoundKeys = items.map(itemKey).filter((key) => !foundKeys.has(key));
    const notFoundLabels = notFoundKeys.map((key) => {
      const item = itemOfKey.get(key);
      return item === undefined ? key : label(item);
    });
    // Настоящая причина по каждой позиции без фото: сотруднику нужно «почему», а не общий итог.
    // Берётся причина из самого свежего каталога, где позиция искалась.
    const reasonOf = new Map<string, string>();
    for (const run of [...runs].reverse()) {
      for (const entry of run.notFound) reasonOf.set(entry.sku, entry.reason);
    }
    const notFoundDetailed = [
      ...notFoundKeys.map((key, index) => {
        const reason = reasonOf.get(key);
        return `${notFoundLabels[index] ?? key}${reason === undefined ? '' : ` (${reason})`}`;
      }),
      ...duplicates.map((entry) => `${entry} (${DUPLICATE_SKU_REASON})`),
    ];
    notFoundLabels.push(...duplicates);
    const edits = photoEdits(structure, slots, rowsOf, found, notFoundKeys, loaded.record.written);
    let workbook: LoadedWorkbook | undefined;
    if (edits.length > 0) {
      const written = await requireWorkbook(deps).writeCells({
        bytes: loaded.bytes,
        edits,
        signal: context.signal,
      });
      if (written.written > 0) {
        const record = {
          fileName: loaded.record.fileName,
          source: loaded.record.source,
          headerRow: loaded.record.headerRow,
          revision: loaded.record.revision + 1,
          written: writtenAfter(loaded.record.written, edits),
          ...(loaded.record.sizeUnresolved === undefined
            ? {}
            : { sizeUnresolved: loaded.record.sizeUnresolved }),
        };
        await saveWorkbook(
          deps,
          loaded.id,
          { ...record, bytes: written.bytes },
          loaded.record.revision,
          context.threadId,
        );
        workbook = await loadWorkbook(deps, loaded.id);
      }
    }
    const zipFiles =
      merged.length === 0
        ? []
        : await sendCatalogZip(
            deps,
            context,
            {
              catalog: catalogs.join('+'),
              files: merged,
              found,
              notFound: runs.flatMap((run) => run.notFound),
              skipped: runs[0]?.skipped ?? { ambiguous: 0, unusable: 0, noText: 0 },
            },
            `site-photos-auto:${loaded.id}`,
          );
    await markRowsAttempted(deps, loaded.id, pending.map((row) => row.row));
    await markPhotosTurn(deps, context);
    deps.fileLog?.('site_photos_auto', {
      requested: items.length,
      found: found.length,
      notFound: notFoundKeys.length,
    });
    return {
      status: merged.length === 0 ? 'none_found' : 'sent',
      requested: items.length + duplicates.length,
      found: found.length,
      notFound: notFoundLabels,
      zipFiles,
      message:
        photosSummaryLine(
          items.length + duplicates.length,
          found.length,
          notFoundDetailed,
          zipFiles,
        ) +
        [...new Set(runs.flatMap((run) => run.readWarnings))].map((text) => ` ${text}`).join(''),
      workbook,
    };
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    deps.fileLog?.('site_photos_auto_failed', { requested: items.length });
    return {
      status: 'failed',
      requested: items.length,
      found: 0,
      notFound: [],
      zipFiles: [],
      message: 'Фото из каталога не подобраны из-за сбоя: файл шаблона выдан без архива фото.',
    };
  }
}

/** Правка ячейки фото с её ссылкой (для учёта записанных ячеек). */
type PhotoEdit = TemplateCellEdit & { letter: string };

/** Ячейки, записанные агентом, после правок фото: очищенные из списка уходят. */
function writtenAfter(written: readonly string[], edits: readonly PhotoEdit[]): string[] {
  const refOf = (edit: PhotoEdit): string => `${edit.sheet}!${edit.letter}${edit.row}`;
  const cleared = new Set(edits.filter((edit) => edit.value === '').map(refOf));
  const set = edits.filter((edit) => edit.value !== '').map(refOf);
  return [...new Set([...written, ...set])].filter((ref) => !cleared.has(ref));
}

/**
 * Имена файлов - в колонки фото найденных позиций; у позиций без фото очищаются только ячейки,
 * которые записал сам агент (модель могла назвать файлы, которых в каталоге нет).
 */
function photoEdits(
  structure: { sheet: string },
  slots: ReturnType<typeof photoColumns>,
  rowsOf: ReadonlyMap<string, number[]>,
  found: CatalogPhotoRun['found'],
  notFoundKeys: readonly string[],
  written: readonly string[],
): PhotoEdit[] {
  const writtenSet = new Set(written);
  const edits: PhotoEdit[] = [];
  for (const entry of found) {
    for (const row of rowsOf.get(entry.sku) ?? []) {
      for (const photo of entry.photos) {
        const header = slots.get(photo.slot);
        if (header === undefined) continue;
        edits.push({ sheet: structure.sheet, row, letter: header.letter, value: photo.fileName });
      }
    }
  }
  for (const key of notFoundKeys) {
    for (const row of rowsOf.get(key) ?? []) {
      for (const header of slots.values()) {
        if (writtenSet.has(`${structure.sheet}!${header.letter}${row}`)) {
          edits.push({ sheet: structure.sheet, row, letter: header.letter, value: '' });
        }
      }
    }
  }
  return edits;
}
