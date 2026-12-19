import { z } from 'zod';
import type { PriceItem } from '../../kit/domain/models';
import { priceRelevanceAnswerSchema } from '../../kit/domain/price-relevance-answer';
import {
  PRICE_GRADES,
  PRICE_RECHECK_GRADES,
  type PriceRelevanceItem,
  type PriceRelevanceName,
} from '../../kit/ports/price-relevance';
import type { ToolContext } from '@business-ai/core';
import { externalQueryProblem, mapPool } from '@business-ai/core';
import type { OrderCalcDeps } from './deps';
import type { CriteriaFit } from '../../request-criteria';
import { failureFields, withTimeout } from './web-enrichment';

/**
 * Проверка строк прайсов моделью (этапы 121 и 135). Поиск по прайсам находит строки по словам и
 * смыслу, и среди них бывает другой товар («Сокочай ... и Мёд» на «мёд»), а также тот же товар
 * не того года, объёма или ёмкости (ежедневник без даты на «датированный 2027», аккумулятор
 * 2500 мА·ч на 10000). Каждому названию даётся ключ `p1`, `p2`...; модель отвечает по ключу:
 * `exact` (тот же товар), `analog` (близкий, но не он) или `wrong`. `wrong` цены не даёт, `analog`
 * идёт в шорт-лист с пометкой «похожий товар». Модель видит только позицию
 * (название и требования к ней) и названия товаров (без поставщиков, цен, артикулов), ходит
 * через шлюз псевдонимизации.
 *
 * Устойчивость к модели (patch-142, решение владельца 08.12: отсев должен проходить всегда):
 * пачки не больше `PRICE_RELEVANCE_MAX_NAMES` (40) названий, потолок вывода по размеру пачки,
 * негодный ответ повторяется для той же пачки, повторный сбой делит пачку пополам (до
 * `PRICE_RELEVANCE_SPLIT_DEPTH` раз), и половины идут заново. Только если и они не ответили,
 * строки пачки возвращаются с признаком `unverified` (аварийная страховка): они не считаются
 * «тем же товаром», как прежде, а поставщик идёт без строк с пометкой (см. `search-sources`).
 *
 * Повторная проверка отсеянных (patch-144, `PRICE_RELEVANCE_RECHECK_DROPPED`, по умолчанию
 * выключена): на бою 09.12 одна и та же кружка с крышкой или термокружка то оставалась, то
 * отсеивалась. Строки `wrong` идут модели ещё раз коротким вопросом «тот же товар или вариация /
 * явно другой товар»; строка возвращается как `analog`, если повтор её отсев не подтвердил.
 */

/**
 * Сколько названий уходит модели за один вызов (`PRICE_RELEVANCE_MAX_NAMES`) - и потолок для
 * настройки: больше не бывает, даже если окружение задаёт больше. 136 названий одной пачкой на
 * бою 08.12 дважды кончились выводом в 16000 токенов (70 с) и откатом всей проверки; 40 названий
 * - ответ около 1300 токенов, сбой задевает треть строк, а не все, и делится дальше. Позиция с
 * большим числом названий делится на части, части позиций упаковываются в вызовы.
 */
export const PRICE_RELEVANCE_MAX_NAMES = 40;
/** Сколько раз пачку, не ответившую и после повтора, можно делить пополам (40 -> 20 -> 10). */
export const PRICE_RELEVANCE_SPLIT_DEPTH = 2;
/**
 * Предел ожидания одного вызова проверки, мс. Пачка до 150 названий отвечает дольше, чем
 * план запросов или извлечение цены, поэтому предел задан отдельной константой; сейчас он равен
 * общему (120 с, решение владельца 09.11), но не должен становиться меньше общего.
 */
export const PRICE_RELEVANCE_TIMEOUT_MS = 120_000;
/**
 * Сколько разных названий от одного поставщика проверяется по позиции: проверяются ВСЕ найденные
 * поставщики, а не те, что забрали верх выдачи (прежние 40 первых по рангу давали 1-2 поставщиков).
 */
export const PRICE_RELEVANCE_NAMES_PER_SUPPLIER = 3;
/** Сколько частей позиций упаковывается в один вызов. */
export const PRICE_RELEVANCE_MAX_ITEMS = 12;
/**
 * Сколько пачек (без учёта повторов и деления) допускается на сборку: 10 x 40 = 400 названий;
 * позиции сверх этого остаются без проверки (`unverified`).
 */
export const PRICE_RELEVANCE_MAX_CALLS = 10;
/** Сколько пачек идёт одновременно. */
const PRICE_RELEVANCE_CONCURRENCY = 4;
/**
 * Причина у строки, которую вернула повторная проверка: у повтора своих причин нет (ответ
 * короче), а ранжированию нужно знать, откуда оценка.
 */
export const PRICE_RECHECK_REASON = 'вариация того же товара (повторная проверка)';
/** Самая длинная причина, которую мы храним (знаки): она нужна ранжированию, а не показу. */
export const PRICE_RELEVANCE_REASON_MAX_CHARS = 120;
const KEY_PREFIX = 'p';

/** Строки, найденные для одной позиции заявки. */
export interface PriceRowsOfItem {
  /** Позиция заявки (текст, как в заявке). */
  position: string;
  /** Характеристики позиции из задачи: по ним модель отличает нужный товар от близкого. */
  requirements?: string | undefined;
  /** Строки прайсов в порядке убывания близости. */
  rows: readonly PriceItem[];
}

