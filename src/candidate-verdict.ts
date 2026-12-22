import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readState, writeState, type WorkflowStateStore } from '@business-ai/core';
import { PRICE_RELEVANCE_TIMEOUT_MS } from './agents/order-calc/price-relevance';
import { withTimeout } from './agents/order-calc/web-enrichment';
import type {
  CandidateVerdictChecker,
  CandidateVerdictPosition,
} from './kit/ports/candidate-verdict';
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

/** Знаков хэша устойчивой части контекста в ключе кандидата. */
const STABLE_KEY_CHARS = 12;

/**
 * Ключ кандидата в позиции (G9): нормализованный текст и хэш устойчивой части контекста
 * (источник, поставщик, категории). Один текст у двух поставщиков - два ключа; цена, соседи и
 * город в ключ не входят, иначе память промахивалась бы при каждом обновлении прайса. Нет
 * устойчивой части - ключ равен нормализованному тексту (как у вердиктов сайта).
 */
export function verdictKeyOf(text: string, stable?: string | undefined): string {
  const norm = normalizeVerdictText(text);
  const part = normalizeVerdictText(stable ?? '');
  return part === '' ? norm : `${norm}\u241f${sha256(part).slice(0, STABLE_KEY_CHARS)}`;
}

// Схема ответа лежит в kit-домене: её читает и адаптер модели (слой L1 не видит src).
export { candidateVerdictAnswerSchema, pageVerdictsSchema, verdictBodySchema };
export type { CandidateVerdictAnswer, VerdictAnswerItem };

/** Вердикт при сбое или без ответа: `unknown`, ни один кандидат не становится `same`. */
export function unknownVerdict(source: VerdictSource = 'failure'): CandidateVerdict {
  return { verdict: 'unknown', source };
}

/** Состояние признака от модели: «следует из вида товара»; в вердикте хранится как confirmed. */
export const TRAIT_STATE_IMPLIED = 'implied';
/**
 * Признак исполнения, который из вида товара не следует: с числом (размер, объём, формат),
 * про цвет или объём, либо деталь с предлогом («с объёмными шапками», «без крышки», «из дерева»).
 */
const EXECUTION_TRAIT =
  /\d|(?<!\p{L})(?:цвет|объ[её]м(?:ом|а|у)?(?!\p{L}))|(?:^|\s)(?:с|со|без|из|под)\s/iu;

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
  const differs = trimTo((item.differs ?? '').trim(), VERDICT_DIFFERS_MAX_CHARS);
  const result: CandidateVerdict = { verdict: item.verdict, traits: checked, quote, source };
  // Структурное правило (S2, 21.12): «тот же» с признаком «contradicts» - не тот же. Одно место
  // для основной оценки, повтора и страниц сайтов: вердикт понижается до «похожий».
  // Несколько допустимых цветов (объёмов) - альтернативы: годится любой подтверждённый, отказ по
  // другой альтернативе при этом не считается отличием (F26).
  const satisfied = satisfiedGroups(checked);
  const alternativeFound = (trait: string): boolean =>
    isProductTrait(trait) && satisfied.has(groupOf(trait));
  const contradicted = checked.filter(
    (trait) => trait.state === 'contradicts' && !alternativeFound(trait.trait),
  );
  if (item.verdict === 'same' && contradicted.length > 0) {
    result.verdict = 'similar';
    result.differs = trimTo(
      `${DIFFERS_CONTRADICTS_PREFIX}${contradicted.map((trait) => trait.trait).join(', ')}`,
      VERDICT_DIFFERS_MAX_CHARS,
    );
    sameContradicted.add(result);
    return result;
  }
  // F26/F27 (S2, 21.12): «тот же» - только с подтверждёнными признаками заявки (цвет, объём,
  // требования). Одно место для всех источников (интернет, канал, прайс базы, карточка),
  // основной оценки и повтора.
  if (item.verdict === 'same') {
    const unconfirmed = checked.filter(
      (trait) => isProductTrait(trait.trait) && !satisfied.has(groupOf(trait.trait)),
    );
    if (unconfirmed.length > 0) {
      // Ни один признак заявки не подтверждён - не определено; часть подтверждена - похожий.
      if (satisfied.size === 0) return { verdict: 'unknown', source };
      result.verdict = 'similar';
      result.differs = trimTo(
        `${DIFFERS_UNCONFIRMED_PREFIX}${unconfirmed.map((trait) => trait.trait).join(', ')}`,
        VERDICT_DIFFERS_MAX_CHARS,
      );
      return result;
    }
  }
  if (item.verdict === 'similar') result.differs = differs === '' ? DIFFERS_NOT_NAMED : differs;
  else if (differs !== '') result.differs = differs;
  return result;
}

