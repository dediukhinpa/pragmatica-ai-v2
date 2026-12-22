import { normalizePriceStalePrefix } from '../../kit/domain/price-stale-scope';
import { supplierSearchName } from '../../kit/domain/price-draft-name';
import { type Supplier } from '../../kit/domain/models';
import { supplierNameAliases } from '../../kit/domain/shortlist';
import type { FileEntry } from '@business-ai/core';
import { baseName, failureName } from '@business-ai/core';
import { buildSupplierNameIndex, nameTokens } from '../shared/supplier-name-index';
import type { PricesDeps } from './deps';
import { readPricePage } from './read-price-file';
import { diskPriceSource, type PriceSource } from './price-sources';
import {
  exactNameMatches,
  parseSupplierChoice,
  pastSupplierNames,
  priceFileSupplierName,
  similarSuppliers,
} from './disk-sync-file-name';

/**
 * Определение поставщика файла с диска КОДОМ тика, до постановки поручения агенту (этап 145).
 * Раньше поставщика находил и заводил сама модель; теперь карточка создаётся только по
 * надёжному названию (папка поставщика или шапка файла), а там, где без догадки не обойтись,
 * прайс не импортируется и сотрудника спрашивают.
 *
 * Признаки по порядку: (а) ИНН в шапке файла; (б) папка поставщика на диске и название в шапке;
 * (в) имя файла (п.4 доработок 07.12: после переименования прайсов в нём указан поставщик).
 * Имя - дополнительный признак: прежний путь по шапке и папке не меняется, имя решает только
 * там, где они поставщика не дали. Точное или нормализованное совпадение имени - поставщик без
 * модели; неточное - модель выбирает из кандидатов кода; не нашла - вопрос сотруднику с
 * кандидатами кода и названием из имени файла отдельным вариантом «новый поставщик», файл ждёт
 * ответа. Карточка по имени файла заводится только ответом сотрудника, выбравшего этот вариант:
 * решение владельца от 08.12 (вечер) заменяет ответ по п.4 от 08.12 про черновик карточки
 * (ревью patch-135, находка 1).
 */

/** Результат определения поставщика файла. */
export type DiskFileSupplier =
  | { kind: 'found'; supplierId: string }
  | {
      kind: 'create';
      name: string;
      inn?: string | undefined;
      /** Название взято из имени папки, а не из шапки файла (карточка получит пометку). */
      fromFolder?: true | undefined;
    }
  | {
      kind: 'ask';
      candidates: string[];
      candidateIds: string[];
      /**
       * Название из имени файла, которое не совпало с базой: в вопросе оно - отдельный вариант
       * «новый поставщик». Карточку по нему код сам не заводит: её создаёт ответ сотрудника,
       * выбравшего этот вариант (решение владельца от 08.12 (вечер) заменяет ответ по п.4 от
       * 08.12 про черновик карточки).
       */
      proposedName?: string | undefined;
    };

/** Предел вызовов модели сверки за проход: общий счётчик на все файлы прохода. */
export interface SupplierJudgeBudget {
  readonly max: number;
  calls: number;
}

/** Сколько ждать ответа модели на сверку одного файла. */
const JUDGE_TIMEOUT_MS = 30_000;

/**
 * Итог сверки имени файла: модель выбрала карточку - или выбора нет (модель сказала «нет»,
 * похожих нет, модели нет, предел, сбой, непригодный ответ): тогда вопрос с кандидатами кода.
 */
type NameVerdict =
  | { kind: 'match'; supplier: Supplier }
  | { kind: 'unresolved'; candidates: Supplier[] };

/** Корневая папка с поставщиками на диске: `produkciya/<Поставщик>/...`. */
const PRODUCT_ROOT_FOLDER = 'produkciya';
/** Сколько знаков начала файла просматривается в поисках реквизитов шапки. */
const HEADER_SCAN_CHARS = 4_000;
/** Сколько знаков перед ИНН просматривается в поисках названия покупателя. */
const BUYER_LOOKBEHIND_CHARS = 120;
/** Покупатель - мы: его название и ИНН в шапке поставщиком не считаются. */
const BUYER_CORE = 'прагматик';
/** Сколько вариантов называть в вопросе сотруднику. */
export const SUPPLIER_ASK_MAX_CANDIDATES = 5;
/** Папки, не называющие поставщика. */
const GENERIC_FOLDERS: ReadonlySet<string> = new Set([
  'прайс',
  'прайсы',
  'прайслист',
  'прайслисты',
  'прайс листы',
  'новые',
  'новое',
  'актуальные',
  'актуальное',
  'price',
  'prices',
  'files',
  'загрузки',
  'разное',
  'прочее',
  'другое',
  'остальное',
  'общее',
  'общие',
]);
/** Наименьшее число букв в надёжном названии. */
const MIN_RELIABLE_LETTERS = 3;

