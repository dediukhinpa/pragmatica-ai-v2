import { AsyncLocalStorage } from 'node:async_hooks';

import {
  sanitizeWebHits,
  type WebSearch,
  type WebSearchHit,
  type WebSearchOptions,
} from '@business-ai/core';

/**
 * Широкая выдача для плановых запросов (.84, F25). Ядро режет любой веб-поиск до десяти
 * результатов (`WEB_SEARCH_MAX_RESULTS`), а ядро проект не патчит, поэтому обход здесь: тонкая
 * обёртка над сервисом поиска. Когда `runWideSearch` пометил вызов «широким», обёртка просит у
 * Яндекса не 10, а `groups` групп и кладёт полный список в ячейку вызова; обычный путь ядра
 * (счётчик, лимитер, журнал расхода) проходит как раньше и видит один вызов. Без пометки, с
 * оператором `site:` и при `groups` не больше 10 обёртка ничего не меняет.
 */

/** Сколько групп (результатов) просим по плановому запросу; 10 - как до F25. */
export const WEB_SEARCH_GROUPS_DEFAULT = 100;
/** Предел ядра: до него поиск идёт прежним путём без обёртки. */
export const WEB_SEARCH_CORE_LIMIT = 10;
/** Предел групп в API Яндекса. */
export const WEB_SEARCH_GROUPS_MAX = 100;
/** Оператор адреса в тексте запроса: такой поиск идёт по одному сайту и остаётся узким. */
const SITE_OPERATOR = /(?:^|\s)(?:site|host|url|domain|rhost):/iu;

/** Ячейка одного широкого вызова: сюда обёртка кладёт полный список до очистки ядром. */
interface WideCell {
  hits?: WebSearchHit[];
}

const WIDE_SCOPE = new AsyncLocalStorage<WideCell>();

/** Сколько групп просить: пусто или мусор - по умолчанию, остальное в пределах API. */
export function searchGroupsOf(configured: number | undefined): number {
  if (configured === undefined || !Number.isFinite(configured)) return WEB_SEARCH_GROUPS_DEFAULT;
  return Math.min(WEB_SEARCH_GROUPS_MAX, Math.max(1, Math.trunc(configured)));
}

/** Сервис поиска с широкой выдачей: обычный вызов проходит насквозь. */
export class WideWebSearch implements WebSearch {
  constructor(
    private readonly inner: WebSearch,
    readonly groups: number,
  ) {}

  async search(query: string, limit: number, options?: WebSearchOptions): Promise<WebSearchHit[]> {
    const cell = this.cellFor(query, limit);
    if (cell === undefined) return this.inner.search(query, limit, options);
    const hits = await this.inner.search(query, this.groups, options);
    cell.hits = hits;
    return hits;
  }

  /** Ячейка текущего вызова, если он широкий: помечен, без `site:`, просит полный размер. */
  private cellFor(query: string, limit: number): WideCell | undefined {
    if (this.groups <= WEB_SEARCH_CORE_LIMIT || limit < WEB_SEARCH_CORE_LIMIT) return undefined;
    if (SITE_OPERATOR.test(query)) return undefined;
    return WIDE_SCOPE.getStore();
  }
}

/** Сервис поиска умеет широкую выдачу. */
export function isWideWebSearch(web: unknown): web is WideWebSearch {
  return web instanceof WideWebSearch;
}

/**
 * Выполнить `run` как широкий вызов. Хиты сверх десяти проходят ту же очистку, что у ядра
 * (`sanitizeWebHits`: длины, текст, адрес), сырые наружу не идут. Не широкий вызов (обёртка
 * ничего не положила) возвращает `null` вместо списка: берётся результат ядра как есть.
 */
export async function runWideSearch<T>(
  groups: number,
  run: () => Promise<T>,
): Promise<{ value: T; hits: WebSearchHit[] | null }> {
  const cell: WideCell = {};
  const value = await WIDE_SCOPE.run(cell, run);
  if (cell.hits === undefined) return { value, hits: null };
  return { value, hits: sanitizeWebHits(cell.hits, groups) };
}
