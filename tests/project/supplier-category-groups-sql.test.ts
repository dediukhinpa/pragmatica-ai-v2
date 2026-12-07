import { describe, expect, test } from 'bun:test';
import type { PgClient, PgRow } from '@business-ai/adapters';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { PostgresSupplierRepository } from '../../src/kit/adapters/postgres/supplier-repository';
import {
  categoryGroupConditions,
  categoryGroupOf,
} from '../../src/kit/domain/category-groups';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { SupplierCardQuery } from '../../src/kit/ports/repositories.owned';

/**
 * Товарные группы в Postgres-адаптере (04.12.2026). Живой базы в тестах нет, поэтому
 * поддельный клиент запоминает SQL и параметры: проверяется текст условия, что без группы
 * запрос байт в байт прежний, и что шаблоны в SQL те же, что у адаптера в памяти. Последнее
 * проверяется разбором своего же SQL: условие группы вычисляется по пойманным параметрам тем
 * же преобразованием значения, что пишет SQL, и сравнивается с выборкой адаптера в памяти.
 */

interface Query {
  sql: string;
  params: readonly unknown[];
}

/** Клиент, который запоминает запросы и не находит ни одной строки. */
function recordingClient(queries: Query[]): PgClient {
  const client: PgClient = {
    async query(sql, params): Promise<PgRow[]> {
      queries.push({ sql, params: params ?? [] });
      return [];
    },
    transaction: async (run) => run(client),
    close: async () => undefined,
  };
  return client;
}

async function sqlOf(query: SupplierCardQuery): Promise<Query> {
  const queries: Query[] = [];
  await new PostgresSupplierRepository(recordingClient(queries)).searchCards(query);
  const [first] = queries;
  if (first === undefined) throw new Error('запроса не было');
  return first;
}

const GROUP_ARRAY = 'unnest(s.categories || s.personalization_types || s.technologies)';
const VALUE_SQL =
  `(' ' || regexp_replace(replace(lower(v), 'ё', 'е'), '[\\s.,;:()/"«»-]+', ' ', 'g') || ' ')`;
const LIMIT = 50;

describe('SQL поиска карточек по товарной группе', () => {
  test('без группы запрос прежний: и с флагом, и без него', async () => {
    const plain = await sqlOf({ category: 'крепёж', limit: LIMIT });
    const flagged = await sqlOf({ category: 'крепёж', categoryGroups: true, limit: LIMIT });
    expect(flagged).toEqual(plain);
    expect(plain.sql).not.toContain('personalization_types');
    // Группа без флага вызова тоже не расширяется: поиск по словам позиции остаётся прежним.
    const unflagged = await sqlOf({ category: 'персонализация', limit: LIMIT });
    expect(unflagged.sql).not.toContain('personalization_types');
  });

  test('с группой: прежнее условие ИЛИ шаблоны группы по трём спискам карточки', async () => {
    const group = categoryGroupOf('персонализация');
    if (group === undefined) throw new Error('нет группы');
    const { sql, params } = await sqlOf({
      category: 'персонализация',
      categoryGroups: true,
      limit: LIMIT,
    });
    expect(sql).toContain(`(EXISTS (SELECT 1 FROM unnest(s.categories) v`);
    expect(sql).toContain(` OR EXISTS (SELECT 1 FROM ${GROUP_ARRAY} v`);
    expect(sql).toContain(`${VALUE_SQL} ~ $`);
    // Параметры: подстрока прежнего условия, затем шаблоны группы по порядку, затем лимит.
    expect(params).toEqual(['персонализация', ...categoryGroupConditions(group).flat(), LIMIT]);
  });
});

/** Значение массива так, как его превращает `VALUE_SQL` (lower, «ё», разделители, пробелы). */
function sqlSpaced(value: string): string {
  const folded = value.toLowerCase().replaceAll('ё', 'е');
  return ` ${folded.replace(/[\s.,;:()/"«»-]+/g, ' ')} `;
}

/** Списки карточки по столбцам `suppliers`, которые может перебирать условие группы. */
const COLUMN_VALUES: Readonly<Record<string, (card: SupplierCard) => readonly string[]>> = {
  categories: (item) => item.supplies.categories,
  personalization_types: (item) => item.personalizationTypes ?? [],
  technologies: (item) => item.technologies ?? [],
};

/** Условие группы, разобранное из своего SQL. */
interface ParsedGroup {
  /** Какие столбцы-списки перебирает `unnest`. */
  columns: string[];
  /** Альтернативы через OR, внутри - шаблоны через AND (значения параметров `~ $n`). */
  alternatives: string[][];
}

/** Разбор последнего `unnest(...) v WHERE ...` запроса: это условие группы. */
function parseGroup(sql: string, params: readonly unknown[]): ParsedGroup {
  const unnest = [...sql.matchAll(/unnest\(([^)]*)\) v/g)].at(-1);
  if (unnest?.index === undefined) throw new Error('нет условия группы');
  const columns = (unnest[1] ?? '').split(' || ').map((name) => name.replace(/^s\./, ''));
  const where = sql.slice(sql.indexOf('WHERE', unnest.index) + 'WHERE'.length);
  const body = where.slice(0, where.lastIndexOf('))'));
  const alternatives = body.split(') OR (').map((part) =>
    [...part.matchAll(/~ \$(\d+)/g)].map((match) => String(params[Number(match[1]) - 1])),
  );
  return { columns, alternatives };
}

function card(
  id: string,
  categories: string[],
  extra: Partial<SupplierCard> = {},
): SupplierCard {
  return {
    id,
    name: `Поставщик ${id}`,
    status: 'active',
    contacts: [],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
    ...extra,
  };
}

const CARDS: readonly SupplierCard[] = [
  card('a', ['Лазерная гравировка']),
  card('b', ['ручки'], { personalizationTypes: ['Тампопечать'] }),
  card('c', ['кружки'], { technologies: ['УФ-печать'] }),
  card('d', ['медали и кубки']),
  card('e', ['Мёд-Липовый']),
  card('f', ['головные уборы']),
  card('g', ['полотенца']),
  card('h', ['декор для дома']),
  card('i', ['персонализация обуви']),
  card('j', ['термокружки']),
];

describe('память и SQL отбирают одно и то же', () => {
  for (const category of ['персонализация', 'сладости', 'одежда', 'нанесение логотипа']) {
    test(category, async () => {
      const memory = new MemorySupplierRepository();
      for (const item of CARDS) await memory.saveCard(item);
      const fromMemory = await memory.searchCards({ category, categoryGroups: true, limit: LIMIT });
      const { sql, params } = await sqlOf({ category, categoryGroups: true, limit: LIMIT });
      const { columns, alternatives } = parseGroup(sql, params);
      expect(alternatives.length).toBeGreaterThan(0);
      const needle = category.toLowerCase().replaceAll('ё', 'е');
      const fromSql = CARDS.filter((item) => {
        const old = item.supplies.categories.some((value) =>
          value.toLowerCase().replaceAll('ё', 'е').includes(needle),
        );
        const values = columns.flatMap((column) => {
          const read = COLUMN_VALUES[column];
          if (read === undefined) throw new Error(`неизвестный столбец ${column}`);
          return read(item).map(sqlSpaced);
        });
        const inGroup = values.some((value) =>
          alternatives.some((patterns) =>
            patterns.every((pattern) => new RegExp(pattern).test(value)),
          ),
        );
        return old || inGroup;
      });
      expect(fromMemory.map((item) => item.id).sort()).toEqual(
        fromSql.map((item) => item.id).sort(),
      );
    });
  }
});
