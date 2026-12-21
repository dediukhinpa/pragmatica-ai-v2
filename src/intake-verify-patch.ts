import { z } from 'zod';
import type { RequestCriteria, RequestItem } from './kit/domain/models';

/**
 * Правки заявки по проверяющему вызову (F21, .85). Репозиторий заявок запись не обновляет,
 * поэтому правки лежат рядом с уточнениями заявки и накладываются на чтении (как «нет, до 800»).
 */

/** Сколько фрагментов требований и признаков снимается за один проход. */
const DROP_MAX = 8;
/** Признаки заявки, которые проверяющий вправе снять как выдуманные. */
export const DROPPABLE_FLAGS = ['madeToOrderOnly', 'webOnly', 'cityOnly', 'makerAsk'] as const;
export type DroppableFlag = (typeof DROPPABLE_FLAGS)[number];

export const intakePatchSchema = z.object({
  colors: z.array(z.string().min(1)).max(5).optional(),
  volumesMl: z.array(z.number().positive()).max(5).optional(),
  maxPrice: z.number().positive().optional(),
  city: z.string().min(1).max(100).optional(),
  cityOnly: z.literal(true).optional(),
  quantity: z.number().positive().optional(),
  dropRequirements: z.array(z.string().min(1)).max(DROP_MAX).optional(),
  dropFlags: z.array(z.enum(DROPPABLE_FLAGS)).max(DROPPABLE_FLAGS.length).optional(),
});
export type IntakePatch = z.infer<typeof intakePatchSchema>;

/** Число правок в наборе (для журнала). */
export function patchSize(patch: IntakePatch): number {
  return (
    (patch.colors === undefined ? 0 : 1) +
    (patch.volumesMl === undefined ? 0 : 1) +
    (patch.maxPrice === undefined ? 0 : 1) +
    (patch.city === undefined ? 0 : 1) +
    (patch.cityOnly === undefined ? 0 : 1) +
    (patch.quantity === undefined ? 0 : 1) +
    (patch.dropRequirements?.length ?? 0) +
    (patch.dropFlags?.length ?? 0)
  );
}

/** Новый набор поверх прежнего: значения заменяются, списки снятий складываются. */
export function mergePatch(base: IntakePatch | undefined, next: IntakePatch): IntakePatch {
  const union = <T>(a: readonly T[] | undefined, b: readonly T[] | undefined): T[] => [
    ...new Set([...(a ?? []), ...(b ?? [])]),
  ];
  const dropRequirements = union(base?.dropRequirements, next.dropRequirements).slice(-DROP_MAX);
  const dropFlags = union(base?.dropFlags, next.dropFlags);
  return {
    ...(base ?? {}),
    ...next,
    ...(dropRequirements.length === 0 ? {} : { dropRequirements }),
    ...(dropFlags.length === 0 ? {} : { dropFlags }),
  };
}

/** Фрагмент для сравнения: регистр и пробелы приведены. */
export function normalizedFragment(part: string): string {
  return part.toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ').trim();
}

/** Фрагменты требований: по `;`, `,` и переводу строки. */
export function requirementFragments(text: string | undefined): string[] {
  return (text ?? '')
    .split(/[;,\n]/u)
    .map(normalizedFragment)
    .filter((part) => part !== '');
}

/** Требования без снятых фрагментов: снимается только фрагмент, равный снимаемому целиком. */
function requirementsWithout(
  text: string | undefined,
  drop: readonly string[],
): string | undefined {
  if (text === undefined) return undefined;
  const dropped = new Set(drop.map(normalizedFragment));
  const kept = text
    .split(/[;,\n]/u)
    .map((part) => part.trim())
    .filter((part) => part !== '' && !dropped.has(normalizedFragment(part)));
  return kept.length === 0 ? undefined : kept.join(', ');
}

/** Позиция с правками. Количество меняется только у единственной позиции заявки. */
export function patchedItem(item: RequestItem, patch: IntakePatch, single: boolean): RequestItem {
  const flags = new Set(patch.dropFlags ?? []);
  const base: RequestCriteria = { ...(item.criteria ?? {}) };
  for (const flag of ['madeToOrderOnly', 'webOnly', 'cityOnly'] as const) {
    if (flags.has(flag)) delete base[flag];
  }
  const criteria: RequestCriteria = {
    ...base,
    ...(patch.colors === undefined ? {} : { colors: patch.colors }),
    ...(patch.volumesMl === undefined ? {} : { volumesMl: patch.volumesMl }),
    ...(patch.maxPrice === undefined ? {} : { maxPrice: patch.maxPrice }),
    ...(patch.city === undefined ? {} : { city: patch.city }),
    ...(patch.cityOnly === undefined ? {} : { cityOnly: true }),
  };
  const requirements = requirementsWithout(item.requirements, patch.dropRequirements ?? []);
  const { makerAsk: _makerAsk, requirements: _requirements, ...rest } = item;
  return {
    ...rest,
    ...(Object.keys(criteria).length === 0 ? {} : { criteria }),
    ...(requirements === undefined ? {} : { requirements }),
    ...(item.makerAsk === true && !flags.has('makerAsk') ? { makerAsk: true as const } : {}),
    ...(single && patch.quantity !== undefined ? { quantity: patch.quantity } : {}),
  };
}
