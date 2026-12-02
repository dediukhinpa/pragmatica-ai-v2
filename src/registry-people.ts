import { plainText, stripNoise } from './kit/domain/supplier-registry';

/**
 * Директор и владельцы со страницы реестра юрлиц (доработки 01.12.2026, ответ 3). Разбирает
 * код, без модели, и только при включённом автосохранении: обычный разбор страницы
 * (`parseRegistryPage`) ФИО по-прежнему не читает.
 *
 * Берутся только полные ФИО с отчеством сразу после подписи руководителя или учредителей.
 * Бывшие, ликвидаторы, управляющие и учредители-компании не берутся. Незнакомый текст
 * завершает список: лучше не найти человека, чем записать постороннего.
 */

export interface RegistryPeople {
  directors: string[];
  owners: string[];
}

/** Больше владельцев не берётся: длинный список чаще означает ошибку разбора. */
export const REGISTRY_OWNERS_MAX = 5;
/** Сколько строк после подписи «Учредители» просматривается. */
const OWNER_LINES_MAX = 20;
/** Сколько строк после подписи руководителя может быть до его имени (должность). */
const DIRECTOR_LINES_MAX = 2;

/** Теги, которые начинают новую строку; остальные (ссылки, span) строку не делят. */
const BLOCK_TAG = new RegExp(
  '</?(?:div|p|li|ul|ol|tr|td|th|table|dl|dd|dt|h[1-6]|section|article|header|footer|br)' +
    '\\b[^>]*>',
  'giu',
);
/** Скрипты целиком, включая JSON-LD: в нём людей не ищем. */
const SCRIPT = /<script\b[\s\S]*?<\/script>/giu;

const NAME_WORD = '(?:[А-ЯЁ][а-яё]+|[А-ЯЁ]{2,})(?:-(?:[А-ЯЁ][а-яё]+|[А-ЯЁ]{2,}))?';
const PATRONYMIC = '(?:[А-ЯЁ][а-яё]*(?:вич|вна|ична|ьич)|[А-ЯЁ]+(?:ВИЧ|ВНА|ИЧНА|ЬИЧ))';
/** Фамилия, имя и отчество в начале строки. */
const FULL_NAME = new RegExp(`^(${NAME_WORD} ${NAME_WORD} ${PATRONYMIC})(?![\\p{L}-])`, 'u');

const DIRECTOR_LABEL =
  /^(?:генеральный директор|директор|руководитель)(?![\p{L}])[\s:–—-]*/iu;
const OWNERS_LABEL = /^учредител[ьи](?![\p{L}])[\s:–—-]*/iu;
/** После подписи «Учредители» может стоять только их число: «(2)». */
const COUNT_ONLY = /^[\s()\d]*$/u;
/** Запись о прошлом или не о директоре: имя рядом с ней не берётся. */
const NOT_CURRENT = new RegExp(
  'бывш|прежн|ранее|предыдущ|истори|исключ|недейств|ликвидат|управляющ|исполняющ|врио|' +
    'и\\.\\s?о\\.|(?<![\\p{L}])(?:до|по)\\s+\\d',
  'iu',
);
/** Отдельная строка с датой окончания: относится к человеку перед ней. */
const ENDED = /^(?:с\s+[\d.]+\s+)?(?:до|по)\s+\d/iu;
/** Строки между учредителями, которые список не прерывают: доля, сумма, ИНН, компания. */
const OWNER_DETAIL =
  /^(?:доля|размер|сумма|инн|с\s+\d|ооо|оао|зао|пао|ао)(?![\p{L}])|^[^\p{L}]*(?:руб\.?|%)?$/iu;

/** Строки страницы: без скриптов, тегов и пустых строк. */
function registryLines(html: string): string[] {
  return stripNoise(html)
    .replace(SCRIPT, ' ')
    .replace(BLOCK_TAG, '\n')
    .split('\n')
    .map((line) => plainText(line))
    .filter((line) => line !== '');
}

/** Полное ФИО в начале строки, если строка не о прошлом. */
function personIn(line: string): string | undefined {
  return NOT_CURRENT.test(line) ? undefined : FULL_NAME.exec(line)?.[1];
}

/** Имя сразу после подписи руководителя; между ними допустима только должность директора. */
function directorAfter(lines: readonly string[], index: number): string | undefined {
  let at = index;
  let rest = (lines[at] ?? '').replace(DIRECTOR_LABEL, '');
  while (rest === '' && at < index + DIRECTOR_LINES_MAX) {
    at += 1;
    rest = (lines[at] ?? '').replace(DIRECTOR_LABEL, '');
  }
  // Другой текст («Ликвидатор ...») не начинается с ФИО, записи о прошлом отсекает `personIn`.
  return ENDED.test(lines[at + 1] ?? '') ? undefined : personIn(rest);
}

/** Имена после подписи «Учредители» до первой незнакомой строки. */
function ownersAfter(lines: readonly string[], index: number): string[] {
  const first = (lines[index] ?? '').replace(OWNERS_LABEL, '');
  const section = [
    ...(COUNT_ONLY.test(first) ? [] : [first]),
    ...lines.slice(index + 1, index + 1 + OWNER_LINES_MAX),
  ];
  const owners: string[] = [];
  for (const line of section) {
    const person = personIn(line);
    if (person !== undefined) {
      owners.push(person);
    } else if (ENDED.test(line) || (OWNER_DETAIL.test(line) && NOT_CURRENT.test(line))) {
      // «Доля 50% до 2019»: владелец перед этой строкой вышел.
      owners.pop();
      break;
    } else if (!OWNER_DETAIL.test(line)) {
      break;
    }
  }
  return owners;
}

const unique = (names: readonly string[]): string[] => [...new Set(names)];

/** Директор и владельцы со страницы; не нашлось или список слишком длинный - пусто. */
export function parseRegistryPeople(html: string): RegistryPeople {
  const lines = registryLines(html);
  const directors = lines.flatMap((line, index) => {
    const found = DIRECTOR_LABEL.test(line) ? directorAfter(lines, index) : undefined;
    return found === undefined ? [] : [found];
  });
  const owners = unique(
    lines.flatMap((line, index) => (OWNERS_LABEL.test(line) ? ownersAfter(lines, index) : [])),
  );
  return {
    directors: unique(directors),
    owners: owners.length > REGISTRY_OWNERS_MAX ? [] : owners,
  };
}
