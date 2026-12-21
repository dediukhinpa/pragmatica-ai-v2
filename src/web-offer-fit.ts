import { registrableDomain } from '@business-ai/core';
import type { WebSearchHit } from '@business-ai/core';

import type { PurchaseRequest } from './kit/domain/models';
import type { SupplierCandidate } from './kit/domain/shortlist';
import { positionHasSubject, productPhrase, rowSubjectOf, titleSubjectOf } from './product-phrase';
import {
  colorsIn,
  rowCriteriaVerdict,
  type CriteriaFit,
  type RequestCriteria,
} from './request-criteria';

/** Позиция заявки: название и критерии (всё, что нужно для сверки названия товара). */
type RequestItem = PurchaseRequest['items'][number];

/** Сколько букв слова позиции сверяется с текстом: «металлическая» и «металлический». */
const QUALIFIER_STEM_CHARS = 5;
/** Короче слово не требование («для», «без», «под»). */
const QUALIFIER_MIN_CHARS = 5;
/** Сколько неподтверждённых требований называется в пометке. */
const QUALIFIERS_SHOWN = 3;
/** Название в пометке проверки сайта не длиннее этого. */
const NOTE_TITLE_MAX_CHARS = 160;

/** Нижний регистр, «ё» как «е». */
function plain(text: string): string {
  return text.toLowerCase().replaceAll('ё', 'е');
}

/** Итог сверки названия товара с критериями позиции. */
export interface OfferFit {
  fit: CriteriaFit;
  /** Что не совпало или не названо («другой цвет», «объём не указан, уточните»). */
  note?: string | undefined;
}

/**
 * Сверка названия товара (заголовок выдачи, название на странице) с критериями позиции: цвет,
 * объём, бюджет. Без цены бюджет не проверить - при бюджете в заявке итог «неизвестно». Цена
 * передаётся, когда она есть (строка цены со страницы).
 */
export function offerFitOf(
  criteria: RequestCriteria | undefined,
  offer: string,
  price?: { amount: number; currency: string; qualified?: boolean | undefined },
): OfferFit {
  if (criteria?.maxPrice !== undefined && price === undefined) {
    return { fit: 'unknown', note: 'цена не указана, бюджет не проверить' };
  }
  const verdict = rowCriteriaVerdict(criteria, {
    productName: offer,
    price: price?.amount ?? 1,
    currency: price?.currency ?? 'RUB',
    qualified: price?.qualified,
  });
  if (verdict.overBudget) return { fit: 'conflict', note: 'дороже бюджета' };
  return { fit: verdict.fit, note: verdict.note };
}

/** Заданы измеримые критерии товара (цвет или объём): без них название ничего не подтверждает. */
function hasMeasurable(criteria: RequestCriteria | undefined): boolean {
  return (criteria?.colors?.length ?? 0) > 0 || (criteria?.volumesMl?.length ?? 0) > 0;
}

/**
 * Слова позиции, которых нет в тексте: требования, названием не подтверждённые («металлическая»).
 * Цвета и числа не в счёт: их сверяет `offerFitOf`.
 */
export function unconfirmedWordsOf(position: string, text: string): string[] {
  const haystack = plain(text);
  const words = plain(position).match(/\p{L}+/gu) ?? [];
  return words
    .filter((word) => word.length >= QUALIFIER_MIN_CHARS && colorsIn(word).length === 0)
    .filter((word) => !haystack.includes(word.slice(0, QUALIFIER_STEM_CHARS)))
    .slice(0, QUALIFIERS_SHOWN);
}

/** Пометка о неподтверждённых требованиях позиции или `undefined`, если подтверждено всё. */
export function unconfirmedNoteOf(position: string, text: string): string | undefined {
  const words = unconfirmedWordsOf(position, text);
  if (words.length === 0) return undefined;
  // Сверка идёт с названием товара, а не со всем сайтом: пишем ровно это.
  return `в названии товара не указано: ${words.map((word) => `«${word}»`).join(', ')}, проверьте`;
}

/** Ключ сайта для сопоставления находки поиска и кандидата. */
function siteKeyOf(url: string | undefined): string {
  return url === undefined || url === '' ? '' : registrableDomain(url);
}

/** Заголовок выдачи, подтверждающий товар позиции целиком, и пометка о том, что не названо. */
export interface TitleProof {
  position: string;
  title: string;
  url: string;
  note?: string | undefined;
}

/**
 * D30: заголовок результата поиска называет предмет позиции и ВСЕ её измеримые критерии (цвет,
 * объём) без противоречий - на сайте именно этот товар, цена может быть не названа. Позиция без
 * цвета и объёма ничего не получает: подтверждать нечем. Неназванное прочее («металлическая»)
 * не снижает точность, а идёт пометкой «проверьте».
 */
