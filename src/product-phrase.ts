/**
 * Фраза товара позиции: предмет (главное слово) и его определения (разбор order/2466). Карточка
 * базы подходит позиции, только если в ней есть сам предмет, а при определениях - и хотя бы одно
 * из них: «наполнители для ароматических диффузоров» не подходят к «бумажному наполнителю для
 * упаковки» по одному общему слову. Правило грамматическое: ни товаров, ни поставщиков в нём нет.
 */
import { normalizeProductName } from './kit/domain/price-diff';
import { categoryGroupOf, categoryValueInGroup } from './kit/domain/category-groups';
import { SERVICE_WORDS, wordStartMatches } from './kit/domain/product-search';
import { ADJECTIVE_SUBJECT_MARK } from './kit/domain/shortlist-compare';

export { ADJECTIVE_SUBJECT_MARK };
import { colorsIn } from './request-criteria';
import { cityMentions, placeTokens, regionMentions } from './ru-places';

/** Предмет и определения позиции в виде основ (без окончаний). */
export interface ProductPhrase {
  /** Основа главного слова; `undefined` - предмет не выделен (правило не применяется). */
  head: string | undefined;
  /** Главное слово общее («товар», «изделие»): тогда предмет задают определения. */
  generic: boolean;
  /** Основы определений: прилагательные и дополнения предмета («для упаковки», «из кожи»). */
  qualifiers: string[];
  /** Из них назначение («для упаковки», «под чай», «на паспорт»). */
  purposes: string[];
  /** Из них материал («из кожи»). */
  materials: string[];
  /**
   * Основы остальных предметов перечня («подвесы и обвесы» - `head` подвес, здесь обвес). Каждый
   * из них - тоже предмет позиции: карточке достаточно подойти хотя бы одному. Нет перечня -
   * поля нет.
   */
  others?: string[];
}

/**
 * Слова обращения и заявки, а не товара: «поставщик бумажного наполнителя», «нужны ...»,
 * «обязательно в Екатеринбурге». Предмет ищется после них.
 */
const REQUEST_WORDS: ReadonlySet<string> = new Set([
  'поставщик', 'поставщика', 'поставщики', 'поставщиков', 'производитель', 'производителя',
  'производители', 'производителей', 'изготовитель', 'изготовителя', 'изготовители',
  'изготовителей', 'компания', 'компании', 'фирма', 'фирмы', 'нужен', 'нужна', 'нужно', 'нужны',
  'найти', 'найдите', 'найди', 'ищем', 'ищу', 'требуется', 'требуются', 'купить', 'закупить',
  'заказать', 'закупка', 'закупку', 'обязательно', 'только', 'строго', 'исключительно',
  'желательно', 'город', 'городе', 'регион', 'регионе', 'области', 'область', 'края', 'край',
  'обл', 'г', 'гор',
]);

/**
 * Общие слова предмета: сами по себе товар не называют, предмет задают определения
 * («изделия из кожи», «набор конфитюров», «модель 220, сапоги детские»).
 */
const GENERIC_HEAD_WORDS: readonly string[] = [
  'товар', 'изделие', 'продукция', 'продукт', 'позиция', 'вещь', 'материал', 'набор',
  'комплект', 'ассорти', 'модель', 'артикул',
  // Работа над товаром: «производство коробок», «пошив футболок» - предмет в дополнении.
  'производство', 'изготовление', 'пошив', 'аренда', 'услуга', 'продажа', 'поставка',
];
/**
 * Основы нанесения: «с логотипом», «с печатью» - не свойство товара, а услуга поверх него;
 * определением предмета не считаются (как в признаках нанесения `request-supply-kind`).
 */
const BRANDING_STEMS: readonly string[] = [
  'логотип', 'лого', 'нанес', 'нанос', 'персонал', 'персониф', 'брендир', 'гравир', 'печат',
  'вышив', 'символик', 'принт', 'тиснен',
];

/** Предлоги назначения: «для упаковки», «под чай», «на паспорт». */
const PURPOSE_LINKS: ReadonlySet<string> = new Set(['для', 'под', 'на']);
/** Предлог материала: «из кожи». */
const MATERIAL_LINKS: ReadonlySet<string> = new Set(['из']);
/** Прочие предлоги-определения: «с крышкой». */
const FEATURE_LINKS: ReadonlySet<string> = new Set(['с', 'со']);
/** Предлоги места и тары: «в банках», «по городу» - не определение товара. */
const OUTER_LINKS: ReadonlySet<string> = new Set(['в', 'во', 'по', 'от', 'до', 'к']);
/** Союзы и знаки перечня: «тапочки и обувь», «рюкзаки, сумки» - несколько товаров. */
/** Союзы перечня предметов: «подвесы и обвесы», «кружки или стаканы». */
const LIST_CONJUNCTIONS: ReadonlySet<string> = new Set(['и', 'или']);
/** Знаки перечня без союза: «рюкзаки, сумки», «шапки/шарфы». */
const LIST_MARK = /[,;/|]/u;
/** Больше стольких предметов в одной позиции не разбирается (дальше - перечень описаний). */
const SUBJECTS_MAX = 4;
/** Знаки, закрывающие дополнение с предлогом. */
const CLAUSE_BREAK = /[,;:()]/u;
const LIST_SPLIT = /\s+(?:и|или)\s+|[,;:/()|]+/u;

/** Окончания прилагательных и причастий (именительный и косвенные падежи). */
const ADJECTIVE_END =
  /(?:ый|ой|ая|яя|ое|ее|ые|ого|его|ому|ему|ыми|ими|ым|им|ых|их|ую|юю|ою|ею)$/u;
/**
 * «-ий»/«-ие» - прилагательное только после этих букв («мягкий», «большие», «внешние»), не
 * «изделие», «украшение», «гений».
 */
