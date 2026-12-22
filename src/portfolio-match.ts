import { isGenericNameWord, nameTokens } from './agents/shared/supplier-name-index';

/**
 * Привязка файла диска К к карточке поставщика по папкам пути, имени файла и сайту карточки
 * (разбор 19.12). Правило общее, без списков поставщиков и товаров:
 * - слова сравниваются в «скелете»: кириллица транслитерируется, латиница приводится к тому же
 *   виду («Виллинг берд» = «Willingbird», «МИДАС Групп» = «Midas Group»), слитное и раздельное
 *   написание не различаются («ФлешИмперия» = «Флеш Империя»);
 * - название папки режется по `_`, скобкам и пробельному тире: «Рене_Вязаные изделия» даёт «Рене»
 *   и «Вязаные изделия» - вторая часть ни с одной карточкой не совпадёт и отпадёт сама (товарные
 *   слова списком не заводятся); даты и числа отбрасываются;
 * - у карточки несколько написаний: название, части в скобках, домен сайта;
 * - одного общего слова мало: слова из `GENERIC_WORDS`, общие торговые слова и слова, которые
 *   встречаются в названиях нескольких карточек, поставщика не называют; часть названия
 *   подходит, только если покрывает не меньше половины его значимых слов;
 * - карточка нужна ровно одна: две подходящих - привязки нет, причина «спорно».
 * Имя файла работает вторым признаком: выбирает среди двух карточек папки, при расхождении с
 * папкой привязку снимает. Ложная привязка хуже пропуска.
 */

/** Результат привязки. */
export type PortfolioMatch<T extends MatchCard = MatchCard> =
  | { kind: 'match'; supplier: T; via: string }
  | { kind: 'none'; reason: string; folder: string | undefined }
  | { kind: 'ambiguous'; reason: string }
  /** Совпало одно слово названия: код не привязывает; выбирает модель или «спорно». */
  | { kind: 'weak'; reason: string; candidates: T[]; text: string };

/** Карточка для привязки: id, название и сайт. */
export interface MatchCard {
  id: string;
  name: string;
  unclearName?: string | undefined;
  website?: string | undefined;
}

/** Наименьшая длина слитного написания, по которому вообще ищем. */
const MIN_COMPACT_CHARS = 4;
/** Наименьшая длина слитного написания части названия карточки внутри длинной строки. */
const MIN_CONTAINED_CHARS = 6;
/** Во скольких карточках может встретиться отличительное слово части из нескольких слов. */
const MAX_DF_MULTI = 1;
/** Во скольких карточках может встретиться отличительное одиночное слово. */
const MAX_DF_SINGLE = 1;
/** Часть покрывает слова названия, если значимых слов в названии не больше, чем вдвое больше. */
const MAX_CORE_RATIO = 2;
/** Папка-группа каталога диска: порядковый номер в начале (как `CATALOG_GROUP_RE` прайсов). */
const CATALOG_GROUP_RE = /^\d+[\s_.)-]/u;
/** Корни диска К: первая часть пути, не название поставщика. */
const DISK_ROOTS: ReadonlySet<string> = new Set(['produkciya', 'zakupki', 'sait', 'reestr']);
/** Разделители частей названия: `_`, скобки, запятая, точка с запятой, пробельное тире. */
const SEGMENT_SPLIT_RE = /[_()[\]{},;]+|\s[-–—]\s/u;
const EXTENSION_RE = /\.[A-Za-z0-9]{2,5}$/u;
const DOMAIN_SPLIT_RE = /[./]/u;
/** Слова-описания организации: не отличают поставщика (сверх `isGenericNameWord`). */
const DESCRIPTORS: readonly string[] = [
  'компаний',
  'студия',
  'мастерская',
  'мастерские',
  'фабрика',
  'производство',
  'производственная',
  'предприятие',
  'тм',
  'бренд',
  'магазин',
  'интернет',
  'group',
  'company',
  'studio',
  'trade',
  'trading',
  'shop',
  'store',
  'official',
  'ltd',
];
/** Служебные слова строки: слова презентации, предлоги. Опечатки («Презентауия») - по корню. */
const DOC_WORD_RE =
  /^(?:през\p{L}*|катал\p{L}*|портфол\p{L}*|presentation|catalog|catalogue|portfolio)$/u;
