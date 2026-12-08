import { plainText, stripNoise } from '../../src/kit/domain/supplier-registry';
import {
  REGISTRY_OWNERS_MAX,
  parseRegistryPeople,
  type RegistryPeople,
} from '../../src/registry-people';

/*
 * Диагностический разбор людей со страницы реестра (patch-143, Z1): те же правила, что у
 * `parseRegistryPeople` (src/registry-people.ts), но с причиной каждого отказа. Итоговое
 * поведение разбора не меняется: принятые люди для счёта берутся из самого `parseRegistryPeople`,
 * а здесь правила повторены, чтобы назвать причину. Расхождение копии с оригиналом видно в
 * отчёте (`parityMismatches`) и ловится тестом паритета на синтетике.
 *
 * Копия, а не правка src/registry-people.ts: сверка идёт против ТЕКУЩЕГО образа app, где
 * правил с причинами нет, а монтируется только каталог eval/registry-check.
 */

/** Причины отказа. */
export const REJECT_REASONS = [
  /** запись о прошлом: «бывший», «до 2019», «исключён» */
  'former',
  /** не руководитель: ликвидатор, управляющий, и.о., врио */
  'other_role',
  /** юрлицо вместо человека (учредитель-компания, управляющая организация) */
  'company',
  /** похоже на человека, но не полное ФИО (инициалы, без отчества, латиница) */
  'not_full_name',
  /** учредителей больше REGISTRY_OWNERS_MAX - список отброшен целиком */
  'too_many',
  /** незнакомая строка прервала список, а полное ФИО после неё есть (или у директора) */
  'unknown_line',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

/** Отказ: причина и строка (строка - только в файл людей, не в вывод). */
export interface Rejection {
  reason: RejectReason;
  text: string;
}

/** Итог диагностического разбора страницы. */
export interface PeopleDiagnosis {
  /** Итог настоящего `parseRegistryPeople` - по нему идёт счёт. */
  people: RegistryPeople;
  /** Что приняла копия правил; должно совпадать с `people`. */
  replica: RegistryPeople;
  /** Сколько подписей руководителя и учредителей нашлось на странице. */
  directorLabels: number;
  ownerLabels: number;
  /** Отказы без повторов (причина + строка). */
  rejected: Rejection[];
}

/* Правила - копия src/registry-people.ts (cdf8d20, подписи - Z2). Меняются только вместе с ним. */
const OWNER_LINES_MAX = 20;
const DIRECTOR_LINES_MAX = 2;
const BLOCK_TAG = new RegExp(
  '</?(?:div|p|li|ul|ol|tr|td|th|table|dl|dd|dt|h[1-6]|section|article|header|footer|br)' +
    '\\b[^>]*>',
  'giu',
);
const SCRIPT = /<script\b[\s\S]*?<\/script>/giu;
const NAME_WORD = '(?:[А-ЯЁ][а-яё]+|[А-ЯЁ]{2,})(?:-(?:[А-ЯЁ][а-яё]+|[А-ЯЁ]{2,}))?';
const PATRONYMIC = '(?:[А-ЯЁ][а-яё]*(?:вич|вна|ична|ьич)|[А-ЯЁ]+(?:ВИЧ|ВНА|ИЧНА|ЬИЧ))';
const FULL_NAME = new RegExp(`^(${NAME_WORD} ${NAME_WORD} ${PATRONYMIC})(?![\\p{L}-])`, 'u');
// Подписи руководителя - как DIRECTOR_TITLES в src/registry-people.ts (patch-143 Z2).
const DIRECTOR_TITLES = [
  'генеральный директор',
  'председатель правления',
  'президент',
  'директор',
  'руководитель',
];
const TITLE = `(?:${DIRECTOR_TITLES.join('|')})`;
const DIRECTOR_LABEL = new RegExp(
  `^${TITLE}(?:\\s*[,–—-]\\s*${TITLE})*(?![\\p{L}])[\\s:–—-]*`,
  'iu',
);
const OWNERS_LABEL = /^учредител[ьи](?![\p{L}])[\s:–—-]*/iu;
const COUNT_ONLY = /^[\s()\d]*$/u;
const NOT_CURRENT = new RegExp(
  'бывш|прежн|ранее|предыдущ|истори|исключ|недейств|ликвидат|управляющ|исполняющ|врио|' +
    'и\\.\\s?о\\.|(?<![\\p{L}])(?:до|по)\\s+\\d',
  'iu',
);
const ENDED = /^(?:с\s+[\d.]+\s+)?(?:до|по)\s+\d/iu;
const OWNER_DETAIL =
  /^(?:доля|размер|сумма|инн|с\s+\d|ооо|оао|зао|пао|ао)(?![\p{L}])|^[^\p{L}]*(?:руб\.?|%)?$/iu;

/* Только для причин (на принятие не влияют). */
/** Не руководитель (часть NOT_CURRENT); остальное в NOT_CURRENT - запись о прошлом. */
const OTHER_ROLE = /ликвидат|управляющ|исполняющ|врио|и\.\s?о\./iu;
/** Юрлицо: организационная форма, полное название формы или кавычки. */
const COMPANY = new RegExp(
  '^(?:ооо|оао|зао|пао|ао|нао|ип)(?![\\p{L}])|^(?:общество|акционерн|публичн|товарищ|' +
    'кооператив|некоммерч|государств|муниципальн|федеральн|российская федерация)|[«"]',
  'iu',
);
/** Похоже на человека: фамилия и инициалы, фамилия и имя без отчества, латиница. */
const PARTIAL_NAME = new RegExp(
  '^[А-ЯЁ][а-яё]+(?:-[А-ЯЁ][а-яё]+)?\\s+(?:[А-ЯЁ]\\.\\s?(?:[А-ЯЁ]\\.)?|[А-ЯЁ][а-яё]+)' +
    '(?:\\s|$)|^[A-Z][a-z]+\\s+[A-Z][a-z]+(?:\\s|$)',
  'u',
);
/** Предел строки отказа в файле людей, знаков. */
const REJECTION_TEXT_MAX = 120;

function registryLines(html: string): string[] {
  return stripNoise(html)
    .replace(SCRIPT, ' ')
    .replace(BLOCK_TAG, '\n')
    .split('\n')
    .map((line) => plainText(line))
    .filter((line) => line !== '');
}

function personIn(line: string): string | undefined {
  return NOT_CURRENT.test(line) ? undefined : FULL_NAME.exec(line)?.[1];
}

/** Причина для строки «не текущая запись»: роль или прошлое. */
function notCurrentReason(line: string): RejectReason {
  return OTHER_ROLE.test(line) ? 'other_role' : 'former';
}

/** Причина для строки без принятого человека; undefined - строка ничего не говорит. */
function lineReason(line: string): RejectReason | undefined {
  if (FULL_NAME.test(line) && NOT_CURRENT.test(line)) return notCurrentReason(line);
  if (NOT_CURRENT.test(line) && (PARTIAL_NAME.test(line) || OTHER_ROLE.test(line))) {
    return notCurrentReason(line);
  }
  if (COMPANY.test(line)) return 'company';
  if (PARTIAL_NAME.test(line)) return 'not_full_name';
  return undefined;
}

/** Итог по одной подписи руководителя: принятое имя или причина отказа. */
interface DirectorVerdict {
  name?: string;
  rejection?: Rejection;
}

function directorVerdict(lines: readonly string[], index: number): DirectorVerdict {
  let at = index;
  let rest = (lines[at] ?? '').replace(DIRECTOR_LABEL, '');
  while (rest === '' && at < index + DIRECTOR_LINES_MAX) {
    at += 1;
    rest = (lines[at] ?? '').replace(DIRECTOR_LABEL, '');
  }
  if (rest === '') return {};
  const ended = ENDED.test(lines[at + 1] ?? '');
  const person = personIn(rest);
  if (person !== undefined) {
    return ended ? { rejection: { reason: 'former', text: person } } : { name: person };
  }
  return { rejection: { reason: lineReason(rest) ?? 'unknown_line', text: rest } };
}

/** Итог по одной подписи учредителей: принятые имена и отказы. */
interface OwnersVerdict {
  names: string[];
  rejected: Rejection[];
}

/** Есть ли полное ФИО (не о прошлом) после строки-стопа до следующей подписи. */
function nameFollows(section: readonly string[], from: number): boolean {
  for (const line of section.slice(from)) {
    if (DIRECTOR_LABEL.test(line) || OWNERS_LABEL.test(line)) return false;
    if (personIn(line) !== undefined) return true;
  }
  return false;
}

function ownersVerdict(lines: readonly string[], index: number): OwnersVerdict {
  const first = (lines[index] ?? '').replace(OWNERS_LABEL, '');
  const section = [
    ...(COUNT_ONLY.test(first) ? [] : [first]),
    ...lines.slice(index + 1, index + 1 + OWNER_LINES_MAX),
  ];
  const names: string[] = [];
  const rejected: Rejection[] = [];
  for (const [at, line] of section.entries()) {
    const person = personIn(line);
    if (person !== undefined) {
      names.push(person);
    } else if (ENDED.test(line) || (OWNER_DETAIL.test(line) && NOT_CURRENT.test(line))) {
      const gone = names.pop();
      if (gone !== undefined) rejected.push({ reason: 'former', text: gone });
      break;
    } else if (!OWNER_DETAIL.test(line)) {
      const reason = lineReason(line);
      if (reason !== undefined) rejected.push({ reason, text: line });
      else if (nameFollows(section, at + 1)) rejected.push({ reason: 'unknown_line', text: line });
      break;
    } else if (COMPANY.test(line)) {
      // «ООО ...» - строка подробностей: список не прерывает, но учредитель-компания не берётся.
      rejected.push({ reason: 'company', text: line });
    }
  }
  return { names, rejected };
}

const unique = (names: readonly string[]): string[] => [...new Set(names)];

/** Одинаковы ли два итога разбора (порядок важен: копия повторяет порядок оригинала). */
export function samePeople(left: RegistryPeople, right: RegistryPeople): boolean {
  const same = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((value, index) => value === b[index]);
  return same(left.directors, right.directors) && same(left.owners, right.owners);
}

/** Диагностический разбор: люди по `parseRegistryPeople` и причины отказов по копии правил. */
export function diagnoseRegistryPeople(html: string): PeopleDiagnosis {
  const lines = registryLines(html);
  const directors: string[] = [];
  const rejected: Rejection[] = [];
  const directorMisses: Rejection[] = [];
  let directorLabels = 0;
  let ownerLabels = 0;
  const ownerNames: string[] = [];
  lines.forEach((line, index) => {
    if (DIRECTOR_LABEL.test(line)) {
      directorLabels += 1;
      const verdict = directorVerdict(lines, index);
      if (verdict.name !== undefined) directors.push(verdict.name);
      else if (verdict.rejection?.reason === 'unknown_line') directorMisses.push(verdict.rejection);
      else if (verdict.rejection !== undefined) rejected.push(verdict.rejection);
    }
    if (OWNERS_LABEL.test(line)) {
      ownerLabels += 1;
      const verdict = ownersVerdict(lines, index);
      ownerNames.push(...verdict.names);
      rejected.push(...verdict.rejected);
    }
  });
  // Незнакомая строка у подписи руководителя - причина, только если директор не найден вовсе:
  // подпись встречается и в меню, и в описаниях, где имени нет.
  if (directors.length === 0) rejected.push(...directorMisses);
  const owners = unique(ownerNames);
  if (owners.length > REGISTRY_OWNERS_MAX) {
    rejected.push({ reason: 'too_many', text: owners.join('; ') });
  }
  const replica: RegistryPeople = {
    directors: unique(directors),
    owners: owners.length > REGISTRY_OWNERS_MAX ? [] : owners,
  };
  const seen = new Set<string>();
  const distinct = rejected.filter((item) => {
    const key = `${item.reason}\u0000${item.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    people: parseRegistryPeople(html),
    replica,
    directorLabels,
    ownerLabels,
    rejected: distinct.map((item) => ({
      reason: item.reason,
      text: item.text.slice(0, REJECTION_TEXT_MAX),
    })),
  };
}

/** Число отказов по причинам (все причины - ключи, в том числе нулевые). */
export function countReasons(rejected: readonly Rejection[]): Record<RejectReason, number> {
  const counts = Object.fromEntries(REJECT_REASONS.map((reason) => [reason, 0])) as Record<
    RejectReason,
    number
  >;
  for (const item of rejected) counts[item.reason] += 1;
  return counts;
}
