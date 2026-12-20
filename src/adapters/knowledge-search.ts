import {
  assertQueryText,
  type PgClient,
} from '@business-ai/adapters';
import type { Embedder, KnowledgeHit } from '@business-ai/core';
import type { KnowledgeScope, KnowledgeSearch } from '../kit/ports/knowledge-search.owned';
import { isSecretFilePath } from '../secret-file-guard';
import {
  SECTION_NEIGHBOR_WINDOW,
  sectionText,
  type SectionAwareKnowledge,
} from '../knowledge-section';

/** Порог косинусной близости векторной ветки, как у поиска платформы по умолчанию. */
const DEFAULT_MIN_COSINE = 0.3;

/**
 * Длина сниппета подсказки, знаков. По умолчанию SQL-функции отдают 200 знаков, и название
 * товара рядом с ценой (страница прайса) в них не попадает. Бюджет контекста: подсказок
 * в выдаче бота не больше KNOWLEDGE_REFERENCE_LIMIT (3), то есть до ~2100 знаков.
 */
export const KNOWLEDGE_SNIPPET_LENGTH = 700;

/** Множитель оценки документов из папок архива: они уходят вниз выдачи, но не пропадают. */
export const ARCHIVE_SCORE_FACTOR = 0.5;

/** Признак папки архива: имя каталога начинается с этого слова («Архив», «Архив НЕ БРАТЬ»). */
const ARCHIVE_FOLDER_PATTERN = /^(архив|archive)/u;

/** Строка выдачи SQL-функций поиска. */
interface HitRow {
  document_id: string;
  snippet: string;
  score: number | string;
}

/** Строка источника документа. */
interface SourceRow {
  document_id: string;
  source: string | null;
}

/**
 * Во сколько раз больше документов берётся из поиска, чтобы после отсева секретных осталось
 * достаточно (потолок - `OVERFETCH_MAX`).
 */
const OVERFETCH_FACTOR = 2;
const OVERFETCH_MAX = 100;

/** Строка привязки документа к поставщику. */
interface BindingRow {
  document_id: string;
  scope: string;
}

/**
 * Лежит ли файл в папке архива (старые цены): любой каталог пути, но не само имя файла.
 * Правило общее, по признаку пути; `ё` приравнено к `е`, регистр не важен.
 */
export function isArchivePath(path: string | null | undefined): boolean {
  if (path === undefined || path === null) return false;
  const parts = path.split(/[\\/]/u).slice(0, -1);
  return parts.some((part) =>
    ARCHIVE_FOLDER_PATTERN.test(part.trim().toLowerCase().replace(/ё/gu, 'е')),
  );
}

/** Вектор запроса в текстовом виде pgvector. */
function toVectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}

/**
 * Поиск по базе знаний с областью проекта: весь раздел поставщиков или один поставщик.
 *
 * Поиск платформы (`PostgresKnowledgeSearch.search`) область не знает и отдаёт сниппет в 200
 * знаков, поэтому все ветки идут напрямую через SQL-функции с длинным сниппетом. Привязка
 * фрагмента к поставщику лежит в столбце `scope` (в бою раньше он
 * назывался `supplier_id`, переименован миграцией app/026).
 */
export class ProjectKnowledgeSearch implements KnowledgeSearch, SectionAwareKnowledge {
  constructor(
    private readonly db: PgClient,
    private readonly embedder: Embedder,
    private readonly minCosine: number = DEFAULT_MIN_COSINE,
  ) {}

  /**
   * Порт: без области - вся база; `supplierId` - один поставщик; `suppliersOnly` - раздел.
   * Документы, в имени или пути (id документа, источник) которых есть слова секрета, из выдачи
   * убираются вместе с фрагментом: уже проиндексированный файл с паролем бот не цитирует.
   */
  async search(query: string, limit: number, scope: KnowledgeScope = {}): Promise<KnowledgeHit[]> {
    const wide = Math.min(limit * OVERFETCH_FACTOR, OVERFETCH_MAX);
    const found = await this.rawSearch(query, Math.max(limit, wide), scope);
    return (await this.refine(found)).slice(0, limit);
  }

