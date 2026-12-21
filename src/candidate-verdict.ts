import {
  candidateVerdictAnswerSchema,
  pageVerdictsSchema,
  verdictBodySchema,
  type CandidateVerdictAnswer,
  type VerdictAnswerItem,
} from './kit/domain/candidate-verdict-answer';
import {
  SHORTLIST_TRAIT_STATES,
  SHORTLIST_VERDICTS,
  VERDICT_RANK_CONFIRMED,
  VERDICT_RANK_CONTRADICTS,
  VERDICT_RANK_FOREIGN,
  VERDICT_RANK_SAME_UNSURE,
  VERDICT_RANK_SIMILAR,
  VERDICT_RANK_UNKNOWN,
  isShownVerdict,
  verdictRankOf,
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

// Ранг и показ живут в kit-домене (их читает порядок списка); здесь - реэкспорт.
export {
  SHORTLIST_TRAIT_STATES,
  SHORTLIST_VERDICTS,
  VERDICT_RANK_CONFIRMED,
  VERDICT_RANK_CONTRADICTS,
  VERDICT_RANK_FOREIGN,
  VERDICT_RANK_SAME_UNSURE,
  VERDICT_RANK_SIMILAR,
  VERDICT_RANK_UNKNOWN,
  isShownVerdict,
  verdictRankOf,
};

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

// Схема ответа лежит в kit-домене: её читает и адаптер модели (слой L1 не видит src).
export { candidateVerdictAnswerSchema, pageVerdictsSchema, verdictBodySchema };
export type { CandidateVerdictAnswer, VerdictAnswerItem };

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
  const fullQuote = (item.quote ?? '').trim();
  // Цитата проверяется целиком, обрезается только при записи (иначе обрыв слова не найдётся).
  const quoteFound = quoteInText(fullQuote, text);
  const quote = trimTo(fullQuote, VERDICT_FIELD_MAX_CHARS);
  // E13 F1: цитата защищает только same/similar; foreign остаётся foreign без неё (скрыть можно
  // без доказательства, показать нельзя).
  if (item.verdict === 'foreign') {
    return {
      verdict: 'foreign',
      ...(quoteFound ? { quote } : {}),
      source,
    };
  }
  if (!quoteFound) return unknownVerdict();
  const checked = traitStates(traits, item.traits ?? []);
  const differs = trimTo((item.differs ?? '').trim(), VERDICT_FIELD_MAX_CHARS);
  const result: CandidateVerdict = { verdict: item.verdict, traits: checked, quote, source };
  if (item.verdict === 'similar') result.differs = differs === '' ? DIFFERS_NOT_NAMED : differs;
  else if (differs !== '') result.differs = differs;
  return result;
}

/** Предел длины полей вердикта в списке (знаки): как в схеме сохранённого списка. */
const VERDICT_FIELD_MAX_CHARS = 400;
/** Сколько признаков хранится в вердикте. */
const VERDICT_MAX_TRAITS = 20;
/** Цитата короче: не меньше стольких слов или букв (E13 F2). */
const QUOTE_MIN_WORDS = 2;
const QUOTE_MIN_LETTERS = 6;

const trimTo = (text: string, max: number): string => (text.length > max ? text.slice(0, max) : text);
const wordsOf = (text: string): string[] =>
  normalizeVerdictText(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/** Цитата - целые слова текста подряд (после нормализации), не короче порога (E13 F2). */
function quoteInText(quote: string, text: string): boolean {
  const quoted = wordsOf(quote);
  if (quoted.length === 0) return false;
  const letters = quoted.join('').replace(/[^\p{L}]/gu, '').length;
  if (quoted.length < QUOTE_MIN_WORDS && letters < QUOTE_MIN_LETTERS) return false;
  const own = wordsOf(text);
  for (let start = 0; start + quoted.length <= own.length; start += 1) {
    if (quoted.every((word, offset) => own[start + offset] === word)) return true;
  }
  return false;
}

/**
 * Состояния названных признаков (E13 F3, F4). Признак ответа сопоставляется признаку входа
 * после нормализации: точное совпадение, иначе включение в любую сторону; единственное
 * совпадение засчитывается, несколько или ни одного - признак `absent`. Пустые признаки входа
 * отбрасываются, всего не больше `VERDICT_MAX_TRAITS`.
 */
function traitStates(
  wanted: readonly string[],
  answered: ReadonlyArray<{ trait: string; state: string }>,
): Array<{ trait: string; state: TraitState }> {
  const normalized = answered.map((item) => ({
    key: normalizeVerdictText(item.trait),
    state: item.state,
  }));
  const result: Array<{ trait: string; state: TraitState }> = [];
  for (const raw of wanted) {
    const trait = trimTo(raw.trim(), VERDICT_FIELD_MAX_CHARS);
    const key = normalizeVerdictText(trait);
    if (key === '') continue;
    if (result.length >= VERDICT_MAX_TRAITS) break;
    const exact = normalized.filter((item) => item.key === key);
    const near = normalized.filter(
      (item) => item.key !== '' && (item.key.includes(key) || key.includes(item.key)),
    );
    const matches = exact.length === 1 ? exact : near;
    const only = matches.length === 1 ? matches[0] : undefined;
    result.push({
      trait,
      state: only !== undefined && isTraitState(only.state) ? only.state : 'absent',
    });
  }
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
