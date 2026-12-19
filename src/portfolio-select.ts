import { isSecretFilePath } from './secret-file-guard';

/**
 * Отбор файлов диска К для портфолио поставщиков (разбор 19.12). Чистые функции, диск не
 * читается. Берётся презентация (pptx, ppt, key, odp) и PDF с признаком портфолио в имени файла
 * или его папки (презентация, каталог, портфолио, коллекция, бренд, новинки и т. п.); PDF без
 * признака - «спорно», в загрузку не идёт. Никогда не берутся документы учёта и личные
 * (паспорт, реквизиты, счёт, акт, УПД, устав, доверенность, лицензия, контракт, оферта, резюме и
 * т. п.), а также служебные документы: сертификатов, договоров и соглашений, прайсов,
 * требований к макету, цветов,
 * отчётов, временных файлов Office, архивных папок. Копии и старые годы отбрасываются, если
 * рядом лежит оригинал или новая версия. Корни `zakupki` и `sait` не берутся вовсе: оттуда
 * файлы идут только отдельной командой по одной папке (решение владельца D6).
 */

/** Расширения, которые вообще рассматриваются (PDF и презентации). */
const CANDIDATE_EXTS: ReadonlySet<string> = new Set(['pdf', 'pptx', 'ppt', 'key', 'odp']);
/** Корни диска, откуда автоматически ничего не берётся. */
const EXCLUDED_ROOTS: ReadonlySet<string> = new Set(['zakupki', 'sait']);
/** Наименьшее число букв в имени, чтобы оно «называло» файл. */
const MIN_NAME_LETTERS = 3;
/** Век для двузначного года в дате «01.02.24». */
const CENTURY_BASE = 2000;
/** Вес месяца при сравнении полных дат: месяц важнее дня. */
const MONTH_WEIGHT = 32;

const OFFICE_LOCK_RE = /^~\$/u;
const CERTIFICATE_RE = /сертифик|certificate|товарн\p{L}* знак/iu;
const CONTRACT_RE = /договор|соглашен|contract|agreement/iu;
const PRICE_RE = /прайс|price/iu;
const PRESENTATION_RE = /презентац|presentation|портфолио|portfolio/iu;
const LAYOUT_RE = /макет/iu;
const COLOR_RE = /(?<![\p{L}])цвет(?:а|ов|ам|ами|ах)?(?![\p{L}])/iu;
const REPORT_RE = /отчет|report/iu;
const MANUAL_RE = /инструкц|manual/iu;
/** Документы учёта и личные документы: в портфолио не берутся никогда. */
const ACCOUNTING_RE = new RegExp(
  [
    'паспорт', 'снилс', 'реквизит', 'доверенност', 'свидетельств', 'егрюл', 'егрип', 'выписк',
    'декларац', 'контракт', 'оферт', 'согласи', 'резюме', 'спецификац', 'устав', 'лиценз',
    '(?<![\\p{L}])(?:инн|огрн|упд|акт|акты|сч[её]т|сч[её]та|сч[её]тов)(?![\\p{L}])',
  ].join('|'),
  'iu',
);
/** Те же документы по имени папки (без слов, часто встречающихся в названиях ассортимента). */
const ACCOUNTING_FOLDER_RE = new RegExp(
  [
    'паспорт', 'снилс', 'реквизит', 'доверенност', 'свидетельств', 'егрюл', 'егрип', 'выписк',
    'декларац', 'оферт', 'резюме', 'спецификац',
  ].join('|'),
  'iu',
);
/**
 * Служебные документы, оформленные презентацией или PDF: карточка предприятия, анкета, сканы,
 * коммерческое предложение, обучение, скрипт продаж и т. п. Такой файл - «спорно», не загрузка.
 */
