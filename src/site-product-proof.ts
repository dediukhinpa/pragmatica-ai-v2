import { namesDefinition, productPhrase } from './product-phrase';

/** Что сайт карточки доказывает про позицию: точный товар, только предмет или ничего. */
export type SiteProof = 'exact' | 'similar' | 'none';

/**
 * Окно в словах, в котором предмет и определение считаются описанием одного товара: «собираем
 * календари, по большей части квартальные и карманные, настенные с постерами из объёмного
 * пластика» (боевая страница). Окно не выходит за предложение или пункт меню: слова из разных
 * пунктов («Календари» и «Объёмные буквы») одним товаром не считаются.
 */
export const PROOF_WINDOW_WORDS = 20;

/** Границы пунктов и предложений: через них слова одним товаром не служат. */
const SEGMENT_BREAK = /[\n\r.;|•·!?()[\]{}]+/u;

/**
 * Предлоги, которыми часть предложения присоединяется к предмету: «..., настенные с постерами
 * из объёмного пластика», «..., визитки с объёмной печатью». Часть без предлога, где определение
 * стоит при своём слове («..., объёмные буквы»), начинает новый товар.
 */
const ATTACHING_PREPOSITIONS = new Set(['с', 'со', 'из', 'на', 'в', 'во', 'без', 'под', 'для']);

/** Слова части предложения (запятая - граница части). */
function wordsOfPart(part: string): string[] {
  return part.split(/\s+/u).filter((word) => word !== '');
}

/** Окна из подряд идущих слов одной части. */
function windowsOf(words: readonly string[]): string[] {
  const last = Math.max(0, words.length - PROOF_WINDOW_WORDS);
  return Array.from({ length: last + 1 }, (_, from) =>
    words.slice(from, from + PROOF_WINDOW_WORDS).join(' '),
  );
}

/** Определение стоит в части после предлога, присоединяющего её к предмету. */
function attachedByPreposition(words: readonly string[], qualifiers: readonly string[]): boolean {
  const at = words.findIndex((word) => namesDefinition(qualifiers, word));
  const before = words.slice(0, Math.max(0, at));
  return at > 0 && before.some((word) => ATTACHING_PREPOSITIONS.has(word.toLowerCase()));
}

/** Вывод по страницам сайта: уровень и фраза, на которой он держится (для строки «на сайте»). */
export interface SiteProofDetail {
  proof: SiteProof;
  /** Окно страницы, где предмет и определение рядом; для `similar` - окно с предметом. */
  quote?: string | undefined;
  /** Адрес страницы с этой фразой. */
  url?: string | undefined;
}

/**
 * R13 (D22): доказательство товара по страницам сайта самой карточки. Предмет позиции и её
 * определение стоят рядом (в одном пункте или фразе) - `exact`; предмет назван, а определение
 * нет или оно в другом месте страницы - `similar`; предмета нет или он не выделен - `none`
 * (чужого в списке быть не должно). Работает по основам слов позиции, списков товаров нет.
 */
export function siteProofDetail(
  position: string,
  pages: ReadonlyArray<{ url?: string | undefined; text: string }>,
): SiteProofDetail {
  const phrase = productPhrase(position);
  const heads = phrase.head === undefined ? [] : [phrase.head, ...(phrase.others ?? [])];
  if (heads.length === 0 || phrase.generic) return { proof: 'none' };
  let best: SiteProofDetail = { proof: 'none' };
  for (const { text, url } of pages) {
    if (!namesDefinition(heads, text)) continue;
    let similar: string | undefined;
    for (const sentence of text.split(SEGMENT_BREAK)) {
      const parts = sentence.split(',').map(wordsOfPart);
      for (const [at, words] of parts.entries()) {
        const named = windowsOf(words).find((window) => namesDefinition(heads, window));
        if (named === undefined) continue;
        similar ??= named;
        if (phrase.qualifiers.length === 0) return { proof: 'exact', quote: named, url };
        const near = windowsOf(words).find(
          (window) => namesDefinition(heads, window) && namesDefinition(phrase.qualifiers, window),
        );
        if (near !== undefined) return { proof: 'exact', quote: near, url };
        // Определение в следующей части через запятую: только если часть присоединена предлогом.
        const attached = parts
          .slice(at + 1)
          .find((later) => attachedByPreposition(later, phrase.qualifiers));
        if (attached !== undefined) {
          return { proof: 'exact', quote: `${words.join(' ')}, ${attached.join(' ')}`, url };
        }
      }
    }
    if (best.proof === 'none') best = { proof: 'similar', quote: similar, url };
  }
  return best;
}

/** Только уровень доказательства (см. `siteProofDetail`). */
export function siteProofOf(position: string, pages: readonly string[]): SiteProof {
  return siteProofDetail(
    position,
    pages.map((text) => ({ text })),
  ).proof;
}
