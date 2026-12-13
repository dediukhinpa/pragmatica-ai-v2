import { createPgClient, type PgClient } from '@business-ai/adapters';

import { normalizeSupplierName } from '../../src/kit/domain/shortlist';
import { supplierNameSuggestionCost } from '../../src/kit/domain/supplier-near-name';

/*
 * Замер подсказки «вы имели в виду …?» по названиям поставщиков (patch-173). Только чтение.
 *
 *   bun run eval/typo-suggest/measure.ts                     # все названия базы (DATABASE_URL)
 *   bun run eval/typo-suggest/measure.ts --synthetic 5000    # синтетические названия
 *     [--seed 7] [--typo-names 300] [--false-names 1000] [--examples 5]
 *
 * Названия базы читаются одним SELECT в транзакции READ ONLY. Для каждого названия делаются
 * синтетические опечатки разных видов; поиск повторяет путь агента: сначала подстрока
 * названия (как `searchCards`), ничего - подсказка по `supplierNameSuggestionCost` (первые 5).
 * Отдельно: каждое название как «новая фирма» против остальных - сколько раз подсказка
 * предложила бы другую фирму (ложное «вы имели в виду»). В stdout - только числа и примеры,
 * где у каждого слова видна лишь первая буква, а цифры заменены на «#».
 */

/** Сколько вариантов показывает подсказка (как `NEAR_NAME_CARDS_MAX`). */
export const SUGGESTIONS_SHOWN = 5;
/** Названий с опечатками по умолчанию (на каждое - все виды опечаток). */
export const DEFAULT_TYPO_NAMES = 300;
/** Названий для проверки ложных подсказок по умолчанию (каждое - против всей базы). */
export const DEFAULT_FALSE_NAMES = 1000;
/** Примеров на вид по умолчанию. */
export const DEFAULT_EXAMPLES = 5;
const DEFAULT_SEED = 7;
const EXIT_USAGE = 2;
const DB_POOL_SIZE = 1;
const SUPPLIER_NAMES_SQL = 'SELECT name FROM suppliers ORDER BY id';
/** Доля общих букв, ниже которой подсказка невозможна (правок не больше половины букв). */
const MIN_SHARED_LETTERS = 0.5;

// --- Опечатки ---

/** Виды опечаток. */
export const TYPO_KINDS = [
  'swap',
  'neighbour',
  'drop',
  'double_letter',
  'first_letter',
  'last_letter',
  'case_ending',
  'joined',
  'word_order',
  'two_typos',
  'three_typos',
] as const;
export type TypoKind = (typeof TYPO_KINDS)[number];

/** Соседние клавиши русской раскладки (по строкам и вертикали). */
const KEYBOARD_ROWS = ['йцукенгшщзхъ', 'фывапролджэ', 'ячсмитьбю'];

function neighboursOf(letter: string): string[] {
  const result: string[] = [];
  KEYBOARD_ROWS.forEach((row, rowIndex) => {
    const index = row.indexOf(letter);
    if (index < 0) return;
    for (const near of [row[index - 1], row[index + 1]]) if (near !== undefined) result.push(near);
    for (const other of [KEYBOARD_ROWS[rowIndex - 1], KEYBOARD_ROWS[rowIndex + 1]]) {
      const near = other?.[index];
      if (near !== undefined) result.push(near);
    }
  });
  return result;
}