const SERVICE_DOC_RE = new RegExp(
  [
    'карточк', 'анкет', 'коммерческ', 'обучен', 'скрипт', 'регламент', 'протокол',
    'тендер', 'заявк', 'документ',
    '(?<![\\p{L}])скан(?:ы|ов|ер|ировани\\p{L}*)?(?![\\p{L}])',
    '(?<![\\p{L}])(?:кп|тз|нда)(?![\\p{L}])',
  ].join('|'),
  'iu',
);
/** Признаки портфолио в имени файла PDF или его папки. */
const PORTFOLIO_SIGN_RE = new RegExp(
  [
    'презентац', 'presentation', 'каталог', 'catalog', 'портфолио', 'portfolio', 'коллекц',
    'collection', 'lookbook', 'лукбук', 'бренд', 'brand', 'новинк', 'ассортимент', 'буклет',
    'brochure', 'о компании', 'about',
  ].join('|'),
  'iu',
);
/** Презентации по самому расширению: файл - презентация, слова в имени не нужны. */
const PRESENTATION_EXTS: ReadonlySet<string> = new Set(['pptx', 'ppt', 'key', 'odp']);
const SERVICE_NAME_RE = /^(?:scan|скан|img|dsc|doc|image|photo)[\d _-]*$/iu;
const ARCHIVE_RE = /архив|archive|устарев|(?<![\p{L}])(?:старые|старое|старый|old)(?![\p{L}])/iu;
const COPY_RE = /(?<![\p{L}])(?:копия|copy)(?![\p{L}])|\(\d{1,2}\)\s*$/iu;
const YEAR_RE = /(?<!\d)(20\d{2})(?!\d)/gu;
const SHORT_DATE_RE = /(?<!\d)(\d{1,2})[._-](\d{1,2})[._-](\d{2})(?!\d)/gu;
const FULL_DATE_RE = /(?<!\d)(\d{1,2})[._-](\d{1,2})[._-](20\d{2})(?!\d)/gu;
const DIGITS_RE = /\d+/gu;
const NON_LETTER_RE = /[^\p{L}]+/gu;

/** Решение по одному файлу. */
export type FileVerdict =
  | { take: true }
  | { take: false; reason: string; doubtful?: true | undefined };

const normalizeText = (text: string): string => text.toLowerCase().replace(/ё/gu, 'е');
const parts = (path: string): string[] =>
  path
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part !== '');
const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
};
const stemOf = (name: string): string => {
  const ext = extensionOf(name);
  return ext === '' ? name : name.slice(0, -(ext.length + 1));
};

/** Расширение у файла из числа рассматриваемых (PDF и презентации). */
export function isCandidateExtension(path: string): boolean {
  const name = parts(path).at(-1) ?? '';
  return CANDIDATE_EXTS.has(extensionOf(name));
}

/** Причина отказа по имени файла или `null`. */
function fileNameReason(name: string): string | null {
  const stem = normalizeText(stemOf(name));
  if (OFFICE_LOCK_RE.test(name)) return 'временный файл «~$»';
  if (CERTIFICATE_RE.test(stem)) return 'сертификат';
  if (CONTRACT_RE.test(stem)) return 'договор или соглашение';
  if (PRICE_RE.test(stem) && !PRESENTATION_RE.test(stem)) return 'прайс';
  if (LAYOUT_RE.test(stem)) return 'требования к макету';
  if (COLOR_RE.test(stem)) return 'цвета';
  if (REPORT_RE.test(stem)) return 'отчёт';
  if (MANUAL_RE.test(stem)) return 'инструкция';
  if (ACCOUNTING_RE.test(stem)) return 'документ учёта или личный документ';
  if (SERVICE_NAME_RE.test(stem)) return 'служебное имя файла';
  const letters = stem.match(/\p{L}/gu)?.length ?? 0;
  if (letters < MIN_NAME_LETTERS) return 'в имени нет слов';
  return null;
}

/** Причина отказа по имени папки или `null`. */
function folderReason(folder: string): string | null {
  const text = normalizeText(folder);
  if (ARCHIVE_RE.test(text)) return 'архивная папка';
  if (CERTIFICATE_RE.test(text)) return 'папка сертификатов';
  if (CONTRACT_RE.test(text)) return 'папка договоров';
  if (REPORT_RE.test(text)) return 'папка отчётов';
  if (LAYOUT_RE.test(text)) return 'папка макетов';
  if (ACCOUNTING_FOLDER_RE.test(text)) return 'папка документов учёта';
  return null;
}

