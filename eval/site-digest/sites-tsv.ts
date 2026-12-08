/*
 * Список сайтов набора: строка на сайт, поля через табуляцию:
 *   host <TAB> категория <TAB> запрос1|адрес_выдачи1 <TAB> запрос2|адрес_выдачи2 ...
 * Адрес выдачи необязателен (страница, которую вернул бы поиск по запросу; найдена вручную).
 * Пустые строки и строки с `#` в начале пропускаются.
 */

/** Запрос сотрудника к сайту. */
export interface SiteQuery {
  /** q1, q2... по порядку в строке. */
  id: string;
  text: string;
  /** Страница из выдачи; нет - не указана. */
  hitUrl?: string;
}

/** Сайт набора. */
export interface SiteEntry {
  host: string;
  category: string;
  queries: SiteQuery[];
}

const FIELD_SEPARATOR = '\t';
const QUERY_SEPARATOR = '|';
/** Поля до запросов: хост и категория. */
const HEAD_FIELDS = 2;
const COMMENT_MARK = '#';

/** Разобрать TSV; ошибка формата - исключение с номером строки. */
export function parseSitesTsv(text: string): SiteEntry[] {
  const sites: SiteEntry[] = [];
  text.split('\n').forEach((raw, index) => {
    const line = raw.replace(/\r$/u, '');
    if (line.trim() === '' || line.trimStart().startsWith(COMMENT_MARK)) return;
    const fields = line.split(FIELD_SEPARATOR).map((field) => field.trim());
    const host = (fields[0] ?? '').toLowerCase();
    const category = fields[1] ?? '';
    if (host === '' || !/^[a-z0-9.-]+\.[a-z0-9-]+$/u.test(host)) {
      throw new Error(`sites.tsv:${index + 1}: хост не похож на имя сайта`);
    }
    const queries = fields
      .slice(HEAD_FIELDS)
      .filter((field) => field !== '')
      .map((field, position): SiteQuery => {
        const cut = field.indexOf(QUERY_SEPARATOR);
        const queryText = (cut < 0 ? field : field.slice(0, cut)).trim();
        const hitUrl = cut < 0 ? '' : field.slice(cut + 1).trim();
        if (hitUrl !== '' && !/^https?:\/\//u.test(hitUrl)) {
          throw new Error(`sites.tsv:${index + 1}: адрес выдачи не http(s)`);
        }
        return {
          id: `q${position + 1}`,
          text: queryText,
          ...(hitUrl === '' ? {} : { hitUrl }),
        };
      });
    if (queries.length === 0) throw new Error(`sites.tsv:${index + 1}: нет запросов`);
    sites.push({ host, category, queries });
  });
  return sites;
}