/** Детерминированный генератор (mulberry32): тот же seed - те же опечатки. */
export function randomOf(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(items: readonly T[], random: () => number): T | undefined =>
  items[Math.floor(random() * items.length)];

/** Слова названия, которые можно портить: буквенные, от трёх букв (цифры и инициалы - нет). */
function mutableIndexes(words: readonly string[]): number[] {
  return words.flatMap((word, index) => (/^\p{L}{3,}$/u.test(word) ? [index] : []));
}

/** Одна опечатка в слове (кроме первой и последней буквы - их портят свои виды). */
function oneTypo(word: string, random: () => number): string {
  const letters = Array.from(word);
  const at = 1 + Math.floor(random() * Math.max(1, letters.length - 2));
  const kind = Math.floor(random() * 4);
  if (kind === 0 && at + 1 < letters.length) {
    [letters[at], letters[at + 1]] = [letters[at + 1] ?? '', letters[at] ?? ''];
  } else if (kind === 1) {
    letters[at] = pick(neighboursOf(letters[at] ?? ''), random) ?? letters[at] ?? '';
  } else if (kind === 2) {
    letters.splice(at, 1);
  } else {
    letters.splice(at, 0, letters[at] ?? '');
  }
  return letters.join('');
}

/** Падежное окончание (родительный падеж и близкие формы). */
function caseForm(word: string): string {
  if (/ая$/u.test(word)) return word.replace(/ая$/u, 'ой');
  if (/ый$|ий$/u.test(word)) return word.replace(/(?:ый|ий)$/u, 'ого');
  if (/а$/u.test(word)) return word.replace(/а$/u, 'ы');
  if (/я$/u.test(word)) return word.replace(/я$/u, 'и');
  if (/[ьй]$/u.test(word)) return word.replace(/[ьй]$/u, 'я');
  return `${word}а`;
}

/** Название с опечаткой вида `kind` или null (к этому названию вид неприменим). */
export function typoOf(name: string, kind: TypoKind, random: () => number): string | null {
  const words = normalizeSupplierName(name).split(' ').filter((word) => word !== '');
  const mutable = mutableIndexes(words);
  const at = pick(mutable, random);
  if (at === undefined) return null;
  const word = words[at] ?? '';
  const out = [...words];
  const letters = Array.from(word);
  switch (kind) {
    case 'swap':
    case 'neighbour':
    case 'drop':
    case 'double_letter':
      out[at] = oneTypo(word, random);
      break;
    case 'first_letter':
      out[at] = letters.slice(1).join('');
      break;
    case 'last_letter':
      out[at] = letters.slice(0, -1).join('');
      break;
    case 'case_ending':
      out[at] = caseForm(word);
      break;
    case 'joined':
      if (words.length < 2) return null;
      return words.join('');
    case 'word_order':
      if (words.length < 2) return null;
      return [...words.slice(1), words[0]].join(' ');
    case 'two_typos':
    case 'three_typos': {
      const count = kind === 'two_typos' ? 2 : 3;
      for (let step = 0; step < count; step += 1) {
        const index = pick(mutable, random) ?? at;
        out[index] = oneTypo(out[index] ?? '', random);
      }
      break;
    }
  }
  const typed = out.join(' ');
  return typed === words.join(' ') ? null : typed;
}

// --- Поиск, как у агента ---

/** Название для сравнения: нормализованное и буквы для быстрого отсева. */
interface Indexed {
  name: string;
  normalized: string;
  letters: Map<string, number>;
  length: number;
}

function letterCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const letter of text.replace(/\s+/gu, '')) counts.set(letter, (counts.get(letter) ?? 0) + 1);
  return counts;
}

export function indexNames(names: readonly string[]): Indexed[] {
  return names.map((name) => {
    const normalized = normalizeSupplierName(name);
    return {
      name,
      normalized,
      letters: letterCounts(normalized),
      length: normalized.replace(/\s+/gu, '').length,
    };
  });
}

/** Подсказка невозможна: общих букв меньше половины (правок было бы больше допуска). */
function tooDifferent(said: Indexed, other: Indexed): boolean {
  let shared = 0;
  for (const [letter, count] of said.letters) {
    shared += Math.min(count, other.letters.get(letter) ?? 0);
  }
  return shared < Math.min(said.length, other.length) * MIN_SHARED_LETTERS;
}

/** Найдено подстрокой (как `searchCards` по названию): индексы названий. */
function substringHits(said: Indexed, base: readonly Indexed[], skip: number): number[] {
  const raw = said.name.trim().toLowerCase();
  return base.flatMap((item, index) =>
    index !== skip &&
    (item.name.toLowerCase().includes(raw) || item.normalized.includes(said.normalized))
      ? [index]
      : [],
  );
}

