import { namesDefinition, productPhrase } from './product-phrase';

/** Что сайт карточки доказывает про позицию: точный товар, только предмет или ничего. */
export type SiteProof = 'exact' | 'similar' | 'none';

/**
 * R13 (D22): доказательство товара по текстам страниц сайта самой карточки. Предмет позиции
 * назван и названо хотя бы одно её определение - `exact`; назван один предмет - `similar`;
 * предмета нет или он не выделен - `none` (чужого в списке быть не должно). Работает по
 * основам слов позиции, списков товаров нет. Предмет и определение берутся с одной страницы.
 */
export function siteProofOf(position: string, pages: readonly string[]): SiteProof {
  const phrase = productPhrase(position);
  const heads = phrase.head === undefined ? [] : [phrase.head, ...(phrase.others ?? [])];
  if (heads.length === 0 || phrase.generic) return 'none';
  let proof: SiteProof = 'none';
  for (const text of pages) {
    if (!namesDefinition(heads, text)) continue;
    if (phrase.qualifiers.length === 0 || namesDefinition(phrase.qualifiers, text)) return 'exact';
    proof = 'similar';
  }
  return proof;
}