/** Оценка строки, которая остаётся в выдаче (`wrong` строк не возвращается). */
export interface GradedPriceRow {
  row: PriceItem;
  /** `exact` - тот же товар; `analog` - похожий. */
  grade: 'exact' | 'analog';
  /** Причина от модели (коротко); у строк без оценки модели её нет. */
  reason?: string | undefined;
  /**
   * Модель действительно оценила название этой строки. Нет признака - строка не проверялась
   * (проверяющего нет, позиция пропущена) и `exact` означает лишь «проверять нечем».
   */
  checked?: true | undefined;
  /**
   * Сверка с критериями сотрудника (цвет, объём): `confirmed` - названы и совпали, `unknown` -
   * не названы в строке, `conflict` - названо другое. Порядок показа: точность по критериям
   * раньше цены (жалобы 1, 2, 18.12).
   */
  fit?: CriteriaFit | undefined;
  /**
   * Проверка была нужна, но не удалась: пачка не ответила и после повтора и деления (или не
   * вошла в предел пачек). Такая строка - не «тот же товар» и не цена: показывать её нельзя,
   * поставщик идёт без строк с пометкой «товары не проверены» (patch-142, п.3). Оценка у неё
   * `analog`, чтобы даже забытая проверка признака не сделала её точной ценой.
   */
  unverified?: true | undefined;
}

/** Ответ модели (общая схема со слоем вызовов: оценка читается строкой). */
const answerSchema = priceRelevanceAnswerSchema;

const gradeSchema = z.enum(PRICE_GRADES);
/** Разделители слов при сверке повтора названия: всё, кроме букв и цифр (кавычки, знаки). */
const ECHO_SEPARATORS = /[^\p{L}\p{N}]+/gu;
/** Повтор короче стольких слов (если в названии их не меньше) не подтверждает ключ. */
const ECHO_MIN_WORDS = 2;
const recheckGradeSchema = z.enum(PRICE_RECHECK_GRADES);
const WHITESPACE_RUN = /\s+/g;

/**
 * Ключ названия для сопоставления вердикта со строками: без регистра и лишних пробелов. Общий
 * с подбором контрактных предложений по виду (patch-145).
 */
export function nameKey(name: string): string {
  return name.replace(WHITESPACE_RUN, ' ').trim().toLowerCase();
}

/**
 * Группы материалов по основам слов: строка с материалом другой группы не «тот же товар», даже
 * если модель оценила её `exact` (вариация материала - `analog`, пометка «похожий товар»).
 * Эмаль - отдельная группа: покрытие металла не заменяет керамику.
 */
const MATERIAL_STEMS: ReadonlyArray<readonly string[]> = [
  ['керами', 'фарфор', 'фаянс'],
  ['стекл'],
  ['метал', 'сталь', 'стальн', 'нержав', 'алюмин', 'латун', 'медн', 'титан'],
  ['эмал'],
  ['пластик', 'пластмасс', 'полипропилен', 'акрил', 'тритан'],
  ['дерев', 'бамбук', 'фанер'],
  ['ткан', 'хлопк', 'хлопков', 'льнян', 'оксфорд', 'полиэстер', 'войлок', 'фетр', 'нетканы'],
  ['бумаж', 'картон'],
  ['силикон'],
  ['кожа', 'кожан', 'экокож'],
];
/** Причина понижения оценки при несовпадении материала. */
export const MATERIAL_CONFLICT_REASON = 'другой материал';
/** Причина понижения оценки при другой модели или артикуле. */
export const MODEL_CONFLICT_REASON = 'другая модель или артикул';
/** Модель/артикул: не меньше стольких латинских букв и цифр в одном слове («KT-275»). */
const MODEL_MIN_LETTERS = 2;
const MODEL_MIN_DIGITS = 1;
/** Слово-бренд или серия: латинское слово не короче стольких букв («Multitask»). */
const BRAND_MIN_LETTERS = 3;

const foldWords = (text: string): string[] =>
  text.toLowerCase().replace(/ё/g, 'е').split(/[^\p{L}\p{N}-]+/u).filter((word) => word !== '');

function materialGroups(text: string): Set<number> {
  const found = new Set<number>();
  for (const word of foldWords(text)) {
    MATERIAL_STEMS.forEach((stems, group) => {
      if (stems.some((stem) => word.startsWith(stem))) found.add(group);
    });
  }
  return found;
}

/** Окончания прилагательного и существительного: слово материала целиком, не начало слова. */
const ADJ_END = '(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ого|его|ых|их|ым|им|ую|юю|ом|ем|ыми|ими)';
const NOUN_END = '(?:а|у|ы|е|ой|ом|ов|ам|ами|ах|и|ей|ью|ь|ю|я)?';
/**
 * Слова материалов целиком для карточки поставщика (по группам `MATERIAL_STEMS`): «Металлург»,
 * «деревообработка», «стекловата», «Титан» (бренд) материалом не считаются.
 */