/** Начало причины у вердикта «тот же», понижённого: цвет или объём заявки не подтверждены. */
const DIFFERS_UNCONFIRMED_PREFIX = 'не подтверждено: ';
/** Начало причины у вердикта «тот же», понижённого из-за признака contradicts. */
const DIFFERS_CONTRADICTS_PREFIX = 'отличается: ';
/** Вердикты, понижённые из-за contradicts в этом процессе (для счёта в журнале). */
const sameContradicted = new WeakSet<CandidateVerdict>();

/**
 * Хвосты признаков цвета и объёма: признаки позиции строятся из полей заявки с этими хвостами
 * (`traitsOfItem`); несколько цветов (объёмов) - альтернативы одной группы.
 */
export const COLOR_TRAIT_SUFFIX = ' цвет';
export const VOLUME_TRAIT_SUFFIX = ' мл';
/** Признак «под заказ»: условие поставки, а не свойство товара (F27: «тот же» его не требует). */
export const MADE_TO_ORDER_TRAIT = 'под заказ';
/**
 * Признак - свойство товара из заявки: цвет, объём, требование. «Под заказ» - условие поставки.
 * Прочие условия (нанесение, тираж, срок) модель отмечает по правилу подсказки оценки.
 */
export const isProductTrait = (trait: string): boolean => trait !== MADE_TO_ORDER_TRAIT;

/** Группа признака: цвета - одна группа, объёмы - другая, остальные признаки - каждый свой. */
const groupOf = (trait: string): string => {
  if (trait.endsWith(COLOR_TRAIT_SUFFIX)) return COLOR_TRAIT_SUFFIX;
  if (trait.endsWith(VOLUME_TRAIT_SUFFIX)) return VOLUME_TRAIT_SUFFIX;
  return `own:${trait}`;
};
/** Группы, где подтверждён хотя бы один признак. */
const satisfiedGroups = (checked: ReadonlyArray<{ trait: string; state: TraitState }>) =>
  new Set(
    checked
      .filter((trait) => isProductTrait(trait.trait) && trait.state === 'confirmed')
      .map((trait) => groupOf(trait.trait)),
  );

/** Предел длины полей вердикта в списке (знаки): как в схеме сохранённого списка. */
const VERDICT_FIELD_MAX_CHARS = 400;

/**
 * Предел `differs` (знаки). Текст идёт в `gradeReason` цены, а схема цены принимает не больше
 * 200 знаков: длиннее - сохранённый результат поиска не читается и весь источник пропадает
 * (S2, 21.12). Число совпадает с `GRADE_REASON_MAX_CHARS` схемы цены.
 */
export const VERDICT_DIFFERS_MAX_CHARS = 200;
/** Сколько признаков хранится в вердикте. */
const VERDICT_MAX_TRAITS = 20;
/** Цитата короче: не меньше стольких слов или букв (E13 F2). */
const QUOTE_MIN_WORDS = 2;
const QUOTE_MIN_LETTERS = 6;