export function titleProofOf(
  items: readonly RequestItem[],
  hit: Pick<WebSearchHit, 'title' | 'url' | 'snippet'>,
): TitleProof | undefined {
  for (const item of items) {
    if (!positionHasSubject(item.name) || !hasMeasurable(item.criteria)) continue;
    if (titleSubjectOf(item.name, hit.title).kind !== 'same') continue;
    if (offerFitOf(item.criteria, hit.title).fit !== 'confirmed') continue;
    const note = unconfirmedNoteOf(item.name, `${hit.title} ${hit.snippet}`);
    return { position: item.name, title: hit.title, url: hit.url, note };
  }
  return undefined;
}

/** Готовый текст проверки сайта: что названо в заголовке, ссылка и что проверить. */
function proofNoteOf(proof: TitleProof): string {
  const title =
    proof.title.length > NOTE_TITLE_MAX_CHARS
      ? `${proof.title.slice(0, NOTE_TITLE_MAX_CHARS)}...`
      : proof.title;
  const head = `в заголовке страницы «${title}» (${proof.url})`;
  return proof.note === undefined ? head : `${head}; ${proof.note}`;
}

/**
 * Кандидаты интернета, у которых заголовок найденной страницы называет товар заявки со всеми
 * цветом и объёмом: `siteProof: 'exact'` и пометка. Цена не нужна («цена на сайте не указана»).
 * Кандидат, у которого уже есть точная цена или проверка сайта, не трогается.
 */
export function withTitleProofs(
  candidates: readonly SupplierCandidate[],
  hits: readonly Pick<WebSearchHit, 'title' | 'url' | 'snippet'>[],
  items: readonly RequestItem[],
): SupplierCandidate[] {
  return candidates.map((candidate) => {
    if (candidate.siteProof !== undefined) return candidate;
    if ((candidate.webPrices ?? []).some((price) => price.approximate !== true)) return candidate;
    const site = siteKeyOf(candidate.reference);
    if (site === '') return candidate;
    for (const hit of hits) {
      if (siteKeyOf(hit.url) !== site) continue;
      const proof = titleProofOf(items, hit);
      if (proof === undefined) continue;
      const proven = {
        ...candidate,
        siteProof: 'exact' as const,
        siteProofNote: proofNoteOf(proof),
      };
      return withoutContradictedPrices(proven, items);
    }
    return candidate;
  });
}

/**
 * D30: на сайте подтверждён товар позиции (заголовок страницы называет предмет, цвет и объём), а
 * цена со страницы - товар с известным расхождением по названному критерию (жёлтая вместо
 * чёрной): такая цена не показывается рядом с подтверждённой строкой, иначе строка читается
 * как «похожий». Цены без расхождения (критерий не назван) остаются.
 */
function withoutContradictedPrices(
  candidate: SupplierCandidate,
  items: readonly RequestItem[],
): SupplierCandidate {
  const prices = candidate.webPrices;
  if (prices === undefined) return candidate;
  const kept = prices.filter((price) => {
    const item = items.find((entry) => entry.name === price.item);
    if (item === undefined || price.offer === undefined) return true;
    const paid = { amount: price.amount, currency: price.currency };
    return offerFitOf(item.criteria, price.offer, paid).fit !== 'conflict';
  });
  if (kept.length === prices.length) return candidate;
  const { webPrices: _dropped, ...rest } = candidate;
  return kept.length === 0 ? rest : { ...rest, webPrices: kept };
}

/** Основа определения короче этого не сверяется: слишком много случайных совпадений. */
const QUALIFIER_CHECK_MIN_CHARS = 4;
/** Сколько букв основы определения сверяется с названием товара. */
const QUALIFIER_CHECK_STEM_CHARS = 5;

/**
 * R31: заметные свойства позиции (прилагательные, материал, «с шапкой»), которых нет в названии
 * товара. Назначение («для чая») не свойство. Пусто - у позиции нет таких определений.
 */
function qualifierStemsOf(position: string): string[] {
  const phrase = productPhrase(position);
  return phrase.qualifiers.filter(
    (stem) =>
      Array.from(stem).length >= QUALIFIER_CHECK_MIN_CHARS && !phrase.purposes.includes(stem),
  );
}

/** Слова позиции, которым принадлежат основы (для пометки: «объемными», «шапками»). */
function wordsOfStems(position: string, stems: readonly string[]): string[] {
  const words = plain(position).match(/\p{L}+/gu) ?? [];
  return stems.map(
    (stem) =>
      words.find((word) => word.startsWith(stem.slice(0, QUALIFIER_CHECK_MIN_CHARS))) ?? stem,
  );
}