const MATERIAL_WORD_PARTS: ReadonlyArray<readonly string[]> = [
  [`керамик${NOUN_END}`, `керамическ${ADJ_END}`, `фарфор${NOUN_END}`, `фарфоров${ADJ_END}`,
    `фаянс${NOUN_END}`, `фаянсов${ADJ_END}`],
  [`стекл(?:о|а|у|е|ом|ам|ами|ах)?`, `стеклянн${ADJ_END}`],
  [`металл${NOUN_END}`, `металлическ${ADJ_END}`, `нержавеющ${ADJ_END}`, `нержавейк${NOUN_END}`,
    `стал(?:ь|и|ью)`, `стальн${ADJ_END}`, `алюмини(?:й|я|ю|ем|и)`, `алюминиев${ADJ_END}`,
    `латун${NOUN_END}`, `мед(?:ь|и|ью)`, `медн${ADJ_END}`, `титанов${ADJ_END}`],
  [`эмал${NOUN_END}`, `эмалированн${ADJ_END}`, `эмалев${ADJ_END}`],
  [`пластик${NOUN_END}`, `пластиков${ADJ_END}`, `пластмасс${NOUN_END}`, `пластмассов${ADJ_END}`,
    `полипропилен${NOUN_END}`, `акрил${NOUN_END}`, `акрилов${ADJ_END}`],
  [`дерев(?:о|а|у|е|ом|ья|ьев|ьям|ьями|ьях)`, `деревянн${ADJ_END}`, `бамбук${NOUN_END}`,
    `бамбуков${ADJ_END}`, `фанер${NOUN_END}`],
  [`ткан(?:ь|и|ью)`, `тканев${ADJ_END}`, `хлопк${NOUN_END}`, `хлопков${ADJ_END}`, `льнян${ADJ_END}`,
    `войлок`, `фетр${NOUN_END}`, `полиэстер${NOUN_END}`, `оксфорд${NOUN_END}`],
  [`бумаж${ADJ_END}`, `бумаг${NOUN_END}`, `картон${NOUN_END}`, `картонн${ADJ_END}`],
  [`силикон${NOUN_END}`, `силиконов${ADJ_END}`],
  [`кож(?:а|и|у|ей)`, `кожан${ADJ_END}`, `экокож${NOUN_END}`],
];
const MATERIAL_WORDS = MATERIAL_WORD_PARTS.map(
  (parts) => new RegExp(`^(?:${parts.join('|')})$`, 'u'),
);
/** Самая короткая часть составного слова («стальэмаль»). */
const MIN_COMPOUND_PART = 3;

function strictGroupOf(word: string): number | null {
  const group = MATERIAL_WORDS.findIndex((pattern) => pattern.test(word));
  return group < 0 ? null : group;
}

/** Слово целиком из слов материалов («стальэмаль» = сталь + эмаль): группы всех частей. */
function compoundGroups(word: string): number[] | null {
  const direct = strictGroupOf(word);
  if (direct !== null) return [direct];
  for (let cut = MIN_COMPOUND_PART; cut <= word.length - MIN_COMPOUND_PART; cut += 1) {
    const head = strictGroupOf(word.slice(0, cut));
    if (head === null) continue;
    const tail = compoundGroups(word.slice(cut));
    if (tail !== null) return [head, ...tail];
  }
  return null;
}

/** Материалы, названные в тексте словами целиком (для карточки поставщика и строки прайса). */
function strictMaterialGroups(text: string): Set<number> {
  const found = new Set<number>();
  // Дефис делит слова: «Эмаль-Трейд» - два слова.
  for (const word of foldWords(text).flatMap((item) => item.split('-'))) {
    for (const group of compoundGroups(word) ?? []) found.add(group);
  }
  return found;
}

/** Эмаль - покрытие металла: при проверке «единственного материала» они одно семейство. */
const groupWith = (stem: string): number =>
  MATERIAL_STEMS.findIndex((stems) => stems.some((item) => item.startsWith(stem)));
const ENAMEL_GROUP = groupWith('эмал');
const METAL_GROUP = groupWith('метал');
const familyOf = (group: number): number => (group === ENAMEL_GROUP ? METAL_GROUP : group);
const familiesOf = (groups: ReadonlySet<number>): Set<number> => new Set([...groups].map(familyOf));

/** Слова-модели («kt-275» -> «kt275»): латинские буквы вместе с цифрами. */
function modelTokens(text: string): Set<string> {
  const found = new Set<string>();
  for (const word of foldWords(text)) {
    const letters = (word.match(/[a-z]/g) ?? []).length;
    const digits = (word.match(/\d/g) ?? []).length;
    if (letters >= MODEL_MIN_LETTERS && digits >= MODEL_MIN_DIGITS && !/[а-я]/.test(word)) {
      found.add(word.replace(/[^a-z0-9]/g, ''));
    }
  }
  return found;
}

/** Латинские слова-названия серии или бренда без цифр («multitask»). */
function brandWords(text: string): string[] {
  return foldWords(text).filter(
    (word) => /^[a-z]+$/.test(word) && word.length >= BRAND_MIN_LETTERS,
  );
}

/**
 * Код страхует оценку модели `exact`: материал, названный в позиции, и другой материал в
 * названии строки, либо другая модель или артикул при названной в позиции модели или серии -
 * это не тот же товар. Строка без материала и без модели не понижается. Нет конфликта - null.
 */
export function exactConflictReason(
  position: string,
  requirements: string | undefined,
  rowName: string,
): string | null {
  const wanted = `${position} ${requirements ?? ''}`;
  const wantedMaterials = materialGroups(wanted);
  const rowMaterials = materialGroups(rowName);
  if (
    wantedMaterials.size > 0 &&
    rowMaterials.size > 0 &&
    ![...rowMaterials].some((group) => wantedMaterials.has(group))
  ) {
    return MATERIAL_CONFLICT_REASON;
  }
  if (modelTokens(rowName).size === 0) return null;
  const wantedModels = modelTokens(position);
  const rowCompact = rowName.toLowerCase().replace(/[^a-z0-9а-я]/g, '');
  // Названная в позиции модель: строка должна нести её же, иначе модель чужая.
  if (wantedModels.size > 0) {
    return [...wantedModels].some((model) => rowCompact.includes(model))
      ? null
      : MODEL_CONFLICT_REASON;
  }
  // Названа лишь серия или бренд: строка с чужой моделью и без этого слова - другой товар.
  const brands = brandWords(position);
  if (brands.length === 0) return null;
  return brands.some((brand) => rowCompact.includes(brand)) ? null : MODEL_CONFLICT_REASON;
}

/** Что код знает о поставщике для сверки материала: название, категории, заметки. */
export interface SupplierMaterialSource {
  name: string;
  supplies: { categories: readonly string[]; brands: readonly string[] };
  notes: ReadonlyArray<{ text: string }>;
  strengths?: string | undefined;
}