const ADJECTIVE_SOFT_END = /(?:[кгхжчшщ]ий|[кгхжчшщ]ие|[^еаяо]ний|[^еаяо]ние)$/u;
/** Окончания существительных, от длинных к коротким. */
const NOUN_ENDINGS = [
  'ями', 'ами', 'иям', 'иях', 'ией', 'ях', 'ах', 'ов', 'ев', 'ей', 'ом', 'ем', 'ой', 'ью', 'ия',
  'ие', 'ий', 'ья', 'ье', 'ам', 'ям', 'а', 'я', 'о', 'е', 'ы', 'и', 'у', 'ю', 'ь', 'й',
];
const ADJECTIVE_ENDINGS = [
  'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ый', 'ий', 'ой', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие',
  'ым', 'им', 'ых', 'их', 'ую', 'юю', 'ою', 'ею',
];
/** Короче этой основы слово не сравнивается (одиночные буквы, «г», «см»). */
const MIN_STEM = 3;
/** Слово короче этого не бывает прилагательным с полным окончанием («ой», «мой»). */
const MIN_ADJECTIVE_LENGTH = 5;
/** От этой длины основы допускается чередование в конце («бумаг» - «бумаж»). */
const LOOSE_STEM_MIN = 5;
/** Насколько длиннее основы может быть слово карточки при сравнении коротких основ. */
const SHORT_STEM_TAIL = 3;
/** Сколько определений берётся из позиции (дальше обычно размеры и пояснения). */
const QUALIFIERS_MAX = 6;

/** Слова перед названием места: «в», «из», «г.» - после них слово-город точно место. */
const PLACE_MARKERS: ReadonlySet<string> = new Set(['в', 'во', 'из', 'г', 'гор', 'город']);

const CYRILLIC_WORD = /^[а-я]+$/u;
const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

/** Слово текста и его положение в нормализованной строке. */
interface PhraseWord {
  word: string;
  start: number;
}

const WORD = /[\p{L}\p{N}]+/gu;

/** Слова текста: нижний регистр, без «ё». */
function wordsOf(text: string): string[] {
  return normalizeProductName(text)
    .split(WORD_SPLIT)
    .filter((word) => word !== '');
}

function isAdjective(word: string): boolean {
  if (Array.from(word).length < MIN_ADJECTIVE_LENGTH) return false;
  return ADJECTIVE_END.test(word) || ADJECTIVE_SOFT_END.test(word);
}

/** Основа слова: без окончания, но не короче `MIN_STEM`. */
export function phraseStem(word: string): string {
  const endings = isAdjective(word) ? ADJECTIVE_ENDINGS : NOUN_ENDINGS;
  for (const ending of endings) {
    if (word.endsWith(ending) && word.length - ending.length >= MIN_STEM) {
      return word.slice(0, -ending.length);
    }
  }
  return word;
}

/** Длина общего начала двух строк. */
function commonPrefix(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length += 1;
  return length;
}

/**
 * Слово карточки - форма той же основы: начинается с неё (короткая основа - лишь с окончанием,
 * иначе «мед» нашёл бы «медаль»), а длинная допускает чередование последней буквы основы.
 */
function stemMatchesWord(stem: string, word: string): boolean {
  if (stem.length <= MIN_STEM) {
    return word.startsWith(stem) && word.length <= stem.length + SHORT_STEM_TAIL;
  }
  if (word.startsWith(stem)) return true;
  return stem.length >= LOOSE_STEM_MIN && commonPrefix(stem, word) >= stem.length - 1;
}

/**
 * Начала слов, входящих в названия мест (город, субъект): это не товар. Город, чьё имя - обычное
 * слово («Мирный», «Орёл»), считается местом только после предлога или «г.».
 */
function placeWordStarts(text: string): Set<number> {
  const tokens = placeTokens(text);
  const found = new Set<number>();
  const mark = (from: number, to: number): void => {
    for (let at = from; at < to; at += 1) {
      const token = tokens[at];
      if (token !== undefined) found.add(token.start);
    }
  };
  for (const mention of cityMentions(tokens)) {
    const before = tokens[mention.from - 1]?.norm ?? '';
    const marked = PLACE_MARKERS.has(before);
    if (marked || mention.cities.some((form) => !form.city.needsMarker)) {
      mark(mention.from, mention.to);
    }
  }
  for (const mention of regionMentions(tokens)) mark(mention.from, mention.to);
  return found;
}

/** Слово может быть предметом или определением: кириллица, не служебное, не короче основы. */
function isContentWord(word: string): boolean {
  return (
    CYRILLIC_WORD.test(word) &&
    word.length >= MIN_STEM &&
    !SERVICE_WORDS.has(word) &&
    !REQUEST_WORDS.has(word)
  );
}

/** Вид определения: прилагательное или «с ...», назначение, материал. */
type QualifierSlot = 'attribute' | 'purpose' | 'material';

function slotOf(link: string): QualifierSlot | 'outer' | undefined {
  if (OUTER_LINKS.has(link)) return 'outer';
  if (PURPOSE_LINKS.has(link)) return 'purpose';
  if (MATERIAL_LINKS.has(link)) return 'material';
  if (FEATURE_LINKS.has(link)) return 'attribute';
  return undefined;
}

/**
 * Разбор позиции: первое существительное после слов заявки - предмет, прилагательные и
 * дополнения с «для/под/на/из/с» - определения (назначение и материал помечаются отдельно).
 * Слова мест и всё после «в/по» (тара, доставка) определениями не считаются. Нет кириллического
 * существительного - предмет не выделен (бренд, артикул): действует прежнее правило совпадения.
 */
export function productPhrase(name: string): ProductPhrase {
  return parsePhrase(name).phrase;
}

/**
 * Перечень предметов: «подвесы и обвесы», «рюкзаки, сумки», «шапки/шарфы», «кружки или стаканы».
 * Второй предмет - существительное на верхнем уровне позиции: после предлога («для чая и кофе»,
 * «с крышкой и ручкой») перечень - это дополнение, а не новые предметы; прилагательные
 * («синий и красный блокнот», «бумажные и крафтовые пакеты») предметов не добавляют. Через запятую
 * предмет добавляется, только если после предыдущего не было определений («кружка белая, керамика»
 * - описание, не второй товар). У общего предмета («набор», «производство») перечня нет.
 */
interface ParsedPhrase {
  phrase: ProductPhrase;
  /** Места в нормализованном тексте, где перечень делится на предметы. */
  cuts: number[];
  text: string;
}