/**
 * R31: цена с сайта, у которой название товара не называет НИ ОДНОГО определения позиции
 * («объемными шапками» - в названии ни «объемный», ни «шапка»), - не «тот же товар»: подтверждать
 * нечем, и модель, и код видят лишь предмет. Такая цена становится «похожей» с пометкой, чего на
 * сайте не указано. Граница D30: у позиции есть измеримый критерий (цвет, объём) - решает сверка
 * критериев, неназванное прочее идёт пометкой «проверьте», точность не снижается. Названо хотя бы
 * одно определение - цена остаётся как есть.
 */
export function withQualifierCheck(
  candidates: readonly SupplierCandidate[],
  items: readonly RequestItem[],
): SupplierCandidate[] {
  return candidates.map((candidate) => {
    if (candidate.webPrices === undefined) return candidate;
    let changed = false;
    const webPrices = candidate.webPrices.map((price) => {
      const offer = price.offer;
      if (price.similar === true || price.approximate === true || offer === undefined) return price;
      if (price.gradeReason !== undefined) return price;
      const item = items.find((entry) => entry.name === price.item);
      if (item === undefined || !positionHasSubject(item.name) || hasMeasurable(item.criteria)) {
        return price;
      }
      const stems = qualifierStemsOf(item.name);
      if (stems.length === 0) return price;
      const haystack = plain(`${offer} ${price.note ?? ''}`);
      const named = stems.some((stem) =>
        haystack.includes(stem.slice(0, QUALIFIER_CHECK_STEM_CHARS)),
      );
      if (named) return price;
      changed = true;
      const words = wordsOfStems(item.name, stems).slice(0, QUALIFIERS_SHOWN);
      const note = noteWith(
        price.note,
        `в названии товара не указано: ${words.map((word) => `«${word}»`).join(', ')}, проверьте`,
      );
      return {
        ...price,
        approximate: true as const,
        similar: true as const,
        ...(note === undefined ? {} : { note }),
      };
    });
    return changed ? { ...candidate, webPrices } : candidate;
  });
}

/** Заметка цены с добавленной пометкой (повтор не дописывается). */
function noteWith(note: string | undefined, extra: string | undefined): string | undefined {
  if (extra === undefined) return note;
  if (note === undefined || note === '') return extra;
  return note.includes(extra) ? note : `${note}; ${extra}`;
}

/**
 * D30: цена со страницы сверяется с критериями позиции по названию товара. Модель ответила «не
 * тот же товар» (`exact: false`), но название называет предмет позиции и все её измеримые
 * критерии без противоречий (цвет, объём, бюджет) - та же позиция: метки «приблизительно»
 * снимаются, неназванное прочее («металлическая») идёт в заметку цены. Известное расхождение
 * (жёлтая вместо чёрной, 500 мл вместо 700) называется в заметке: «отличие от заявки: другой цвет».
 * Цены с подписью кода (близкое слово, предмет не назван) не меняются.
 */
export function withConfirmedOffers(
  candidates: readonly SupplierCandidate[],
  items: readonly RequestItem[],
): SupplierCandidate[] {
  return candidates.map((candidate) => {
    if (candidate.webPrices === undefined) return candidate;
    let changed = false;
    const webPrices = candidate.webPrices.map((price) => {
      const offer = price.offer;
      if (price.similar === true || offer === undefined || price.gradeReason !== undefined) {
        return price;
      }
      const item = items.find((entry) => entry.name === price.item);
      if (item === undefined || !positionHasSubject(item.name) || !hasMeasurable(item.criteria)) {
        return price;
      }
      if (rowSubjectOf(item.name, offer).kind !== 'same') return price;
      const paid = {
        amount: price.amount,
        currency: price.currency,
        // «От N» бюджет не подтверждает: итоговая цена может быть выше.
        qualified: price.qualifier !== undefined,
      };
      const fit = offerFitOf(item.criteria, offer, paid);
      if (fit.fit === 'conflict') {
        const note = noteWith(price.note, `отличие от заявки: ${fit.note ?? 'критерий'}`);
        if (note === price.note) return price;
        changed = true;
        return { ...price, ...(note === undefined ? {} : { note }) };
      }
      if (fit.fit !== 'confirmed' || price.approximate !== true) return price;
      changed = true;
      const { approximate: _approximate, ...exact } = price;
      const unconfirmed = unconfirmedNoteOf(item.name, `${offer} ${price.note ?? ''}`);
      const note = noteWith(price.note, unconfirmed);
      return { ...exact, ...(note === undefined ? {} : { note }) };
    });
    return changed ? { ...candidate, webPrices } : candidate;
  });
}