const trimTo = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max) : text;
const wordsOf = (text: string): string[] =>
  normalizeVerdictText(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/** Цитата - целые слова текста подряд (после нормализации), не короче порога (E13 F2). */
function quoteInText(quote: string, text: string): boolean {
  // E16: многоточие («...», «…», «..») делит цитату на части; каждая часть проходит правило F2
  // сама, части стоят в тексте по порядку.
  const parts = quote.split(/\.{2,}|…/u).filter((part) => wordsOf(part).length > 0);
  if (parts.length === 0) return false;
  const own = wordsOf(text);
  let from = 0;
  for (const part of parts) {
    const quoted = wordsOf(part);
    const letters = quoted.join('').replace(/[^\p{L}]/gu, '').length;
    if (quoted.length < QUOTE_MIN_WORDS && letters < QUOTE_MIN_LETTERS) return false;
    let found = -1;
    for (let start = from; start + quoted.length <= own.length; start += 1) {
      if (quoted.every((word, offset) => own[start + offset] === word)) {
        found = start;
        break;
      }
    }
    if (found < 0) return false;
    from = found + quoted.length;
  }
  return true;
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
    let state: TraitState = 'absent';
    if (only?.state === TRAIT_STATE_IMPLIED) {
      // implied («следует из вида товара») засчитывается как подтверждение, кроме цвета и
      // объёма: это особенность исполнения, там нужно прямое подтверждение (иначе absent).
      const group = groupOf(trait);
      const strict =
        group === COLOR_TRAIT_SUFFIX ||
        group === VOLUME_TRAIT_SUFFIX ||
        EXECUTION_TRAIT.test(trait);
      state = strict ? 'absent' : 'confirmed';
    } else if (only !== undefined && isTraitState(only.state)) {
      state = only.state;
    }
    result.push({ trait, state });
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

// ---------------------------------------------------------------------------------------------
// Пачечная оценка, память вердиктов, сбой (E1, Q2, Q3)
// ---------------------------------------------------------------------------------------------

/** Сколько кандидатов одной пачки уходит модели (как `PRICE_RELEVANCE_MAX_NAMES`). */
export const VERDICT_BATCH_MAX = 40;
/** Предел входа: уникальных кандидатов на позицию (E3); сверх - без оценки и без показа. */
export const VERDICT_POSITION_MAX = 40;
/** Не больше вызовов оценки на один подбор, вместе с повтором половинами (E1). */
export const VERDICT_MAX_CALLS = 4;
/** Срок памяти вердиктов, суток. */
export const VERDICT_MEMORY_DAYS = 30;
const MS_PER_DAY = 86_400_000;
/**
 * Пространство имён памяти в `workflow_state`; ключ записи -
 * `candidate-verdict:<хэш модели>:<posHash>`. v2 (.84): модель входит в ключ, вердикты v1 не
 * читаются, смена модели не тянет старые вердикты. v3 (пакет 224): в ключ входит только модель,
 * не подсказка; подсказка получила состояние признака `implied`, и записи v2 с `absent` по
 * признаку, следующему из вида товара, не должны жить - версия поднята.
 */
export const VERDICT_MEMORY_NAMESPACE = 'candidate-verdict.v3';
const VERDICT_KEY_PREFIX = 'candidate-verdict:';
/** Знаков хэша модели в ключе памяти. */
const MEMORY_TAG_CHARS = 12;
/** Грубая оценка токенов по знакам: шлюз отдаёт их выше, этот слой видит только текст. */
const CHARS_PER_TOKEN = 3;
/** Предел знаков причины места в порядке (E17). */
const ORDER_WHY_MAX_CHARS = 80;

/** Место кандидата в порядке ответа модели (E17): пачка и номер внутри неё (0 - лучший). */
export interface VerdictOrderMark {
  batch: number;
  order: number;
  why?: string | undefined;
}

/**
 * Порядок ответа по позициям пачки (E17): ключи только из входа этой позиции, повторы
 * выбрасываются, пропущенные идут в конец в порядке входа. Негодная форма - `undefined`
 * (запасной путь). Результат: ключ кандидата -> место.
 */
function checkOrder(
  raw: unknown,
  input: { positions: CandidateVerdictPosition[] },
  batchNo: number,
): Map<string, VerdictOrderMark> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const marks = new Map<string, VerdictOrderMark>();
  let any = false;
  for (const position of input.positions) {
    const allowed = position.candidates.map((candidate) => candidate.key);
    const entry = (raw as unknown[]).find(
      (item): item is { p: unknown; keys: unknown; why?: unknown } =>
        typeof item === 'object' && item !== null && (item as { p?: unknown }).p === position.p,
    );
    const given = Array.isArray(entry?.keys) ? (entry.keys as unknown[]) : [];
    const why =
      typeof entry?.why === 'object' && entry.why !== null
        ? (entry.why as Record<string, unknown>)
        : {};
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const key of given) {
      if (typeof key !== 'string' || !allowed.includes(key) || seen.has(key)) continue;
      seen.add(key);
      ordered.push(key);
      any = true;
    }
    for (const key of allowed) if (!seen.has(key)) ordered.push(key);
    ordered.forEach((key, at) => {
      const reason = why[key];
      marks.set(key, {
        batch: batchNo,
        order: at,
        ...(typeof reason === 'string' && reason.trim() !== ''
          ? { why: reason.trim().slice(0, ORDER_WHY_MAX_CHARS) }
          : {}),
      });
    });
  }
  return any ? marks : undefined;
}

