import { runAuditedWebPageRead } from '@business-ai/core';
import type { ToolContext, WebPage } from '@business-ai/core';

import type { OrderCalcDeps } from './agents/order-calc/deps';
import { withinTurnReserve } from './agents/order-calc/turn-reserve';
import { siteHostOf } from './agents/order-calc/web-page-facts';
import { siteUrlVariants } from './agents/order-calc/site-check';
import { siteProofDetail, type SiteProofDetail } from './site-product-proof';

/**
 * Сколько карточек, ждущих подтверждения на сайте, проверяется за один поиск. Остальные не
 * показываются (лимит исчерпан = не подтверждено), следующий поиск проверит их заново.
 */
export const CARD_SITE_PROOF_MAX = 6;

/** Карточка по редкому определению, у которой есть сайт, и позиции, по которым она ждёт. */
export interface CardSiteTarget {
  cardId: string;
  website: string;
  positions: readonly string[];
}

/** Подтверждение: что доказал сайт и на какой странице. */
export interface CardSiteProof {
  proof: 'exact' | 'similar';
  quote?: string | undefined;
  url?: string | undefined;
}

/** Второй вид имени хоста: с «www.» и без него. */
export function otherWwwHost(host: string): string {
  return host.startsWith('www.') ? host.slice('www.'.length) : `www.${host}`;
}

/** Страницы сайта: сначала как записан адрес, при отказе - тот же сайт с «www.» или без. */
async function readSitePages(
  deps: OrderCalcDeps,
  context: ToolContext,
  host: string,
  words: readonly string[],
): Promise<WebPage[]> {
  for (const candidate of [host, otherWwwHost(host)]) {
    try {
      const outcome = await runAuditedWebPageRead(deps, context, candidate, {
        catalog: { words: [...words] },
      });
      if (outcome.pages.length > 0) return outcome.pages;
    } catch (error) {
      if (context.signal?.aborted === true) throw error;
    }
  }
  return [];
}

/**
 * R13 (D22): подтверждение товара карточки по страницам её собственного сайта. Возвращает только
 * подтверждённые (`exact` или `similar`); не открылся сайт, предмета нет, не хватило лимита или
 * времени хода - карточки в ответе нет, и она не показывается. Проверка сертификата не
 * отключается: меняется только имя хоста.
 */
export async function confirmCardsOnSite(
  deps: OrderCalcDeps,
  context: ToolContext,
  targets: readonly CardSiteTarget[],
): Promise<Map<string, CardSiteProof>> {
  const confirmed = new Map<string, CardSiteProof>();
  const batch = targets.slice(0, CARD_SITE_PROOF_MAX);
  if (batch.length < targets.length) {
    deps.log?.('card_site_proof_limited', { skipped: targets.length - batch.length });
  }
  const outcome = await withinTurnReserve(deps.clock, context, async (bounded) => {
    for (const target of batch) {
      const host = siteHostOf(siteUrlVariants(target.website)[0] ?? '');
      if (host === '') continue;
      const pages = await readSitePages(deps, bounded, host, target.positions);
      const texts = pages.map((page) => ({ url: page.url, text: page.text }));
      let best: SiteProofDetail = { proof: 'none' };
      for (const position of target.positions) {
        const detail = siteProofDetail(position, texts);
        if (detail.proof === 'exact' || (detail.proof === 'similar' && best.proof === 'none')) {
          best = detail;
        }
        if (best.proof === 'exact') break;
      }
      deps.log?.('card_site_proof', { cardId: target.cardId, proof: best.proof });
      if (best.proof === 'none') continue;
      confirmed.set(target.cardId, { proof: best.proof, quote: best.quote, url: best.url });
    }
  });
  if (!outcome.done) deps.log?.('shortlist_time_reserve', { step: 'card_site_proof', rows: 0 });
  return confirmed;
}
