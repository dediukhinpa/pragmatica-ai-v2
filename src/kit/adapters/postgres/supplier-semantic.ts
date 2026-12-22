import { z } from 'zod';
import { POSITION_POOL_MAX, SEMANTIC_RRF_K } from '../../domain/semantic-suppliers';
import type { SemanticSupplierHit } from '../../ports/repositories.owned';

/** Вид названия для сравнения с пометкой - как `hasUnclearName` домена. */
const nameKeySql = (column: string): string =>
  `replace(lower(btrim(regexp_replace(${column}, '\\s+', ' ', 'g'))), 'ё', 'е')`;

/** Условие «пометка `unclear_name` действует» для строки `suppliers` с псевдонимом `alias`. */
export function unclearNameSql(alias: string): string {
  const mark = `${alias}.unclear_name`;
  return `(${mark} IS NOT NULL AND ${nameKeySql(`${alias}.name`)} = ${nameKeySql(mark)})`;
}

/**
 * Смысловой поиск карточек (.84, Q3): заметки карточек в базе знаний (`knowledge_chunks`,
 * `document_id` вида `supplier-note:<id>`, `scope` = id поставщика) и категории карточки.
 *
 * Три списка до слияния, каждый до `$3` поставщиков:
 * - vec: ближайший к вектору запроса фрагмент заметки поставщика (косинус не ниже `$4`);
 * - fts: лучший фрагмент по полнотекстовому ИЛИ-запросу (слова запроса через `|`, как в поиске
 *   строк прайса: длинное название позиции целиком почти не совпадает);
 * - cat: категории карточки по тому же запросу (русская основа слов).
 * Слияние RRF на уровне поставщика (k как в 003/020/030 и в поиске строк прайса).
 *
 * Заметки - малая доля фрагментов базы (около 3 %), поэтому векторная ветка читает их точным
 * перебором (`MATERIALIZED`), а не индексом HNSW: индекс с фильтром возвращал бы их единицами.
 * Вектор не получен (`$2` пуст) - ветка vec пуста, остальные работают.
 *
 * Регион: `$5` - JSON-список шаблонов LIKE по названию города или субъекта (сворачивание: нижний регистр,
 * «ё» как «е»); карточка совпала, если шаблон есть в `regions` или в городе производства. Те, что
 * не вошли в слияние, добавляются, только если их не больше `$6` (малый город): в большом
 * добавлять наугад нечего.
 */
