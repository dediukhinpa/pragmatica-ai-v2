import type { RequestCriteria } from './kit/domain/models';
import {
  kindMarkerFamilies,
  makerAskObjects,
  type KindMarkerFamily,
} from './kit/domain/request-supply-kind';
import type { WorkflowStateStaleScope, WorkflowStateStore } from '@business-ai/core';
import { NO_READING, type ReadingOf } from './reading-directive';
import { EMPLOYEE_TEXT_NAMESPACE } from './agents/documents/employee-messages';
import { ACTIVE_REQUEST_NAMESPACE } from './agents/order-calc/active-request';
import { REQUEST_CLARIFICATIONS_NAMESPACE } from './agents/order-calc/request-clarifications';
import { TASK_BOARD_NAMESPACE } from './task-switch-state';
import { extractRequestCriteria } from './request-criteria';

/**
 * Основания заявки в словах сотрудника (жалобы 1, 2, 10а, решение 07.12 п.2: вид запроса - по
 * запросу сотрудника). Модель дописывала в требования «изготовление под заказ, нанесение
 * логотипа, stock и contract», которых сотрудник не писал, и подбор уходил в контрактную
 * продукцию. Код оставляет признак вида (контракт, нанесение, технология) только если его
 * семейство названо в словах сотрудника: во всех его сообщениях треда или прочитанных файлах.
 * Нет текста сообщений - проверять нечем, ничего не убираем.
 */

/** Сколько последних сообщений просматривается при поиске критериев позиции. */
export const EMPLOYEE_MESSAGES_FOR_CRITERIA = 12;

/** Внутренние слова разбора («stock», «contract») - не речь сотрудника. */
const INTERNAL_KIND_WORDS = /(?<![\p{L}])(?:stock|contract)(?![\p{L}])/giu;
/** Части требований: по запятой, точке с запятой и точке, но не внутри числа («0,7 л»). */
const FRAGMENT_SPLIT = /\s*(?:;|(?<!\d),|,(?!\d)|(?<!\d)\.|\.(?!\d))\s*/u;

/** Слова нанесения (широко: и слова самого сотрудника, и обороты модели). */
const BRANDING_WORD =
  String.raw`(?:нанес|нанос|логотип|лого|брендир|персонал|персониф|гравир|печат|вышив|тиснен|` +
  String.raw`символик|принт|шелкограф|сублимац|тампо|деколь|флок)\p{L}*`;
/** Слова изготовления под заказ. */
const CONTRACT_WORD =
  String.raw`(?:изготов|под\s+заказ|по\s+(?:нашему\s+)?(?:тз|техзадани)|пошив|отшив|` +
  String.raw`контрактн|индивидуальн\p{L}*\s+(?:дизайн|форм)|нестандартн\p{L}*\s+(?:дизайн|форм))` +
  String.raw`\p{L}*`;
/** Предлог перед словом признака уходит вместе с ним. */
const LEAD_PREPOSITION = String.raw`(?:(?:с|со|для|на|и|или)\s+)?`;
const FAMILY_WORDS: Readonly<Record<KindMarkerFamily, RegExp>> = {
  branding: new RegExp(
    String.raw`${LEAD_PREPOSITION}(?<!\p{L})${BRANDING_WORD}(?:\s+${BRANDING_WORD})*`,
    'giu',
  ),
  contract: new RegExp(String.raw`${LEAD_PREPOSITION}(?<!\p{L})${CONTRACT_WORD}`, 'giu'),
};
/** Отрицание нанесения: «без логотипа» признак не подтверждает. */
const NEGATION = /(?<!\p{L})(?:без|кроме)\s+(?:\p{L}+\s+)?\p{L}+/giu;

