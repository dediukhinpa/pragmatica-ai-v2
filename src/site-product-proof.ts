import { namesDefinition, productPhrase } from './product-phrase';

/** Что сайт карточки доказывает про позицию: точный товар, только предмет или ничего. */
export type SiteProof = 'exact' | 'similar' | 'none';

/**
 * Окно в словах, в котором предмет и определение считаются названием одного товара:
 * «квартальные календари с объёмным постером». Дальше они - разные пункты меню или разделы.
 */
export const PROOF_WINDOW_WORDS = 6;

/** Границы пунктов и фраз: перевод строки и знаки; слова через них одним названием не служат. */
const SEGMENT_BREAK = /[\n\r.;,|•·!?()[\]{}]+/u;

/** Окна из подряд идущих слов одного пункта или фразы. */
function windowsOf(text: string): string[] {
  const windows: string[] = [];
  for (const segment of text.split(SEGMENT_BREAK)) {
    const words = segment.split(/\s+/u).filter((word) => word !== '');
    if (words.length === 0) continue;
    const last = Math.max(0, words.length - PROOF_WINDOW_WORDS);
    for (let from = 0; from <= last; from += 1) {
      windows.push(words.slice(from, from + PROOF_WINDOW_WORDS).join(' '));
    }
  }
  return windows;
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
    const windows = windowsOf(text);
    if (phrase.qualifiers.length === 0) {
      return { proof: 'exact', quote: windows.find((w) => namesDefinition(heads, w)), url };
    }
    const near = windows.find(
      (window) => namesDefinition(heads, window) && namesDefinition(phrase.qualifiers, window),
    );
    if (near !== undefined) return { proof: 'exact', quote: near, url };
    if (best.proof === 'none') {
      best = { proof: 'similar', quote: windows.find((w) => namesDefinition(heads, w)), url };
    }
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
