import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { z } from 'zod';

/*
 * Набор страниц сайтов поставщиков: что ответили сайты на запросы читателя платформы. Набор
 * лежит ВНЕ репозитория (страницы реальных сайтов), здесь - только формат и чтение/запись.
 *
 * <корень>/sites.tsv                 - список сайтов и запросов (см. sites-tsv.ts)
 * <корень>/<host>/responses.jsonl    - ответы по одному на строку (RecordedResponse)
 * <корень>/<host>/bodies/<id>.gz     - тела ответов в gzip
 * <корень>/<host>/text/<id>.txt      - полный очищенный текст страницы (для эталона)
 * <корень>/<host>/pages.json         - страницы: адрес, роль, длины, сверка с платформой
 * <корень>/<host>/capture.json       - итог записи сайта (что прочитала текущая схема и т.д.)
 * <корень>/<host>/etalon.json        - эталон (пишется руками после записи, см. etalon.ts)
 */

export const RESPONSES_FILE = 'responses.jsonl';
export const BODIES_DIR = 'bodies';
export const TEXT_DIR = 'text';
export const PAGES_FILE = 'pages.json';
export const CAPTURE_FILE = 'capture.json';
export const ETALON_FILE = 'etalon.json';
export const SITES_FILE = 'sites.tsv';
/** Сколько знаков хэша адреса идёт в идентификатор: коллизий на сотне адресов сайта нет. */
const ID_HASH_CHARS = 12;
/** Отступ JSON-файлов набора: их читают люди при написании эталона. */
const JSON_INDENT = 2;

/** Записанный ответ сайта на один запрос транспорта. */
export const recordedResponseSchema = z.object({
  /** Идентификатор: `r` + начало sha1 адреса. */
  id: z.string(),
  /** Адрес запроса как есть (href). */
  url: z.string(),
  /** Статус HTTP; 0 - ответа не было (см. `error`). */
  status: z.number().int(),
  contentType: z.string(),
  /** Заголовок Location у редиректа. */
  location: z.string().optional(),
  /**
   * Content-Encoding ответа. Читатель просит identity, но часть сайтов всё равно сжимает тело,
   * а боевой транспорт его не распаковывает: тело записано как пришло (сжатым).
   */
  contentEncoding: z.string().optional(),
  /** Байт тела записано (после предела). */
  bytes: z.number().int(),
  /** Тело записано в bodies/<id>.gz. */
  hasBody: z.boolean(),
  /** Почему тело не записано: не текстовый тип и т.п. */
  bodySkipped: z.string().optional(),
  /** Сбой транспорта (соединение, таймаут): ответа нет, воспроизведение бросит ошибку. */
  error: z.string().optional(),
  /** Время записи, ISO. */
  at: z.string(),
  /** Сколько шёл ответ вместе с телом, мс: воспроизведение по нему повторяет таймаут боя. */
  elapsedMs: z.number().optional(),
});
export type RecordedResponse = z.infer<typeof recordedResponseSchema>;

/** Роль страницы в наборе: зачем её читали. */
export const PAGE_ROLES = ['home', 'contacts', 'link', 'hit', 'robots', 'sitemap'] as const;
export type PageRole = (typeof PAGE_ROLES)[number];

/** Страница набора: итог `readUrl` платформы по адресу. */
export const corpusPageSchema = z.object({
  /** Идентификатор текста: text/<id>.txt; нет - страница не прочитана. */
  id: z.string().optional(),
  /** Адрес, который читали. */
  requestedUrl: z.string(),
  /** Итоговый адрес (после редиректов). */
  url: z.string().optional(),
  roles: z.array(z.enum(PAGE_ROLES)),
  /** Коды запросов сотрудника для роли hit (q1, q2...). */
  queries: z.array(z.string()).optional(),
  /** ok или код сбоя чтения платформы (unsupported_content_type для xml и т.п.). */
  status: z.string(),
  title: z.string().optional(),
  /** Знаков в тексте платформы (с пределом 12 000) и в полном тексте. */
  platformChars: z.number().int().optional(),
  fullChars: z.number().int().optional(),
  /** Обрезка полного текста по пределу совпала с текстом платформы (на распакованном теле). */
  parityOk: z.boolean().optional(),
  /** Content-Encoding итогового ответа, если сайт сжал тело вопреки identity. */
  contentEncoding: z.string().optional(),
  /**
   * Текст платформы на бою не совпадает с текстом распакованной страницы: сжатое тело
   * раскодировано как текст (мусор). Полный текст в text/<id>.txt - по распакованному телу.
   */
  garbled: z.boolean().optional(),
  /** Статус чтения платформой по распакованному телу, если он другой. */
  decodedStatus: z.string().optional(),
});
export type CorpusPage = z.infer<typeof corpusPageSchema>;

/** Идентификатор по адресу: стабилен между перезаписями набора. */
export function idOf(prefix: 'r' | 'p', url: string): string {
  return `${prefix}${createHash('sha1').update(url).digest('hex').slice(0, ID_HASH_CHARS)}`;
}

/** Каталог сайта в наборе. */
export function siteDir(root: string, host: string): string {
  return join(root, host);
}

/** Запись ответов и текстов одного сайта. */
export class SiteCorpusWriter {
  constructor(readonly dir: string) {
    mkdirSync(join(dir, BODIES_DIR), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, TEXT_DIR), { recursive: true, mode: 0o700 });
  }

  /** Добавить ответ; тело (если есть) - в gzip. */
  addResponse(response: RecordedResponse, body: Uint8Array | null): void {
    if (body !== null) {
      writeFileSync(join(this.dir, BODIES_DIR, `${response.id}.gz`), gzipSync(body));
    }
    appendFileSync(join(this.dir, RESPONSES_FILE), `${JSON.stringify(response)}\n`);
  }

  /** Полный очищенный текст страницы. */
  writeText(id: string, text: string): void {
    writeFileSync(join(this.dir, TEXT_DIR, `${id}.txt`), text);
  }

  writeJson(name: string, value: unknown): void {
    writeFileSync(join(this.dir, name), `${JSON.stringify(value, null, JSON_INDENT)}\n`);
  }
}

/** Ответ из набора вместе с телом. */
export interface StoredResponse {
  meta: RecordedResponse;
  body: Uint8Array;
}

/** Прочитать ответы сайта; файла нет - пусто. Повтор адреса: берётся последняя запись. */
export function loadResponses(dir: string): Map<string, StoredResponse> {
  const out = new Map<string, StoredResponse>();
  const path = join(dir, RESPONSES_FILE);
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    const meta = recordedResponseSchema.parse(JSON.parse(line));
    const bodyPath = join(dir, BODIES_DIR, `${meta.id}.gz`);
    const body =
      meta.hasBody && existsSync(bodyPath)
        ? new Uint8Array(gunzipSync(readFileSync(bodyPath)))
        : new Uint8Array();
    out.set(meta.url, { meta, body });
  }
  return out;
}

/** Страницы сайта из pages.json; файла нет - пусто. */
export function loadPages(dir: string): CorpusPage[] {
  const path = join(dir, PAGES_FILE);
  if (!existsSync(path)) return [];
  return z.array(corpusPageSchema).parse(JSON.parse(readFileSync(path, 'utf8')));
}

/** Полный текст страницы по идентификатору; нет файла - null. */
export function loadText(dir: string, id: string): string | null {
  const path = join(dir, TEXT_DIR, `${id}.txt`);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}