/** Что осталось от фрагмента после вырезания: хвостовые союзы и пустые скобки убираются. */
function tidy(text: string): string {
  return text
    .replace(/\(\s*\)/gu, ' ')
    .replace(/(?:\s+(?:с\s+возможностью|или|и|с|со|для|на|под))+\s*$/giu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Семейства признаков в словах сотрудника: строгие правила вида и широкие слова. */
function employeeFamiliesOf(text: string): Set<KindMarkerFamily> {
  const found = kindMarkerFamilies(text);
  const lowered = text.toLowerCase().replaceAll('ё', 'е').replace(NEGATION, ' ');
  for (const family of ['branding', 'contract'] as const) {
    FAMILY_WORDS[family].lastIndex = 0;
    if (FAMILY_WORDS[family].test(lowered)) found.add(family);
  }
  return found;
}

/**
 * Фрагмент без слов признаков, которых сотрудник не называл (по семействам: «с логотипом»
 * подтверждает «нанесение логотипа»). Вырезаются только эти слова, остальное остаётся
 * («нанесение логотипа 1 цвет» -> «1 цвет»); ничего не осталось - пусто.
 */
function strippedFragment(fragment: string, said: ReadonlySet<KindMarkerFamily>): string {
  let result = fragment.replace(INTERNAL_KIND_WORDS, ' ');
  const own = kindMarkerFamilies(result);
  for (const family of ['branding', 'contract'] as const) {
    if (!own.has(family) || said.has(family)) continue;
    result = result.replace(FAMILY_WORDS[family], ' ');
  }
  return tidy(result);
}

/** Требования без слов признаков вида, которых сотрудник не называл. */
export function kindGroundedText(text: string, employeeText: string): string {
  if (employeeText.trim() === '') return text;
  const said = employeeFamiliesOf(employeeText);
  return text
    .split(FRAGMENT_SPLIT)
    .map((part) => strippedFragment(part, said))
    .filter((part) => part !== '')
    .join(', ');
}

/** Оборот названия «с …», «под …» - отделяется от товара. */
const NAME_TAIL = /\s(?:с|со|под|для|без)\s/u;

/** Название позиции без оборота с признаком вида, которого сотрудник не называл. */
export function kindGroundedName(name: string, employeeText: string): string {
  if (employeeText.trim() === '') return name;
  const match = NAME_TAIL.exec(name);
  if (match === null) return name;
  const head = name.slice(0, match.index).trim();
  const tail = name.slice(match.index);
  const said = employeeFamiliesOf(employeeText);
  const kept = strippedFragment(tail, said);
  return head === '' || kept === tidy(tail) ? name : head;
}

/** Слова короче этого - не основа названия позиции. */
const STEM_MIN_WORD = 4;
/** Длина начала слова для поиска позиции в сообщении. */
const STEM_LENGTH = 5;
/** Сообщение короче стольких слов - ответ на вопрос бота, не источник критериев. */
const MIN_REQUEST_WORDS = 4;

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ё/gu, 'е')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/** Основы значимых слов названия позиции. */
function stemsOf(name: string): string[] {
  return wordsOf(name)
    .filter((word) => word.length >= STEM_MIN_WORD)
    // Пятибуквенное слово теряет последнюю букву: «ручка» находит «ручки», «сумка» - «сумки».
    .map((word) => word.slice(0, Math.min(STEM_LENGTH, Math.max(STEM_MIN_WORD, word.length - 1))));
}

/**
 * Запасное окно, когда ни одна реплика не называет позиции заявки: только последняя реплика.
 * Предыдущая обычно - прошлая заявка, её признаки («кто делает») новой не принадлежат. Если
 * последняя реплика сама уточнение без предмета («в екатеринбурге», «нет, до 800»), заявка та же
 * и незавершённая - тогда берётся и предыдущая.
 */
function fallbackWindow(messages: readonly string[]): string[] {
  const last = messages[messages.length - 1];
  if (last === undefined) return [];
  const refinement = wordsOf(last).length < MIN_REQUEST_WORDS;
  return messages.slice(refinement ? -2 : -1);
}

/**
 * Реплики текущей заявки: от самой ранней из последних реплик, называющих позиции заявки, и до
 * конца треда (уточнения «изготовить под заказ» идут следом за репликой с товаром). Реплики
 * прежних заявок, где названы другие товары, вида новой заявки не подтверждают. Ни одна реплика
 * позиций не называет (модель переименовала товар) - берётся последняя реплика
 * (`fallbackWindow`). Без позиций -
 * все реплики, как прежде.
 */
export function currentRequestMessages(
  messages: readonly string[],
  itemNames: readonly string[],
): string[] {
  const stems = itemNames.map(stemsOf).filter((own) => own.length > 0);
  if (stems.length === 0) return [...messages];
  const starts = stems.map((own) => {
    for (let at = messages.length - 1; at >= 0; at -= 1) {
      if (mentions(messages[at] ?? '', own)) return at;
    }
    return -1;
  });
  const named = starts.filter((index) => index >= 0);
  if (named.length === 0) return fallbackWindow(messages);
  return messages.slice(Math.min(...named));
}

/** Сообщение называет позицию (хотя бы одно значимое слово названия). */
function mentions(message: string, stems: readonly string[]): boolean {
  const words = wordsOf(message);
  return stems.some((stem) => words.some((word) => word.startsWith(stem)));
}

/**
 * Просил ли сотрудник найти изготовителя этой позиции («кто делает ...»). Реплики - текущей
 * заявки (`currentRequestMessages`). Одна позиция - любая такая просьба относится к ней;
 * несколько - просьба должна называть позицию (её основа есть в объекте просьбы).
 */
export function makerAskForItem(
  itemName: string,
  allNames: readonly string[],
  messages: readonly string[],
  readingOf: ReadingOf = NO_READING,
): boolean {
  // Вид запроса из проверенного чтения (поле maker), а не из слов реплики; нет чтения - правила.
  const objects = messages.flatMap((message) => {
    const read = readingOf(message);
    if (read === undefined || read.fallback === true) return makerAskObjects(message);
    return read.makerFor === undefined ? [] : [read.makerFor];
  });
  if (objects.length === 0) return false;
  if (allNames.length <= 1) return true;
  const stems = stemsOf(itemName);
  return objects.some((object) => mentions(object, stems));
}

/** Конец предложения; точка внутри числа («0.7 л») предложение не заканчивает. */
const SENTENCE_END = /(?:[;!?\n]|(?<!\d)\.|\.(?!\d))/u;
/** Части перечня внутри предложения: запятая вне числа и союз «и». */
const CLAUSE_SPLIT = /(?:(?<!\d),|,(?!\d)|\s+и\s+)/u;

/** Какая из позиций названа в тексте: первая по порядку; нет - `undefined`. */
function itemMentioned(text: string, stems: ReadonlyArray<readonly string[]>): number | undefined {
  const at = stems.findIndex((own) => own.length > 0 && mentions(text, own));
  return at < 0 ? undefined : at;
}

/**
 * Критерии позиции из слов сотрудника: берётся последнее сообщение, называющее позицию (при
 * одной позиции - последнее содержательное). При нескольких позициях предложение делится на
 * части по запятой и «и»: часть относится к позиции, названной в ней, а часть без названия
 * (признаки «500 мл, красные») - к ближайшей названной слева. Город относится ко всей заявке.
 */
export function criteriaForItem(
  itemName: string,
  allNames: readonly string[],
  messages: readonly string[],
  readingOf: ReadingOf = NO_READING,
): RequestCriteria | undefined {
  const stems = stemsOf(itemName);
  const pool = [...messages].reverse();
  const named = pool.find((message) => mentions(message, stems));
  const lastRequest =
    allNames.length === 1
      ? pool.find((text) => wordsOf(text).length >= MIN_REQUEST_WORDS)
      : undefined;
  const message = named ?? lastRequest;
  if (message === undefined) {
    // Одна реплика без названия позиции - уточнение к заявке: общие признаки берутся из неё.
    return messages.length === 1
      ? requestWideCriteria(messages[0] ?? '', readingOf)
      : undefined;
  }
  if (allNames.length === 1) return extractRequestCriteria(message, readingOf(message));
  const all = allNames.map(stemsOf);
  const mine = Math.max(0, allNames.indexOf(itemName));
  const parts: string[] = [];
  for (const sentence of message.split(SENTENCE_END)) {
    let current: number | undefined;
    for (const clause of sentence.split(CLAUSE_SPLIT)) {
      current = itemMentioned(clause, all) ?? current;
      if (current === mine) parts.push(clause);
    }
  }
  const own = extractRequestCriteria(parts.join(' '));
  const wide = requestWideCriteria(message, readingOf);
  const merged: RequestCriteria = { ...(own ?? {}), ...(wide ?? {}) };
  return Object.keys(merged).length === 0 ? undefined : merged;
}

/** Критерии, общие для всех позиций заявки. */
const REQUEST_WIDE_KEYS = ['city', 'cityOnly', 'webOnly', 'madeToOrderOnly'] as const;

/**
 * Признаки всей заявки из реплики: город и режимы поиска. Режим, снятый обратной просьбой,
 * приходит ключом без значения и затирает прежний при наложении уточнения.
 */
function requestWideCriteria(message: string, readingOf: ReadingOf): RequestCriteria | undefined {
  const whole = extractRequestCriteria(message, readingOf(message));
  const wide: RequestCriteria = {};
  for (const key of REQUEST_WIDE_KEYS) {
    if (whole !== undefined && key in whole) Object.assign(wide, { [key]: whole[key] });
  }
  return Object.keys(wide).length === 0 ? undefined : wide;
}

/** Длина начала слова при сверке требований со словами сотрудника. */
const SUPPORT_STEM = 4;
/** Фрагмент без единого значимого слова (числа, единицы) не проверяется по словам. */
const SUPPORT_MIN_WORD = 4;

/** Слово числительного: количество можно назвать словами («двести штук»). */
const NUMERAL_WORD = new RegExp(
  String.raw`(?<!\p{L})(?:сто|двест\p{L}*|трист\p{L}*|пятьсот|тысяч\p{L}*|тыс|десят\p{L}*|` +
    String.raw`пятьдесят|сорок|штук)(?!\p{L})`,
  'iu',
);

/** Числа, названные цифрами («1 000», «200»). */
function numbersIn(text: string): Set<number> {
  const found = new Set<number>();
  for (const match of text.matchAll(/(\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?)\s*(тыс\p{L}*|млн)?/gu)) {
    const value = Number((match[1] ?? '').replace(/[ \u00a0]/gu, '').replace(',', '.'));
    found.add(match[2] === undefined ? value : value * (match[2] === 'млн' ? 1e6 : 1e3));
  }
  return found;
}

/**
 * Количество без опоры в словах сотрудника не сохраняется: модель подставляла 1, когда тираж
 * не называли (ревью живых прогонов 18.12). Нет текста сотрудника - проверять нечем, оставляем.
 */
export function withoutUnsaidQuantity<T extends { quantity?: number | undefined }>(
  item: T,
  employeeText: string,
): T {
  if (item.quantity === undefined || employeeText.trim() === '') return item;
  if (numbersIn(employeeText).has(item.quantity) || NUMERAL_WORD.test(employeeText)) return item;
  const { quantity: _unsaid, ...rest } = item;
  return rest as T;
}

/**
 * Требования без фрагментов, в которых нет ни одного слова сотрудника («двойные стенки»,
 * «нержавеющая сталь», «без логотипа и нанесения», когда он этого не писал). Общее правило без
 * списка товаров: фрагмент остаётся, если его значимое слово (по началу в 4 буквы) есть в речи
 * сотрудника; фрагмент из одних чисел и единиц остаётся. Граница: фрагмент, где есть хоть одно
 * сказанное слово, остаётся целиком; синонимы сотрудника («стальная» вместо «металлическая»)
 * не распознаются и вырезаются.
 */
export function employeeGroundedText(text: string, employeeText: string): string {
  if (employeeText.trim() === '') return text;
  const said = wordsOf(employeeText);
  const saidAnchors = anchorsOf(employeeText);
  return text
    .split(FRAGMENT_SPLIT)
    .filter((part) => {
      // Опорное значение (количество с единицей, размер, формат, критерий) подтверждает фрагмент
      // при любом названии поля: «0,7 л» -> «объём 700 мл», «XL» -> «размер: XL».
      if ([...anchorsOf(part)].some((anchor) => saidAnchors.has(anchor))) return true;
      const words = wordsOf(part).filter((word) => word.length >= SUPPORT_MIN_WORD);
      if (words.length === 0) return part.trim() !== '' && anchorsOf(part).size === 0;
      return words.some((word) => {
        const stem = word.slice(0, SUPPORT_STEM);
        return said.some((own) => own.startsWith(stem));
      });
    })
    .join(', ');
}

/** Единицы одной величины: приводятся к меньшей (л и мл - мл, кг и г - г, см и мм - мм). */
const UNIT_FACTORS: ReadonlyArray<readonly [RegExp, string, number]> = [
  [/^(?:мл|миллилитр\p{L}*)$/u, 'v', 1],
  [/^(?:л|литр\p{L}*)$/u, 'v', 1000],
  [/^(?:г|гр|грамм\p{L}*)$/u, 'm', 1],
  [/^(?:кг|килограмм\p{L}*)$/u, 'm', 1000],
  [/^мм$/u, 'l', 1],
  [/^см$/u, 'l', 10],
  [/^м$/u, 'l', 1000],
];
/** Множители числа: «тыс», «млн». */
const MULTIPLIERS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(?:тыс|тысяч\p{L}*|к)$/u, 1000],
  [/^(?:млн|миллион\p{L}*)$/u, 1000000],
];
/** Кириллица, похожая на латиницу: «М» и «M» в размере - одно и то же. */
const HOMOGLYPHS: Readonly<Record<string, string>> = {
  а: 'a', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', х: 'x',
};
/** Короткий значимый токен: размер одежды (S, XL, 2XL), формат (A4) или цифро-буквенный код. */
const SIZE_TOKEN = /^(?:\d?x{0,3}[sml]|\d?xl|[a-z]\d{1,2}|\d{1,3}[a-z]{1,2})$/u;

