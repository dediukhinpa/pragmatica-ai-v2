import type { ModelGateway, WebPageReader } from '@business-ai/core';

import {
  projectSitemapReader,
  type PageFetchSettings,
} from '../adapters/decoding-web-page-reader';
import { DigestHttpEmbedder } from '../adapters/digest-http-embedder';
import { ModelDigestPagePicker } from '../adapters/digest-page-picker-model';
import type { SupplierDigestScheme } from '../kit/ports/supplier-digest-scheme';
import { SiteDigestSchemeV2 } from '../supplier-digest-v2';

/*
 * Подключение схемы чтения сайтов для сводки (patch-140). Флаг `SUPPLIER_DIGEST_SCHEME`
 * читается здесь, в сборке: при `current` (по умолчанию) порта нет, и discovery идёт прежним
 * путём байт в байт (главная и контакты); при `v2` - схема v2 со своим читателем sitemap.xml,
 * выбором страниц моделью сводки и сервисом эмбеддингов проекта.
 */

/** Значения флага схемы. */
export type SupplierDigestSchemeName = 'current' | 'v2';

/** Что нужно схеме из сборки. */
export interface DigestSchemeAssembly {
  scheme: SupplierDigestSchemeName;
  /** Агентное чтение (`SUPPLIER_DIGEST_AGENTIC`, patch-147): шаги выбора той же моделью. */
  agentic?: boolean | undefined;
  /** Читатель сайтов платформы (как его создала платформа, до подмены проекта). */
  platformReader: WebPageReader | undefined;
  pageFetch: PageFetchSettings | undefined;
  /** Шлюз и алиас модели сводки: выбор страниц идёт тем же маршрутом. */
  models: ModelGateway;
  model: string;
  /** Сервис эмбеддингов проекта (`EMBEDDINGS_*`); нет адреса - куски по словам. */
  embeddings?: { baseUrl: string; timeoutMs: number } | undefined;
  log: (event: string, fields: Record<string, string | number | boolean>) => void;
}

/** Схема сводки по флагу; `current` - нет порта (прежний путь). */
export function digestSchemeFor(input: DigestSchemeAssembly): SupplierDigestScheme | undefined {
  if (input.scheme !== 'v2') return undefined;
  // Выбор страниц и шаги агентного чтения - один адаптер: тот же шлюз, алиас и маршрут.
  const picker = new ModelDigestPagePicker(input.models, input.model);
  return new SiteDigestSchemeV2({
    sitemapReader: projectSitemapReader(input.platformReader, input.pageFetch),
    picker,
    next: input.agentic === true ? picker : undefined,
    embedder:
      input.embeddings === undefined || input.embeddings.baseUrl === ''
        ? undefined
        : // Свой клиент: срок этапа embed отменяет HTTP-запрос, а не ждёт его таймаута.
          new DigestHttpEmbedder({
            baseUrl: input.embeddings.baseUrl,
            timeoutMs: input.embeddings.timeoutMs,
          }),
    log: input.log,
  });
}