  /**
   * Отсев секретных и понижение архивных документов одним чтением источников.
   * Секретные (по id документа или пути источника) убираются вместе с фрагментом. Документы
   * из папок архива (по пути источника или id) уходят вниз выдачи: оценка умножается на
   * ARCHIVE_SCORE_FACTOR, порядок остальных не меняется. Архивный документ остаётся в выдаче,
   * если свежих мало, но не вытесняет актуальную цену. Без документов запроса к БД нет.
   */
  private async refine(hits: KnowledgeHit[]): Promise<KnowledgeHit[]> {
    const visible = hits.filter((hit) => !isSecretFilePath(hit.documentId));
    if (visible.length === 0) return visible;
    const rows = (await this.db.query(
      `SELECT DISTINCT document_id, source
       FROM knowledge_chunks
       WHERE document_id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
      [JSON.stringify(visible.map((hit) => hit.documentId))],
    )) as unknown as SourceRow[];
    const secret = new Set(
      rows.filter((row) => isSecretFilePath(row.source)).map((row) => row.document_id),
    );
    const archived = new Set(
      rows.filter((row) => isArchivePath(row.source)).map((row) => row.document_id),
    );
    const adjusted = visible
      .filter((hit) => !secret.has(hit.documentId))
      .map((hit, index) => ({
        hit:
          archived.has(hit.documentId) || isArchivePath(hit.documentId)
            ? { ...hit, score: hit.score * ARCHIVE_SCORE_FACTOR }
            : hit,
        index,
      }));
    adjusted.sort((x, y) => y.hit.score - x.hit.score || x.index - y.index);
    return adjusted.map(({ hit }) => hit);
  }

  /** Поиск без отсева. */
  private async rawSearch(
    query: string,
    limit: number,
    scope: KnowledgeScope,
  ): Promise<KnowledgeHit[]> {
    assertQueryText(query);
    const vector = toVectorLiteral(await this.embedder.embedQuery(query));
    if (scope.supplierId !== undefined) {
      const rows = await this.db.query(
        `SELECT document_id, snippet, score
         FROM hybrid_search($1::text, $2::vector, $3::integer, $4::text, $5::text,
                            snippet_length => $6::integer,
                            min_cosine => $7::double precision)`,
        [query, vector, limit, null, scope.supplierId, KNOWLEDGE_SNIPPET_LENGTH, this.minCosine],
      );
      return hitsOf(rows as unknown as HitRow[]);
    }
    if (scope.suppliersOnly !== true) {
      // Без области - вся база; то же, что поиск платформы, но с длинным сниппетом.
      const rows = await this.db.query(
        `SELECT document_id, snippet, score
         FROM hybrid_search($1::text, $2::vector, $3::integer,
                            snippet_length => $4::integer,
                            min_cosine => $5::double precision)`,
        [query, vector, limit, KNOWLEDGE_SNIPPET_LENGTH, this.minCosine],
      );
      return hitsOf(rows as unknown as HitRow[]);
    }
    const rows = await this.db.query(
      `SELECT document_id, snippet, score
       FROM hybrid_search_suppliers($1::text, $2::vector, $3::integer,
                                    snippet_length => $4::integer,
                                    min_cosine => $5::double precision)`,
      [query, vector, limit, KNOWLEDGE_SNIPPET_LENGTH, this.minCosine],
    );
    return hitsOf(rows as unknown as HitRow[]);
  }

  /**
   * Источник (путь) документов: по нему обёртка закрытых папок («Поиск поставщика») отсеивает
   * документы, чей id не говорит о папке. Документов без источника в результате нет.
   */
  async sourcesOf(documentIds: readonly string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (documentIds.length === 0) return result;
    const rows = await this.db.query(
      `SELECT DISTINCT document_id, source
       FROM knowledge_chunks
       WHERE document_id IN (SELECT jsonb_array_elements_text($1::jsonb))
         AND source IS NOT NULL`,
      [JSON.stringify(documentIds)],
    );
    for (const row of rows as unknown as SourceRow[]) {
      if (row.source !== null) result.set(row.document_id, row.source);
    }
    return result;
  }

  /**
   * Раздел найденного фрагмента (слайд, лист) целиком: фрагмент документа по началу текста
   * сниппета и его соседи с тем же заголовком. Чтение `knowledge_chunks`, функции поиска и
   * индекс не затронуты. Фрагмент не найден или без заголовка - undefined.
   */
  async sectionOf(documentId: string, snippet: string): Promise<string | undefined> {
    if (isSecretFilePath(documentId) || snippet === '') return undefined;
    const rows = (await this.db.query(
      `WITH hit AS (
         SELECT min(chunk_index) AS idx FROM knowledge_chunks
         WHERE document_id = $1 AND left(content, char_length($2::text)) = $2::text)
       SELECT c.chunk_index, c.content, hit.idx
       FROM knowledge_chunks c, hit
       WHERE c.document_id = $1 AND hit.idx IS NOT NULL
         AND c.chunk_index BETWEEN hit.idx - $3::integer AND hit.idx + $3::integer
       ORDER BY c.chunk_index`,
      [documentId, snippet, SECTION_NEIGHBOR_WINDOW],
    )) as unknown as Array<{ chunk_index: number | string; content: string; idx: number | string }>;
    const first = rows[0];
    if (first === undefined) return undefined;
    return sectionText(
      rows.map((row) => ({ index: Number(row.chunk_index), content: row.content })),
      Number(first.idx),
    );
  }

  /**
   * Поставщик документа: только документы с ОДНОЗНАЧНОЙ привязкой (все фрагменты одного
   * поставщика); остальные в результате отсутствуют.
   */
  async supplierIdsOf(documentIds: readonly string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (documentIds.length === 0) return result;
    const rows = await this.db.query(
      `SELECT document_id, min(scope) AS scope
       FROM knowledge_chunks
       WHERE document_id IN (SELECT jsonb_array_elements_text($1::jsonb))
         AND scope IS NOT NULL
       GROUP BY document_id HAVING count(DISTINCT scope) = 1`,
      [JSON.stringify(documentIds)],
    );
    for (const row of rows as unknown as BindingRow[]) result.set(row.document_id, row.scope);
    return result;
  }
}

/** Выдача функций поиска -> документы порта. */
function hitsOf(rows: readonly HitRow[]): KnowledgeHit[] {
  return rows.map((row) => ({
    documentId: row.document_id,
    snippet: row.snippet,
    score: Number(row.score),
  }));
}