const INN_RE = /ИНН(?:\s*\/\s*КПП)?[\s:№.|]*(\d{12}|\d{10})(?!\d)/giu;
const QUOTED_NAME = '[«"“„]([^»"”“\\n|]{2,80})[»"”“]';
const PLAIN_NAME = '([А-ЯЁ][А-Яа-яЁё-]+(?:\\s+[А-ЯЁ][А-Яа-яЁё-]+){0,2})';
const ORG_NAME_RE = new RegExp(
  `(?<![\\p{L}])(ООО|ЗАО|ПАО|ОАО|АО|ИП)\\s*(?:${QUOTED_NAME}|${PLAIN_NAME})`,
  'gu',
);

/** Реквизиты из шапки файла. */
export interface PriceHeader {
  name?: string | undefined;
  inn?: string | undefined;
}

/** Пригодно ли название как надёжное: есть буквы и не общее слово. */
function isReliableName(name: string): boolean {
  const letters = name.match(/\p{L}/gu)?.length ?? 0;
  if (letters < MIN_RELIABLE_LETTERS) return false;
  return !GENERIC_FOLDERS.has(nameTokens(name).join(' '));
}

/** Реквизиты шапки по тексту первой страницы файла (чистая функция). */
export function extractPriceHeader(markdown: string): PriceHeader {
  const text = markdown.slice(0, HEADER_SCAN_CHARS);
  const lowered = text.toLowerCase();
  let inn: string | undefined;
  for (const match of text.matchAll(INN_RE)) {
    const at = match.index ?? 0;
    const before = lowered.slice(Math.max(0, at - BUYER_LOOKBEHIND_CHARS), at);
    // ИНН, стоящий сразу после названия покупателя, - не поставщика.
    if (before.includes(BUYER_CORE) && !before.includes('поставщик')) continue;
    inn = match[1];
    break;
  }
  let name: string | undefined;
  for (const match of text.matchAll(ORG_NAME_RE)) {
    const core = (match[2] ?? match[3] ?? '').trim();
    if (core === '' || nameTokens(core).join(' ').includes(BUYER_CORE)) continue;
    name = `${match[1] ?? ''} ${core}`.trim();
    break;
  }
  return { name, inn };
}

/**
 * Папка-группа каталога диска: имя с порядковым номером («2_Контрактная продукция», «10 Деловая
 * галантерея_Сидорова»). Это раздел каталога, а не поставщик: карточка с таким именем -
 * мусор (разбор 18.12: «Контрактная продукция», «Готовая продукция»).
 */
const CATALOG_GROUP_RE = /^\d+[\s_.)-]/u;

/** Папка-группа каталога: порядковый номер в начале имени, а не поставщик. */
export function isCatalogGroupFolder(folder: string): boolean {
  return CATALOG_GROUP_RE.test(folder);
}

/** Номер в начале имени папки-группы: «2_Контрактная продукция». */
const GROUP_NUMBER_PREFIX_RE = /^\d+[\s_.)-]+/u;

/**
 * Ядра названий папок-разделов пути («2_Контрактная продукция» -> «контрактная продукция»).
 * Под разделом лежат многие поставщики: карточка с таким названием (папка-раздел, не
 * поставщик) файлу поставщиком быть не может, даже если она есть в базе.
 */
function sectionCores(path: string, prefixes: readonly string[]): Set<string> {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = folderParts(path, prefixes);
  const all = normalized.split('/').slice(0, -1);
  // Корень диска и сами разделы: любая папка пути с номером в начале (раздел каталога).
  const sections = [...new Set([...parts, ...all])].filter((part) => CATALOG_GROUP_RE.test(part));
  return new Set(sections.map((part) => coreOf(part.replace(GROUP_NUMBER_PREFIX_RE, ''))));
}

/** Части пути под корнем поставщиков (без корня); пусто - файл не лежит в папке. */
function folderParts(path: string, prefixes: readonly string[]): string[] {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '');
  let rest = normalized;
  const prefix = prefixes
    .map(normalizePriceStalePrefix)
    .find((item) => item !== '' && normalized.toLowerCase().startsWith(item.toLowerCase()));
  const rootPrefix = `${PRODUCT_ROOT_FOLDER}/`;
  if (prefix !== undefined) rest = normalized.slice(prefix.length);
  else if (normalized.toLowerCase().startsWith(rootPrefix)) {
    rest = normalized.slice(rootPrefix.length);
  }
  const parts = rest.split('/').filter((part) => part !== '');
  // Последняя часть - сам файл.
  return parts.slice(0, -1);
}

/** Очищенное надёжное имя папки или `null` (общее слово, слишком короткое, пустое). */
function reliableFolderName(folder: string): string | null {
  const cleaned = supplierSearchName(folder);
  return cleaned !== '' && isReliableName(cleaned) ? cleaned : null;
}