/** Подсказка: индексы ближних названий (не больше `SUGGESTIONS_SHOWN`). */
export function suggestionsFor(said: Indexed, base: readonly Indexed[], skip = -1): number[] {
  const scored: Array<{ index: number; cost: number }> = [];
  base.forEach((item, index) => {
    if (index === skip || tooDifferent(said, item)) return;
    const cost = supplierNameSuggestionCost(said.name, item.name);
    if (cost !== null) scored.push({ index, cost });
  });
  return scored
    .sort((a, b) => a.cost - b.cost || a.index - b.index)
    .slice(0, SUGGESTIONS_SHOWN)
    .map((item) => item.index);
}

// --- Маскировка ---

/** Пример для печати: у слова первая буква, остальное «*»; цифры - «#». */
export function maskName(name: string): string {
  return name
    .replace(/\p{N}/gu, '#')
    .replace(/(\p{L})(\p{L}+)/gu, (_all, first: string, rest: string) =>
      `${first}${'*'.repeat(rest.length)}`,
    );
}

// --- Замер ---

export interface KindStats {
  tried: number;
  bySearch: number;
  otherBySearch: number;
  suggestedTop1: number;
  suggested: number;
  missed: number;
}

export interface MeasureResult {
  names: number;
  distinctNormalized: number;
  typoNames: number;
  kinds: Record<TypoKind, KindStats>;
  falseSuggest: { checked: number; foundBySearch: number; suggestedOther: number };
  missedExamples: Record<string, string[]>;
  falseExamples: string[];
}

function emptyStats(): KindStats {
  return { tried: 0, bySearch: 0, otherBySearch: 0, suggestedTop1: 0, suggested: 0, missed: 0 };
}

/** Замер по названиям; `typoNames` - сколько первых (после перемешивания) портить. */
export function measure(
  names: readonly string[],
  options: { seed: number; typoNames: number; falseNames: number; examples: number },
): MeasureResult {
  const random = randomOf(options.seed);
  const base = indexNames(names);
  const kinds = Object.fromEntries(TYPO_KINDS.map((kind) => [kind, emptyStats()])) as Record<
    TypoKind,
    KindStats
  >;
  const missedExamples: Record<string, string[]> = {};
  const order = base.map((_item, index) => index).sort(() => random() - 0.5);
  const typoIndexes = order.slice(0, options.typoNames);
  for (const index of typoIndexes) {
    const original = base[index];
    if (original === undefined) continue;
    for (const kind of TYPO_KINDS) {
      const typed = typoOf(original.name, kind, random);
      if (typed === null) continue;
      const [said] = indexNames([typed]);
      if (said === undefined) continue;
      const stats = kinds[kind];
      stats.tried += 1;
      const hits = substringHits(said, base, -1);
      if (hits.length > 0) {
        if (hits.some((hit) => base[hit]?.normalized === original.normalized)) stats.bySearch += 1;
        else stats.otherBySearch += 1;
        continue;
      }
      const shown = suggestionsFor(said, base);
      const own = shown.findIndex((hit) => base[hit]?.normalized === original.normalized);
      if (own === 0) stats.suggestedTop1 += 1;
      if (own >= 0) {
        stats.suggested += 1;
        continue;
      }
      stats.missed += 1;
      const list = (missedExamples[kind] ??= []);
      if (list.length < options.examples) {
        list.push(`${maskName(typed)} <- ${maskName(original.name)}`);
      }
    }
  }
  // Ложные «вы имели в виду»: название как новая фирма против остальных (без своих дублей).
  const falseSuggest = { checked: 0, foundBySearch: 0, suggestedOther: 0 };
  const falseExamples: string[] = [];
  for (const index of order.slice(0, options.falseNames)) {
    const said = base[index];
    if (said === undefined) continue;
    const others = base.filter(
      (item, other) => other !== index && item.normalized !== said.normalized,
    );
    falseSuggest.checked += 1;
    if (substringHits(said, others, -1).length > 0) {
      falseSuggest.foundBySearch += 1;
      continue;
    }
    const shown = suggestionsFor(said, others);
    if (shown.length === 0) continue;
    falseSuggest.suggestedOther += 1;
    const first = others[shown[0] ?? -1];
    if (first !== undefined && falseExamples.length < options.examples) {
      falseExamples.push(`${maskName(said.name)} -> ${maskName(first.name)}`);
    }
  }
  return {
    names: base.length,
    distinctNormalized: new Set(base.map((item) => item.normalized)).size,
    typoNames: typoIndexes.length,
    kinds,
    falseSuggest,
    missedExamples,
    falseExamples,
  };
}

