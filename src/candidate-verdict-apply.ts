import type { WorkflowStateStore } from '@business-ai/core';
import { readRecentEmployeeMessages } from './agents/documents/employee-messages';
import { currentRequestMessages } from './request-intake-grounding';
import {
  VERDICT_DIFFERS_MAX_CHARS,
  VERDICT_REQUEST_MAX_CHARS,
  VERDICT_RANK_FOREIGN,
  COLOR_TRAIT_SUFFIX,
  MADE_TO_ORDER_TRAIT,
  VOLUME_TRAIT_SUFFIX,
  evaluateCandidates,
  normalizeVerdictText,
  verdictKeyOf,
  verdictRankOf,
  type CandidateVerdict,
  type VerdictRequestPosition,
  type VerdictRun,
  type VerdictRunDeps,
} from './candidate-verdict';
import type { MarketPriceSample } from './kit/domain/market-price';
import type { PurchaseRequest, RequestItem } from './kit/domain/models';
import type { ShortlistEntry } from './kit/domain/shortlist';

/**
 * Оценка кандидатов шорт-листа (E1, E14): код собирает тексты кандидатов из строк пула, зовёт
 * движок оценки и накладывает вердикты. Слова, корни и категории не решают: «тот же / похожий /
 * чужой» говорит только модель. Здесь только отбор и порядок входа.
 */

/**
 * Размер широкого пула до оценки: оцениваются первые N кандидатов на позицию, а не только то,
 * что вошло бы в обычный пул сравнения.
 */
export const VERDICT_WIDE_POOL = 200;
/** Сколько строк одного поставщика идёт в оценку по позиции (E14). */
export const VERDICT_ROWS_PER_SUPPLIER = 8;
/** Причина «похожего» для карточки базы без строки товара (F27). */
export const CATEGORY_ONLY_DIFFERS = 'подтверждена категория, строки товара нет';
/** Сколько признаков позиции передаётся модели. */
const TRAITS_MAX = 12;
/** Разделители требований в отдельные признаки. */
const REQUIREMENT_SEPARATORS = /[,;\n]+/u;