/**
 * Название поставщика по папке диска: первая папка после `produkciya/` (или после заданного
 * префикса области) при условии, что файл лежит в ней, а не рядом с ней. Папка-группа каталога
 * (с порядковым номером) поставщиком не считается: карточку по ней не заводят. Нет пригодной
 * папки - `null`.
 */
export function supplierFolderName(
  path: string,
  prefixes: readonly string[] = [],
): string | null {
  const [folder] = folderParts(path, prefixes);
  if (folder === undefined || CATALOG_GROUP_RE.test(folder)) return null;
  return reliableFolderName(folder);
}

/**
 * Папки пути, которые могут называть поставщика: от самой глубокой к верхней, без папок-групп
 * каталога. Нужны только для СОПОСТАВЛЕНИЯ с уже заведённой карточкой; создавать карточку по
 * ним нельзя - в них бывают и категории («Наборы», «Орехи»), а не поставщики.
 */
export function supplierFolderCandidates(
  path: string,
  prefixes: readonly string[] = [],
): string[] {
  const names: string[] = [];
  for (const folder of folderParts(path, prefixes).reverse()) {
    if (CATALOG_GROUP_RE.test(folder)) continue;
    const name = reliableFolderName(folder);
    if (name !== null) names.push(name);
  }
  return names;
}

/** Шапка файла; сбой чтения (скан, битый файл) - пустая шапка: решение тогда по папке. */
export async function readDiskFileHeader(
  deps: PricesDeps,
  entry: FileEntry,
): Promise<PriceHeader> {
  const source: PriceSource = diskPriceSource(deps, entry);
  try {
    const page = await readPricePage(deps, source, undefined);
    return extractPriceHeader(page.markdown);
  } catch {
    return {};
  }
}

/** Ядро названия одной строкой: по нему сравниваются «ООО «Ромашка»» и «ромашка». */
function coreOf(name: string): string {
  return nameTokens(name).join(' ');
}

/**
 * Сверка неточного названия из имени файла: кандидатов отбирает код (`similarSuppliers`), модель
 * только выбирает номер из них или отвечает 0, ответ проверяет код. Нет похожих - выбора нет без
 * модели. Модель ответила 0, модели нет (выключена), предел за проход исчерпан, сбой или
 * непригодный ответ - выбора нет: вопрос сотруднику. В журнал - только исход и число кандидатов.
 */
async function judgeFileName(
  deps: PricesDeps,
  name: string,
  path: string,
  suppliers: readonly Supplier[],
  budget: SupplierJudgeBudget | undefined,
): Promise<NameVerdict> {
  const candidates = similarSuppliers(name, suppliers);
  const unresolved: NameVerdict = { kind: 'unresolved', candidates };
  if (candidates.length === 0) return unresolved;
  const judge = deps.supplierNameJudge;
  if (judge === undefined || budget === undefined) return unresolved;
  const fields = { candidates: candidates.length };
  if (budget.calls >= budget.max) {
    deps.log?.('price_disk_supplier_model', { ...fields, outcome: 'limit' });
    return unresolved;
  }
  budget.calls += 1;
  let answer: string;
  try {
    answer = await judge.choose(
      { fileName: baseName(path), name, candidates: candidates.map((item) => item.name) },
      { signal: AbortSignal.timeout(JUDGE_TIMEOUT_MS) },
    );
  } catch (error) {
    deps.log?.('price_disk_supplier_model', {
      ...fields,
      outcome: 'failed',
      error: failureName(error),
    });
    return unresolved;
  }
  const choice = parseSupplierChoice(answer, candidates.length);
  deps.log?.('price_disk_supplier_model', { ...fields, outcome: choice.kind });
  const picked = choice.kind === 'match' ? candidates[choice.index] : undefined;
  return picked === undefined ? unresolved : { kind: 'match', supplier: picked };
}

/**
 * Определить поставщика файла. `suppliers` - все поставщики базы (список ведёт вызывающий и
 * дополняет созданными в тике). Не создаёт ничего сам: решение `create` исполняет тик.
 * `judge` - предел вызовов модели за проход; не задан - модель не вызывается.
 */