const FILLER_WORDS: ReadonlySet<string> = new Set(
  ['и', 'по', 'на', 'от', 'из', 'для', 'с', 'в', 'к'],
);
const NUMBER_RE = /^\d+$/u;
const CYRILLIC_RE = /\p{Script=Cyrillic}/u;

const TRANSLIT: Readonly<Record<string, string>> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'iu', я: 'ia',
};

/**
 * Скелет слова: кириллица -> латиница, затем одинаковые для обоих написаний замены (w=v, y=i,
 * c/q=k, ph=f, x=ks, ou/oo=u, e=i), удвоенные буквы схлопнуты.
 */
export function wordSkeleton(word: string): string {
  const latin = Array.from(word.toLowerCase())
    .map((letter) => TRANSLIT[letter] ?? letter)
    .join('');
  // Удвоение схлопывается до слияния гласных: «свечей» и «свечи» остаются разными словами.
  return latin
    .replace(/ph/gu, 'f')
    .replace(/ck/gu, 'k')
    .replace(/c(?=[eiy])/gu, 's')
    .replace(/[cq]/gu, 'k')
    .replace(/x/gu, 'ks')
    .replace(/w/gu, 'v')
    .replace(/ou|oo/gu, 'u')
    .replace(/(.)\1+/gu, '$1')
    .replace(/[yj]/gu, 'i')
    .replace(/e/gu, 'i');
}

const DESCRIPTOR_SKELETONS: ReadonlySet<string> = new Set(DESCRIPTORS.map(wordSkeleton));

/** Слово не называет поставщика само по себе. */
function isGenericWord(raw: string): boolean {
  return isGenericNameWord(raw) || DESCRIPTOR_SKELETONS.has(wordSkeleton(raw));
}

/** Слова строки: служебные, числа и предлоги отброшены; у каждого скелет и признак «общее». */
interface Word {
  skeleton: string;
  generic: boolean;
  latin: boolean;
}

function wordsOf(text: string): Word[] {
  return nameTokens(text)
    .filter((raw) => !NUMBER_RE.test(raw) && !DOC_WORD_RE.test(raw) && !FILLER_WORDS.has(raw))
    .map((raw) => ({
      skeleton: wordSkeleton(raw),
      generic: isGenericWord(raw),
      latin: !CYRILLIC_RE.test(raw),
    }))
    .filter((word) => word.skeleton !== '');
}

/** Одно написание названия: все слова, значимые слова и слитные формы. */
interface Form {
  core: Word[];
  full: string;
  coreCompact: string;
  /** Домен сайта: совпадает только целиком. */
  domain: boolean;
  /** Другое имя карточки (скобки, «/», кавычки), а не название целиком. */
  alias: boolean;
}

function formOf(text: string, domain = false, alias = false): Form | null {
  const words = wordsOf(text);
  const core = words.filter((word) => !word.generic);
  // Название из одних общих слов («Студия», «Group») поставщика не называет.
  if (core.length === 0) return null;
  return {
    core,
    full: words.map((word) => word.skeleton).join(''),
    coreCompact: core.map((word) => word.skeleton).join(''),
    domain,
    alias,
  };
}

/** Метка домена без `www` и зоны: `https://www.shop-name.ru/` -> `shop-name`. */
export function domainLabel(website: string | undefined): string | null {
  if (website === undefined) return null;
  const host = website
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//u, '')
    .replace(/^www\./u, '')
    .split(/[/?#:]/u)[0];
  const labels = (host ?? '').split(DOMAIN_SPLIT_RE).filter((label) => label !== '');
  if (labels.length < 2) return null;
  return labels.at(-2) ?? null;
}

/** Написания названия: целиком, вне скобок, каждая часть в скобках. */
function nameForms(name: string): Form[] {
  const forms: Form[] = [];
  const whole = formOf(name);
  if (whole !== null) forms.push(whole);
  const outside = name.replace(/\([^)]*\)|«[^»]*»/gu, ' ');
  // Через «/» и «|» пишут второе название: «Дом варенья / Бренд».
  const pieces = [
    ...outside.split(/[/|]/u),
    ...(name.match(/\(([^)]*)\)/gu) ?? []),
    ...(name.match(/«([^»]*)»/gu) ?? []),
  ];
  for (const piece of pieces) {
    const form = formOf(piece, false, true);
    if (form !== null && !forms.some((item) => item.full === form.full)) forms.push(form);
  }
  return forms;
}