function parsePhrase(name: string): ParsedPhrase {
  const text = normalizeProductName(name);
  const words: PhraseWord[] = [...text.matchAll(WORD)].map((match) => ({
    word: match[0],
    start: match.index,
  }));
  const places = placeWordStarts(text);
  let head: string | undefined;
  const qualifiers: string[] = [];
  const purposes: string[] = [];
  const materials: string[] = [];
  const others: string[] = [];
  const cuts: number[] = [];
  // Вид текущего дополнения: после «в/по» до следующего предлога-определения - не товар.
  let slot: QualifierSlot | 'outer' = 'attribute';
  let previousEnd = 0;
  // После предмета встретился предлог: дальше перечень - дополнение, новых предметов нет.
  let linked = false;
  // Место союза или знака перечня, после которого может стоять второй предмет.
  let listAt: number | undefined;
  let listByMark = false;
  // Определений набрано после последнего предмета (для перечня через запятую).
  let sinceSubject = 0;
  for (const { word, start } of words) {
    const gap = text.slice(previousEnd, start);
    // Знак препинания закрывает дополнение: «для упаковки, белый» - «белый» снова признак.
    if (CLAUSE_BREAK.test(gap)) slot = 'attribute';
    const mark = gap.search(LIST_MARK);
    if (mark >= 0 && head !== undefined) {
      listAt = previousEnd + mark;
      listByMark = true;
    }
    previousEnd = start + word.length;
    if (LIST_CONJUNCTIONS.has(word)) {
      if (head !== undefined) {
        listAt = start;
        listByMark = false;
      }
      continue;
    }
    const link = slotOf(word);
    if (link !== undefined) {
      slot = link;
      if (head !== undefined) {
        linked = true;
        listAt = undefined;
      }
      continue;
    }
    if (slot === 'outer' || places.has(start) || !isContentWord(word)) continue;
    if (BRANDING_STEMS.some((branding) => word.startsWith(branding))) continue;
    const stem = phraseStem(word);
    if (head === undefined && slot === 'attribute' && !isAdjective(word)) {
      head = stem;
      continue;
    }
    const secondSubject =
      head !== undefined &&
      listAt !== undefined &&
      !linked &&
      slot === 'attribute' &&
      !isAdjective(word) &&
      !genericHeads().has(head) &&
      (!listByMark || sinceSubject === 0) &&
      others.length + 1 < SUBJECTS_MAX;
    if (secondSubject) {
      if (stem !== head && !others.includes(stem) && listAt !== undefined) {
        others.push(stem);
        cuts.push(listAt);
      }
      listAt = undefined;
      sinceSubject = 0;
      continue;
    }
    if (!isAdjective(word)) listAt = undefined;
    if (qualifiers.includes(stem) || stem === head || others.includes(stem)) continue;
    if (qualifiers.length >= QUALIFIERS_MAX) continue;
    qualifiers.push(stem);
    sinceSubject += 1;
    if (slot === 'purpose') purposes.push(stem);
    if (slot === 'material') materials.push(stem);
  }
  const phrase: ProductPhrase = {
    head,
    generic: head !== undefined && genericHeads().has(head),
    qualifiers,
    purposes,
    materials,
    ...(others.length === 0 ? {} : { others }),
  };
  return { phrase, cuts, text };
}

/** Начало части перечня: союз или знак перед ней не входит в её текст. */
const LIST_LEAD = /^[\s,;/|]*(?:(?:и|или)\s+)?/u;

/**
 * Предметы позиции-перечня отдельными текстами: «подвесы и обвесы» - «подвесы», «обвесы»;
 * «брелоки и обвесы с логотипом» - «брелоки», «обвесы с логотипом». Не перечень - сама позиция.
 * Тексты нужны проверкам, которые сверяют предмет по словам (карточка, строка прайса).
 */
export function itemSubjects(name: string): string[] {
  const { cuts, text } = parsePhrase(name);
  if (cuts.length === 0) return [name];
  const bounds = [0, ...cuts, text.length];
  return bounds
    .slice(0, -1)
    .map((from, at) =>
      text.slice(from, bounds[at + 1]).replace(LIST_LEAD, '').trim(),
    )
    .filter((part) => part !== '');
}

/** Предметы позиции: главный и остальные из перечня (основы). */
function headsOf(phrase: ProductPhrase): string[] {
  return phrase.head === undefined ? [] : [phrase.head, ...(phrase.others ?? [])];
}

let genericCache: ReadonlySet<string> | undefined;

/** Основы общих слов предмета (считаются один раз тем же `phraseStem`). */
function genericHeads(): ReadonlySet<string> {
  genericCache ??= new Set(GENERIC_HEAD_WORDS.map(phraseStem));
  return genericCache;
}

/** Есть ли основа среди слов текста. */
function hasStem(stem: string, words: readonly string[]): boolean {
  return words.some((word) => stemMatchesWord(stem, word));
}

/** Сколько разобранных записей карточек помнить (одни и те же категории у многих позиций). */
const ENTRY_CACHE_MAX = 4000;
const entryCache = new Map<string, ProductPhrase>();

/** Разбор записи карточки с памятью: при переполнении память очищается целиком. */
function entryPhrase(text: string): ProductPhrase {
  const known = entryCache.get(text);
  if (known !== undefined) return known;
  if (entryCache.size >= ENTRY_CACHE_MAX) entryCache.clear();
  const parsed = productPhrase(text);
  entryCache.set(text, parsed);
  return parsed;
}

/** Две основы предмета - одно слово (с беглой гласной: «подарок» - «подарк»). */
function sameHead(a: string, b: string): boolean {
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  if (shorter < LOOSE_STEM_MIN) return stemMatchesWord(a, b) || stemMatchesWord(b, a);
  return commonPrefix(a, b) >= shorter - 1;
}

/** Есть ли общее определение в двух списках основ. */
function shareStems(wanted: readonly string[], words: readonly string[]): boolean {
  return wanted.some((stem) => hasStem(stem, words));
}

/**
 * Определения записи противоречат позиции, если у обеих есть назначение (или материал), и
 * общего нет - «наполнители для диффузоров» против «наполнителя для упаковки».
 * Различие только в прилагательных не противоречие («футболки мужские» и «футболки из
 * хлопка», «кружки белые» и «для сублимации»): правило «узкая запись без общего прилагательного»
 * отсекало 9 из 13 настоящих пар (разбор 87a6214); лишняя запись в выдаче - меньший вред.
 * Голая запись («наполнители») и запись только с прилагательными («домашние тапочки») не
 * противоречат: требование общего прилагательного теряло настоящих поставщиков (замер).
 */
function conflicts(phrase: ProductPhrase, own: ProductPhrase, words: readonly string[]): boolean {
  const clash = (mine: readonly string[], theirs: readonly string[]): boolean =>
    mine.length > 0 && theirs.length > 0 && !shareStems(mine, words);
  return clash(phrase.purposes, own.purposes) || clash(phrase.materials, own.materials);
}

/**
 * Подошедшая запись: `clean` - решено кодом; `disputed` - у записи есть назначение или материал,
 * которых в позиции нет («белый бумажный наполнитель» против «наполнителей для диффузоров»).
 * Кодом такую запись не отсечь без потери настоящих поставщиков: тот ли это товар, решает
 * модель (`card-fit-check`), а без модели запись подходит, как прежде.
 */