function latinOf(word: string): string {
  return [...word].map((char) => HOMOGLYPHS[char] ?? char).join('');
}

/**
 * Опорные значения текста: числа (с единицей - в общих единицах величины), короткие токены
 * размеров и форматов, значения критериев (цвет, объём, бюджет, город).
 */
function anchorsOf(text: string): Set<string> {
  const anchors = new Set<string>();
  const lowered = text.toLowerCase().replaceAll('ё', 'е');
  for (const match of lowered.matchAll(/(\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?)\s*(\p{L}*)/gu)) {
    const amount = Number((match[1] ?? '').replace(/[ \u00a0]/gu, '').replace(',', '.'));
    if (!Number.isFinite(amount)) continue;
    // «500 тыс» - это 500000, а не 500: множитель меняет число, голое «500» не опора.
    const multiplier = MULTIPLIERS.find(([pattern]) => pattern.test(match[2] ?? ''));
    if (multiplier !== undefined) {
      anchors.add(`n:${amount * multiplier[1]}`);
      continue;
    }
    anchors.add(`n:${amount}`);
    const unit = UNIT_FACTORS.find(([pattern]) => pattern.test(match[2] ?? ''));
    if (unit !== undefined) anchors.add(`${unit[1]}:${Math.round(amount * unit[2])}`);
  }
  for (const word of wordsOf(text)) {
    const latin = latinOf(word);
    if (latin.length <= 4 && SIZE_TOKEN.test(latin) && !/^\d+$/u.test(latin)) {
      anchors.add(`t:${latin}`);
    }
  }
  const criteria = extractRequestCriteria(text);
  for (const color of criteria?.colors ?? []) anchors.add(`c:${color}`);
  for (const volume of criteria?.volumesMl ?? []) anchors.add(`v:${volume}`);
  if (criteria?.maxPrice !== undefined) anchors.add(`n:${criteria.maxPrice}`);
  if (criteria?.city !== undefined) anchors.add(`g:${criteria.city}`);
  return anchors;
}