/**
 * Материал запроса и поставщик (срочная 66): в строках прайса материала нет («Кружка без
 * крышки 0.25»), он назван в названии или описании поставщика («...эмаль»). Запрос называет
 * материал, поставщик называет несовместимый - его строки не показываются. Материал
 * поставщика неизвестен, строка оценена моделью `analog` и сама материала не называет - она
 * не прячется (материал неизвестен, не «другой»), а идёт ниже с пометкой `unknown`:
 * «материал не указан, уточните». Скрывается только явно другой материал.
 */
export type MaterialVerdict = 'drop' | 'unknown' | 'keep';

/** Пометка строки, у которой материал при заданном в запросе неизвестен. */
export const MATERIAL_UNKNOWN_NOTE = 'материал не указан, уточните';

export function supplierMaterialVerdict(
  wantedText: string,
  card: SupplierMaterialSource,
  rowName: string,
  grade: 'exact' | 'analog',
): MaterialVerdict {
  // Сравнение по семействам с обеих сторон: эмаль и металл - одно семейство (покрытие металла).
  const wanted = familiesOf(strictMaterialGroups(wantedText));
  if (wanted.size === 0) return 'keep';
  // Строка сама называет материал: решает она, а не карточка поставщика («Кружка керамическая»
  // у «Стеклозавода» остаётся; «Кружка стеклянная» при запросе керамики - не показывается).
  const row = familiesOf(strictMaterialGroups(rowName));
  if (row.size > 0) return [...row].some((group) => wanted.has(group)) ? 'keep' : 'drop';
  // Бренды в сверку не входят: слово бренда («Титан») не материал.
  const ownText = [
    card.name,
    ...card.supplies.categories,
    ...card.notes.map((note) => note.text),
    card.strengths ?? '',
  ].join(' ');
  const own = familiesOf(strictMaterialGroups(ownText));
  if (own.size === 0) return grade === 'analog' ? 'unknown' : 'keep';
  if ([...own].some((family) => wanted.has(family))) return 'keep';
  // Материал поставщика единственный и однозначный (одно семейство) - только тогда он другой.
  if (own.size === 1) return 'drop';
  return grade === 'analog' ? 'unknown' : 'keep';
}

/** Явно другой материал: строки поставщика не показываются совсем. */
export function supplierMaterialDrops(
  wantedText: string,
  card: SupplierMaterialSource,
  rowName: string,
  grade: 'exact' | 'analog',
): boolean {
  return supplierMaterialVerdict(wantedText, card, rowName, grade) === 'drop';
}

/** Название, отправляемое на проверку, и его ключ для модели. */
export interface NameEntry extends PriceRelevanceName {
  nameKey: string;
}

/** Часть позиции, ушедшая в один вызов. */
export interface Piece {
  /** Индекс группы во входе `filterRelevantPrices`. */
  groupIndex: number;
  position: string;
  requirements?: string | undefined;
  entries: NameEntry[];
}

/** Решение модели по названию. */
interface Verdict {
  grade: 'exact' | 'analog' | 'wrong';
  reason: string | undefined;
}

/**
 * Названия на проверку по позиции: не больше `perSupplier` разных названий от поставщика, в
 * порядке выдачи. Названия, уже взятые у другого поставщика, места не занимают.
 */
function namesToCheck(rows: readonly PriceItem[], perSupplier: number): NameEntry[] {
  const entries: NameEntry[] = [];
  const known = new Set<string>();
  const taken = new Map<string, number>();
  for (const row of rows) {
    const key = nameKey(row.productName);
    if (known.has(key)) continue;
    const count = taken.get(row.supplierId) ?? 0;
    if (count >= perSupplier) continue;
    taken.set(row.supplierId, count + 1);
    known.add(key);
    entries.push({
      key: `${KEY_PREFIX}${entries.length + 1}`,
      name: row.productName,
      nameKey: key,
    });
  }
  return entries;
}

/**
 * Упаковать части позиций в вызовы: не больше `maxNames` названий и `MAX_ITEMS` частей. Общая с
 * подбором контрактных предложений по виду (patch-145).
 */
export function packCalls(plans: readonly Piece[], maxNames: number): Piece[][] {
  const calls: Piece[][] = [];
  let current: Piece[] = [];
  let used = 0;
  const flush = (): void => {
    if (current.length > 0) calls.push(current);
    current = [];
    used = 0;
  };
  for (const plan of plans) {
    for (let from = 0; from < plan.entries.length; from += maxNames) {
      const entries = plan.entries.slice(from, from + maxNames);
      if (used + entries.length > maxNames || current.length >= PRICE_RELEVANCE_MAX_ITEMS) flush();
      current.push({ ...plan, entries });
      used += entries.length;
    }
  }
  flush();
  return calls;
}

/** Ответы модели: позиция -> название -> решение и названия, по которым ответ пришёл. */
interface Answers {
  verdicts: Map<number, Map<string, Verdict>>;
  /** Названия (ключ названия), по которым пачка ответила, по позициям. */
  answered: Map<number, Set<string>>;
  /**
   * Названия, у которых повтор начала названия (`n`) не совпал с названием ключа (patch-144):
   * оценка, вероятно, относится к соседнему ключу, поэтому не принята.
   */
  mismatched: Map<number, Set<string>>;
}

/** Слова для сверки повтора: без регистра, «ё» как «е», кавычки и знаки - разделители. */
function echoWords(text: string): string[] {
  return text
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(ECHO_SEPARATORS, ' ')
    .split(' ')
    .filter((word) => word !== '');
}

