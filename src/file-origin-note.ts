import type { FileSupplierRecord } from './price-file-supplier';

/**
 * R18 (.82): как показать строку шорт-листа, взятую из карточки-раздела диска К. Чистые функции:
 * сообщение шорт-листа только подставляет результат, решение о подписи принято здесь.
 */

/** Откуда строка: файл прайса, раздел для показа и итог разбора файла (нет - не определён). */
export interface FileOriginView {
  file: string;
  section: string;
  supplier?: FileSupplierRecord | undefined;
}

/** Заголовок строки и, если нужно, подпись-основание под ним. */
export interface FileOriginHeading {
  title: string;
  note?: string;
}

/** Первая папка пути: корень диска цен, раздела он не называет. */
const DISK_ROOT_SEGMENTS = 1;
/** Хвост имени папки «_Фамилия»: куратор раздела, а не часть названия товара. */
const CURATOR_SUFFIX = /_[А-ЯЁ][а-яё]+$/u;
/** Номер раздела в начале имени папки: «6 Продукты питания». */
const LEADING_NUMBER = /^\d+[\s._)-]+/u;

/**
 * Раздел для показа сотруднику: самая глубокая папка пути файла без номера в начале и без хвоста
 * «_Фамилия» куратора; имя самого файла не берётся (в нём даты и слова «прайс»). Папок нет -
 * запасное имя (имя карточки).
 */
export function sectionOfFile(sourceFile: string, fallback: string): string {
  const folders = sourceFile.split('/').slice(DISK_ROOT_SEGMENTS, -1);
  for (let at = folders.length - 1; at >= 0; at -= 1) {
    const cleaned = (folders[at] ?? '')
      .replace(CURATOR_SUFFIX, '')
      .replace(LEADING_NUMBER, '')
      .trim();
    if (cleaned !== '') return cleaned;
  }
  return fallback;
}

/** Подпись строки: определённый поставщик, «вероятно» с основанием либо «не указан». */
export function fileOriginHeading(origin: FileOriginView): FileOriginHeading {
  const { supplier } = origin;
  if (supplier === undefined) {
    return { title: `прайс с диска К, раздел ${origin.section}, поставщик не указан` };
  }
  if (supplier.confidence === 'high') return { title: supplier.name };
  return { title: `вероятно, ${supplier.name}`, note: supplier.basis };
}
