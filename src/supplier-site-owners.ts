import { parseRows, type PgClient } from '@business-ai/adapters';
import { z } from 'zod';

import type { SupplierRepository } from './kit/ports/repositories.owned';
import { isPortalHost } from './kit/domain/supplier-registry';
import { isMarketplaceSite } from './kit/domain/marketplace-sites';

/**
 * Чей это сайт (patch-171, проверка принадлежности перед записью в карточку). Сайт карточки
 * сравнивается по хосту целиком, а не по регистрируемому домену: у конструкторов сайтов и
 * площадок под одним доменом живут тысячи компаний (`a.builder.test` и `b.builder.test`), а
 * список таких доменов никогда не полон. Страница или почта - «на сайте карточки», если их
 * хост совпадает с хостом сайта или лежит под ним (`shop.firma.test` под `firma.test`).
 */

/** Путь адреса, который ещё означает «весь сайт»: корень и главная страница. */
const ROOT_PATH = /^\/(?:index\.(?:html?|php))?$/iu;

/**
 * Хост сайта без `www.` в нижнем регистре; площадка, портал, страница внутри чужого сайта или
 * не адрес - пусто. Адрес с путём (`каталог.ру/firms/123`, `соцсеть.com/firma`) - это страница
 * компании на чужом сайте, а не её сайт: общее правило вместо списков каталогов и соцсетей.
 */
export function siteHostKey(raw: string | undefined): string {
  const text = raw?.trim() ?? '';
  if (text === '') return '';
  let host: string;
  try {
    const url = new URL(/^https?:\/\//iu.test(text) ? text : `https://${text}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    if (!ROOT_PATH.test(url.pathname) || url.search !== '') return '';
    host = url.hostname.toLowerCase().replace(/\.$/u, '').replace(/^www\./u, '');
  } catch {
    return '';
  }
  // Витрина на маркетплейсе или страница в соцсети - не сайт компании: там чужие контакты.
  if (host === '' || !host.includes('.') || isPortalHost(host) || isMarketplaceSite(host)) {
    return '';
  }
  return host;
}

/** Хост `host` совпадает с `site` или лежит под ним. */
export function underHost(host: string, site: string): boolean {
  return site !== '' && (host === site || host.endsWith(`.${site}`));
}

/** Хосты пересекаются: один совпадает с другим или лежит под ним. */
export function hostsOverlap(a: string, b: string): boolean {
  return underHost(a, b) || underHost(b, a);
}

/** Начало добавочного номера: «доб.», «ext», «#» или запятая после номера. */
const EXTENSION = /(?:доб|ext|#|,).*$/iu;

/**
 * Последние 10 цифр телефона без добавочного: так номер сравнивается в любой записи (+7, 8,
 * скобки, «доб. 105»).
 */
export function phoneKey(phone: string): string {
  return phone.replace(EXTENSION, '').replace(/\D/gu, '').slice(-PHONE_KEY_DIGITS);
}
const PHONE_KEY_DIGITS = 10;

/** Порт: есть ли в базе другие карточки с тем же (или вложенным) сайтом или телефоном. */
export interface SupplierSiteOwners {
  /** Id карточек, чей сайт пересекается с `host` (не больше `limit`). */
  idsOnHost(host: string, limit: number): Promise<string[]>;
  /** Id карточек, у которых в контактах есть этот телефон (по `phoneKey`). */
  idsWithPhone(phone: string, limit: number): Promise<string[]>;
}

/** Сколько кандидатов читать из базы за раз (по подстроке; точное сравнение - в коде). */
const PG_CANDIDATES = 50;

const idSite = z.object({ id: z.string(), website: z.string() });
const idRow = z.object({ supplier_id: z.string() });

/** Подстрока для LIKE без подстановочных знаков. */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/gu, (char) => `\\${char}`);
}

/** Порт по базе: кандидаты по подстроке хоста в `website`, точное сравнение хостов в коде. */
export function pgSupplierSiteOwners(db: PgClient): SupplierSiteOwners {
  return {
    async idsOnHost(host, limit) {
      if (host === '') return [];
      // Хост целиком после схемы или точки (`://firma.test`, `.firma.test`) или в начале
      // записи без схемы: так `superfirma.test` не забивает предел кандидатов.
      const literal = likeLiteral(host);
      const rows = await db.query(
        `SELECT id, website FROM suppliers
         WHERE website ILIKE $1 ESCAPE '\\' OR website ILIKE $2 ESCAPE '\\'
           OR website ILIKE $3 ESCAPE '\\'
         ORDER BY id LIMIT $4`,
        [`%://${literal}%`, `%.${literal}%`, `${literal}%`, PG_CANDIDATES],
      );
      return parseRows(idSite, rows)
        .filter((row) => hostsOverlap(siteHostKey(row.website), host))
        .map((row) => row.id)
        .slice(0, limit);
    },
    async idsWithPhone(phone, limit) {
      const key = phoneKey(phone);
      if (key.length < PHONE_KEY_DIGITS) return [];
      const rows = await db.query(
        `SELECT DISTINCT supplier_id FROM supplier_contacts
         WHERE right(regexp_replace(regexp_replace(lower(coalesce(phone, '')),
                 '(доб|ext|#|,).*$', ''), '\\D', '', 'g'), 10) = $1
         ORDER BY supplier_id LIMIT $2`,
        [key, limit],
      );
      return parseRows(idRow, rows).map((row) => row.supplier_id);
    },
  };
}

/** Страница чтения списка поставщиков. */
const PAGE = 500;

/** Порт по репозиторию: полный проход (память, тесты, база без Postgres-порта). */
export function repositorySiteOwners(
  repo: Pick<SupplierRepository, 'listPage' | 'getCards'>,
): SupplierSiteOwners {
  return {
    async idsOnHost(host, limit) {
      if (host === '') return [];
      const found: string[] = [];
      for (let after: string | null = null; ; ) {
        const page = await repo.listPage(after, PAGE);
        const cards = await repo.getCards(page.map((supplier) => supplier.id));
        for (const card of cards) {
          if (hostsOverlap(siteHostKey(card.website), host)) found.push(card.id);
        }
        if (found.length >= limit || page.length < PAGE) return found.slice(0, limit);
        after = page[page.length - 1]?.id ?? null;
      }
    },
    async idsWithPhone(phone, limit) {
      const key = phoneKey(phone);
      if (key.length < PHONE_KEY_DIGITS) return [];
      const found: string[] = [];
      for (let after: string | null = null; ; ) {
        const page = await repo.listPage(after, PAGE);
        const cards = await repo.getCards(page.map((supplier) => supplier.id));
        for (const card of cards) {
          const has = card.contacts.some((contact) => phoneKey(contact.phone ?? '') === key);
          if (has) found.push(card.id);
        }
        if (found.length >= limit || page.length < PAGE) return found.slice(0, limit);
        after = page[page.length - 1]?.id ?? null;
      }
    },
  };
}