/**
 * Совпадает ли повтор начала названия из ответа модели с названием ключа (patch-144: на бою
 * 09.12 оценки уходили соседнему ключу - чужой вид получал «кружку»). Повтор - начало названия
 * по словам; модель может взять чуть больше или меньше трёх слов из-за дефисов и кавычек, поэтому
 * сверяется префикс, не короче двух слов (или всего названия, если оно короче).
 */
export function echoMatches(echo: string, name: string): boolean {
  const said = echoWords(echo);
  const own = echoWords(name);
  if (said.length === 0 || said.length > own.length) return false;
  if (said.length < Math.min(ECHO_MIN_WORDS, own.length)) return false;
  return said.every((word, index) => own[index] === word);
}

/** Счётчики пачек для журнала: только числа. */
interface BatchStats {
  /** Вызовов модели (пачки, повторы при сбое транспорта и половины). */
  calls: number;
  /** Пачек, ответивших с первого раза или после повтора слоя. */
  answered: number;
  /** Сколько раз пачку делили пополам. */
  splits: number;
  /** Пачек, не ответивших и после деления (их строки - `unverified`). */
  failed: number;
}

/** Число названий в пачке. */
export function namesIn(call: readonly Piece[]): number {
  return call.reduce((sum, piece) => sum + piece.entries.length, 0);
}

/** Разделить пачку пополам по названиям; часть позиции может попасть в обе половины. */
export function splitCall(call: readonly Piece[]): [Piece[], Piece[]] {
  const half = Math.ceil(namesIn(call) / 2);
  const first: Piece[] = [];
  const second: Piece[] = [];
  let taken = 0;
  for (const piece of call) {
    const room = Math.max(0, half - taken);
    const head = piece.entries.slice(0, room);
    const tail = piece.entries.slice(room);
    if (head.length > 0) first.push({ ...piece, entries: head });
    if (tail.length > 0) second.push({ ...piece, entries: tail });
    taken += head.length;
  }
  return [first, second];
}

/** Записать ответ пачки: по каждой её части - названия, решения и ключи с чужим повтором. */
function record(
  answers: Answers,
  call: readonly Piece[],
  byPiece: PieceVerdicts,
  mismatched: ReadonlyMap<number, ReadonlySet<string>> = new Map(),
): void {
  for (const [pieceIndex, piece] of call.entries()) {
    const wrongEcho = mismatched.get(pieceIndex);
    if (wrongEcho !== undefined && wrongEcho.size > 0) {
      const own = answers.mismatched.get(piece.groupIndex) ?? new Set<string>();
      for (const entry of piece.entries) if (wrongEcho.has(entry.key)) own.add(entry.nameKey);
      answers.mismatched.set(piece.groupIndex, own);
    }
    const byKey = byPiece.get(pieceIndex);
    if (byKey === undefined) continue;
    const names = answers.answered.get(piece.groupIndex) ?? new Set<string>();
    const own = answers.verdicts.get(piece.groupIndex) ?? new Map<string, Verdict>();
    for (const entry of piece.entries) {
      names.add(entry.nameKey);
      const verdict = byKey.get(entry.key);
      if (verdict !== undefined) own.set(entry.nameKey, verdict);
    }
    answers.answered.set(piece.groupIndex, names);
    answers.verdicts.set(piece.groupIndex, own);
  }
}

/**
 * Проверить одну пачку: вызов (негодный ответ той же пачки слой вызовов уже повторил один раз,
 * сбой сети и 5xx повторяет шлюз платформы); не ответила и так - деление пополам, половины идут
 * заново (параллельно) с теми же правилами, пока не исчерпана глубина деления.
 */
async function gradeCall(
  deps: OrderCalcDeps,
  context: ToolContext,
  call: readonly Piece[],
  depth: number,
  answers: Answers,
  stats: BatchStats,
): Promise<void> {
  stats.calls += 1;
  const outcome = await askModel(deps, context, call, depth);
  if (outcome.kind === 'ok') {
    stats.answered += 1;
    record(answers, call, outcome.byPiece, outcome.mismatched);
    return;
  }
  if (depth >= PRICE_RELEVANCE_SPLIT_DEPTH || namesIn(call) < 2 || context.signal?.aborted) {
    stats.failed += 1;
    return;
  }
  stats.splits += 1;
  await Promise.all(
    splitCall(call).map((half) => gradeCall(deps, context, half, depth + 1, answers, stats)),
  );
}

/**
 * Оценить строки позиций. Возвращает по списку на каждую входную позицию в том же порядке:
 * строки `wrong` убраны, у остальных - оценка. Нет проверяющего или нечего проверять - позиция
 * возвращается без изменений, все строки `exact` без `checked` (проверять нечем, как и до этапа
 * 135). Названия, отправленные модели, решает её ответ; название, по которому модель ключ
 * пропустила, идёт как непроверенный `analog`. Строки, проверка которых была нужна, но не
 * удалась (пачка не ответила и после повтора и деления, позиция сверх предела пачек), идут с
 * признаком `unverified` - не как «тот же товар» (patch-142). Хвост выдачи сверх лимита
 * названий на поставщика у ответившей позиции отбрасывается, как прежде.
 */