type EntryVerdict = 'clean' | 'disputed' | 'no';

/**
 * У записи есть назначение (или материал), а позиция своего не называет - ни предлогом, ни
 * другим определением («упаковочная бумага» называет назначение «для упаковки» прилагательным).
 */
function addsUnsaid(phrase: ProductPhrase, own: ProductPhrase): boolean {
  const unsaid = (mine: readonly string[], theirs: readonly string[]): boolean =>
    mine.length === 0 && theirs.length > 0 && !shareStems(theirs, phrase.qualifiers);
  return unsaid(phrase.purposes, own.purposes) || unsaid(phrase.materials, own.materials);
}

/**
 * Подходит ли одна запись карточки (часть названия или категории) фразе позиции. Запись - тоже
 * фраза: её предмет должен быть предметом позиции, а её назначение и материал не должны
 * противоречить позиции («наполнители для ароматических диффузоров» не подходят «бумажному
 * наполнителю для упаковки»). Предмет позиции лишь как определение записи («упаковка для
 * наполнителя») - другой товар. У общего предмета («набор конфитюров») ищется определение.
 */
function entryFits(phrase: ProductPhrase, head: string, text: string): EntryVerdict {
  const own = entryPhrase(text);
  if (!passesByCode(phrase, head, own, wordsOf(text))) return 'no';
  return addsUnsaid(phrase, own) ? 'disputed' : 'clean';
}

/** Проходит ли запись по правилу кода. */
function passesByCode(
  phrase: ProductPhrase,
  head: string,
  own: ProductPhrase,
  words: readonly string[],
): boolean {
  if (phrase.generic) return shareStems(phrase.qualifiers, words);
  // Запись об общем предмете или работе («производство наполнителей»): предмет - в дополнении.
  if (own.generic) return hasStem(head, words) && !conflicts(phrase, own, words);
  // Предмет записи не выделен («нанесение логотипа на кружки», латиница): по словам записи.
  if (own.head === undefined) {
    const sharing = phrase.qualifiers.length === 0 || shareStems(phrase.qualifiers, words);
    return hasStem(head, words) && sharing;
  }
  if (!sameHead(head, own.head)) return false;
  return !conflicts(phrase, own, words);
}