interface IndexedCard<T extends MatchCard> {
  card: T;
  forms: Form[];
}

/** Индекс карточек: написания и частота слов по карточкам. */
export interface PortfolioCardIndex<T extends MatchCard = MatchCard> {
  cards: IndexedCard<T>[];
  /** Прежние названия переименованных карточек: слабее настоящих. */
  past: IndexedCard<T>[];
  /** Сколько карточек содержат слово (скелет). */
  df: Map<string, number>;
}

export function buildPortfolioCardIndex<T extends MatchCard>(
  cards: readonly T[],
): PortfolioCardIndex<T> {
  const df = new Map<string, number>();
  const indexed = cards.map((card): IndexedCard<T> => {
    const forms = nameForms(card.name);
    const seen = new Set(forms.flatMap((form) => form.core.map((word) => word.skeleton)));
    for (const skeleton of seen) df.set(skeleton, (df.get(skeleton) ?? 0) + 1);
    const label = domainLabel(card.website);
    const site = label === null ? null : formOf(label.replaceAll('-', ''), true);
    if (site !== null) forms.push(site);
    return { card, forms };
  });
  const past = cards.flatMap((card): IndexedCard<T>[] => {
    const name = card.unclearName;
    return name === undefined || name === card.name ? [] : [{ card, forms: nameForms(name) }];
  });
  return { cards: indexed, past, df };
}

/** Слова `inner` идут подряд внутри `outer`. */
function containsRun(outer: readonly Word[], inner: readonly Word[]): boolean {
  if (inner.length === 0 || inner.length > outer.length) return false;
  for (let start = 0; start + inner.length <= outer.length; start += 1) {
    const same = inner.every((word, offset) => outer[start + offset]?.skeleton === word.skeleton);
    if (same) return true;
  }
  return false;
}

const TIER_FULL = 5;
const TIER_CORE = 4;
const TIER_PART = 3;
const TIER_CONTAINED = 2;
/** Одно слово того же алфавита из названия с другими словами: только для выбора моделью. */
const TIER_WEAK = 1;

/** Уровень совпадения части строки с написанием карточки; 0 - не совпало. */
function tierOf(
  segment: Form,
  form: Form,
  df: ReadonlyMap<string, number>,
): number {
  // Одно слово привязывает только к названию карточки целиком: слово из скобок, из «/» или из
  // части названия («Рене» - «Rene Real», «Премьер» в скобках другой карточки) - лишь для сверки.
  const lone = segment.core.length === 1;
  const sure = (tier: number): number => (lone && form.alias ? TIER_WEAK : tier);
  if (segment.full.length >= MIN_COMPACT_CHARS && segment.full === form.full) {
    return sure(TIER_FULL);
  }
  if (form.domain) return 0;
  if (
    segment.coreCompact.length >= MIN_COMPACT_CHARS &&
    segment.coreCompact === form.coreCompact
  ) {
    return sure(TIER_CORE);
  }
  const dfOf = (word: Word): number => df.get(word.skeleton) ?? 0;
  // Часть названия карточки: слова строки идут подряд среди значимых слов названия.
  if (
    segment.core.length > 0 &&
    segment.core.length < form.core.length &&
    segment.coreCompact.length >= MIN_COMPACT_CHARS &&
    containsRun(form.core, segment.core)
  ) {
    const limit = segment.core.length === 1 ? MAX_DF_SINGLE : MAX_DF_MULTI;
    if (segment.core.some((word) => dfOf(word) <= limit)) {
      // Уверенно - когда часть из нескольких слов покрывает не меньше половины значимых слов
      // названия. Одно слово («Рене» - «Rene Real», «Посуда» - «Посуда-Богемия») решает только
      // сверка или «спорно».
      const covers = form.core.length <= segment.core.length * MAX_CORE_RATIO;
      return covers && segment.core.length > 1 ? TIER_PART : TIER_WEAK;
    }
  }
  // Название карточки внутри длинной строки («Аксессуары Brand Pro 2025»).
  const single = form.core.length === 1;
  if (
    form.core.length > 0 &&
    form.coreCompact.length >= MIN_CONTAINED_CHARS &&
    (!single || form.core[0]?.latin === true) &&
    form.core.length < segment.core.length &&
    containsRun(segment.core, form.core) &&
    form.core.some((word) => dfOf(word) <= (single ? MAX_DF_SINGLE : MAX_DF_MULTI))
  ) {
    return TIER_CONTAINED;
  }
  return 0;
}