/** Сводка оценки для журнала `candidate_verdict_summary` (Q2 п.7). */
export interface CandidateVerdictSummary {
  calls: number;
  candidates: number;
  memoryHits: number;
  siteVerdicts: number;
  unknownByFailure: number;
  foreign: number;
  /**
   * Оценка по знакам всего тела запроса (подсказка и вход с ctx) и ответа: шлюз расход не
   * отдаёт (около трёх знаков на токен), поэтому `tokensEstimated` всегда истинно.
   */
  inputTokens: number;
  outputTokens: number;
  tokensEstimated: true;
}

/** Позиция заявки на входе оценки: предмет, названные признаки, тексты кандидатов по порядку. */
export interface VerdictRequestPosition {
  subject: string;
  traits: readonly string[];
  /** Подлинная фраза сотрудника из заявки (до 300 знаков): задаёт смысл многозначного слова. */
  request?: string | undefined;
  /** Тексты кандидатов в порядке отбора (первые идут в пачку при пределе). */
  texts: readonly string[];
  /**
   * Устойчивая часть контекста (G9), параллельно `texts`: источник, поставщик, категории.
   * Входит в ключ кандидата и памяти: один текст у разных поставщиков оценивается отдельно.
   */
  stables?: readonly (string | undefined)[] | undefined;
  /** Контекст кандидатов (E16), параллельно `texts`: не цитируется, в память не входит. */
  contexts?: readonly (string | undefined)[] | undefined;
  /** Предметы других позиций заявки (E16). */
  others?: readonly string[] | undefined;
}

export interface VerdictRunDeps {
  /** Внешний сигнал хода: срабатывает, когда время хода вышло (как у проверки строк). */
  signal?: AbortSignal | undefined;
  /** Нет - оценка выключена: все кандидаты `unknown` (Q3). */
  checker?: CandidateVerdictChecker | undefined;
  state: WorkflowStateStore;
  clock: { now(): Date };
  log?: ((event: string, fields?: Record<string, string | number>) => void) | undefined;
  /**
   * Общий счётчик вызовов на подбор: вторая пачка (карточки товара с сайта) идёт в пределах тех
   * же `VERDICT_MAX_CALLS`. Нет - счёт начинается с нуля.
   */
  budget?: { used: number } | undefined;
  /**
   * Читать только память вердиктов (повтор сильной моделью в «ещё 10»): без вызовов модели;
   * кандидаты без записи остаются без вердикта.
   */
  memoryOnly?: boolean | undefined;
  /** Запас потолка ответа в токенах (повтор сильной моделью: рассуждение тратит потолок). */
  extraAnswerTokens?: number | undefined;
}

