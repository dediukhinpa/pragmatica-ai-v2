import { parseTurnoverByYear } from './supplier-card-values';

/**
 * Оборот поставщика с несколькими юрлицами (patch-148; решение связного 09.12.2026, владелец:
 * «не знаю как лучше»). Структура оборота не меняется: в карточке остаётся «Оборот по годам».
 * Сотрудник пишет оборот по каждому юрлицу: «ООО А (ИНН): 2024 - 100 млн; ООО Б (ИНН): 2024 -
 * 50 млн». В оборот по годам записывается сумма по юрлицам, исходный текст с разбивкой -
 * заметкой карточки (её пишет вызывающий код). Год пишется, только если сумма разобрана у
 * каждого юрлица, которое его называет: иначе сумма за год была бы занижена.
 */

/** Итог разбора оборота по юрлицам. */
export type EntityTurnover =
  | {
      ok: true;
      /** Суммы по годам, от нового года к старому; годы с неразобранной суммой не входят. */
      years: Array<{ year: number; rub: number }>;
      /** Сколько юрлиц названо. */
      entities: number;
      /** Годы, которые не записаны: у одного из юрлиц сумма не разобрана. */
      skippedYears: number[];
    }
  | { ok: false };

const FAIL: EntityTurnover = { ok: false };

/** Начало юрлица: название и ИНН (10 или 12 цифр) в скобках, затем двоеточие. */
const ENTITY_HEAD = /(?:^|[;\n])\s*([^;\n()]+?)\s*\(\s*(\d{10}|\d{12})\s*\)\s*:/g;
/** Границы годов внутри юрлица - те же, что у разбора оборота по годам. */
const YEAR_SPLIT = /[;\n]+|,\s*(?=(?:19|20)\d{2}\b)/;
const YEAR_MENTION = /\b(?:19|20)\d{2}\b/g;

/** Суммы одного юрлица по годам и годы, сумму которых разобрать не удалось. */
interface EntityYears {
  sums: Map<number, number>;
  broken: Set<number>;
}

/** Разобрать годы одного юрлица; null - в части нет ни года, ни суммы, понять её нельзя. */
function entityYears(body: string): EntityYears | null {
  const parts = body
    .split(YEAR_SPLIT)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.length === 0) return null;
  const result: EntityYears = { sums: new Map(), broken: new Set() };
  for (const part of parts) {
    const parsed = parseTurnoverByYear(part);
    const one = parsed.ok ? parsed.years[0] : undefined;
    if (one !== undefined && parsed.ok && parsed.years.length === 1) {
      if (result.sums.has(one.year)) result.broken.add(one.year);
      else result.sums.set(one.year, one.rub);
      continue;
    }
    const mentioned = [...part.matchAll(YEAR_MENTION)].map((match) => Number(match[0]));
    if (mentioned.length === 0) return null;
    for (const year of mentioned) result.broken.add(year);
  }
  return result;
}

/**
 * Разобрать оборот по юрлицам. `ok: false` - текст не в этом формате (первым должно идти
 * юрлицо с ИНН) или в нём есть часть без года.
 */
export function parseTurnoverByEntity(raw: string): EntityTurnover {
  const text = raw.trim();
  const heads = [...text.matchAll(ENTITY_HEAD)];
  const first = heads[0];
  if (first === undefined || text.slice(0, first.index).trim() !== '') return FAIL;
  const entities: EntityYears[] = [];
  for (const [position, head] of heads.entries()) {
    const start = head.index + head[0].length;
    const end = heads[position + 1]?.index ?? text.length;
    const years = entityYears(text.slice(start, end));
    if (years === null) return FAIL;
    entities.push(years);
  }
  const broken = new Set(entities.flatMap((item) => [...item.broken]));
  const totals = new Map<number, number>();
  for (const { sums } of entities) {
    for (const [year, rub] of sums) {
      if (!broken.has(year)) totals.set(year, (totals.get(year) ?? 0) + rub);
    }
  }
  const years = [...totals.entries()]
    .map(([year, rub]) => ({ year, rub }))
    .sort((a, b) => b.year - a.year);
  return {
    ok: true,
    years,
    entities: entities.length,
    skippedYears: [...broken].sort((a, b) => b - a),
  };
}

/** Подпись заметки с разбивкой оборота по юрлицам. */
export const TURNOVER_ENTITIES_NOTE_PREFIX = 'Оборот по юрлицам: ';

/** Заметка с исходным текстом оборота по юрлицам. */
export function turnoverEntitiesNote(raw: string): string {
  return `${TURNOVER_ENTITIES_NOTE_PREFIX}${raw.trim()}`;
}
