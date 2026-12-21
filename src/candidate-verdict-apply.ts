import type { WorkflowStateStore } from '@business-ai/core';
import { readRecentEmployeeMessages } from './agents/documents/employee-messages';
import { currentRequestMessages } from './request-intake-grounding';
import {
  VERDICT_REQUEST_MAX_CHARS,
  VERDICT_RANK_FOREIGN,
  evaluateCandidates,
  normalizeVerdictText,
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
/** Сколько признаков позиции передаётся модели. */
const TRAITS_MAX = 12;
/** Признак «под заказ» (названный сотрудником отказ от готового). */
const MADE_TO_ORDER_TRAIT = 'под заказ';
/** Разделители требований в отдельные признаки. */
const REQUIREMENT_SEPARATORS = /[,;\n]+/u;

/** Признаки позиции, названные сотрудником: цвет, объём, требования, «под заказ». */
export function traitsOfItem(item: RequestItem): string[] {
  const traits: string[] = [];
  for (const color of item.criteria?.colors ?? []) traits.push(`${color} цвет`);
  for (const volume of item.criteria?.volumesMl ?? []) traits.push(`${volume} мл`);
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

/** Текст кандидата-карточки: название поставщика и специализация (категории, бренды). */
function cardTextOf(entry: ShortlistEntry): string {
  return [entry.name, entry.specialization].filter((part) => part !== undefined && part !== '')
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
  run: VerdictRun;
}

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
): Promise<AppliedVerdicts> {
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
  const collected = requestPositions.map((position, index) => ({
    ...position,
    texts: perEntry.flatMap((texts) => texts[index] ?? []),
    // E16: контекст строки - специализация поставщика (не цитируется), предметы других позиций.
    contexts: perEntry.flatMap((texts, entryIndex) =>
      (texts[index] ?? []).map((text) => contextOf(entries[entryIndex], text)),
    ),
    others: requestPositions.flatMap((other, otherIndex) =>
      otherIndex === index || other.subject === '' ? [] : [other.subject],
    ),
  }));
  const run = await evaluateCandidates(deps, collected);
  const verdictOf = (position: number, text: string): CandidateVerdict | undefined =>
    run.verdicts[position]?.get(normalizeVerdictText(text));
  let foreign = 0;
  let notEvaluated = 0;
  const result: ShortlistEntry[] = [];
  entries.forEach((entry, entryIndex) => {
    const texts = perEntry[entryIndex] ?? [];
    const keepAll = exempt.has(entry.supplierId);
    // Вердикт строки по лучшей позиции; нет вердикта - не вошла в предел входа.
    const sampleVerdict = (sample: MarketPriceSample): CandidateVerdict | undefined => {
      const offer = sample.offer?.trim() || cardTextOf(entry);
      if (offer === '') return undefined;
      return bestOf(
        positionsOfSample(names, sample.item).flatMap((index) => {
          const verdict = verdictOf(index, offer);
          return verdict === undefined ? [] : [verdict];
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
            const verdict = verdictOf(index, text);
            return verdict === undefined ? [] : [verdict];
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
    // E17: место строки в порядке ответа модели - у лучшей по рангу из её оценённых строк.
    const wantedRank = verdictRankOf(updated);
    const marks = texts.flatMap((own, index) =>
      own.flatMap((text) => {
        const verdict = verdictOf(index, text);
        const mark = run.order[index]?.get(normalizeVerdictText(text));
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
  return { entries: result, foreign, notEvaluated, run };
}

/** Пометки строки по вердикту: `similar` и причина отличия (показ берёт их из строки). */
function withVerdictMarks(sample: MarketPriceSample, verdict: CandidateVerdict): MarketPriceSample {
  if (verdict.verdict !== 'similar') return sample;
  return {
    ...sample,
    similar: true,
    ...(verdict.differs === undefined ? {} : { gradeReason: verdict.differs }),
  };
}