/** Отчёт: только числа и замаскированные примеры. */
export function formatResult(result: MeasureResult): string {
  const lines = [
    `names: ${result.names}`,
    `distinct_normalized: ${result.distinctNormalized}`,
    `typo_names: ${result.typoNames}`,
    'kind tried by_search other_by_search suggested suggested_top1 missed found_rate',
  ];
  let tried = 0;
  let found = 0;
  for (const kind of TYPO_KINDS) {
    const stats = result.kinds[kind];
    const ok = stats.bySearch + stats.suggested;
    tried += stats.tried;
    found += ok;
    const rate = stats.tried === 0 ? 0 : ok / stats.tried;
    lines.push(
      `${kind} ${stats.tried} ${stats.bySearch} ${stats.otherBySearch} ${stats.suggested} ` +
        `${stats.suggestedTop1} ${stats.missed} ${rate.toFixed(3)}`,
    );
  }
  lines.push(`all ${tried} found ${found} rate ${(tried === 0 ? 0 : found / tried).toFixed(3)}`);
  const fs = result.falseSuggest;
  const falseRate = fs.checked === 0 ? 0 : fs.suggestedOther / fs.checked;
  lines.push(
    `false_suggest checked ${fs.checked} found_by_search ${fs.foundBySearch} ` +
      `suggested_other ${fs.suggestedOther} rate ${falseRate.toFixed(3)}`,
  );
  for (const [kind, examples] of Object.entries(result.missedExamples)) {
    for (const example of examples) lines.push(`missed ${kind}: ${example}`);
  }
  for (const example of result.falseExamples) lines.push(`false: ${example}`);
  return `${lines.join('\n')}\n`;
}

// --- Синтетические названия (локальный прогон) ---

const SYLLABLES = [
  'ба', 'ве', 'го', 'да', 'ле', 'ми', 'но', 'ра', 'си', 'ту', 'фа', 'хе', 'ки', 'по', 'зу',
  'ла', 'ре', 'то', 'ни', 'ма', 'лю', 'ва', 'шо', 'бе', 'ди', 'ко', 'ру', 'се', 'ти', 'жа',
];
const STEMS = [
  'полимер', 'металл', 'текстиль', 'упаковка', 'стекло', 'бумага', 'картон', 'пластик',
  'керамика', 'фарфор', 'посуда', 'мебель', 'сувенир', 'подарок', 'кожа', 'дерево', 'химия',
  'электрик', 'свет', 'принт', 'полиграф', 'реклама', 'логистика', 'склад', 'снаб', 'торг',
  'строй', 'маркет', 'трейд', 'опт', 'сервис', 'групп', 'холдинг', 'завод', 'фабрика', 'цех',
];
const ADJECTIVES = [
  'северный', 'южный', 'новый', 'первый', 'красный', 'белый', 'сибирский', 'уральский',
  'волжский', 'донской', 'балтийский', 'столичный', 'русский', 'большой', 'золотой', 'зелёный',
];
const PLACES = [
  'тверь', 'кострома', 'вологда', 'пермь', 'самара', 'казань', 'тула', 'рязань', 'омск',
  'томск', 'курган', 'ижевск', 'чита', 'липецк', 'брянск', 'орёл', 'псков', 'вятка',
];
const SURNAMES = [
  'смирнов', 'кузнецов', 'попов', 'васильев', 'соколов', 'михайлов', 'новиков', 'федоров',
  'морозов', 'волков', 'алексеев', 'лебедев', 'семенов', 'егоров', 'павлов', 'козлов',
  'степанов', 'николаев', 'орлов', 'андреев', 'макаров', 'никитин', 'захаров', 'зайцев',
];
const FORMS = ['ООО', 'АО', 'ООО', 'ООО', 'ПАО', ''];
const LETTERS = 'АБВГДЕЖЗИКЛМНОПРСТ';