/**
 * Ключ слов одного автора в треде (R37): в общем чате слова двух авторов не смешиваются.
 * Пустой автор - ключ треда. Лежит в том же пространстве, что слова треда, поэтому чистится по
 * тому же сроку.
 */
export function authorTextKey(threadId: string, userId: string): string {
  return userId === '' ? threadId : `${threadId}#author:${userId}`;
}

/** Срок хранения слов сотрудника (R36), дней без новой реплики: не дольше самой переписки. */
export const EMPLOYEE_TEXT_RETENTION_DAYS = 30;

/** Область чистки по сроку: слова треда и слова авторов (одно пространство состояния). */
export const EMPLOYEE_TEXT_STALE_SCOPE: WorkflowStateStaleScope = {
  // Уточнения заявки хранят дословные реплики сотрудника: срок тот же, что у слов треда.
  namespaces: [EMPLOYEE_TEXT_NAMESPACE, REQUEST_CLARIFICATIONS_NAMESPACE],
  namespacePrefixes: [],
};

/** Сколько записей авторов треда читаем за раз при удалении. */
const AUTHOR_KEYS_PAGE = 100;

/** Ключ id заявки в ссылках задачи доски (как `REQUEST_REF_KEY` в task-switch-wiring). */
const BOARD_REQUEST_REF = 'requestId';

