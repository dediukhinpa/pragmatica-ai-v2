import { sourceNamedIn, type NamedSource } from './agents/order-calc/supplier-source-intent';

/**
 * Режим «из базы» (решение владельца 18.12.2026): «из базы» без слов-ограничителей - база идёт
 * первой, а недобор до размера списка добирают канал и интернет с пометкой источника. Строгий
 * режим (без добора) - только при явном ограничителе («только из базы», «исключительно по
 * базе») и для Битрикса и CRM: там фильтр задан самим названием источника. Слов товаров нет.
 */

/** «Из базы»: предлог и слово «база» (в том числе «нашей базы»); Битрикс и CRM сюда не входят. */
const SOFT_BASE = new RegExp(
  '(?<!\\p{L})(?:из|по|в)\\s+(?:нашей\\s+|нашу\\s+|общей\\s+|сво(?:ей|ю)\\s+)?' +
    'баз[аыуе](?!\\p{L})(?!\\s+(?:контакт|поставщик))',
  'iu',
);
/** Слово-ограничитель в нескольких словах перед названием источника или в самой фразе. */
const RESTRICTOR =
  /(?<!\p{L})(?:только|исключительно|лишь|строго)(?!\p{L})(?:\s+\p{L}+){0,2}\s*$/iu;

/** Как источник назван в реплике: сам источник и можно ли добирать недобор другими. */
export interface SourceMention {
  source: NamedSource;
  /** «Из базы» без ограничителя: недобор добирается каналом и интернетом. */
  soft: boolean;
}

/** Источник, названный в тексте, и мягкость: undefined - источник не назван. */
export function sourceMentionIn(text: string): SourceMention | undefined {
  const source = sourceNamedIn(text);
  if (source === undefined) return undefined;
  if (source !== 'base') return { source, soft: false };
  const match = SOFT_BASE.exec(text);
  if (match === null) return { source, soft: false };
  const upToEnd = text.slice(0, match.index + match[0].length);
  return { source, soft: !RESTRICTOR.test(upToEnd) };
}

/**
 * «Только база» названа мягко: последняя реплика сотрудника, где назван источник, а без реплики
 * - последнее уточнение заявки. Источника в словах нет (его назвала модель сама) - строго.
 */
export function baseIsSoft(
  inReplies: SourceMention | undefined,
  clarifications: readonly string[],
): boolean {
  if (inReplies !== undefined) return inReplies.source === 'base' && inReplies.soft;
  for (const text of [...clarifications].reverse()) {
    const mention = sourceMentionIn(text);
    if (mention !== undefined) return mention.source === 'base' && mention.soft;
  }
  return false;
}