/** Части записи-перечня: «тапочки и обувь», «рюкзаки, сумки (кожаные)». */
function listParts(text: string): string[] {
  return text
    .split(LIST_SPLIT)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/** Подходит ли карточка позиции и какие её записи спорные. */
export interface CardFit {
  fits: boolean;
  /**
   * Спорные записи карточки - только когда ни одной бесспорной нет: от них и зависит, останется
   * ли карточка. Пусто - решено кодом.
   */
  disputed: readonly string[];
  /**
   * Карточка подошла ТОЛЬКО по редкому определению позиции (предмет в записях не назван): спорные
   * записи - те, где определение названо, а вопрос к проверке другой - может ли такой поставщик
   * сделать позицию.
   */
  byDefinition?: true;
  /** Редкие определения позиции, названные записями карточки (подтверждены); нет - поля нет. */
  confirmed?: readonly string[];
}

const CLEAN_FIT: CardFit = { fits: true, disputed: [] };
const NO_FIT: CardFit = { fits: false, disputed: [] };

/** Итог по записям карточки; `undefined` - правило не применяется (см. `cardFitsPhrase`). */
function phraseFit(phrase: ProductPhrase, texts: readonly string[]): CardFit | undefined {
  const { head } = phrase;
  if (head === undefined) return undefined;
  if (phrase.generic && phrase.qualifiers.length === 0) return undefined;
  const disputed: string[] = [];
  // Перечень предметов («подвесы и обвесы»): карточке достаточно подойти хотя бы одному.
  for (const subject of headsOf(phrase)) {
    for (const text of texts.flatMap(listParts)) {
      const verdict = entryFits(phrase, subject, text);
      if (verdict === 'clean') return CLEAN_FIT;
      if (verdict === 'disputed' && !disputed.includes(text)) disputed.push(text);
    }
  }
  return disputed.length === 0 ? NO_FIT : { fits: true, disputed };
}

/**
 * Подходит ли карточка фразе товара. `texts` - название карточки и её категории по одной;
 * подходит, если подходит хоть одна часть записи (`entryFits`). `undefined` - предмет позиции
 * не выделен (бренд, артикул) или общий без определений: решает прежнее правило.
 */
export function cardFitsPhrase(
  phrase: ProductPhrase,
  texts: readonly string[],
): boolean | undefined {
  return phraseFit(phrase, texts)?.fits;
}

/** Латинское слово позиции (бренд, модель) от этой длины сверяется с брендами карточки. */
const BRAND_WORD_MIN = 3;
const LATIN_WORD = /[a-z][a-z0-9]+/gu;

/** Карточка базы: что нужно для сверки с фразой позиции. */
export interface PhraseCard {
  name: string;
  supplies: { categories: readonly string[]; brands: readonly string[] };
}

/**
 * Карточка подходит позиции по фразе товара: `phraseFit` по категориям и брендам, а в
 * названии фирмы достаточно предмета в начале слова. Бренд позиции, совпавший с брендом карточки
 * («Hoco», «Bruno Visconti»), - тоже совпадение: бренд называет товар точнее любой категории.
 * Предмет не выделен - не мешает прежнему правилу. Бесспорная запись по позиции или по синониму
 * снимает спор; иначе спорные записи всех фраз возвращаются вызывающему.
 */
export function cardFit(
  card: PhraseCard,
  item: string,
  searchQueries: readonly string[] = [],
  rare: readonly string[] = [],
): CardFit {
  const fit = cardFitByWords(card, item, searchQueries, rare);
  if (rare.length === 0) return fit;
  const texts = [...card.supplies.categories, ...card.supplies.brands].flatMap(listParts);
  const confirmed = rare.filter((stem) => texts.some((text) => hasStem(stem, wordsOf(text))));
  return confirmed.length === 0 ? fit : { ...fit, confirmed };
}

function cardFitByWords(
  card: PhraseCard,
  item: string,
  searchQueries: readonly string[],
  rare: readonly string[],
): CardFit {
  const brands = card.supplies.brands.map((brand) => normalizeProductName(brand));
  const latin = normalizeProductName(item).match(LATIN_WORD) ?? [];
  const brandHit = latin.some(
    (word) =>
      word.length >= BRAND_WORD_MIN &&
      brands.some((brand) => brand.match(LATIN_WORD)?.includes(word) === true),
  );
  if (brandHit) return CLEAN_FIT;
  const phrase = productPhrase(item);
  // Название фирмы - не фраза товара («Медовый дом»): достаточно предмета в начале слова.
  if (
    !phrase.generic &&
    headsOf(phrase).some((subject) => wordStartMatches(subject, card.name))
  ) {
    return CLEAN_FIT;
  }
  // Бренды карточки - тоже записи о товаре («термокружка металлическая», «Арматура Про»).
  const texts = [...card.supplies.categories, ...card.supplies.brands];
  const own = phraseFit(phrase, texts);
  if (own === undefined) return CLEAN_FIT;
  const disputed = new Set(own.disputed);
  if (own.fits && disputed.size === 0) return CLEAN_FIT;
  for (const query of queryPhrases(phrase, searchQueries)) {
    const fit = phraseFit(query, texts);
    // Предмет синонима не выделен - правило не применяется и не мешает, как прежде.
    if (fit === undefined) return CLEAN_FIT;
    if (!fit.fits) continue;
    if (fit.disputed.length === 0) return CLEAN_FIT;
    for (const text of fit.disputed) disputed.add(text);
  }
  if (disputed.size === 0) {
    // Жалоба 10б (18.12): предмет позиции («календарь») не назван в категориях, но категории
    // совпали с её определениями («формованные постеры», «объёмный пластик с печатью»). Это не
    // отказ, а спорная карточка: решает проверка модели, а не слово предмета.
    const phrases = [phrase, ...queryPhrases(phrase, searchQueries)];
    const shared = entriesSharingQualifiers(phrases, texts, rare);
    if (shared.entries.length > 0) {
      return {
        fits: true,
        disputed: shared.entries,
        ...(shared.onlyRare ? { byDefinition: true as const } : {}),
      };
    }
  }
  return disputed.size === 0 ? NO_FIT : { fits: true, disputed: [...disputed] };
}

/** Сколько разных определений позиции должно найтись в записях карточки, чтобы спорить. */
const SHARED_QUALIFIERS_MIN = 2;

/**
 * Редкое определение: основа есть в категориях или брендах не более чем у стольких карточек
 * базы. Замер 19.12 по 1090 боевым карточкам: «объёмн» - 4; названия материалов и технологий,
 * которыми занимаются многие, - «металлическ» 8, «силиконов» 8, «стеклянн» 11, «кожан» 12,
 * «бумажн» 16, «деревянн» 19. Порог 5 лежит между ними: редкое определение называет почти
 * единственного изготовителя, и карточку с ним нельзя терять из-за того, что предмет позиции
 * в записях не назван; частое определение карточек не различает, для него остаётся правило
 * двух общих определений. Число спорных пар от одного определения ограничено этим же порогом.
 * Считает вызывающий по данным базы (`rareDefinitions`), не по списку слов.
 */
export const RARE_DEFINITION_MAX_CARDS = 5;
/** Сколько определений позиции сверяется с базой на редкость (по одной паре запросов на каждое). */
export const DEFINITION_PROBES_MAX = 3;
/** Основа короче этого на редкость не проверяется: слишком общая («эко», «мини»). */
const PROBE_STEM_MIN = 4;

/**
 * Основы слов позиции, у которых есть свой критерий поиска или это число с единицей: цвет и
 * слова рядом с числом («объёмом 0,5 литра», «до 500 рублей», «А5»). Редкими определениями они
 * не считаются: объём, цвет и бюджет проверяются своими критериями.
 */
function criteriaStems(text: string): Set<string> {
  const words = wordsOf(text);
  const stems = new Set<string>();
  words.forEach((word, at) => {
    const nextToNumber = [words[at - 1], words[at + 1]].some((near) => /\d/u.test(near ?? ''));
    if (nextToNumber || colorsIn(word).length > 0) stems.add(phraseStem(word));
  });
  return stems;
}

/**
 * Определения позиции, которые стоит сверить с базой на редкость: основы определений из слов
 * сотрудника (название позиции; синонимы модели не берутся) без цвета, объёма и бюджета, не
 * больше `DEFINITION_PROBES_MAX`.
 */
export function definitionProbes(item: string): string[] {
  const skip = criteriaStems(item);
  return productPhrase(item)
    .qualifiers.filter((stem) => Array.from(stem).length >= PROBE_STEM_MIN && !skip.has(stem))
    .slice(0, DEFINITION_PROBES_MAX);
}

/** Суффиксы прилагательного после корня: «шоколадн-» - «шоколад», «металлическ-» - «металл». */
const ADJECTIVE_SUFFIX = /(?:ическ|ск|ов|ев|ен|ян|н)$/u;

/**
 * Корень короче этого не берётся: слово до 4 знаков ищется базой только как целое слово с
 * окончанием («кожа» не находит «кожаные»), и счёт по корню оказался бы меньше счёта по основе.
 */
const PROBE_ROOT_MIN = 5;

/**
 * Корень основы для счёта в базе: без суффикса прилагательного, не короче `PROBE_ROOT_MIN`.
 * Основа «шоколадн» не находит записи с существительным «шоколад», и определение казалось
 * бы редким; корень - начало основы, поэтому его счёт не меньше (оценка частоты сверху).
 */
export function probeRootOf(stem: string): string {
  const root = stem.replace(ADJECTIVE_SUFFIX, '');
  return Array.from(root).length >= PROBE_ROOT_MIN ? root : stem;
}

/** Называет ли текст (название товара в прайсе) одно из определений. */
export function namesDefinition(stems: readonly string[], text: string): boolean {
  const words = wordsOf(text);
  return stems.some((stem) => hasStem(stem, words));
}

/** Редкие среди проверенных определений: у карточек есть, но не больше порога. */
export function rareDefinitions(counts: ReadonlyMap<string, number>): string[] {
  return [...counts]
    .filter(([, count]) => count >= 1 && count <= RARE_DEFINITION_MAX_CARDS)
    .map(([stem]) => stem);
}

/**
 * Записи карточки, в которых названы определения позиции: когда их вместе не меньше
 * `SHARED_QUALIFIERS_MIN` разных (один общий признак - «металлический» - слишком мало) либо
 * названо хотя бы одно редкое определение (`onlyRare` - двух общих при этом нет). Пусто -
 * карточка по определениям не подходит.
 */
function entriesSharingQualifiers(
  phrases: readonly ProductPhrase[],
  texts: readonly string[],
  rare: readonly string[],
): { entries: string[]; onlyRare: boolean } {
  const wanted = [...new Set(phrases.flatMap((phrase) => phrase.qualifiers))];
  const found = new Set<string>();
  const entries: string[] = [];
  for (const text of texts.flatMap(listParts)) {
    const words = wordsOf(text);
    const hits = wanted.filter((stem) => hasStem(stem, words));
    if (hits.length === 0) continue;
    for (const stem of hits) found.add(stem);
    entries.push(text);
  }
  if (found.size >= SHARED_QUALIFIERS_MIN) return { entries, onlyRare: false };
  if (![...found].some((stem) => rare.includes(stem))) return { entries: [], onlyRare: false };
  // Спорны только записи с редким определением: остальные общие слова редкими не стали.
  const named = entries.filter((text) => rare.some((stem) => hasStem(stem, wordsOf(text))));
  return { entries: named, onlyRare: true };
}

/** Подходит ли карточка позиции по правилу кода (спорная - тоже подходит). */
export function cardFitsItem(
  card: PhraseCard,
  item: string,
  searchQueries: readonly string[] = [],
): boolean {
  return cardFit(card, item, searchQueries).fits;
}

/**
 * Фразы запросов поиска позиции с другим предметом - синонимы модели («худи» к «толстовкам»,
 * «бумажная стружка» к «бумажному наполнителю»). Определения позиции переходят к синониму: он
 * о том же товаре, и запись с противоречащим назначением или материалом отсекается так же. Запрос
 * с тем же предметом ничего не добавляет (иначе «наполнитель для диффузоров» подменял бы
 * назначение позиции).
 */
function queryPhrases(item: ProductPhrase, queries: readonly string[]): ProductPhrase[] {
  const out: ProductPhrase[] = [];
  for (const query of queries) {
    const own = productPhrase(query);
    const { head } = own;
    if (head !== undefined && headsOf(item).some((itemHead) => sameHead(head, itemHead))) continue;
    const merge = (a: readonly string[], b: readonly string[]): string[] => [
      ...new Set([...a, ...b]),
    ];
    out.push({
      ...own,
      qualifiers: merge(own.qualifiers, item.qualifiers),
      purposes: merge(own.purposes, item.purposes),
      materials: merge(own.materials, item.materials),
    });
  }
  return out;
}

/** Окончания формы того же существительного: «подвес» - «подвесы», «подвесов», «подвесом». */
const NOUN_FORM_ENDINGS: ReadonlySet<string> = new Set(['', ...NOUN_ENDINGS]);
/**
 * Уменьшительные суффиксы: «подвесик», «вазочка» - то же изделие. «-ка» сюда не входит:
 * «подвеска» - другое существительное с той же основой.
 */
const DIMINUTIVE_SUFFIXES: readonly string[] = [
  'очк', 'ечк', 'ичк', 'ушк', 'юшк', 'ышк', 'чик', 'ик',
];

/** Согласные, после которых «к» на конце основы даёт беглую гласную: значк - значок. */
const FLEETING_BEFORE_K = /[бвгджзлмнпрстфхцчшщ]к$/u;
/**
 * Основа и её единственное число с беглой гласной («значки» - «значок», «замки» - «замок»,
 * «рамки» - «рамок»): без неё строка «Значок металлический» не узнавалась предметом позиции.
 */
function withFleetingVowel(stem: string): string[] {
  if (!FLEETING_BEFORE_K.test(stem)) return [stem];
  const body = stem.slice(0, -1);
  return [stem, `${body}ок`, `${body}ек`];
}

/** Чем слово строки прайса приходится предмету позиции. */
export type RowSubjectKind = 'same' | 'close' | 'adjective' | 'unrelated';

/** Итог сверки строки с предметом позиции; `word` - слово строки при `close` и `adjective`. */
export interface RowSubject {
  kind: RowSubjectKind;
  word?: string;
}

/** Слово длиннее этого (знаков) - слитное написание нескольких слов. */
const FUSED_WORD_MIN = 25;
/** Первое слово составного через дефис, по второму: «фильтр-пакеты» -> пакеты: фильтр. */
function compoundFirstParts(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of normalizeProductName(text).matchAll(/([\p{L}]{3,})-([\p{L}]{3,})/gu)) {
    const [, first, second] = match;
    if (first !== undefined && second !== undefined) found.set(second, first);
  }
  return found;
}