/** Признаки позиции, названные сотрудником: цвет, объём, требования, «под заказ». */
export function traitsOfItem(item: RequestItem): string[] {
  const traits: string[] = [];
  for (const color of item.criteria?.colors ?? []) {
    traits.push(`${color}${COLOR_TRAIT_SUFFIX}`);
  }
  for (const volume of item.criteria?.volumesMl ?? []) {
    traits.push(`${volume}${VOLUME_TRAIT_SUFFIX}`);
  }
  for (const part of (item.requirements ?? '').split(REQUIREMENT_SEPARATORS)) {
    const trimmed = part.trim();
    if (trimmed !== '') traits.push(trimmed);
  }
  if (item.criteria?.madeToOrderOnly === true) traits.push(MADE_TO_ORDER_TRAIT);
  const seen = new Set<string>();
  return traits.filter((trait) => {
    const key = normalizeVerdictText(trait);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, TRAITS_MAX);
}

/** Сколько последних реплик сотрудника читается при поиске фразы позиции. */
const PHRASE_MESSAGES = 20;

/**
 * Подлинная фраза сотрудника по каждой позиции (G1): первая реплика треда из текущей заявки,
 * где названа позиция; обрезка до `VERDICT_REQUEST_MAX_CHARS`. Реплик или упоминания нет -
 * `undefined`, предмет читается сам по себе. Очистку ПДн делает адаптер (как у всего входа).
 */
export async function requestPhrasesOf(
  state: WorkflowStateStore | undefined,
  threadId: string | undefined,
  request: PurchaseRequest | null,
): Promise<Array<string | undefined>> {
  if (request === null) return [];
  let messages: string[] = [];
  try {
    messages = await readRecentEmployeeMessages(state, threadId, PHRASE_MESSAGES);
  } catch {
    return request.items.map(() => undefined);
  }
  return request.items.map((item) => {
    const own = currentRequestMessages(messages, [item.name])[0];
    const phrase = own?.trim();
    return phrase === undefined || phrase === ''
      ? undefined
      : phrase.slice(0, VERDICT_REQUEST_MAX_CHARS);
  });
}

/** Позиции заявки для оценки: предмет как в заявке и названные признаки. */
export function verdictPositionsOf(request: PurchaseRequest | null): Array<{
  name: string;
  subject: string;
  traits: string[];
}> {
  return (request?.items ?? []).map((item) => ({
    name: item.name,
    subject: item.name,
    traits: traitsOfItem(item),
  }));
}

/** Номера позиций, к которым относится строка: по названию позиции; не определена - ко всем. */
function positionsOfSample(
  names: readonly string[],
  item: string | undefined,
): number[] {
  const all = names.map((_, index) => index);
  if (item === undefined || names.length <= 1) return all;
  const wanted = item.trim().toLowerCase();
  const exact = names.findIndex((name) => name.trim().toLowerCase() === wanted);
  return exact >= 0 ? [exact] : all;
}

/** Пометка цены, взятой из сниппета выдачи, а не со страницы (структурный признак строки). */
export const SNIPPET_PRICE_NOTE = 'цена из описания в выдаче';

/** Сколько знаков поста канала идёт в текст кандидата для оценки. */
const CARD_OFFER_MAX_CHARS = 400;

/** Текст кандидата-карточки: название поставщика и специализация (категории, бренды). */
function cardTextOf(entry: ShortlistEntry): string {
  // .84 (F15): у кандидата канала страницы нет, оценивается текст его поста (`offerText`).
  const post = entry.offerText?.replace(/\s+/gu, ' ').trim().slice(0, CARD_OFFER_MAX_CHARS);
  return [entry.name, entry.specialization, post]
    .filter((part) => part !== undefined && part !== '')
    .join('. ');
}

/** Предел знаков контекста кандидата во входе модели. */
const VERDICT_CTX_MAX_CHARS = 200;

type SampleKind = 'prices' | 'webPrices' | 'articles';
const SAMPLE_KINDS: readonly SampleKind[] = ['prices', 'webPrices', 'articles'];

/** Сколько категорий поставщика и соседних названий идёт в контекст (E16). */
const CTX_CATEGORIES = 3;
const CTX_NEIGHBORS = 3;
/** Длина одного соседнего названия в контексте. */
const CTX_NEIGHBOR_CHARS = 40;
const VERDICT_KIND_LABELS: Record<string, string> = {
  stock: 'склад',
  contract: 'изготовитель',
  branding: 'изготовитель',
};

const hostOf = (site: string | undefined): string | undefined => {
  if (site === undefined || site.trim() === '') return undefined;
  const host = site.trim().replace(/^[a-z]+:\/\//iu, '').split(/[/?#]/u)[0] ?? '';
  return host.replace(/^www\./iu, '') || undefined;
};

/**
 * Устойчивая часть контекста (G9): источник, поставщик (название и файл прайса) и категории.
 * Входит в ключ дедупа и памяти. Цена, соседние строки и город не входят: прайс обновляется,
 * а вердикт про товар поставщика остаётся.
 */
export function stableOf(entry: ShortlistEntry | undefined, text: string): string | undefined {
  if (entry === undefined) return undefined;
  const own = text.trim();
  const found = SAMPLE_KINDS.flatMap((kind) =>
    (entry[kind] ?? []).map((sample) => ({ kind, sample })),
  ).find(({ sample }) => (sample.offer ?? '').trim() === own);
  const source =
    found === undefined
      ? 'карточка'
      : found.sample.fromTelegram === true
        ? 'канал'
        : found.kind === 'webPrices'
          ? 'сайт'
          : 'прайс';
  return [source, entry.name, found?.sample.priceFile ?? '', entry.specialization ?? ''].join('|');
}

/**
 * Контекст кандидата (E16, E17): факты из данных - источник (прайс, карточка, сайт, канал),
 * файл прайса, 2-3 категории поставщика, 2-3 соседние строки, домен, город, вид поставщика,
 * цена. Без контактов и названий поставщика, до `VERDICT_CTX_MAX_CHARS` знаков. Цитата из него
 * не бывает: проверка цитаты смотрит только в текст кандидата.
 */
export function contextOf(entry: ShortlistEntry | undefined, text: string): string | undefined {
  if (entry === undefined) return undefined;
  const own = text.trim();
  const found = SAMPLE_KINDS.flatMap((kind) =>
    (entry[kind] ?? []).map((sample) => ({ kind, sample })),
  ).find(({ sample }) => (sample.offer ?? '').trim() === own);
  const parts: string[] = [];
  if (found === undefined) parts.push('источник: карточка');
  else if (found.sample.fromTelegram === true) parts.push('источник: канал');
  else if (found.kind === 'webPrices') parts.push('источник: сайт');
  else parts.push('источник: прайс');
  if (found?.sample.priceFile !== undefined) parts.push(`прайс: ${found.sample.priceFile}`);
  const domain = found?.kind === 'webPrices' ? hostOf(entry.website) : undefined;
  if (domain !== undefined) parts.push(`домен: ${domain}`);
  // Факты поставщика идут раньше категорий и соседей: при обрезке по пределу теряются они.
  if (entry.city !== undefined && entry.city !== '') parts.push(`город: ${entry.city}`);
  const kinds = [...new Set((entry.kinds ?? []).map((kind) => VERDICT_KIND_LABELS[kind]))];
  parts.push(`вид: ${kinds.length === 0 ? 'неизвестен' : kinds.join('/')}`);
  if (found !== undefined) parts.push(`цена: ${found.sample.amount} ${found.sample.currency}`);
  const specialization = (entry.specialization ?? '').trim();
  if (found !== undefined && specialization !== '') {
    const categories = specialization.split(/[,;]/u).map((part) => part.trim()).filter(Boolean);
    parts.push(`категории: ${categories.slice(0, CTX_CATEGORIES).join('; ')}`);
  }
  const neighbors = SAMPLE_KINDS.flatMap((kind) => entry[kind] ?? [])
    .map((sample) => (sample.offer ?? '').trim())
    .filter((offer) => offer !== '' && offer !== own);
  if (found !== undefined && neighbors.length > 0) {
    const names = [...new Set(neighbors)].slice(0, CTX_NEIGHBORS);
    parts.push(`рядом: ${names.map((name) => name.slice(0, CTX_NEIGHBOR_CHARS)).join(' | ')}`);
  }
  return parts.join('; ').slice(0, VERDICT_CTX_MAX_CHARS);
}

/** Кандидаты строки: по позициям - тексты (строки прайса или карточка, если строк нет). */
function textsOfEntry(entry: ShortlistEntry, names: readonly string[]): string[][] {
  const perPosition = names.map(() => [] as string[]);
  let any = false;
  // Строка без названия товара (цена без `offer`) оценивается по карточке поставщика.
  let needsCard = false;
  for (const kind of SAMPLE_KINDS) {
    for (const sample of entry[kind] ?? []) {
      const offer = sample.offer?.trim() ?? '';
      if (offer === '') {
        needsCard = true;
        continue;
      }
      for (const index of positionsOfSample(names, sample.item)) {
        const own = perPosition[index];
        if (own === undefined) continue;
        const key = normalizeVerdictText(offer);
        if (own.some((text) => normalizeVerdictText(text) === key)) continue;
        if (own.length >= VERDICT_ROWS_PER_SUPPLIER) continue;
        own.push(offer);
        any = true;
      }
    }
  }
  if (!any || needsCard) {
    const card = cardTextOf(entry);
    if (card !== '') for (const own of perPosition) own.push(card);
  }
  return perPosition;
}

/** Лучший (меньший ранг) вердикт из списка; `undefined`, если вердиктов нет. */
function bestOf(verdicts: readonly CandidateVerdict[]): CandidateVerdict | undefined {
  let best: CandidateVerdict | undefined;
  for (const verdict of verdicts) {
    if (best === undefined || verdictRankOf({ verdict }) < verdictRankOf({ verdict: best })) {
      best = verdict;
    }
  }
  return best;
}

/** Итог наложения вердиктов на строки. */
export interface AppliedVerdicts {
  /** Строки с вердиктами: чужие и не вошедшие в предел входа сняты (кроме `exempt`). */
  entries: ShortlistEntry[];
  /** Сколько строк снято как `foreign`. */
  foreign: number;
  /** Сколько строк не вошло в предел входа и не оценивалось. */
  notEvaluated: number;
  /** F23: «тот же» без подтверждённого товара (карточка без цены) стал unknown. */
  sameUnconfirmed: number;
  run: VerdictRun;
  /** Вход оценки (позиции с кандидатами): тот же вход идёт в повтор сильной моделью. */
  collected: VerdictRequestPosition[];
}

/** Дополнение хода оценки (повтор сильной моделью из памяти): вход и ход основной -> новый ход. */
export type VerdictRunOverlay = (
  collected: VerdictRequestPosition[],
  run: VerdictRun,
) => Promise<VerdictRun>;

/**
 * Оценить строки по позициям заявки и наложить вердикты. Строка прайса `foreign` или не
 * оценённая снимается; строка остаётся, если хоть одна её строка оценена не как `foreign`
 * (лучший вердикт по рангу, E14). `exempt` (названные сотрудником) не снимаются, вердикт
 * им ставится.
 */
export async function applyCandidateVerdicts(
  deps: VerdictRunDeps,
  request: PurchaseRequest | null,
  entries: readonly ShortlistEntry[],
  exempt: ReadonlySet<string> = new Set(),
  /** Фразы сотрудника по позициям заявки (`requestPhrasesOf`); нет - предмет сам по себе. */
  phrases: ReadonlyArray<string | undefined> = [],
  /** Дополнение хода после основной оценки (вердикты повтора из памяти, .84). */
  overlay?: VerdictRunOverlay,
): Promise<AppliedVerdicts> {
  const collected = collectVerdictInput(request, entries, phrases);
  const main = await evaluateCandidates(deps, collected);
  const run = overlay === undefined ? main : await overlay(collected, main);
  const applied = applyVerdictRun(run, request, entries, exempt);
  if (applied.sameUnconfirmed > 0) {
    deps.log?.('candidate_verdict_same_unconfirmed', { downgraded: applied.sameUnconfirmed });
  }
  return { ...applied, collected, run };
}

/** Вход оценки: позиции заявки с текстами, ключами и контекстом кандидатов строк. */
export function collectVerdictInput(
  request: PurchaseRequest | null,
  entries: readonly ShortlistEntry[],
  phrases: ReadonlyArray<string | undefined> = [],
): VerdictRequestPosition[] {
  const positions = verdictPositionsOf(request);
  const names = positions.length === 0 ? [''] : positions.map((position) => position.name);
  const requestPositions: VerdictRequestPosition[] =
    positions.length === 0
      ? [{ subject: '', traits: [], texts: [] }]
      : positions.map((position, index) => ({
          subject: position.subject,
          traits: position.traits,
          request: phrases[index],
          texts: [],
        }));
  const perEntry = entries.map((entry) => textsOfEntry(entry, names));
  return requestPositions.map((position, index) => ({
    ...position,
    texts: perEntry.flatMap((texts) => texts[index] ?? []),
    stables: perEntry.flatMap((texts, entryIndex) =>
      (texts[index] ?? []).map((text) => stableOf(entries[entryIndex], text)),
    ),
    // E16: контекст строки - специализация поставщика (не цитируется), предметы других позиций.
    contexts: perEntry.flatMap((texts, entryIndex) =>
      (texts[index] ?? []).map((text) => contextOf(entries[entryIndex], text)),
    ),
    others: requestPositions.flatMap((other, otherIndex) =>
      otherIndex === index || other.subject === '' ? [] : [other.subject],
    ),
  }));
}

/** Наложить готовый ход оценки (основной или с повтором) на строки. */
export function applyVerdictRun(
  run: VerdictRun,
  request: PurchaseRequest | null,
  entries: readonly ShortlistEntry[],
  exempt: ReadonlySet<string> = new Set(),
): Omit<AppliedVerdicts, 'collected' | 'run'> {
  const positions = verdictPositionsOf(request);
  const names = positions.length === 0 ? [''] : positions.map((position) => position.name);
  const perEntry = entries.map((entry) => textsOfEntry(entry, names));
  const verdictOf = (
    position: number,
    text: string,
    entry: ShortlistEntry,
  ): CandidateVerdict | undefined =>
    run.verdicts[position]?.get(verdictKeyOf(text, stableOf(entry, text)));
  let foreign = 0;
  let notEvaluated = 0;
  let sameUnconfirmed = 0;
  const result: ShortlistEntry[] = [];
  entries.forEach((entry, entryIndex) => {
    const texts = perEntry[entryIndex] ?? [];
    const keepAll = exempt.has(entry.supplierId);
    // F23/F27: «тот же» подтверждён только строкой прайса, страницей или постом канала; по одной
    // карточке базы (без цены и товара) подтверждена лишь категория - вердикт «похожий» с
    // причиной (а не «не определено»), чтобы карточка не уходила под интернет-«похожих».
    const hasPost = (entry.offerText ?? '').trim() !== '';
    let unconfirmedHere = false;
    // Карточка базы без строки товара дошла до оценки по категории (поиск по базе и проверка
    // соответствия, строк цен нет вовсе): ответ модели «не определено» (не сбой) - это категория.
    const fromBase =
      entry.sources.includes('knowledge') &&
      SAMPLE_KINDS.every((kind) => (entry[kind] ?? []).length === 0);
    const confirmedOnly = (
      verdict: CandidateVerdict,
      onRow: boolean,
      cardOnly = false,
    ): CandidateVerdict => {
      if (onRow || hasPost) return verdict;
      const categoryOnly =
        verdict.verdict === 'same' ||
        (cardOnly && fromBase && verdict.verdict === 'unknown' && verdict.source !== 'failure');
      if (!categoryOnly) return verdict;
      unconfirmedHere = true;
      return { ...verdict, verdict: 'similar', differs: CATEGORY_ONLY_DIFFERS };
    };
    // Вердикт строки по лучшей позиции; нет вердикта - не вошла в предел входа.
    const sampleVerdict = (sample: MarketPriceSample): CandidateVerdict | undefined => {
      const offer = sample.offer?.trim() || cardTextOf(entry);
      if (offer === '') return undefined;
      // Цена из сниппета выдачи товар не подтверждает: страница не прочитана (F23).
      const onRow = (sample.offer?.trim() ?? '') !== '' && sample.note !== SNIPPET_PRICE_NOTE;
      return bestOf(
        positionsOfSample(names, sample.item).flatMap((index) => {
          const verdict = verdictOf(index, offer, entry);
          return verdict === undefined ? [] : [confirmedOnly(verdict, onRow)];
        }),
      );
    };
    const rowVerdicts: CandidateVerdict[] = [];
    let sawForeign = false;
    const next: Partial<Record<SampleKind, MarketPriceSample[]>> = {};
    for (const kind of SAMPLE_KINDS) {
      const samples = entry[kind];
      if (samples === undefined) continue;
      next[kind] = samples.flatMap((sample) => {
        const verdict = sampleVerdict(sample);
        if (verdict === undefined) return keepAll ? [sample] : [];
        if (verdict.verdict === 'foreign' && !keepAll) {
          sawForeign = true;
          return [];
        }
        rowVerdicts.push(verdict);
        return [withVerdictMarks(sample, verdict)];
      });
    }
    // Нет ни одной оценённой строки: вердикт карточки (по всем её позициям).
    const cardVerdicts = texts.flatMap((own, index) =>
      rowVerdicts.length > 0
        ? []
        : own.flatMap((text) => {
            const verdict = verdictOf(index, text, entry);
            return verdict === undefined ? [] : [confirmedOnly(verdict, false, true)];
          }),
    );
    const own = bestOf(rowVerdicts.length > 0 ? rowVerdicts : cardVerdicts);
    const shown = own !== undefined && verdictRankOf({ verdict: own }) < VERDICT_RANK_FOREIGN;
    if (own === undefined && !keepAll) {
      if (sawForeign) foreign += 1;
      else notEvaluated += 1;
      return;
    }
    if (!shown && !keepAll) {
      foreign += 1;
      return;
    }
    const updated: ShortlistEntry = { ...entry };
    for (const kind of SAMPLE_KINDS) {
      const samples = next[kind];
      if (samples === undefined) continue;
      if (samples.length === 0) delete updated[kind];
      else updated[kind] = samples;
    }
    updated.verdict = own ?? { verdict: 'unknown', source: 'failure' };
    if (unconfirmedHere && own?.differs === CATEGORY_ONLY_DIFFERS) sameUnconfirmed += 1;
    // E17: место строки в порядке ответа модели - у лучшей по рангу из её оценённых строк.
    const wantedRank = verdictRankOf(updated);
    const marks = texts.flatMap((own, index) =>
      own.flatMap((text) => {
        const verdict = verdictOf(index, text, entry);
        const mark = run.order[index]?.get(verdictKeyOf(text, stableOf(entry, text)));
        return verdict !== undefined && mark !== undefined &&
          verdictRankOf({ verdict }) === wantedRank
          ? [mark]
          : [];
      }),
    );
    const best = marks.sort((a, b) => a.batch - b.batch || a.order - b.order)[0];
    if (best !== undefined) {
      updated.modelOrder = best.order;
      updated.modelBatch = best.batch;
    }
    result.push(updated);
  });
  return { entries: result, foreign, notEvaluated, sameUnconfirmed };
}

/**
 * Карточки товара, найденные на сайте поставщика после основной оценки (`webDetails` вида
 * `product`, без модели): их текст - кандидат второй пачки в пределах общего числа вызовов.
 * Чужая карточка (foreign) из строки убирается; тот же или похожий товар поднимает вердикт
 * строки, если у неё вердикт хуже (нет, unknown). Нет вердикта (вызовы исчерпаны, сбой) -
 * карточка остаётся как есть, вердикт строки не меняется: unknown и так ниже.
 */
export async function judgeSiteProducts(
  deps: VerdictRunDeps,
  request: PurchaseRequest | null,
  entries: readonly ShortlistEntry[],
  phrases: ReadonlyArray<string | undefined> = [],
): Promise<ShortlistEntry[]> {
  const found = entries.flatMap((entry) =>
    (entry.webDetails ?? []).filter((detail) => detail.kind === 'product'),
  );
  if (found.length === 0) return [...entries];
  const positions = verdictPositionsOf(request);
  const requestPositions: VerdictRequestPosition[] =
    positions.length === 0
      ? [{ subject: '', traits: [], texts: [] }]
      : positions.map((position, index) => ({
          subject: position.subject,
          traits: position.traits,
          request: phrases[index],
          texts: [],
        }));
  const texts = [...new Set(found.map((detail) => detail.quote))];
  const run = await evaluateCandidates(
    deps,
    requestPositions.map((position, index) => ({
      ...position,
      texts,
      contexts: texts.map(() => 'источник: сайт поставщика, карточка товара'),
      others: requestPositions.flatMap((other, at) =>
        at === index || other.subject === '' ? [] : [other.subject],
      ),
    })),
  );
  const bestFor = (quote: string): CandidateVerdict | undefined =>
    bestOf(
      run.verdicts.flatMap((map) => {
        const verdict = map.get(normalizeVerdictText(quote));
        return verdict === undefined ? [] : [verdict];
      }),
    );
  return entries.map((entry) => {
    const details = entry.webDetails;
    if (details === undefined || !details.some((detail) => detail.kind === 'product')) {
      return entry;
    }
    const kept = details.filter((detail) => {
      if (detail.kind !== 'product') return true;
      return bestFor(detail.quote)?.verdict !== 'foreign';
    });
    const verdicts = details.flatMap((detail) => {
      const verdict = detail.kind === 'product' ? bestFor(detail.quote) : undefined;
      return verdict === undefined || verdict.verdict === 'foreign' ? [] : [verdict];
    });
    const sitePart = bestOf(verdicts);
    const better =
      sitePart !== undefined &&
      verdictRankOf({ verdict: sitePart }) < verdictRankOf({ verdict: entry.verdict });
    return {
      ...entry,
      webDetails: kept,
      ...(better ? { verdict: sitePart } : {}),
    };
  });
}

/** Пометки строки по вердикту: `similar` и причина отличия (показ берёт их из строки). */
function withVerdictMarks(sample: MarketPriceSample, verdict: CandidateVerdict): MarketPriceSample {
  if (verdict.verdict === 'same') {
    // .84 (Q4b): вердикт по самому товару первичен; пометки вердикта страницы (много моделей на
    // странице) точную строку «похожей» не делают.
    const { similar: _s, approximate: _a, gradeReason: _g, ...exact } = sample;
    return exact;
  }
  if (verdict.verdict !== 'similar') return sample;
  return {
    ...sample,
    similar: true,
    // Вердикты из памяти (30 суток) могли быть сохранены с длинным `differs`.
    ...(verdict.differs === undefined
      ? {}
      : { gradeReason: verdict.differs.slice(0, VERDICT_DIFFERS_MAX_CHARS) }),
  };
}
