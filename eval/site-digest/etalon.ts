import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { SUPPLIER_DIGEST_SECTIONS } from '../../src/kit/domain/supplier-digest';
import { DIGEST_QUOTE_MAX_CHARS, DIGEST_QUOTE_MIN_CHARS } from '../../src/supplier-digest';
import { ETALON_FILE, loadPages, loadText } from './corpus';

/*
 * Эталон сайта (etalon.json, пишут люди после записи набора):
 * { host, category, queries: [{ id, text, hitUrl }], sections: { <раздел>: [{ url, quote }] },
 *   absent: [разделы, которых на сайте нет], perQuery: { <id запроса>: [важные разделы] } }
 * `quote` - дословный фрагмент полного очищенного текста страницы (text/<id>.txt) длиной
 * 10-240 знаков, без ФИО, телефонов, почт и ссылок. На раздел 1-4 фрагмента.
 */

/** Фрагментов на раздел эталона. */
export const ETALON_FRAGMENTS_MAX = 4;

const sectionEnum = z.enum(SUPPLIER_DIGEST_SECTIONS);
const fragmentSchema = z.object({ url: z.string().url(), quote: z.string() });

export const etalonSchema = z.object({
  host: z.string(),
  category: z.string(),
  queries: z.array(
    z.object({ id: z.string(), text: z.string(), hitUrl: z.string().optional() }),
  ),
  sections: z.record(sectionEnum, z.array(fragmentSchema).max(ETALON_FRAGMENTS_MAX)),
  absent: z.array(sectionEnum).default([]),
  perQuery: z.record(z.string(), z.array(sectionEnum)).default({}),
});
export type Etalon = z.infer<typeof etalonSchema>;
export type EtalonFragment = z.infer<typeof fragmentSchema>;

/** Пробелы схлопнуты: сравнение фрагментов не зависит от переводов строк. */
export function flatText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** Что нельзя в фрагменте: как в `acceptQuotes` (ссылки, почта) плюс телефоны. */
const FORBIDDEN_IN_FRAGMENT = /\[[^\]]*\]|https?:\/\/|www\.|@|(?:\+7|8)[\s(-]{0,3}\d{3}/iu;

/** Прочитать эталон сайта; файла нет - null. Ошибка формата - исключение. */
export function loadEtalon(siteDirPath: string): Etalon | null {
  const path = join(siteDirPath, ETALON_FILE);
  if (!existsSync(path)) return null;
  return etalonSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/**
 * Проверить эталон по набору: каждый фрагмент стоит дословно (с точностью до пробелов) в
 * полном тексте своей страницы, длина в границах, без ссылок, почт и телефонов, раздел не
 * объявлен отсутствующим. Возвращает список проблем (пусто - эталон годен).
 */
export function checkEtalon(siteDirPath: string, etalon: Etalon): string[] {
  const problems: string[] = [];
  const texts = new Map<string, string>();
  for (const page of loadPages(siteDirPath)) {
    if (page.url === undefined || page.id === undefined) continue;
    const text = loadText(siteDirPath, page.id);
    if (text !== null) texts.set(page.url, flatText(text));
  }
  for (const [section, fragments] of Object.entries(etalon.sections)) {
    if (etalon.absent.some((item) => item === section) && fragments.length > 0) {
      problems.push(`${section}: раздел и в absent, и с фрагментами`);
    }
    fragments.forEach((fragment, index) => {
      const quote = flatText(fragment.quote);
      const where = `${section}[${index}]`;
      if (quote.length < DIGEST_QUOTE_MIN_CHARS || quote.length > DIGEST_QUOTE_MAX_CHARS) {
        problems.push(`${where}: длина ${quote.length} вне 10-240`);
      }
      if (FORBIDDEN_IN_FRAGMENT.test(quote)) problems.push(`${where}: ссылка, почта или телефон`);
      const text = texts.get(fragment.url);
      if (text === undefined) problems.push(`${where}: страницы нет в наборе`);
      else if (!text.includes(quote)) problems.push(`${where}: фрагмента нет в тексте страницы`);
    });
  }
  return problems;
}
