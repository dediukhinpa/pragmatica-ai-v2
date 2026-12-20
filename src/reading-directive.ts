/**
 * Пометка прочитанной реплики (D19): модель читает смысл реплики, а режимы поиска, город и бюджет
 * записывает код. Пометка (в том числе пустая) - короткая строка в нижнем регистре, которую код
 * дописывает к тексту
 * реплики перед записью слов сотрудника: `[режимы интернет=вкл база=откл ...]`. Модуль без
 * зависимостей: им пользуются распознаватель режимов, критерии и сам разбор реплики. Пометка
 * ставится только после проверки ответа модели; текста модели в ней нет, только коды и числа.
 */

/** Что сделать с режимом: включить, снять; не названо - поля в пометке нет. */
export type DirectiveSetting = 'set' | 'release';

/** Разобранная пометка. */
export interface ReadingDirective {
  web?: DirectiveSetting | undefined;
  base?: DirectiveSetting | undefined;
  cityOnly?: DirectiveSetting | undefined;
  madeToOrderOnly?: DirectiveSetting | undefined;
  /** Город справочника (подпись цели), нужный сотруднику. */
  place?: string | undefined;
  /** Бюджет за единицу, ₽. */
  budget?: number | undefined;
  /** Города, которые сотрудник исключил: словарное правило не делает их нужными. */
  excluded?: readonly string[] | undefined;
  /**
   * Модель не ответила вовремя: режимы ставятся только по однозначной словарной фразе, город с
   * отказом («не надо») не записывается, спорное остаётся как было.
   */
  fallback?: boolean | undefined;
}

/** Пометка запасного пути: модель не ответила. */
export const FALLBACK_MARK = '[режимы запас]';
const DIRECTIVE = /\[режимы([^\]]*)\]/u;
const WORDS: Readonly<Record<string, DirectiveSetting>> = { вкл: 'set', откл: 'release' };
const WORD_OF: Readonly<Record<DirectiveSetting, string>> = { set: 'вкл', release: 'откл' };
const FIELDS: ReadonlyArray<readonly [keyof ReadingDirective, string]> = [
  ['web', 'интернет'],
  ['base', 'база'],
  ['cityOnly', 'город'],
  ['madeToOrderOnly', 'заказ'],
];

/** Строка пометки; нет ни одного поля - пустая строка. */
export function directiveText(directive: ReadingDirective): string {
  const parts: string[] = [];
  if (directive.fallback === true) return FALLBACK_MARK;
  for (const [key, label] of FIELDS) {
    const value = directive[key] as DirectiveSetting | undefined;
    if (value !== undefined) parts.push(`${label}=${WORD_OF[value]}`);
  }
  if (directive.place !== undefined) {
    parts.push(`место=${directive.place.toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, '_')}`);
  }
  if (directive.budget !== undefined) parts.push(`бюджет=${directive.budget}`);
  if (directive.excluded !== undefined && directive.excluded.length > 0) {
    const names = directive.excluded.map((name) =>
      name.toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, '_'),
    );
    parts.push(`исключено=${names.join(',')}`);
  }
  // Пустая пометка тоже значима: модель прочитала реплику и режимов в ней не нашла.
  return `[режимы${parts.length === 0 ? '' : ` ${parts.join(' ')}`}]`;
}

/** Пометка в тексте; нет - `undefined` (тогда режимы читают словарные правила). */
export function directiveIn(text: string): ReadingDirective | undefined {
  const match = DIRECTIVE.exec(text);
  if (match === null) return undefined;
  const out: ReadingDirective = {};
  for (const item of (match[1] ?? '').trim().split(/\s+/u)) {
    const [key = '', value = ''] = item.split('=');
    if (key === 'запас') {
      out.fallback = true;
      continue;
    }
    const field = FIELDS.find(([, label]) => label === key)?.[0];
    if (field !== undefined) {
      Object.assign(out, { [field]: WORDS[value] });
    } else if (key === 'место' && value !== '') {
      out.place = value.replaceAll('_', ' ');
    } else if (key === 'бюджет' && Number.isFinite(Number(value))) {
      out.budget = Number(value);
    } else if (key === 'исключено' && value !== '') {
      out.excluded = value.split(',').map((name) => name.replaceAll('_', ' '));
    }
  }
  return out;
}