const cap = (word: string): string => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`;

/** Тысячи вымышленных названий: составные, с местом, ИП с инициалами, с цифрами и буквами. */
export function syntheticNames(count: number, seed: number): string[] {
  const random = randomOf(seed);
  const names = new Set<string>();
  const any = <T>(items: readonly T[]): T => pick(items, random) as T;
  let guard = 0;
  while (names.size < count && guard < count * 20) {
    guard += 1;
    const invented = Array.from({ length: 2 + Math.floor(random() * 2) }, () => any(SYLLABLES))
      .join('');
    const variant = Math.floor(random() * 8);
    let core: string;
    if (variant === 0) core = `${cap(any(ADJECTIVES))} ${cap(any(STEMS))}`;
    else if (variant === 1) core = `${cap(any(STEMS))}-${cap(any(PLACES))}`;
    else if (variant === 2) core = `${cap(any(STEMS))}${any(STEMS)}`;
    else if (variant === 3) {
      const surname = cap(any(SURNAMES));
      const female = random() < 0.3 ? `${surname}а` : surname;
      names.add(`ИП ${female} ${any([...LETTERS])}.${any([...LETTERS])}.`);
      continue;
    } else if (variant === 4) core = `${cap(any(STEMS))}-${1 + Math.floor(random() * 30)}`;
    else if (variant === 5) core = `${cap(any(STEMS))}-${any([...LETTERS])}`;
    else if (variant === 6) core = `${cap(invented)} ${cap(any(STEMS))}`;
    else core = cap(invented);
    const form = any(FORMS);
    names.add(form === '' ? core : `${form} «${core}»`);
  }
  return [...names];
}

// --- Запуск ---

async function loadNames(db: PgClient): Promise<string[]> {
  const rows = await db.transaction(async (tx) => {
    await tx.query('SET TRANSACTION READ ONLY');
    return tx.query(SUPPLIER_NAMES_SQL, []);
  });
  return rows.map((row) => String(row['name'] ?? '')).filter((name) => name.trim() !== '');
}

interface Args {
  synthetic?: number;
  seed: number;
  typoNames: number;
  falseNames: number;
  examples: number;
}

export function parseArgs(argv: readonly string[]): Args | { error: string } {
  const args: Args = {
    seed: DEFAULT_SEED,
    typoNames: DEFAULT_TYPO_NAMES,
    falseNames: DEFAULT_FALSE_NAMES,
    examples: DEFAULT_EXAMPLES,
  };
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = Number(argv[index + 1]);
    if (!Number.isInteger(value) || value < 0) return { error: `плохое значение ${key}` };
    if (key === '--synthetic') args.synthetic = value;
    else if (key === '--seed') args.seed = value;
    else if (key === '--typo-names') args.typoNames = value;
    else if (key === '--false-names') args.falseNames = value;
    else if (key === '--examples') args.examples = value;
    else return { error: `неизвестный ключ ${key}` };
  }
  return args;
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if ('error' in args) {
    process.stderr.write(`${args.error}\n`);
    return EXIT_USAGE;
  }
  let names: string[];
  if (args.synthetic !== undefined) {
    names = syntheticNames(args.synthetic, args.seed + 1);
  } else {
    const url = process.env['DATABASE_URL'];
    if (url === undefined || url === '') {
      process.stderr.write('не задана переменная DATABASE_URL\n');
      return EXIT_USAGE;
    }
    const db = createPgClient({ url, maxConnections: DB_POOL_SIZE });
    try {
      names = await loadNames(db);
    } finally {
      await db.close();
    }
  }
  const started = Date.now();
  const result = measure(names, args);
  process.stdout.write(formatResult(result));
  process.stdout.write(`seconds: ${((Date.now() - started) / 1000).toFixed(1)}\n`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