export async function filterRelevantPrices(
  deps: OrderCalcDeps,
  context: ToolContext,
  groups: readonly PriceRowsOfItem[],
): Promise<GradedPriceRow[][]> {
  const unchanged = (group: PriceRowsOfItem): GradedPriceRow[] =>
    group.rows.map((row) => ({ row, grade: 'exact' as const }));
  const checker = deps.priceRelevance;
  if (checker === undefined) return groups.map(unchanged);
  // Окружение может уменьшить пачку, но не увеличить: 136 названий одной пачкой - сбой 08.12.
  const configured = deps.priceRelevanceMaxNames ?? PRICE_RELEVANCE_MAX_NAMES;
  const maxNames = Math.max(1, Math.min(PRICE_RELEVANCE_MAX_NAMES, configured));
  const plans: Piece[] = [];
  for (const [groupIndex, group] of groups.entries()) {
    if (group.rows.length === 0 || externalQueryProblem(group.position) !== null) continue;
    const entries = namesToCheck(group.rows, PRICE_RELEVANCE_NAMES_PER_SUPPLIER);
    if (entries.length > 0) {
      plans.push({
        groupIndex,
        position: group.position,
        ...(group.requirements === undefined ? {} : { requirements: group.requirements }),
        entries,
      });
    }
  }
  const planned = new Set(plans.map((plan) => plan.groupIndex));
  const calls = packCalls(plans, maxNames);
  const allowed = calls.slice(0, PRICE_RELEVANCE_MAX_CALLS);
  if (allowed.length === 0) return groups.map(unchanged);
  const answers: Answers = { verdicts: new Map(), answered: new Map(), mismatched: new Map() };
  const stats: BatchStats = { calls: 0, answered: 0, splits: 0, failed: 0 };
  await mapPool(allowed, PRICE_RELEVANCE_CONCURRENCY, (call) =>
    gradeCall(deps, context, call, 0, answers, stats),
  );
  // Оценки с чужим повтором названия - один раз малой пачкой; снова чужой - ключ пропущен.
  const echo = await retryEchoMismatches(deps, context, plans, answers, maxNames);
  // Повтор по отсеянным - только за переменной: без неё ни вызовов, ни новых полей журнала.
  const recheck =
    deps.priceRelevanceRecheckDropped === true && checker.recheck !== undefined
      ? await recheckDropped(deps, context, plans, answers, maxNames)
      : undefined;
  let unverifiedRows = 0;
  // Позиции, чьи названия не вошли в пачки из-за предела вызовов: причина «не проверены» - предел.
  const overLimit = new Set(
    calls.slice(allowed.length).flatMap((call) => call.map((piece) => piece.groupIndex)),
  );
  // Причина непроверенности по поставщику (код и id поставщика, без текстов): после живого
  // хода видно, почему поставщик ушёл в «товары не проверены».
  const unverifiedWhy = new Map<string, { reason: string; rows: number }>();
  const result = groups.map((group, index) => {
    if (!planned.has(index)) return unchanged(group);
    const own = answers.verdicts.get(index) ?? new Map<string, Verdict>();
    const sent = answers.answered.get(index) ?? new Set<string>();
    const anyAnswer = sent.size > 0;
    const planNames = new Set(
      namesToCheck(group.rows, PRICE_RELEVANCE_NAMES_PER_SUPPLIER).map((entry) => entry.nameKey),
    );
    const graded: GradedPriceRow[] = [];
    for (const row of group.rows) {
      const key = nameKey(row.productName);
      if (sent.has(key)) {
        const verdict = own.get(key);
        // Ключ пропущен в ответившей пачке - непроверенное, точной ценой не считается.
        if (verdict === undefined) graded.push({ row, grade: 'analog' });
        else if (verdict.grade !== 'wrong') {
          // Страховка кодом. Материал названия несовместим с названным в позиции (эмаль для
          // «керамических кружек») - строка не показывается ни как «тот же», ни как «похожий»;
          // другая модель или артикул - не `exact`, а `analog`.
          const conflict = exactConflictReason(group.position, group.requirements, row.productName);
          if (conflict === MATERIAL_CONFLICT_REASON) continue;
          const demoted = conflict !== null && verdict.grade === 'exact';
          graded.push({
            row,
            grade: demoted ? 'analog' : verdict.grade,
            reason: demoted ? conflict : verdict.reason,
            checked: true,
          });
        }
        continue;
      }
      // Хвост сверх лимита названий у позиции, на которую модель ответила, - как прежде.
      if (anyAnswer && !planNames.has(key)) continue;
      // Проверка была нужна и не удалась: не «тот же товар» (аварийная страховка, п.3).
      unverifiedRows += 1;
      const why = unverifiedWhy.get(row.supplierId) ?? {
        // Часть названий группы модель оценила, а этого ключа нет - `missing_key`; ответа нет
        // вовсе - `model_failed`; пачка не вошла в лимит вызовов - `call_limit`.
        reason: overLimit.has(index) ? 'call_limit' : anyAnswer ? 'missing_key' : 'model_failed',
        rows: 0,
      };
      why.rows += 1;
      unverifiedWhy.set(row.supplierId, why);
      graded.push({ row, grade: 'analog', unverified: true });
    }
    return graded;
  });
  for (const [supplierId, why] of unverifiedWhy) {
    deps.log?.('price_relevance_unverified', { supplierId, reason: why.reason, rows: why.rows });
  }
  deps.log?.('price_relevance_batches', {
    batches: allowed.length,
    skipped: calls.length - allowed.length,
    calls: stats.calls,
    answered: stats.answered,
    splits: stats.splits,
    failed: stats.failed,
    unverifiedRows,
    echoMismatch: echo.mismatched,
    echoRetryCalls: echo.calls,
    echoMismatchLeft: echo.left,
    ...(deps.priceRelevanceRoute === undefined ? {} : { route: deps.priceRelevanceRoute }),
    ...(recheck === undefined ? {} : recheckFields(recheck)),
  });
  return result;
}

/** Счётчики сверки повтора названия: только числа. */
interface EchoStats {
  /** Ключей с чужим повтором после первого прохода. */
  mismatched: number;
  /** Вызовов повторной пачки по ним. */
  calls: number;
  /** Ключей, у которых и после повтора чужой повтор (идут пропущенными, `analog`). */
  left: number;
}

