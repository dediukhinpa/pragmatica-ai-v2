/*
 * Сопоставление исходного текста и текста после маскирования (patch-145). Псевдонимизатор и
 * локальная очистка меняют только найденные фрагменты на метки (`[PERSON_3]`, `[ФИО]`), всё
 * остальное остаётся побайтно. Поэтому куски между метками - точные подстроки исходника, и по
 * ним восстанавливается, какие фрагменты исходника заменены и меткой какого вида. Без сети и
 * базы: проверяется тестом.
 */

/** Заменённый фрагмент исходного текста: позиции в исходнике и вид метки. */
export interface ReplacedSpan {
  start: number;
  end: number;
  /** Вид метки: `PERSON`, `PHONE`... у псевдонимизатора, `fio`, `phone`... у очистки. */
  type: string;
}

/** Метка псевдонимизатора: `[ВИД_N]` или `[ВИД_N|падеж]` (service.py LABEL_RE). */
export const PSEUDONYMIZER_TOKEN = /\[([A-Z]+)_\d+(?:\|[a-z]+)?\]/g;

/** Пометки локальной очистки `sanitizeWebPageText` (web-page-sanitize.ts, MARK). */
export const SANITIZE_MARK = /\[(телефон|почта|ФИО|адрес)\]/g;

/** Вид пометки очистки -> вид в счёте (как `WebPiiKind`). */
const SANITIZE_KIND: Readonly<Record<string, string>> = {
  телефон: 'phone',
  почта: 'email',
  ФИО: 'fio',
  адрес: 'address',
};

/** Вид метки по совпадению шаблона: у очистки - код вида, у псевдонимизатора - как есть. */
function typeOf(match: RegExpMatchArray): string {
  const raw = match[1] ?? '';
  return SANITIZE_KIND[raw] ?? raw;
}

/**
 * Заменённые фрагменты исходника. Куски маскированного текста между метками ищутся в исходнике
 * по порядку; промежуток между концом предыдущего куска и началом следующего - фрагмент под
 * меткой. Несколько меток подряд без текста между ними делят один промежуток: он засчитывается
 * каждой из них (границу внутри промежутка восстановить нельзя). Кусок не нашёлся - тексты не
 * соответствуют друг другу (сервис изменил что-то кроме фрагментов): исключение, замер такой
 * текст не считает.
 *
 * @param original Исходный текст.
 * @param masked Текст после маскирования.
 * @param marks Шаблон меток (глобальный).
 */
export function replacedSpans(original: string, masked: string, marks: RegExp): ReplacedSpan[] {
  const flags = marks.flags.includes('g') ? marks.flags : `${marks.flags}g`;
  const pattern = new RegExp(marks.source, flags);
  const matches = [...masked.matchAll(pattern)];
  if (matches.length === 0) {
    if (original !== masked) throw new Error('align_mismatch');
    return [];
  }
  const spans: ReplacedSpan[] = [];
  let cursor = 0;
  let maskedPos = 0;
  let pendingTypes: string[] = [];
  const flush = (end: number): void => {
    for (const type of pendingTypes) spans.push({ start: cursor, end, type });
    pendingTypes = [];
  };
  for (const match of matches) {
    const index = match.index ?? 0;
    const literal = masked.slice(maskedPos, index);
    if (literal !== '' || pendingTypes.length === 0) {
      const found = original.indexOf(literal, cursor);
      if (found < 0) throw new Error('align_mismatch');
      if (pendingTypes.length > 0) flush(found);
      else if (found !== cursor) throw new Error('align_mismatch');
      cursor = found + literal.length;
    }
    pendingTypes.push(typeOf(match));
    maskedPos = index + match[0].length;
  }
  const tail = masked.slice(maskedPos);
  if (!original.endsWith(tail) || original.length - tail.length < cursor) {
    throw new Error('align_mismatch');
  }
  flush(original.length - tail.length);
  return spans;
}