/** Части строки: целиком и по разделителям; пустые отброшены. */
function segmentsOf(text: string): Form[] {
  const pieces = [text, ...text.split(SEGMENT_SPLIT_RE)];
  const forms: Form[] = [];
  for (const piece of pieces) {
    const form = formOf(piece);
    const known = form !== null && forms.some((item) => item.full === form.full);
    if (form !== null && form.coreCompact !== '' && !known) {
      forms.push(form);
    }
  }
  return forms;
}

/** Карточки, у которых есть все значимые слова части (с любой частотой). */
function sharingCards<T extends MatchCard>(index: PortfolioCardIndex<T>, segment: Form): T[] {
  const wanted = segment.core.map((word) => word.skeleton);
  return index.cards
    .filter(({ forms }) =>
      forms.some(
        (form) =>
          !form.domain && wanted.every((word) => form.core.some((item) => item.skeleton === word)),
      ),
    )
    .map((item) => item.card);
}

/**
 * Карточки лучшего уровня среди всех частей строки. Найдена одна карточка без полного совпадения
 * названия, но все значимые слова той же части есть и у другой карточки - выбор неоднозначен.
 */
function bestCards<T extends MatchCard>(
  index: PortfolioCardIndex<T>,
  text: string,
): { tier: number; cards: T[] } {
  const current = bestNamed(index, text);
  if (current.tier >= TIER_CORE || index.past.length === 0) return current;
  // Настоящего названия целиком нет - полное совпадение с прежним сильнее частичного.
  const past = bestNamed({ ...index, cards: index.past }, text);
  return past.tier >= TIER_CORE || current.tier === 0 ? past : current;
}

function bestNamed<T extends MatchCard>(
  index: PortfolioCardIndex<T>,
  text: string,
): { tier: number; cards: T[] } {
  const found = new Map<string, { card: T; tier: number }>();
  const perSegment: Array<{ segment: Form; tier: number }> = [];
  for (const segment of segmentsOf(text)) {
    let best = 0;
    for (const { card, forms } of index.cards) {
      const tier = Math.max(0, ...forms.map((form) => tierOf(segment, form, index.df)));
      if (tier === 0) continue;
      best = Math.max(best, tier);
      if (tier > (found.get(card.id)?.tier ?? 0)) found.set(card.id, { card, tier });
    }
    perSegment.push({ segment, tier: best });
  }
  const top = Math.max(0, ...[...found.values()].map((item) => item.tier));
  const cards = [...found.values()].filter((item) => item.tier === top).map((item) => item.card);
  // Слабое совпадение другой карточки (то же слово в скобках чужого названия) не решает выбор
  // само, но и не скрывается: рядом с уверенной карточкой оно делает привязку спорной.
  if (top > TIER_WEAK && cards.length === 1) {
    const weakOthers = [...found.values()]
      .filter((item) => item.tier === TIER_WEAK)
      .map((item) => item.card);
    if (weakOthers.length > 0) return { tier: top, cards: [...cards, ...weakOthers] };
  }
  if (top <= TIER_WEAK || top >= TIER_FULL || cards.length !== 1) return { tier: top, cards };
  const shared = new Map<string, T>();
  for (const item of perSegment.filter((entry) => entry.tier === top)) {
    for (const card of sharingCards(index, item.segment)) shared.set(card.id, card);
  }
  for (const card of cards) shared.set(card.id, card);
  return { tier: top, cards: [...shared.values()] };
}