/**
 * Переспросить ключи с чужим повтором названия (patch-144): те же части позиций, только эти
 * названия, по тем же пределам пачки, тем же слоем со схемой (потолок - по размеру малой пачки).
 * Ответ с верным повтором записывается; снова чужой повтор или сбой - ключ остаётся без оценки
 * (непроверенный `analog`, как пропущенный ключ). Повтор один.
 */
async function retryEchoMismatches(
  deps: OrderCalcDeps,
  context: ToolContext,
  plans: readonly Piece[],
  answers: Answers,
  maxNames: number,
): Promise<EchoStats> {
  const pieces: Piece[] = [];
  for (const plan of plans) {
    const wrongEcho = answers.mismatched.get(plan.groupIndex);
    const own = answers.verdicts.get(plan.groupIndex);
    const entries = plan.entries.filter(
      (entry) => wrongEcho?.has(entry.nameKey) === true && own?.has(entry.nameKey) !== true,
    );
    if (entries.length > 0) pieces.push({ ...plan, entries });
  }
  const stats: EchoStats = { mismatched: namesIn(pieces), calls: 0, left: 0 };
  if (pieces.length === 0) return stats;
  answers.mismatched.clear();
  const calls = packCalls(pieces, maxNames);
  await mapPool(calls, PRICE_RELEVANCE_CONCURRENCY, async (call) => {
    stats.calls += 1;
    const outcome = await askModel(deps, context, call, 0);
    if (outcome.kind === 'ok') record(answers, call, outcome.byPiece, outcome.mismatched);
  });
  for (const piece of pieces) {
    const own = answers.verdicts.get(piece.groupIndex);
    stats.left += piece.entries.filter((entry) => own?.has(entry.nameKey) !== true).length;
  }
  return stats;
}

/** Счётчики повторной проверки отсеянных для журнала хода: только числа. */
interface RecheckStats {
  /** Отсеянных названий, ушедших на повтор. */
  sent: number;
  /** Вызовов модели повтора (пачки по тем же пределам, что у первой проверки). */
  calls: number;
  /** Названий, которые повтор вернул (`analog`). */
  restored: number;
  /** Названий, отсев которых повтор подтвердил. */
  confirmed: number;
  /** Пачек повтора со сбоем: их строки остаются отсеянными (первая оценка). */
  failed: number;
}

/** Поля журнала `price_relevance_batches` о повторе (есть только при включённом повторе). */
function recheckFields(stats: RecheckStats): Record<string, number> {
  return {
    recheckSent: stats.sent,
    recheckCalls: stats.calls,
    recheckRestored: stats.restored,
    recheckConfirmed: stats.confirmed,
    recheckFailed: stats.failed,
  };
}

/**
 * Повторить проверку по строкам `wrong`: те же части позиций, только отсеянные названия с их
 * прежними ключами, упакованные по тем же пределам (одна пачка на 136 названий зацикливала
 * модель, 08.12). Ответ `same` возвращает строку (`analog` с причиной повтора); `other`,
 * пропущенный ключ и сбой пачки оставляют первую оценку - отсев.
 */
async function recheckDropped(
  deps: OrderCalcDeps,
  context: ToolContext,
  plans: readonly Piece[],
  answers: Answers,
  maxNames: number,
): Promise<RecheckStats> {
  const stats: RecheckStats = { sent: 0, calls: 0, restored: 0, confirmed: 0, failed: 0 };
  const dropped: Piece[] = [];
  for (const plan of plans) {
    const own = answers.verdicts.get(plan.groupIndex);
    const entries = plan.entries.filter((entry) => own?.get(entry.nameKey)?.grade === 'wrong');
    if (entries.length > 0) dropped.push({ ...plan, entries });
  }
  const calls = packCalls(dropped, maxNames);
  await mapPool(calls, PRICE_RELEVANCE_CONCURRENCY, async (call) => {
    stats.calls += 1;
    stats.sent += namesIn(call);
    const same = await askRecheck(deps, context, call);
    if (same === undefined) {
      stats.failed += 1;
      return;
    }
    for (const [pieceIndex, piece] of call.entries()) {
      const own = answers.verdicts.get(piece.groupIndex);
      const keys = same.get(pieceIndex);
      for (const entry of piece.entries) {
        if (own !== undefined && keys?.has(entry.key) === true) {
          own.set(entry.nameKey, { grade: 'analog', reason: PRICE_RECHECK_REASON });
          stats.restored += 1;
        } else {
          stats.confirmed += 1;
        }
      }
    }
  });
  return stats;
}

/**
 * Один вызов повтора: ключи с ответом `same` по частям пачки. Сбой (негодный ответ после
 * повтора слоя, ответ без позиций, сбой шлюза, таймаут, отмена) - `undefined` и событие
 * `price_relevance_recheck_failed` (только коды и числа): строки остаются отсеянными.
 */
async function askRecheck(
  deps: OrderCalcDeps,
  context: ToolContext,
  call: readonly Piece[],
): Promise<Map<number, Set<string>> | undefined> {
  const checker = deps.priceRelevance;
  const sent = namesIn(call);
  if (checker?.recheck === undefined) return undefined;
  const recheck = checker.recheck.bind(checker);
  const input: PriceRelevanceItem[] = call.map((piece, item) => ({
    item,
    position: piece.position,
    ...(piece.requirements === undefined ? {} : { requirements: piece.requirements }),
    names: piece.entries.map(({ key, name }) => ({ key, name })),
  }));
  try {
    const raw = await withTimeout(
      (signal) => recheck({ items: input }, { signal }),
      context.signal,
      PRICE_RELEVANCE_TIMEOUT_MS,
    );
    const parsed = answerSchema.safeParse(raw);
    if (!parsed.success) {
      deps.log?.('price_relevance_recheck_failed', { code: 'bad_answer', sent });
      return undefined;
    }
    const same = new Map<number, Set<string>>();
    for (const entry of parsed.data.results) {
      const piece = call[entry.item];
      if (piece === undefined || same.has(entry.item)) continue;
      const known = new Set(piece.entries.map((name) => name.key));
      const keys = new Set<string>();
      for (const item of entry.grades) {
        const key = item.key.trim().toLowerCase();
        const grade = recheckGradeSchema.safeParse(item.grade.trim().toLowerCase());
        if (known.has(key) && grade.success && grade.data === 'same') keys.add(key);
      }
      same.set(entry.item, keys);
    }
    if (same.size === 0) {
      deps.log?.('price_relevance_recheck_failed', { code: 'no_items', sent });
      return undefined;
    }
    return same;
  } catch (error) {
    const code = context.signal?.aborted === true ? { code: 'cancelled' } : failureFields(error);
    deps.log?.('price_relevance_recheck_failed', { ...code, sent });
    return undefined;
  }
}