/** Id заявки из значения записи активной заявки; чужая форма записи - null. */
function activeIdOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const id: unknown = Reflect.get(value, 'requestId');
  return typeof id === 'string' && id !== '' ? id : null;
}

/** Id заявок треда: активные (тред и авторы) и заявки задач доски. */
async function threadRequestIds(
  state: WorkflowStateStore,
  threadId: string,
  authorKeys: readonly string[],
): Promise<string[]> {
  const ids = new Set<string>();
  for (const key of [threadId, ...authorKeys]) {
    const id = activeIdOf(await state.get(ACTIVE_REQUEST_NAMESPACE, key));
    if (id !== null) ids.add(id);
  }
  const board = await state.get(TASK_BOARD_NAMESPACE, threadId);
  const tasks: unknown[] = [];
  if (typeof board === 'object' && board !== null) {
    tasks.push(Reflect.get(board, 'current'), ...(Reflect.get(board, 'parked') as unknown[] ?? []));
  }
  for (const task of tasks) {
    const refs: unknown =
      typeof task === 'object' && task !== null ? Reflect.get(task, 'refs') : undefined;
    const ref: unknown =
      typeof refs === 'object' && refs !== null ? Reflect.get(refs, BOARD_REQUEST_REF) : undefined;
    if (typeof ref === 'string' && ref !== '') ids.add(ref);
  }
  return [...ids];
}