/** Решение по одному файлу без сравнения с соседями (копии и годы - `selectPortfolioFiles`). */
export function portfolioFileVerdict(path: string): FileVerdict {
  const all = parts(path);
  const name = all.at(-1) ?? '';
  if (!CANDIDATE_EXTS.has(extensionOf(name))) {
    return { take: false, reason: 'не PDF и не презентация' };
  }
  const root = normalizeText(all[0] ?? '');
  if (EXCLUDED_ROOTS.has(root)) {
    return { take: false, reason: `корень ${root}: только отдельной командой` };
  }
  if (isSecretFilePath(path)) return { take: false, reason: 'секретный файл' };
  const byName = fileNameReason(name);
  if (byName !== null) return { take: false, reason: byName };
  for (const folder of all.slice(0, -1)) {
    const byFolder = folderReason(folder);
    if (byFolder !== null) return { take: false, reason: byFolder };
  }
  // Презентация берётся по расширению; PDF - только с признаком портфолио в имени файла или
  // его папки, неясное идёт в «спорно» и не загружается.
  if (SERVICE_DOC_RE.test(normalizeText(stemOf(name)))) {
    return { take: false, doubtful: true, reason: 'спорно: имя похоже на служебный документ' };
  }
  if (PRESENTATION_EXTS.has(extensionOf(name))) return { take: true };
  const near = normalizeText(`${stemOf(name)} ${all.at(-2) ?? ''}`);
  if (PORTFOLIO_SIGN_RE.test(near)) return { take: true };
  return { take: false, doubtful: true, reason: 'спорно: PDF без признаков портфолио в имени' };
}

/** Версия файла для сравнения: год, затем месяц и день полной даты. */
interface Version {
  year: number;
  day: number;
}

function versionOf(name: string): Version {
  const stem = stemOf(name);
  let year = 0;
  let day = 0;
  const bump = (y: number, month: number, dayOfMonth: number): void => {
    const order = month * MONTH_WEIGHT + dayOfMonth;
    if (y > year || (y === year && order > day)) {
      year = y;
      day = order;
    }
  };
  for (const found of stem.matchAll(FULL_DATE_RE)) {
    bump(Number(found[3]), Number(found[2]), Number(found[1]));
  }
  for (const found of stem.matchAll(SHORT_DATE_RE)) {
    bump(CENTURY_BASE + Number(found[3]), Number(found[2]), Number(found[1]));
  }
  for (const found of stem.matchAll(YEAR_RE)) bump(Number(found[1]), 0, 0);
  return { year, day };
}

/** Ключ «того же файла разных лет и копий»: имя без дат, цифр, пометок копии и знаков. */
function sameFileKey(name: string): string {
  return normalizeText(stemOf(name))
    .replace(COPY_RE, ' ')
    .replace(DIGITS_RE, ' ')
    .replace(NON_LETTER_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Решения по всем путям. Файлы одной папки с одним ключом имени: копия отбрасывается, если есть
 * оригинал; из версий разных лет остаётся самая новая (без года - самая старая).
 */
export function selectPortfolioFiles(paths: readonly string[]): Map<string, FileVerdict> {
  const verdicts = new Map<string, FileVerdict>();
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const verdict = portfolioFileVerdict(path);
    verdicts.set(path, verdict);
    if (!verdict.take) continue;
    const all = parts(path);
    const name = all.at(-1) ?? '';
    const key = `${all.slice(0, -1).join('/')}\u0000${sameFileKey(name)}`;
    groups.set(key, [...(groups.get(key) ?? []), path]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const nameOf = (path: string): string => parts(path).at(-1) ?? '';
    const originals = group.filter((path) => !COPY_RE.test(normalizeText(stemOf(nameOf(path)))));
    const pool = originals.length > 0 ? originals : group;
    for (const path of group) {
      if (!pool.includes(path)) {
        verdicts.set(path, { take: false, reason: 'копия, оригинал лежит рядом' });
      }
    }
    const versions = pool.map((path) => ({ path, version: versionOf(nameOf(path)) }));
    const newest = versions.reduce((best, item) =>
      item.version.year > best.year ||
      (item.version.year === best.year && item.version.day > best.day)
        ? item.version
        : best,
    versions[0]?.version ?? { year: 0, day: 0 });
    for (const { path, version } of versions) {
      if (version.year === newest.year && version.day === newest.day) continue;
      const label = version.year === 0 ? 'без даты' : String(version.year);
      verdicts.set(path, { take: false, reason: `старая версия (${label}), есть новее` });
    }
  }
  return verdicts;
}
