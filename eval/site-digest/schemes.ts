import { createToolContext } from '@business-ai/core';
import type {
  ToolContext,
  WebPage,
  WebPageReadOptions,
  WebPageReadOutcome,
  WebPageReader,
} from '@business-ai/core';

import type { Embedder } from '@business-ai/core';

import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { readCandidatePages } from '../../src/agents/order-calc/web-page-facts';
import {
  SiteDigestSchemeV2,
  type DigestNextPicker,
  type DigestPagePicker,
} from '../../src/supplier-digest-v2';
import type { SiteEntry, SiteQuery } from './sites-tsv';

/*
 * Схемы чтения сайта для замера. Схема получает читатель (на записанном наборе) и пару
 * «сайт x запрос», возвращает страницы, которые пойдут в сводку: `current` и `v2` (patch-140,
 * этап C). Остальной замер (сводка, покрытие, модель) от схемы не зависит.
 */

/** Вход схемы. */
export interface SchemeInput {
  reader: WebPageReader;
  site: SiteEntry;
  query: SiteQuery;
  log: (event: string, fields?: Record<string, string | number | boolean>) => void;
  /** Читатель sitemap.xml на том же наборе (схема v2). */
  sitemapReader?: WebPageReader | undefined;
  /** Выбор страниц моделью (схема v2 с `--model`); нет - по словам. */
  picker?: DigestPagePicker | undefined;
  /** Агентное чтение (`SUPPLIER_DIGEST_AGENTIC=true` в окружении с `--model`, patch-147). */
  next?: DigestNextPicker | undefined;
  /** Эмбеддинги (`--embeddings-url`); нет - куски по словам. */
  embedder?: Embedder | undefined;
}

/** Схема чтения: страницы для сводки. */
export type ReadScheme = (input: SchemeInput) => Promise<WebPage[]>;

/** Поля deps, которые трогает путь чтения discovery (readCandidatePages и аудит чтения). */
const READ_PATH_FIELDS: ReadonlySet<string> = new Set([
  'webPageReader',
  'log',
  'sitePagePicker',
  'webFetchLimiter',
  'webUrlReadLimiter',
  'webSearchAudit',
  'webPagePiiStrip',
  'webSearchLog',
]);

/**
 * Зависимости агента для пути чтения: только читатель и журнал. Обращение к любому другому
 * полю - ошибка замера (значит, путь чтения в коде изменился и замер надо поправить), а не
 * тихое `undefined`.
 */
export function readPathDeps(
  reader: WebPageReader,
  log: SchemeInput['log'],
): OrderCalcDeps {
  const own: Record<string, unknown> = { webPageReader: reader, log };
  const guarded = new Proxy(own, {
    get(target, key) {
      if (typeof key === 'symbol' || key in target) return Reflect.get(target, key);
      if (READ_PATH_FIELDS.has(key)) return undefined;
      throw new Error(`Замер: путь чтения обратился к deps.${key}`);
    },
  });
  // Путь чтения типизирован полным набором зависимостей агента; охрана выше гарантирует, что
  // используется только перечисленное.
  return guarded as unknown as OrderCalcDeps;
}

/** Ход сотрудника для замера: свой на каждую пару, лимиты чтений не копятся между парами. */
export function measureContext(operation: string): ToolContext {
  return createToolContext({
    threadId: 'order-calc/measure',
    agentId: 'order-calc',
    operationId: operation,
    initiator: { kind: 'user', userId: 'measure' },
  });
}

/** Адрес, с которого discovery начинает чтение: страница выдачи, иначе главная. */
export function hitUrlOf(site: SiteEntry, query: SiteQuery): string {
  return query.hitUrl ?? `https://${site.host}/`;
}

/**
 * Текущая схема (cdf8d20): `readCandidatePages` без каталога, как в `supplier-discovery.ts`
 * (`readPages`): главная и контакты по хосту ссылки выдачи; сама страница выдачи не читается.
 * Модели выбора страниц в замере нет (`sitePagePicker` не задан): на бою она дочитывает до двух
 * страниц, только если на прочитанных нет контактов.
 */
export const currentScheme: ReadScheme = async ({ reader, site, query, log }) => {
  const deps = readPathDeps(reader, log);
  const context = measureContext(`measure-${site.host}-${query.id}`);
  return readCandidatePages(deps, context, hitUrlOf(site, query));
};

/**
 * Схема v2 (patch-140, `SUPPLIER_DIGEST_SCHEME=v2`): тот же класс, что на бою, на читателях
 * набора; кэш свой на каждую пару (пары не делят прочитанное, как разные ходы на бою).
 */
export const v2Scheme: ReadScheme = async (input) => {
  const { reader, site, query, log } = input;
  const scheme = new SiteDigestSchemeV2({
    sitemapReader: input.sitemapReader,
    picker: input.picker,
    next: input.next,
    embedder: input.embedder,
    log: (event, fields) => log(event, fields),
  });
  const deps = readPathDeps(reader, log);
  const context = measureContext(`measure-v2-${site.host}-${query.id}`);
  return scheme.readPages(deps, context, { hitUrl: hitUrlOf(site, query), query: query.text });
};

/** Схемы замера по имени (`--scheme`). */
export const SCHEMES: Readonly<Record<string, ReadScheme>> = {
  current: currentScheme,
  v2: v2Scheme,
};

/** Счёт чтений поверх читателя: как считает платформа (`usage.reads`). */
export class CountingReader implements WebPageReader {
  reads = 0;

  constructor(private readonly inner: WebPageReader & Required<Pick<WebPageReader, 'readUrl'>>) {}

  async readSite(site: string, options?: WebPageReadOptions): Promise<WebPageReadOutcome> {
    const outcome = await this.inner.readSite(site, options);
    this.reads += outcome.usage.reads;
    return outcome;
  }

  async readUrl(
    url: string,
    options?: Pick<WebPageReadOptions, 'signal'>,
  ): Promise<WebPageReadOutcome> {
    const outcome = await this.inner.readUrl(url, options);
    this.reads += outcome.usage.reads;
    return outcome;
  }
}
