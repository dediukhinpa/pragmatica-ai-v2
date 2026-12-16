import { isValidInn } from '../kit/domain/requisites';

/**
 * Разбор свободного текста поля компании «Все юридические лица» (задача 201): «1) ООО Ромашка
 * ИНН 7701234567; 2) ИНН 5012345678 ИП Иванов И. И.», с нумерацией «1)» или «1.», разными
 * разделителями (`;`, переводы строк) и ИНН до или после названия. ИНН берётся только
 * правильный (10 или 12 цифр с контрольной суммой): неверный запись не создаёт, чтобы по нему
 * не привязывалась чужая компания. Название - как в тексте, без номера пункта и слова «ИНН».
 */

/** Юрлицо из текста поля. */
export interface LegalEntityMention {
  /** Название как в тексте; пусто, если в пункте был только ИНН. */
  name: string;
  inn: string;
}

/** Номер пункта: «1)» или «1.» в начале пункта или после разделителя; не часть ИНН. */
const NUMBERING = /(?:^|[\s;])\d{1,2}\s*[).](?=\s)/g;
/** ИНН отдельным числом: ровно 10 или 12 цифр. */
const INN_NUMBER = /(?<!\d)(\d{12}|\d{10})(?!\d)/g;
/** Слово «ИНН» (и «ИНН:», «ИНН/КПП») перед числом. */
const INN_WORD = /ИНН\s*[:№#-]?\s*/gi;
const EDGE_PUNCTUATION = /^[\s,;:.\-–—()]+|[\s,;:\-–—(]+$/g;

/** Пункты текста: по нумерации, затем по `;` и переводам строк. */
function segmentsOf(text: string): string[] {
  const normalized = text.replace(/\r/g, '\n').replace(/<br\s*\/?>/gi, '\n');
  return normalized
    .replace(NUMBERING, '\n')
    .split(/[\n;]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/** Юрлица из текста поля, без повторов по ИНН (порядок как в тексте). */
export function parseLegalEntitiesText(text: string | null | undefined): LegalEntityMention[] {
  if (text === null || text === undefined) return [];
  const found = new Map<string, LegalEntityMention>();
  for (const segment of segmentsOf(text)) {
    const inns = [...segment.matchAll(INN_NUMBER)]
      .map((match) => match[1] ?? '')
      .filter((inn) => isValidInn(inn));
    if (inns.length === 0) continue;
    // Несколько ИНН в одном пункте: название к конкретному ИНН не отнести - только ИНН.
    const name =
      inns.length === 1
        ? segment
            .replace(INN_WORD, '')
            .replace(INN_NUMBER, '')
            .replace(/\(\s*\)/g, '')
            .replace(EDGE_PUNCTUATION, '')
            .replace(/\s{2,}/g, ' ')
            .trim()
        : '';
    for (const inn of inns) {
      if (!found.has(inn)) found.set(inn, { name, inn });
    }
  }
  return [...found.values()];
}

/** Значение поля из ответа портала: строка или список строк (множественное поле). */
export function legalFieldText(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const parts = raw.filter((part): part is string => typeof part === 'string');
    return parts.length === 0 ? undefined : parts.join('\n');
  }
  return undefined;
}