/** Ключи авторов треда в пространстве `namespace`. */
async function authorKeysOf(
  state: WorkflowStateStore,
  namespace: string,
  threadId: string,
): Promise<string[]> {
  const prefix = authorTextKey(threadId, 'x').slice(0, -1);
  const keys: string[] = [];
  let after: string | null = prefix;
  for (;;) {
    const page = await state.list(namespace, after, AUTHOR_KEYS_PAGE);
    const own = page.filter((entry) => entry.key.startsWith(prefix));
    keys.push(...own.map((entry) => entry.key));
    if (own.length < AUTHOR_KEYS_PAGE || page.length < AUTHOR_KEYS_PAGE) return keys;
    after = own[own.length - 1]?.key ?? null;
    if (after === null) return keys;
  }
}

/**
 * Удалить слова сотрудника треда вместе с перепиской (R36): ключ треда и ключи авторов, а также
 * уточнения заявок треда (в них дословные реплики). Зовётся при «Новом диалоге»; по сроку
 * остальное убирает чистка `EMPLOYEE_TEXT_STALE_SCOPE`.
 */
export async function forgetEmployeeText(
  state: WorkflowStateStore | undefined,
  threadId: string,
): Promise<void> {
  if (state === undefined || threadId === '') return;
  const requestAuthors = await authorKeysOf(state, ACTIVE_REQUEST_NAMESPACE, threadId);
  for (const id of await threadRequestIds(state, threadId, requestAuthors)) {
    await state.delete(REQUEST_CLARIFICATIONS_NAMESPACE, id);
  }
  await state.delete(EMPLOYEE_TEXT_NAMESPACE, threadId);
  for (const key of await authorKeysOf(state, EMPLOYEE_TEXT_NAMESPACE, threadId)) {
    await state.delete(EMPLOYEE_TEXT_NAMESPACE, key);
  }
}

/**
 * В треде есть слова другого автора (R37). Тогда слова одного автора не подтверждают критерии
 * другого: у автора без своих слов критерий не подтверждён. Тред с единственным автором ведёт
 * себя как прежде. Пустой автор (личный чат без автора) - всегда один автор.
 */
export async function hasOtherAuthors(
  state: WorkflowStateStore | undefined,
  threadId: string,
  userId: string,
): Promise<boolean> {
  if (state === undefined || threadId === '' || userId === '') return false;
  const own = authorTextKey(threadId, userId);
  const keys = await authorKeysOf(state, EMPLOYEE_TEXT_NAMESPACE, threadId);
  return keys.some((key) => key !== own);
}

/**
 * Заявку треда ведёт другой автор (R37): ключ другого автора указывает на эту заявку, а ключа
 * самого автора нет. Заявка без автора (старая или заведённая не человеком) чужой не считается.
 */
export async function requestOwnedByOtherAuthor(
  state: WorkflowStateStore,
  threadId: string,
  userId: string,
  requestId: string,
): Promise<boolean> {
  if (threadId === '' || userId === '') return false;
  const own = authorTextKey(threadId, userId);
  for (const key of await authorKeysOf(state, ACTIVE_REQUEST_NAMESPACE, threadId)) {
    if (key !== own && activeIdOf(await state.get(ACTIVE_REQUEST_NAMESPACE, key)) === requestId) {
      return true;
    }
  }
  return false;
}