export const SEMANTIC_SUPPLIERS_SQL = `WITH q AS (
  SELECT CASE WHEN numnode(plainto_tsquery('russian', $1::text)) = 0 THEN NULL
         ELSE to_tsquery('russian', replace(plainto_tsquery('russian', $1::text)::text,
                                            '&', '|')) END AS tsq
),
hidden AS MATERIALIZED (
  SELECT h.id FROM suppliers h WHERE ${unclearNameSql('h')}
),
notes AS MATERIALIZED (
  SELECT scope, fts, embedding FROM knowledge_chunks
  WHERE document_id LIKE 'supplier-note:%' AND scope IS NOT NULL
    AND scope NOT IN (SELECT id FROM hidden)
),
fts_hits AS (
  SELECT scope, row_number() OVER (ORDER BY r DESC, scope) AS rnk FROM (
    SELECT n.scope, max(ts_rank_cd(n.fts, q.tsq)) AS r FROM notes n, q
    WHERE q.tsq IS NOT NULL AND n.fts @@ q.tsq GROUP BY n.scope) x
  ORDER BY rnk LIMIT $3::int
),
vec_hits AS (
  SELECT scope, row_number() OVER (ORDER BY dist, scope) AS rnk FROM (
    SELECT n.scope, min(n.embedding <=> $2::vector) AS dist FROM notes n
    WHERE $2::vector IS NOT NULL AND n.embedding IS NOT NULL GROUP BY n.scope) x
  WHERE 1 - dist >= $4::double precision ORDER BY rnk LIMIT $3::int
),
cat_hits AS (
  SELECT id AS scope, row_number() OVER (ORDER BY r DESC, id) AS rnk FROM (
    SELECT s.id, ts_rank_cd(to_tsvector('russian', array_to_string(s.categories, ' ')), q.tsq) AS r
    FROM suppliers s, q
    WHERE q.tsq IS NOT NULL
      AND s.id NOT IN (SELECT id FROM hidden)
      AND to_tsvector('russian', array_to_string(s.categories, ' ')) @@ q.tsq) x
  ORDER BY rnk LIMIT $3::int
),
fused AS (
  SELECT u.scope, sum(1.0 / (${SEMANTIC_RRF_K} + u.rnk))::double precision AS score,
         bool_or(u.src = 'fts') AS in_fts, bool_or(u.src = 'vec') AS in_vec,
         bool_or(u.src = 'cat') AS in_cat
  FROM (SELECT scope, rnk, 'fts' AS src FROM fts_hits
        UNION ALL SELECT scope, rnk, 'vec' FROM vec_hits
        UNION ALL SELECT scope, rnk, 'cat' FROM cat_hits) u
  GROUP BY u.scope
),
top AS (
  SELECT f.* FROM fused f JOIN suppliers s ON s.id = f.scope
  ORDER BY f.score DESC, f.scope LIMIT $3::int
),
region_terms AS (SELECT jsonb_array_elements_text($5::jsonb) AS pattern),
region_all AS (
  SELECT s.id AS scope FROM suppliers s
  WHERE EXISTS (SELECT 1 FROM region_terms) AND s.id NOT IN (SELECT id FROM hidden) AND (
    EXISTS (SELECT 1 FROM unnest(s.regions) v
            WHERE replace(lower(v), 'ё', 'е') LIKE ANY (SELECT pattern FROM region_terms))
    OR replace(lower(coalesce(s.production_city, '')), 'ё', 'е')
       LIKE ANY (SELECT pattern FROM region_terms))
),
region_extra AS (
  SELECT scope FROM region_all WHERE scope NOT IN (SELECT scope FROM top)
),
result AS (
  SELECT t.scope, t.score, t.in_fts, t.in_vec, t.in_cat,
         t.scope IN (SELECT scope FROM region_all) AS in_region FROM top t
  UNION ALL
  SELECT scope, 0::double precision, false, false, false, true FROM region_extra
  WHERE (SELECT count(*) FROM region_extra) <= $6::int
)
SELECT scope, score, in_fts, in_vec, in_cat, in_region FROM result
ORDER BY score DESC, scope`;

const semanticRow = z.object({
  scope: z.string(),
  score: z.coerce.number(),
  in_fts: z.boolean(),
  in_vec: z.boolean(),
  in_cat: z.boolean(),
  in_region: z.boolean(),
});

/** Строки ответа SQL -> поставщики смыслового поиска (порядок строк сохраняется). */
export function semanticHitsOf(rows: readonly unknown[]): SemanticSupplierHit[] {
  return rows.map((raw) => {
    const row = semanticRow.parse(raw);
    return {
      supplierId: row.scope,
      score: row.score,
      via: [
        ...(row.in_vec ? (['vector'] as const) : []),
        ...(row.in_fts ? (['fts'] as const) : []),
        ...(row.in_cat ? (['category'] as const) : []),
      ],
      region: row.in_region,
    };
  });
}

/** Шаблон LIKE «содержит» для названия места: служебные знаки экранированы. */
export function regionPattern(term: string): string {
  const folded = term.trim().toLowerCase().replaceAll('ё', 'е').replace(/[\\%_]/gu, '\\$&');
  return `%${folded}%`;
}

/** Предел выдачи метода по умолчанию. */
export const SEMANTIC_DEFAULT_LIMIT = POSITION_POOL_MAX;