/** Усечь причину модели: она идёт в ранжирование и журнал состояния, а не в показ. */
function shortReason(reason: string | undefined): string | undefined {
  const text = (reason ?? '').replace(WHITESPACE_RUN, ' ').trim();
  if (text === '') return undefined;
  return Array.from(text).slice(0, PRICE_RELEVANCE_REASON_MAX_CHARS).join('');
}

/** Решения по частям пачки: индекс части -> ключ -> решение. */
type PieceVerdicts = Map<number, Map<string, Verdict>>;

/**
 * Итог вызова: ответ либо сбой (негодный ответ после повтора слоя, ответ без позиций, сбой
 * шлюза, таймаут) - пачку делят пополам.
 */
type AskOutcome =
  | {
      kind: 'ok';
      byPiece: PieceVerdicts;
      /** Ключи с чужим повтором названия по частям пачки (оценка не принята). */
      mismatched: Map<number, Set<string>>;
    }
  | { kind: 'failed' };

/**
 * Один вызов модели и разбор ответа. Неизвестные ключи и оценки отбрасываются, пропущенные
 * ключи в карту не попадают. В журнал - только коды и числа.
 */
async function askModel(
  deps: OrderCalcDeps,
  context: ToolContext,
  call: readonly Piece[],
  depth: number,
): Promise<AskOutcome> {
  const checker = deps.priceRelevance;
  if (checker === undefined) return { kind: 'failed' };
  const input: PriceRelevanceItem[] = call.map((piece, item) => ({
    item,
    position: piece.position,
    // Требования идут тем же путём, что и название: через шлюз псевдонимизации.
    ...(piece.requirements === undefined ? {} : { requirements: piece.requirements }),
    names: piece.entries.map(({ key, name }) => ({ key, name })),
  }));
  const sent = namesIn(call);
  try {
    const raw = await withTimeout(
      (signal) => checker.check({ items: input }, { signal }),
      context.signal,
      PRICE_RELEVANCE_TIMEOUT_MS,
    );
    const parsed = answerSchema.safeParse(raw);
    if (!parsed.success) {
      deps.log?.('price_relevance_failed', { code: 'bad_answer', sent, depth });
      return { kind: 'failed' };
    }
    const result: PieceVerdicts = new Map();
    const mismatched = new Map<number, Set<string>>();
    const counts = { exact: 0, analog: 0, wrong: 0 };
    let echoMismatch = 0;
    for (const entry of parsed.data.results) {
      const piece = call[entry.item];
      if (piece === undefined || result.has(entry.item)) continue;
      const known = new Map(piece.entries.map((name) => [name.key, name.name]));
      const byKey = new Map<string, Verdict>();
      const wrongEcho = new Set<string>();
      for (const item of entry.grades) {
        const key = item.key.trim().toLowerCase();
        const name = known.get(key);
        const grade = gradeSchema.safeParse(item.grade.trim().toLowerCase());
        if (name === undefined || byKey.has(key) || !grade.success) continue;
        // Повтор начала названия есть и не совпал - оценка, вероятно, соседнего ключа: не берём.
        // Повтора нет вовсе - как прежде (старые ответы и двойники без поля `n`).
        if (item.n !== undefined && !echoMatches(item.n, name)) {
          wrongEcho.add(key);
          continue;
        }
        byKey.set(key, { grade: grade.data, reason: shortReason(item.reason) });
        counts[grade.data] += 1;
      }
      for (const key of byKey.keys()) wrongEcho.delete(key);
      echoMismatch += wrongEcho.size;
      result.set(entry.item, byKey);
      mismatched.set(entry.item, wrongEcho);
    }
    deps.log?.('price_relevance_check', {
      sent,
      depth,
      answeredNames: counts.exact + counts.analog + counts.wrong,
      exact: counts.exact,
      analog: counts.analog,
      // Прежнее поле журнала: сколько названий отсеяно.
      rejected: counts.wrong,
    });
    if (echoMismatch > 0) {
      deps.log?.('price_relevance_echo_mismatch', { sent, depth, mismatched: echoMismatch });
    }
    // Ответ без позиций - негодный: большая доля `wrong` - честный ответ (поиск по словам
    // приносит ложечки для мёда), а не повод его отвергать.
    if (result.size === 0) {
      deps.log?.('price_relevance_failed', { code: 'no_items', sent, depth });
      return { kind: 'failed' };
    }
    return { kind: 'ok', byPiece: result, mismatched };
  } catch (error) {
    // Отмена хода - не сбой модели: дальше не делим и не повторяем.
    if (context.signal?.aborted === true) {
      deps.log?.('price_relevance_failed', { code: 'cancelled', sent, depth });
      return { kind: 'failed' };
    }
    deps.log?.('price_relevance_failed', { ...failureFields(error), sent, depth });
    return { kind: 'failed' };
  }
}