/** Слово - форма существительного с этой основой (с окончанием или уменьшительным суффиксом). */
function isNounFormOf(rest: string): boolean {
  if (NOUN_FORM_ENDINGS.has(rest)) return true;
  return DIMINUTIVE_SUFFIXES.some(
    (suffix) => rest.startsWith(suffix) && NOUN_FORM_ENDINGS.has(rest.slice(suffix.length)),
  );
}

/** Предлоги, после которых слово названия - дополнение к другому предмету («с лентой»). */
const COMPLEMENT_PREPOSITIONS = new Set([
  'с', 'со', 'на', 'в', 'во', 'из', 'без', 'под', 'для', 'по', 'от', 'к',
]);
/** Слово, написанное заглавными (не короче двух букв): название, а не предмет («ПИН»). */
const CAPS_WORD = /^\p{Lu}{2,}$/u;
/** Токены названия строки: кавычки и скобки, границы частей, слова. */
const TITLE_TOKEN = /[«»"“”]|[:;]|[\p{L}\p{N}][\p{L}\p{N}-]*/gu;

/**
 * Слова названия строки, которые служат ДОПОЛНЕНИЕМ или названием, а не предметом: слово после
 * предлога («с лентой», «на кольцах», «для бейджа»), в кавычках («Чайник "Шарм"»; скобки не
 * берутся: «Огурец (подвес)» - предмет), заглавными среди обычных слов («Варежки ... ПИН»),
 * если в той же части названия уже есть другой предмет. Часть названия начинается с его
 * начала и после «:» или «;». Слово, у которого хотя бы одно вхождение - предмет, в результат
 * не входит. Общее правило по роли слова, без списков слов и товаров.
 */
function complementWords(productName: string): Set<string> {
  const complement = new Set<string>();
  const subject = new Set<string>();
  let quoted = false;
  let earlier = 0;
  let preposition = false;
  for (const raw of productName.match(TITLE_TOKEN) ?? []) {
    if (/^[«»"“”]$/u.test(raw)) {
      // Прямая кавычка открывает и закрывает; парные - каждая своё.
      quoted = raw === '"' ? !quoted : raw === '«' || raw === '“';
      continue;
    }
    if (raw === ':' || raw === ';') {
      earlier = 0;
      preposition = false;
      continue;
    }
    const word = wordsOf(raw).join(' ');
    if (word === '' || /\d/u.test(word)) continue;
    if (COMPLEMENT_PREPOSITIONS.has(word)) {
      if (earlier > 0) preposition = true;
      continue;
    }
    const named = CAPS_WORD.test(raw) && productName !== productName.toUpperCase();
    const role = earlier > 0 && (preposition || quoted || named) ? complement : subject;
    role.add(word);
    if (Array.from(word).length >= 3) earlier += 1;
  }
  for (const word of subject) complement.delete(word);
  return complement;
}

/**
 * Как слова строки прайса соотносятся с предметом позиции (заявка «подвесы», модель назвала
 * точными «Фонарь подвесной», «Подвеска на ёлку»). Сверяются словоформы существительного, а не
 * начало слова: `same` - в строке есть сам предмет (любая форма, уменьшительное, часть слова
 * через дефис: «брелок-обвес»); `close` - нет его, но есть другое существительное с той же основой
 * («подвеска» при «подвес») либо прилагательное от основы при других общих словах позиции;
 * `adjective` - только прилагательное от основы («подвесной фонарь»: предмет строки другой);
 * `unrelated` - слов с этой основой нет, решает оценка модели (синонимы «худи» и «толстовка»).
 * Перечень предметов: `same`, если назван любой из них. Предмет не выделен
 * или общий («набор», «изделие») - `unrelated`: правило не применяется.
 */
export function rowSubjectOf(
  position: string,
  productName: string,
  byRole: boolean = true,
): RowSubject {
  const phrase = productPhrase(position);
  if (phrase.generic) return { kind: 'unrelated' };
  const heads = headsOf(phrase)
    .filter((stem) => Array.from(stem).length >= MIN_STEM)
    .flatMap(withFleetingVowel);
  if (heads.length === 0) return { kind: 'unrelated' };
  let close: string | undefined;
  let adjective: string | undefined;
  const all = wordsOf(productName);
  // Слитное написание («НаушникибеспроводныеJBL...») по словам не разобрать: правило не
  // применяется.
  if (all.some((word) => Array.from(word).length > FUSED_WORD_MIN)) return { kind: 'unrelated' };
  const compounds = compoundFirstParts(productName);
  const group = categoryGroupOf(position);
  // Название сайта («Печать на кружках») роли слов не разбираются: это услуга для предмета.
  const complements = byRole ? complementWords(productName) : new Set<string>();
  for (const word of all) {
    for (const stem of heads) {
      if (!word.startsWith(stem)) continue;
      const rest = word.slice(stem.length);
      if (isNounFormOf(rest)) {
        // Слово - дополнение или название («с лентой», «Чайник "Шарм"»): предмет строки другой.
        if (complements.has(word)) {
          close ??= word;
          continue;
        }
        // «Фильтр-пакеты» при «пакеты»: впереди другое существительное - изделие другое. Своё
        // слово позиции или слово её товарной группы («брелок-обвес») предмета не меняет.
        const first = compounds.get(word);
        const foreign =
          first !== undefined &&
          !isAdjective(first) &&
          !heads.some((own) => first.startsWith(own)) &&
          !(group !== undefined && categoryValueInGroup(group, first));
        if (!foreign) return { kind: 'same' };
        close ??= `${first}-${word}`;
        continue;
      }
      if (isAdjective(word)) adjective ??= word;
      else close ??= word;
    }
  }
  if (close !== undefined) return { kind: 'close', word: close };
  if (adjective !== undefined) {
    // Строка называет и другие слова позиции («ремешок для телефона» при «подвесы для телефона»):
    // прилагательное там случайное, строку не убираем - она «похожий» товар.
    const words = wordsOf(productName);
    const shared = phrase.qualifiers.some((stem) => hasStem(stem, words));
    return shared ? { kind: 'close', word: adjective } : { kind: 'adjective', word: adjective };
  }
  return { kind: 'unrelated' };
}

/** Оценённая строка прайса: то, что нужно для сверки предмета (структурно, без слоя агентов). */
interface SubjectGraded {
  grade: 'exact' | 'analog';
  row: { productName: string };
  reason?: string | undefined;
  unverified?: true | undefined;
}

/**
 * Код поверх ответа модели о строках позиции (`rowSubjectOf`): строка, где предмет назван только
 * прилагательным («подвесной фонарь»), понижается до «похожего» с меткой (идёт после всех прочих);
 * строка с близким существительным не выше
 * «похожего», причина - честная подпись вместо ответа модели. Остальные не меняются. Непроверенные
 * (`unverified`) строки не трогаются: они и так не цены.
 */
export function withSubjectChecked<T extends SubjectGraded>(
  position: string,
  graded: readonly T[],
): T[] {
  return graded.flatMap((entry) => {
    if (entry.unverified === true) return [entry];
    const subject = rowSubjectOf(position, entry.row.productName);
    // Прилагательное вместо предмета - не «тот же товар», но и не мусор («магнитная рамка» при
    // «магниты»): строка остаётся «похожей» с подписью и идёт после всех прочих.
    if (subject.kind === 'adjective') {
      const reason = `${ADJECTIVE_SUBJECT_MARK} «${subject.word}», предмет заявки не назван`;
      return [{ ...entry, grade: 'analog' as const, reason }];
    }
    if (subject.kind !== 'close' || entry.grade === 'analog') return [entry];
    const reason = `близкое слово «${subject.word}», а не предмет заявки`;
    return [{ ...entry, grade: 'analog' as const, reason }];
  });
}

/**
 * Строки позиции в порядке отправки модели: сначала те, где предмет позиции назван предметом
 * строки (`same`), затем остальные; порядок внутри групп прежний. Предел названий и вызовов
 * тратится на свои строки, а не на «с лентой» и названия коллекций (дефект 13, .82).
 */
export function sameRowsFirst<T extends { productName: string }>(
  position: string,
  rows: readonly T[],
): T[] {
  const own: T[] = [];
  const rest: T[] = [];
  for (const row of rows) {
    (rowSubjectOf(position, row.productName).kind === 'same' ? own : rest).push(row);
  }
  return [...own, ...rest];
}

/**
 * Словообразовательные суффиксы существительных: «подвеска», «чайник», «кружевница». Слово
 * основы с таким суффиксом - обычное другое слово языка, а не придуманное название фирмы.
 */
const WORD_FORMING_SUFFIX =
  /^(?:к|ок|ник|ниц|ец|иц|ств|ост|тел|щик|чик|н)?(?:а|у|ы|е|ой|ом|ов|ам|ами|ах|и|ей|ью|ь|ю|я)?$/u;
/** Заглавная буква внутри слова: «МёдОпт». */
const INNER_CAPITAL = /\p{Ll}\p{Lu}/u;
/** Слово из кириллицы и латиницы вперемешку: «Брелокоff». */
const MIXED_SCRIPT = /(?=.*\p{Script=Cyrillic})(?=.*\p{Script=Latin})/u;

/**
 * Название фирмы в заголовке сайта: слово начинается с основы предмета, но дальше идёт не
 * окончание и не словообразовательный суффикс, а придуманный хвост («МёдОпт», «КружкаМаркет»,
 * «Блокнотофф», «Кружкин», «Брелокоff»). Признак - заглавная внутри слова, смесь алфавитов или
 * слово с заглавной буквы с таким хвостом. «Подвеска» при «подвес» и «Чайник» при «чай» -
 * обычные слова: остаются близким предметом.
 */
function withoutBrandNames(position: string, title: string): string {
  const stems = headsOf(productPhrase(position)).filter(
    (stem) => Array.from(stem).length >= MIN_STEM,
  );
  if (stems.length === 0) return title;
  return title.replace(/[\p{L}\p{N}][\p{L}\p{N}-]*/gu, (token) => {
    const word = wordsOf(token).join('');
    const brand = stems.some((stem) => {
      if (!word.startsWith(stem)) return false;
      const rest = word.slice(stem.length);
      if (rest === '' || isNounFormOf(rest) || isAdjective(word)) return false;
      const strong = INNER_CAPITAL.test(token) || MIXED_SCRIPT.test(token);
      const capitalized = /^\p{Lu}/u.test(token) && !WORD_FORMING_SUFFIX.test(rest);
      return strong || capitalized;
    });
    return brand ? ' ' : token;
  });
}

/**
 * Сверка заголовка сайта с предметом позиции (R9). Как `rowSubjectOf`, но слово-название фирмы
 * («МёдОпт») чужим предметом не считается: сайт решает вердикт модели, подтверждение не
 * снимается. Строки прайса и карточки идут через `rowSubjectOf` без этого послабления.
 */
export function titleSubjectOf(position: string, title: string): RowSubject {
  return rowSubjectOf(position, withoutBrandNames(position, title), false);
}

/**
 * Назван ли в позиции предмет, по которому строку можно сверить (`rowSubjectOf`): общий предмет
 * («набор», «изделие») или позиция без предмета сверки не допускают, и «предмет не назван» про
 * них не говорится.
 */
export function positionHasSubject(position: string): boolean {
  const phrase = productPhrase(position);
  if (phrase.generic) return false;
  return headsOf(phrase).some((stem) => Array.from(stem).length >= MIN_STEM);
}

/**
 * Основы слов, по которым строка называет сувенирную или рекламную область (признаки сувенира и
 * нанесения), кроме членов самой товарной группы позиции.
 */
const PROMO_DOMAIN_STEMS: readonly string[] = [
  'сувенир',
  'логотип',
  'нанесен',
  'подароч',
  'корпоратив',
  'рекламн',
  'гравиров',
  'мерч',
];

/**
 * R9: у позиции из узкой товарной группы («подвесы и обвесы» - обвесы, подвесы и брелоки) слово
 * предмета многозначно: «Аэродинамический обвес», «Подвес прямой для гипсокартона». Предмет
 * считается названным в смысле позиции, только если в строке или рядом с ней (раздел, категории
 * карточки, страница сайта) есть признак этой области: член группы либо слово сувенира и
 * нанесения. `true` - признаков нет, и строка не «тот же товар». Позиция вне узкой группы -
 * `false`: область не известна, решает модель. Одно правило для строк прайса и интернета.
 */
export function domainEvidenceMissing(
  position: string,
  rowText: string,
  context: string = '',
): boolean {
  const members = groupMemberStems(position);
  if (members === undefined) return false;
  // В названии строки - члены группы и слова области; в окружающем тексте (страница, раздел) -
  // только слова области: «ключевые» на любой странице не признак.
  return !(
    startsWithAny(wordsIn(rowText), [...members, ...PROMO_DOMAIN_STEMS]) ||
    startsWithAny(wordsIn(context), PROMO_DOMAIN_STEMS)
  );
}

/**
 * Основы членов узкой группы позиции без слов самого предмета («обвес», «подвес» многозначны и
 * признаком области не служат). `undefined` - позиция вне узкой группы.
 */
function groupMemberStems(position: string): string[] | undefined {
  const group = categoryGroupOf(position);
  if (group === undefined || group.narrow !== true) return undefined;
  const own = itemSubjects(position).flatMap((subject) => headsOf(productPhrase(subject)));
  return group.members
    .flatMap((member) => member.stems)
    .filter((stem) => !own.some((head) => stem.startsWith(head) || head.startsWith(stem)));
}

function wordsIn(text: string): string[] {
  return text.toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]+/gu) ?? [];
}

function startsWithAny(words: readonly string[], stems: readonly string[]): boolean {
  return words.some((word) => stems.some((stem) => word.startsWith(stem)));
}

/**
 * Категории поставщика называют саму группу позиции через её членов (брелок, шарм, связка),
 * а не общие слова «сувениры» и «подарки»: общие слова область не подтверждают (D35).
 * Позиция вне узкой группы - `false`.
 */
export function categoriesNameGroup(position: string, categories: readonly string[]): boolean {
  const members = groupMemberStems(position);
  return members !== undefined && startsWithAny(wordsIn(categories.join(' ')), members);
}

/**
 * Карточку нашли по слову узкой группы («подвесы»), а её категории группу не называют ни одной
 * позиции: слово многозначно («подвесное кашпо», «подвески из камня»), и это не подтверждение
 * предмета заявки, а значит, не «найден по товару заявки» (D35). Позиций узкой группы нет -
 * `false`: область не известна, решает прежнее правило.
 */
export function cardDomainDoubtful(
  positions: readonly string[],
  categories: readonly string[],
): boolean {
  const narrow = positions.filter((position) => groupMemberStems(position) !== undefined);
  if (narrow.length === 0) return false;
  return !narrow.some((position) => categoriesNameGroup(position, categories));
}