/** Итог оценки: вердикт по каждому тексту каждой позиции и тексты сверх предела входа. */
export interface VerdictRun {
  /** По позиции: нормализованный текст -> вердикт. */
  verdicts: Array<Map<string, CandidateVerdict>>;
  /** По позиции: нормализованные тексты, не вошедшие в предел входа (не оценены, не показаны). */
  overflow: Array<Set<string>>;
  /** По позиции: нормализованный текст -> место в порядке ответа модели (E17); нет - нет места. */
  order: Array<Map<string, VerdictOrderMark>>;
  summary: CandidateVerdictSummary;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Хэш позиции: предмет и названные признаки, нормализованные (Q2 п.3). */
export function positionHashOf(
  subject: string,
  traits: readonly string[],
  request?: string | undefined,
): string {
  const names = traits.map(normalizeVerdictText).filter((name) => name !== '').sort();
  // Фраза сотрудника входит в ключ (G7): то же слово в другой заявке значит другое.
  const phrase = normalizeVerdictText((request ?? '').slice(0, VERDICT_REQUEST_MAX_CHARS));
  return sha256(`${normalizeVerdictText(subject)}|${names.join(';')}|${phrase}`);
}

/** Длина фразы сотрудника, которая уходит модели (знаки). */
export const VERDICT_REQUEST_MAX_CHARS = 300;

/** Хэш текста кандидата. */
export function textHashOf(text: string): string {
  return sha256(normalizeVerdictText(text));
}

const storedVerdictSchema = z.object({
  verdict: z.enum(SHORTLIST_VERDICTS),
  differs: z.string().optional(),
  traits: z
    .array(z.object({ trait: z.string(), state: z.enum(SHORTLIST_TRAIT_STATES) }))
    .optional(),
  quote: z.string().optional(),
  at: z.string(),
});
const memoryRecordSchema = z.record(z.string(), storedVerdictSchema);
type MemoryRecord = z.infer<typeof memoryRecordSchema>;

/** Запись памяти из тела вердикта: признаки копируются в изменяемый массив схемы памяти. */
function storedOf(
  body: Omit<CandidateVerdict, 'source'>,
  now: Date,
): MemoryRecord[string] {
  const { traits, ...rest } = body;
  return {
    ...rest,
    ...(traits === undefined ? {} : { traits: [...traits] }),
    at: now.toISOString(),
  };
}

/** Ключ записи памяти: хэш модели (с силой рассуждения) и хэш позиции. */
const memoryKeyOf = (tag: string, posHash: string): string =>
  `${VERDICT_KEY_PREFIX}${tag}:${posHash}`;

/**
 * Метка модели для ключа памяти: хэш `identity` проверяющего (`модель|сила`). Нет метода или
 * сбой чтения настройки - метка пустой строки (заглушки и прежние вызовы).
 */
export async function memoryTagOf(checker: CandidateVerdictChecker | undefined): Promise<string> {
  let identity: string | undefined;
  try {
    identity = await checker?.identity?.();
  } catch {
    identity = undefined;
  }
  return sha256(identity ?? '').slice(0, MEMORY_TAG_CHARS);
}

async function loadMemory(
  state: WorkflowStateStore,
  posHash: string,
  tag: string,
): Promise<MemoryRecord> {
  try {
    return (
      (await readState(state, VERDICT_MEMORY_NAMESPACE, memoryKeyOf(tag, posHash),
        memoryRecordSchema)) ?? {}
    );
  } catch {
    return {};
  }
}

/**
 * Слияние записи памяти (G6): перечитать запись перед записью, чужие свежие вердикты не
 * затираются, просроченные чистятся. `false` - запись не удалась (не ошибка подбора).
 */
async function mergeMemory(
  state: WorkflowStateStore,
  posHash: string,
  known: MemoryRecord,
  entries: ReadonlyMap<string, MemoryRecord[string]>,
  now: Date,
  tag: string,
): Promise<boolean> {
  const record: MemoryRecord = {};
  const current = await loadMemory(state, posHash, tag);
  for (const [hash, stored] of Object.entries({ ...known, ...current })) {
    if (isFresh(stored.at, now)) record[hash] = stored;
  }
  for (const [hash, stored] of entries) record[hash] = stored;
  try {
    await writeState(state, VERDICT_MEMORY_NAMESPACE, memoryKeyOf(tag, posHash), record);
    return true;
  } catch {
    return false;
  }
}

/**
 * Вердикт, взятый из памяти: свежий вердикт по позиции (предмет, признаки, фраза) и тексту
 * кандидата; нет или просрочен - `undefined`. Для вердиктов страниц сайтов (текст = адрес и
 * предложение), которые даёт вызов извлечения, а не пачка.
 */
export async function recallVerdict(
  state: WorkflowStateStore,
  position: { subject: string; traits: readonly string[]; request?: string | undefined },
  text: string,
  now: Date,
  /** Метка модели (`memoryTagOf`); по умолчанию - без метки. */
  tag: string = '',
): Promise<CandidateVerdict | undefined> {
  const memory = await loadMemory(
    state,
    positionHashOf(position.subject, position.traits, position.request),
    tag,
  );
  const stored = memory[textHashOf(text)];
  if (stored === undefined || !isFresh(stored.at, now)) return undefined;
  const { at: _at, ...body } = stored;
  return { ...body, source: 'memory' };
}

/** Записать вердикт в память (слиянием). Сбой не вердикт: `source: 'failure'` не пишется. */
export async function rememberVerdict(
  state: WorkflowStateStore,
  position: { subject: string; traits: readonly string[]; request?: string | undefined },
  text: string,
  verdict: CandidateVerdict,
  now: Date,
  tag: string = '',
): Promise<boolean> {
  if (verdict.source === 'failure') return false;
  const { source: _source, ...body } = verdict;
  return mergeMemory(
    state,
    positionHashOf(position.subject, position.traits, position.request),
    {},
    new Map([[textHashOf(text), storedOf(body, now)]]),
    now,
    tag,
  );
}

const isFresh = (at: string, now: Date): boolean => {
  const time = Date.parse(at);
  return Number.isFinite(time) && now.getTime() - time < VERDICT_MEMORY_DAYS * MS_PER_DAY;
};

/** Один кандидат, ждущий вердикта модели. */
interface Pending {
  position: number;
  text: string;
  hash: string;
  /** Ключ кандидата в позиции (`verdictKeyOf`). */
  vkey: string;
  ctx?: string | undefined;
}

/** Пачка вызова: до `VERDICT_BATCH_MAX` кандидатов нескольких позиций. */
type Batch = Pending[];

function inputOf(
  batch: Batch,
  positions: readonly VerdictRequestPosition[],
): { input: { positions: CandidateVerdictPosition[] }; keys: Map<string, Pending> } {
  const keys = new Map<string, Pending>();
  const byPosition = new Map<number, CandidateVerdictPosition>();
  batch.forEach((item, index) => {
    const key = `c${index + 1}`;
    keys.set(key, item);
    let entry = byPosition.get(item.position);
    if (entry === undefined) {
      const source = positions[item.position];
      entry = {
        p: item.position + 1,
        subject: source?.subject ?? '',
        traits: [...(source?.traits ?? [])],
        ...(source?.request === undefined || source.request.trim() === ''
          ? {}
          : { request: source.request.trim().slice(0, VERDICT_REQUEST_MAX_CHARS) }),
        ...(source?.others === undefined || source.others.length === 0
          ? {}
          : { others: [...source.others] }),
        candidates: [],
      };
      byPosition.set(item.position, entry);
    }
    entry.candidates.push({
      key,
      text: item.text,
      ...(item.ctx === undefined || item.ctx === '' ? {} : { ctx: item.ctx }),
    });
  });
  return { input: { positions: [...byPosition.values()] }, keys };
}


/**
 * Оценить кандидатов позиций заявки (E1). Порядок: уникальные тексты позиции (регистр, ё, пробелы)
 * до предела входа; память вердиктов (30 суток); остальное - пачками до 40, не больше четырёх
 * вызовов на подбор; негодная пачка повторяется половинами; не ответившая - `unknown` (Q3).
 * Ни один кандидат не становится `same` без ответа модели.
 */
export async function evaluateCandidates(
  deps: VerdictRunDeps,
  positions: readonly VerdictRequestPosition[],
): Promise<VerdictRun> {
  const now = deps.clock.now();
  const summary: CandidateVerdictSummary = {
    calls: 0,
    candidates: 0,
    memoryHits: 0,
    siteVerdicts: 0,
    unknownByFailure: 0,
    foreign: 0,
    inputTokens: 0,
    outputTokens: 0,
    tokensEstimated: true,
  };
  const orderMarks = positions.map(() => new Map<string, VerdictOrderMark>());
  let batchCounter = 0;
  const verdicts = positions.map(() => new Map<string, CandidateVerdict>());
  const overflow = positions.map(() => new Set<string>());
  const memories: MemoryRecord[] = [];
  const posHashes: string[] = [];
  const fresh = positions.map(() => new Map<string, MemoryRecord[string]>());
  // Число «тех же», понижённых до «похожих» из-за contradicts (событие журнала).
  let downgradedSame = 0;
  const pending: Pending[] = [];
  const tag = await memoryTagOf(deps.checker);
  for (const [index, position] of positions.entries()) {
    const posHash = positionHashOf(position.subject, position.traits, position.request);
    posHashes.push(posHash);
    const memory = await loadMemory(deps.state, posHash, tag);
    memories.push(memory);
    const seen = new Set<string>();
    for (const [at, text] of position.texts.entries()) {
      const norm = verdictKeyOf(text, position.stables?.[at]);
      if (normalizeVerdictText(text) === '' || seen.has(norm)) continue;
      seen.add(norm);
      if (seen.size > VERDICT_POSITION_MAX) {
        overflow[index]?.add(norm);
        continue;
      }
      summary.candidates += 1;
      const hash = sha256(norm);
      const stored = memory[hash];
      if (stored !== undefined && isFresh(stored.at, now)) {
        const { at: _at, ...body } = stored;
        verdicts[index]?.set(norm, { ...body, source: 'memory' });
        summary.memoryHits += 1;
        continue;
      }
      pending.push({
        position: index,
        text,
        hash,
        vkey: norm,
        ctx: position.contexts?.[at],
      });
    }
  }
  // Только память (чтение вердиктов повтора в «ещё 10»): без вызовов, без журнала, без записи.
  if (deps.memoryOnly === true) {
    return { verdicts, overflow, order: orderMarks, summary };
  }
  if (pending.length > 0 && deps.checker === undefined) {
    deps.log?.('candidate_verdict_failed', { code: 'disabled', candidates: pending.length });
  }
  const failed = (batch: Batch, code: string): void => {
    for (const item of batch) {
      verdicts[item.position]?.set(item.vkey, unknownVerdict());
    }
    deps.log?.('candidate_verdict_failed', { code, candidates: batch.length });
  };
  const budget = deps.budget ?? { used: 0 };
  const callBatch = async (batch: Batch, depth: number): Promise<void> => {
    const checker = deps.checker;
    if (checker === undefined) return failed(batch, 'disabled');
    if (budget.used >= VERDICT_MAX_CALLS) return failed(batch, 'calls_exhausted');
    budget.used += 1;
    summary.calls += 1;
    const { input, keys } = inputOf(batch, positions);
    const batchNo = batchCounter;
    batchCounter += 1;
    const chars = checker.requestChars?.(input) ?? JSON.stringify(input).length;
    summary.inputTokens += Math.ceil(chars / CHARS_PER_TOKEN);
    let answer: CandidateVerdictAnswer | undefined;
    let code = 'bad_answer';
    try {
      // Предел ожидания и сигнал хода - как у проверки строк прайсов.
      const raw = await withTimeout(
        (signal) =>
          checker.check(input, {
            signal,
            ...(deps.extraAnswerTokens === undefined
              ? {}
              : { extraAnswerTokens: deps.extraAnswerTokens }),
          }),
        deps.signal,
        PRICE_RELEVANCE_TIMEOUT_MS,
      );
      summary.outputTokens += Math.ceil(JSON.stringify(raw).length / CHARS_PER_TOKEN);
      const parsed = candidateVerdictAnswerSchema.safeParse(raw);
      if (parsed.success) answer = parsed.data;
    } catch (error) {
      code = error instanceof Error && error.message.includes('timeout') ? 'timeout' : 'error';
    }
    if (answer === undefined) {
      const half = Math.ceil(batch.length / 2);
      // Одна повторная попытка половинами; дальше unknown.
      // Ход отменён - повторять половинами нечем и незачем (.84).
      const turnOver = deps.signal?.aborted === true;
      if (!turnOver && depth === 0 && batch.length > 1 && budget.used + 2 <= VERDICT_MAX_CALLS) {
        deps.log?.('candidate_verdict_split', { code, candidates: batch.length });
        await Promise.all([
          callBatch(batch.slice(0, half), 1),
          callBatch(batch.slice(half), 1),
        ]);
        return;
      }
      return failed(batch, code);
    }
    const byKey = new Map<string, VerdictAnswerItem>();
    for (const item of answer.results) if (!byKey.has(item.key)) byKey.set(item.key, item);
    // E16: ключи без ответа - один дозапрос только их, если укладывается в предел вызовов.
    const missing: Batch = [];
    if (depth === 0 && budget.used < VERDICT_MAX_CALLS) {
      for (const [key, item] of keys) if (!byKey.has(key)) missing.push(item);
    }
    const marks = checkOrder(answer.order, input, batchNo);
    for (const [key, item] of keys) {
      const mark = marks?.get(key);
      if (mark !== undefined && !missing.includes(item)) {
        orderMarks[item.position]?.set(item.vkey, mark);
      }
      if (missing.includes(item)) continue;
      const source = positions[item.position];
      // Цитата сверяется с текстом, каким он ушёл модели (после очистки ПДн), E16.
      const sent = checker.sentText?.(item.text) ?? item.text;
      const verdict = checkVerdictItem(byKey.get(key), sent, source?.traits ?? []);
      verdicts[item.position]?.set(item.vkey, verdict);
      if (sameContradicted.has(verdict)) downgradedSame += 1;
      if (verdict.source === 'failure') continue;
      const { source: _source, ...body } = verdict;
      fresh[item.position]?.set(item.hash, storedOf(body, now));
    }
    if (missing.length > 0) {
      deps.log?.('candidate_verdict_retry_missing', { candidates: missing.length });
      await callBatch(missing, 1);
    }
  };
  const batches: Batch[] = [];
  for (let start = 0; start < pending.length; start += VERDICT_BATCH_MAX) {
    batches.push(pending.slice(start, start + VERDICT_BATCH_MAX));
  }
  // Первые пачки идут параллельно, лишние сверх предела вызовов - `unknown`.
  const first = batches.slice(0, VERDICT_MAX_CALLS);
  for (const extra of batches.slice(VERDICT_MAX_CALLS)) failed(extra, 'calls_exhausted');
  await Promise.all(first.map((batch) => callBatch(batch, 0)));
  // Память: только разобранные и проверенные вердикты (не сбой); просроченные чистятся.
  for (const [index, entries] of fresh.entries()) {
    if (entries.size === 0) continue;
    const stored = await mergeMemory(
      deps.state,
      posHashes[index] ?? '',
      memories[index] ?? {},
      entries,
      now,
      tag,
    );
    if (!stored) deps.log?.('candidate_verdict_memory_failed', {});
  }
  if (downgradedSame > 0) {
    deps.log?.('candidate_verdict_same_contradicted', { downgraded: downgradedSame });
  }
  for (const map of verdicts) {
    for (const verdict of map.values()) {
      if (verdict.source === 'failure') summary.unknownByFailure += 1;
      if (verdict.verdict === 'foreign') summary.foreign += 1;
    }
  }
  // E26: имя модели оценки (из настройки или ORDER_CALC_MODEL), без ключей и маршрута.
  const model = deps.checker?.modelName?.();
  deps.log?.('candidate_verdict_summary', {
    ...summary,
    tokensEstimated: 'true',
    ...(model === undefined ? {} : { model }),
  });
  return { verdicts, overflow, order: orderMarks, summary };
}

/** Вход оценки по ключам кандидатов (офлайн-прогон Q6, E1): позиции с кандидатами. */
export interface KeyedVerdictInput {
  positions: ReadonlyArray<{
    subject: string;
    traits: readonly string[];
    /** Подлинная фраза сотрудника из заявки (до 300 знаков). */
    request?: string | undefined;
    /** Предметы других позиций заявки (E16). */
    others?: readonly string[] | undefined;
    candidates: ReadonlyArray<{
      key: string;
      text: string;
      supplierId?: string | undefined;
      /** Контекст кандидата (E16): не цитируется. */
      ctx?: string | undefined;
      /** Устойчивая часть контекста (G9): источник, поставщик, категории - входит в ключ. */
      stable?: string | undefined;
    }>;
  }>;
}

/** Итог по ключам: вердикты позиций (ключ кандидата -> вердикт) и сводка. */
export interface KeyedVerdictRun {
  /** По позиции: ключ кандидата -> вердикт; кандидат сверх предела входа - `unknown`. */
  verdicts: Array<Map<string, CandidateVerdict>>;
  /** Ключи кандидатов сверх предела входа, по позиции (в вердикты не входят). */
  overflow: Array<Set<string>>;
  /** По позиции: ключ кандидата -> место в порядке ответа модели (E17). */
  order: Array<Map<string, VerdictOrderMark>>;
  summary: CandidateVerdictSummary;
}

/**
 * Оценить кандидатов без `buildShortlist`: тот же движок (память, пачки, сбой), результат по
 * ключам входа. Кандидаты с одним текстом получают один вердикт.
 */
export async function evaluateKeyedCandidates(
  deps: VerdictRunDeps,
  input: KeyedVerdictInput,
): Promise<KeyedVerdictRun> {
  const run = await evaluateCandidates(
    deps,
    input.positions.map((position) => ({
      subject: position.subject,
      traits: position.traits,
      request: position.request,
      texts: position.candidates.map((candidate) => candidate.text),
      stables: position.candidates.map((candidate) => candidate.stable),
      contexts: position.candidates.map((candidate) => candidate.ctx),
      others: position.others,
    })),
  );
  const verdicts = input.positions.map(() => new Map<string, CandidateVerdict>());
  const overflow = input.positions.map(() => new Set<string>());
  const order = input.positions.map(() => new Map<string, VerdictOrderMark>());
  input.positions.forEach((position, index) => {
    for (const candidate of position.candidates) {
      const norm = verdictKeyOf(candidate.text, candidate.stable);
      const verdict = run.verdicts[index]?.get(norm);
      if (verdict !== undefined) verdicts[index]?.set(candidate.key, verdict);
      else overflow[index]?.add(candidate.key);
      const mark = run.order[index]?.get(norm);
      if (mark !== undefined) order[index]?.set(candidate.key, mark);
    }
  });
  return { verdicts, overflow, order, summary: run.summary };
}