/** Папки пути от глубокой к верхней: без корня диска, без папок-групп каталога. */
function folderNames(path: string, prefixes: readonly string[]): string[] {
  const all = path
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part !== '');
  const normalized = all.join('/').toLowerCase();
  const prefix = prefixes
    .map((item) => item.replaceAll('\\', '/').replace(/^\/+|\/+$/gu, '').toLowerCase())
    .find((item) => item !== '' && (normalized === item || normalized.startsWith(`${item}/`)));
  const hasRoot = DISK_ROOTS.has(all[0]?.toLowerCase() ?? '');
  const skip = prefix !== undefined ? prefix.split('/').length : hasRoot ? 1 : 0;
  return all
    .slice(skip, -1)
    .filter((part) => !CATALOG_GROUP_RE.test(part))
    .reverse();
}

const namesOf = (cards: readonly MatchCard[]): string => cards.map((card) => card.name).join('; ');

/**
 * Карточка файла: по папкам от глубокой к верхней, имя файла уточняет. Без карточки (`none`),
 * при двух подходящих (`ambiguous`) и при одном совпавшем слове (`weak`) привязки нет; причина -
 * для таблицы сухого прогона.
 */
export function matchPortfolioSupplier<T extends MatchCard>(
  path: string,
  prefixes: readonly string[],
  index: PortfolioCardIndex<T>,
): PortfolioMatch<T> {
  const fileName = (path.replaceAll('\\', '/').split('/').at(-1) ?? '').replace(EXTENSION_RE, '');
  const found = bestCards(index, fileName);
  const byFile = found.tier > TIER_WEAK ? found.cards : [];
  const folders = folderNames(path, prefixes);
  let weak: { cards: T[]; text: string } | undefined;
  for (const folder of folders) {
    const here = bestCards(index, folder);
    if (here.cards.length === 0) continue;
    if (here.tier <= TIER_WEAK) {
      weak ??= { cards: here.cards, text: folder };
      continue;
    }
    const { cards } = here;
    if (cards.length > 1) {
      const picked = cards.filter((card) => byFile.some((item) => item.id === card.id));
      const [only] = picked;
      if (picked.length === 1 && only !== undefined) {
        return { kind: 'match', supplier: only, via: 'папка + имя файла' };
      }
      return {
        kind: 'ambiguous',
        reason: `спорно: папка «${folder}» подходит ${cards.length} карточкам (${namesOf(cards)})`,
      };
    }
    const [card] = cards;
    if (card === undefined) continue;
    const other = byFile.filter((item) => item.id !== card.id);
    if (byFile.length === 1 && other.length === 1) {
      const otherName = other[0]?.name ?? '';
      return {
        kind: 'ambiguous',
        reason: `спорно: папка «${folder}» - «${card.name}», имя файла - «${otherName}»`,
      };
    }
    return { kind: 'match', supplier: card, via: `папка «${folder}»` };
  }
  const [byName] = byFile;
  if (byFile.length === 1 && byName !== undefined) {
    return { kind: 'match', supplier: byName, via: 'имя файла' };
  }
  if (byFile.length > 1) {
    const reason = `спорно: имя файла подходит ${byFile.length} карточкам (${namesOf(byFile)})`;
    return { kind: 'ambiguous', reason };
  }
  if (found.tier === TIER_WEAK) weak ??= { cards: found.cards, text: fileName };
  if (weak !== undefined) {
    return {
      kind: 'weak',
      candidates: weak.cards,
      text: weak.text,
      reason: `спорно: «${weak.text}» совпало одним словом с ${namesOf(weak.cards)}`,
    };
  }
  return { kind: 'none', reason: 'нет карточки по папкам и имени файла', folder: folders[0] };
}
