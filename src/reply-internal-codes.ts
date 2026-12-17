/**
 * Служебные коды не уходят сотруднику (патч .74). Бой prices/2508: модель переписала в ответ
 * свои рассуждения по-русски («no_coordinates - потому что файл не разбирался через …»).
 * Латинская страховка (`reply-language.ts`) их не видит: фраза русская, латиницей в ней только
 * код статуса. Служебные коды (статусы инструментов вида `no_coordinates`) - не речь для
 * сотрудника: предложение с таким кодом убирается, остальной текст не меняется.
 */

/** Служебный код: строчная латиница с «_», не часть имени файла, пути, ссылки или кода. */
const INTERNAL_CODE =
  /(?<![\p{L}\p{N}_./\\@:=#%-])[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?![\p{L}\p{N}_/\\@:=#%-]|\.[\p{L}\p{N}])/u;
/** Ограда блока кода: такие абзацы - данные, их не трогаем. */
const FENCE = /^\s*```/u;
/** Граница предложений: после «.», «!», «?» и перевод строки. */
const SENTENCE_BREAK = /(?<=[.!?…])[ \t]+|\n/u;
/** Код в обратных кавычках или ссылка в предложении: данные, не рассуждение. */
const DATA_MARK = /`|https?:\/\/|www\./u;

/** Журнал страховки: только числа. */
export type InternalCodesLog = (event: string, fields: Record<string, number>) => void;

/** Предложение содержит служебный код, которого сотрудник не называл сам. */
function hasInternalCode(sentence: string, request: string): boolean {
  if (DATA_MARK.test(sentence)) return false;
  const found = sentence.match(new RegExp(INTERNAL_CODE.source, 'gu')) ?? [];
  return found.some((code) => !request.includes(code));
}

/**
 * Текст без предложений со служебными кодами. Блоки кода не меняются. Если убрано всё, текст
 * остаётся как был (пустой ответ хуже непонятного; его заменит страховка пустого ответа).
 * Без находок возвращается то же значение.
 */
export function dropInternalCodeSentences(
  text: string,
  request: string,
  log?: InternalCodesLog,
): string {
  let fenced = false;
  let dropped = 0;
  const lines = text.split('\n').map((line) => {
    if (FENCE.test(line)) {
      fenced = !fenced;
      return line;
    }
    if (fenced || !INTERNAL_CODE.test(line)) return line;
    const kept = line.split(SENTENCE_BREAK).filter((sentence) => {
      const bad = hasInternalCode(sentence, request);
      if (bad) dropped += 1;
      return !bad;
    });
    return kept.join(' ');
  });
  if (dropped === 0) return text;
  // Строка, ставшая пустой, уходит вместе с лишним пустым абзацем.
  const result = lines.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
  if (result === '') return text;
  try {
    log?.('reply_internal_code_dropped', {
      sentences: dropped,
      chars: text.length - result.length,
    });
  } catch {
    // Журнал не должен ломать ответ.
  }
  return result;
}