export async function resolveDiskFileSupplier(
  deps: PricesDeps,
  allSuppliers: readonly Supplier[],
  entry: FileEntry,
  judge?: SupplierJudgeBudget | undefined,
): Promise<DiskFileSupplier> {
  // Карточка-папка раздела («Контрактная продукция») не поставщик: ни по ИНН, ни по имени.
  const sections = sectionCores(entry.path, deps.staleScan?.prefixes ?? []);
  const suppliers = allSuppliers.filter((item) => !sections.has(coreOf(item.name)));
  const header = await readDiskFileHeader(deps, entry);
  const prefixes = deps.staleScan?.prefixes ?? [];
  // Создавать карточку можно только по первой папке (плоская раскладка) и по шапке файла.
  const folder = supplierFolderName(entry.path, prefixes);
  const folderCandidates = supplierFolderCandidates(entry.path, prefixes);
  const headerName =
    header.name !== undefined && isReliableName(header.name) ? header.name : undefined;
  // 1. ИНН: самый точный признак.
  if (header.inn !== undefined) {
    const byInn = suppliers.filter((item) => item.inn === header.inn);
    const [only] = byInn;
    if (byInn.length === 1 && only !== undefined) return { kind: 'found', supplierId: only.id };
    if (byInn.length > 1) return askOf(byInn);
  }
  // 2. Ядро названия: папка и шапка (надёжные), потом имя файла.
  const index = buildSupplierNameIndex(suppliers, { pastNames: true });
  const matched = new Map<string, Supplier>();
  const hitsOf = (name: string): readonly Supplier[] => {
    const wanted = coreOf(name);
    const exact = suppliers.filter((item) =>
      supplierNameAliases(item.name).some((alias) => coreOf(alias) === wanted),
    );
    // Точное совпадение ядра важнее вхождения: «Ромашка» не двусмысленна из-за «Ромашка Опт».
    if (exact.length > 0) return exact;
    // Прежнее название переименованной карточки: слабее точного настоящего, сильнее вхождения.
    const past = suppliers.filter((item) =>
      pastSupplierNames(item).some((alias) => coreOf(alias) === wanted),
    );
    return past.length > 0 ? past : index.find(name);
  };
  // Папки: самая глубокая, у которой есть карточка (выше - категории), потом шапка.
  for (const name of folderCandidates) {
    const hits = hitsOf(name);
    if (hits.length === 0) continue;
    for (const item of hits) matched.set(item.id, item);
    break;
  }
  if (headerName !== undefined) for (const item of hitsOf(headerName)) matched.set(item.id, item);
  const fileName = priceFileSupplierName(entry.path);
  const byFileName = fileName === null ? [] : exactNameMatches(fileName, suppliers);
  if (matched.size === 1) {
    const [only] = [...matched.values()];
    if (only !== undefined) return { kind: 'found', supplierId: only.id };
  }
  if (matched.size > 1) {
    // Имя файла - дополнительный признак: точное совпадение среди спорных решает выбор.
    const picked = byFileName.filter((item) => matched.has(item.id));
    const [only] = picked;
    if (picked.length === 1 && only !== undefined) return { kind: 'found', supplierId: only.id };
    return askOf([...matched.values()]);
  }
  const name = headerName ?? folder ?? undefined;
  // 3. Имя файла: точное или нормализованное совпадение - без модели.
  const [onlyByFileName] = byFileName;
  if (byFileName.length === 1 && onlyByFileName !== undefined) {
    return { kind: 'found', supplierId: onlyByFileName.id };
  }
  if (byFileName.length > 1) return askOf(byFileName);
  if (fileName === null) {
    if (name !== undefined) {
      const source = headerName === undefined ? { fromFolder: true as const } : {};
      return { kind: 'create', name, inn: header.inn, ...source };
    }
    const asked = askOf(index.find(baseName(entry.path)));
    // Карточка по папке-категории не заводится: поставщик не найден - вопрос (доп. 07.12 п.4).
    const [proposed] = folderCandidates;
    return proposed === undefined ? asked : { ...asked, proposedName: proposed };
  }
  // 4. Имя файла: неточное совпадение - сверка моделью среди кандидатов кода.
  const verdict = await judgeFileName(deps, fileName, entry.path, suppliers, judge);
  if (verdict.kind === 'match') return { kind: 'found', supplierId: verdict.supplier.id };
  // Модель по имени файла ответила «нет»: папку за имя поставщика не берём (в ней бывает
  // категория), карточка - только по шапке файла; иначе вопрос сотруднику.
  if (headerName !== undefined) return { kind: 'create', name: headerName, inn: header.inn };
  // Только имя файла: вопрос сотруднику с кандидатами кода и вариантом «новый поставщик».
  // Карточку по одному имени файла код не заводит: в имени бывает товар («Ежедневники 2026»).
  return { ...askOf(verdict.candidates), proposedName: fileName };
}

/** Вопрос сотруднику: до `SUPPLIER_ASK_MAX_CANDIDATES` вариантов. */
function askOf(candidates: readonly Supplier[]): Extract<DiskFileSupplier, { kind: 'ask' }> {
  const top = candidates.slice(0, SUPPLIER_ASK_MAX_CANDIDATES);
  return {
    kind: 'ask',
    candidates: top.map((item) => item.name),
    candidateIds: top.map((item) => item.id),
  };
}
