import { z } from 'zod';
import {
  SHORTLIST_TRAIT_STATES,
  SHORTLIST_VERDICTS,
  type ShortlistVerdict,
} from './kit/domain/shortlist';

/**
 * Оценка кандидата моделью (.83, E1): единственный источник «тот же / похожий / чужой». Модуль
 * хранит типы вердикта, схему ответа модели и проверку ответа кодом. Код вердикт по словам,
 * корням и категориям не меняет: он лишь проверяет, что ответ разобран, ключ из входа, а цитата
 * буквально есть в данных кандидата. Иначе вердикт - `unknown` (Q3).
 */

/** Вердикт по кандидату: `same`, `similar`, `foreign` или `unknown`. */
export type CandidateVerdict = ShortlistVerdict;
export type VerdictValue = CandidateVerdict['verdict'];
export type TraitState = (typeof SHORTLIST_TRAIT_STATES)[number];
export type VerdictSource = CandidateVerdict['source'];

export { SHORTLIST_TRAIT_STATES, SHORTLIST_VERDICTS };

/** Ранги вердикта для порядка списка (E1): меньше - выше. */
export const VERDICT_RANK_CONFIRMED = 0;
export const VERDICT_RANK_SAME_UNSURE = 1;
export const VERDICT_RANK_SIMILAR = 2;
export const VERDICT_RANK_CONTRADICTS = 3;
export const VERDICT_RANK_UNKNOWN = 4;
/** `foreign` не показывается никогда и в ранг списка не входит. */
export const VERDICT_RANK_FOREIGN = 5;

/** Что писать у `similar`, если модель не назвала отличие. */
export const DIFFERS_NOT_NAMED = 'отличие не названо';
/** Текст сотруднику для `unknown` и сбоя оценки (решение владельца, E9). */
export const UNKNOWN_VERDICT_TEXT = 'модель не смогла определить, тот ли это товар';

/** Кандидат на входе оценки: ключ и только данные кандидата. */
export interface VerdictCandidate {
  key: string;
  text: string;
}

/** Нормализация для сверки цитаты и ключей: регистр, ё/е, пробелы. */
export function normalizeVerdictText(text: string): string {
  return text.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

const answerTraitSchema = z.object({
  trait: z.string(),
  state: z.string(),
});
/** Один ответ модели. Значения вне перечня не роняют пачку: проверка кода делает их `unknown`. */
export const verdictItemSchema = z.object({
  verdict: z.string(),
  differs: z.string().optional(),
  traits: z.array(answerTraitSchema).optional(),
  quote: z.string().optional(),
});
/** Ответ пачки: по ключу кандидата. */
export const candidateVerdictAnswerSchema = z.object({
  results: z.array(verdictItemSchema.extend({ key: z.string() })),
});
export type CandidateVerdictAnswer = z.infer<typeof candidateVerdictAnswerSchema>;
export type VerdictAnswerItem = z.infer<typeof verdictItemSchema>;

/** Вердикт при сбое или без ответа: `unknown`, ни один кандидат не становится `same`. */
export function unknownVerdict(source: VerdictSource = 'failure'): CandidateVerdict {
  return { verdict: 'unknown', source };
}

const isVerdictValue = (value: string): value is VerdictValue =>
  (SHORTLIST_VERDICTS as readonly string[]).includes(value);
const isTraitState = (value: string): value is TraitState =>
  (SHORTLIST_TRAIT_STATES as readonly string[]).includes(value);

/**
 * Проверить один ответ модели по данным кандидата. Цитата должна буквально входить в `text`
 * (после нормализации), иначе `unknown`. Признаки не из входа отбрасываются, названный сотрудником
 * признак без ответа - `absent`. `similar` без отличия получает «отличие не названо».
 */
export function checkVerdictItem(
  item: VerdictAnswerItem | undefined,
  text: string,
  traits: readonly string[],
  source: VerdictSource = 'batch',
): CandidateVerdict {
  if (item === undefined) return unknownVerdict();
  if (!isVerdictValue(item.verdict)) return unknownVerdict();
  if (item.verdict === 'unknown') return { verdict: 'unknown', source };
  const quote = (item.quote ?? '').trim();
  if (quote === '' || !normalizeVerdictText(text).includes(normalizeVerdictText(quote))) {
    return unknownVerdict();
  }
  const states = new Map<string, TraitState>();
  for (const answered of item.traits ?? []) {
    const key = normalizeVerdictText(answered.trait);
    if (!states.has(key) && isTraitState(answered.state)) states.set(key, answered.state);
  }
  const checked = traits.map((trait) => ({
    trait,
    state: states.get(normalizeVerdictText(trait)) ?? ('absent' as const),
  }));
  const differs = (item.differs ?? '').trim();
  const result: CandidateVerdict = { verdict: item.verdict, traits: checked, quote, source };
  if (item.verdict === 'similar') result.differs = differs === '' ? DIFFERS_NOT_NAMED : differs;
  else if (differs !== '') result.differs = differs;
  return result;
}

/**
 * Проверить ответ пачки: ключ не из входа игнорируется, кандидат без ответа - `unknown`,
 * повтор ключа - первый ответ.
 */
export function checkVerdictAnswer(
  candidates: readonly VerdictCandidate[],
  traits: readonly string[],
  answer: CandidateVerdictAnswer,
): Map<string, CandidateVerdict> {
  const byKey = new Map<string, VerdictAnswerItem>();
  for (const item of answer.results) {
    if (!byKey.has(item.key)) byKey.set(item.key, item);
  }
  const verdicts = new Map<string, CandidateVerdict>();
  for (const candidate of candidates) {
    verdicts.set(candidate.key, checkVerdictItem(byKey.get(candidate.key), candidate.text, traits));
  }
  return verdicts;
}

/**
 * Ранг вердикта строки (E1): 0 - `same`, все названные признаки подтверждены (или их нет);
 * 1 - `same`, есть не указанные; 2 - `similar` без противоречий; 3 - `same`/`similar` с
 * противоречием названному признаку; 4 - `unknown` (и строка без вердикта); 5 - `foreign`.
 */
export function verdictRankOf(entry: { verdict?: CandidateVerdict | undefined }): number {
  const verdict = entry.verdict;
  if (verdict === undefined || verdict.verdict === 'unknown') return VERDICT_RANK_UNKNOWN;
  if (verdict.verdict === 'foreign') return VERDICT_RANK_FOREIGN;
  const states = (verdict.traits ?? []).map((item) => item.state);
  if (states.includes('contradicts')) return VERDICT_RANK_CONTRADICTS;
  if (verdict.verdict === 'similar') return VERDICT_RANK_SIMILAR;
  return states.includes('absent') ? VERDICT_RANK_SAME_UNSURE : VERDICT_RANK_CONFIRMED;
}

/** Строку можно показывать: не `foreign`. */
export function isShownVerdict(entry: { verdict?: CandidateVerdict | undefined }): boolean {
  return verdictRankOf(entry) < VERDICT_RANK_FOREIGN;
}
