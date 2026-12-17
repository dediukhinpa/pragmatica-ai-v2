/**
 * Рассуждения модели не уходят сотруднику (патч .74). Бой prices/2508: модель переписала в
 * ответ свои рассуждения по-русски («no_coordinates - потому что файл не разбирался через
 * stagePriceRows… Скажу: …»). Латинская страховка (`reply-language.ts`) их не видит: фраза
 * русская. Признак рассуждения: служебный код статуса (`no_coordinates`), имя инструмента или имя
 * поля (`supplierId`, `fileHash`) - сотруднику они не нужны. Проверка идёт ДО замены имён
 * инструментов (`scrubToolNames`).
 */
import { hasToolName } from './tool-name-scrub';

/** Служебный код: строчная латиница с «_», не часть имени файла, пути, ссылки или кода. */
const INTERNAL_CODE = new RegExp(
  '(?<![\\p{L}\\p{N}_./\\\\@:=#%-])[a-z][a-z0-9]*(?:_[a-z0-9]+)+' +
    '(?![\\p{L}\\p{N}_/\\\\@:=#%-]|\\.[\\p{L}\\p{N}])',
  'gu',
);
/** Имя поля в camelCase: supplierId, fileHash, diffHash. */
const FIELD_NAME = /(?<![A-Za-z0-9_/.=?&#-])[a-z][a-z0-9]*(?:Ids?|Hash)(?![A-Za-z0-9_/.=?&#-])/u;
/** Ограда блока кода. */
const FENCE = /^\s*```/u;
/** Граница предложений: после «.», «!», «?», «…» и перевод строки. */
const SENTENCE_BREAK = /(?<=[.!?…])[ \t]+|\n/u;
/** Код в обратных кавычках или ссылка: данные, не рассуждение. */
const DATA_MARK = /`|https?:\/\/|www\./u;
/** «Скажу: …» - после этого слова идёт то, что модель хотела сказать сотруднику. */
const SAY_MARK = /(?:^|[.!?…]\s+)(?:Скажу|Отвечу|Напишу|Ответ)\s*:\s*/u;
/** Фразы модели о себе и о своём плане: сотруднику не нужны. */
const SELF_TALK: readonly RegExp[] = [
  /(?:^|\s)я\s+(?:должен|должна|использую|попробую|создам|сначала|предложу)(?![\p{L}])/iu,
  /согласи[ея]\s+сотрудника/iu,
  /(?:^|\s)он\s+явно\s+просит/iu,
  /^\s*Жду\s+ответа/iu,
];
/** Слово кириллицей: по ним видно содержательное предложение. */
const CYRILLIC_WORD = /[А-Яа-яЁё]{3,}/gu;
/** Сколько слов делает предложение содержательным. */
const MIN_WORDS = 3;

/** Скобка или слово перед кодом: «(no_price)», «статус unknown_column» уходят вместе с кодом. */
const CODE_LEAD = '(?:\\(\\s*|(?:статус(?:е|ом)?|код(?:ом)?|ошибк[аиу])\\s+)';

/** Итог очистки. */
export interface ReasoningCut {
  text: string;
  /** Признаки рассуждения были. */
  found: boolean;
  /** После очистки нет ни одной содержательной фразы: нужен повтор хода. */
  empty: boolean;
}

/** Журнал страховки: только числа. */
export type InternalCodesLog = (event: string, fields: Record<string, number>) => void;

/** Служебный код статуса в предложении (сотруднику не нужен нигде). */
function hasCode(sentence: string, request: string): boolean {
  if (DATA_MARK.test(sentence)) return false;
  return (sentence.match(INTERNAL_CODE) ?? []).some((code) => !request.includes(code));
}

/** Имя инструмента или поля: одно такое упоминание - оговорка (его заменит `scrubToolNames`). */
function hasName(sentence: string, request: string): boolean {
  if (DATA_MARK.test(sentence)) return false;
  const field = sentence.match(FIELD_NAME)?.[0];
  return hasToolName(sentence) || (field !== undefined && !request.includes(field));
}

const isSelfTalk = (sentence: string): boolean => SELF_TALK.some((rule) => rule.test(sentence));
const isSubstantive = (sentence: string): boolean =>
  (sentence.match(CYRILLIC_WORD)?.length ?? 0) >= MIN_WORDS;

/** Строка списка или таблицы: одна фраза целиком («1. Ромашка, Москва.»). */
const LIST_LINE = /^\s*(?:\d+[.)]\s|[-*•]\s|\|)/u;

/** Отчётная фраза: число, строка списка или таблицы, «Файл … отправлен», «Шорт-лист». */
const REPORT_MARK = /\d|^\s*(?:[-*•]|\|)|Файл[^.]*отправлен|Шорт-лист/iu;
const isReport = (sentence: string): boolean => REPORT_MARK.test(sentence);

/** Куски после «Скажу:»: слова после метки, первая буква заглавная. */
function afterSay(
  items: ReadonlyArray<{ sentence: string; row: number }>,
  say: RegExpExecArray,
): Array<{ sentence: string; row: number }> {
  const joined = items.map((item) => item.sentence).join(' ');
  const row = items[items.length - 1]?.row ?? 0;
  const text = capitalized(joined.slice(say.index + say[0].length));
  return text.split(SENTENCE_BREAK).map((sentence) => ({ sentence, row }));
}

/** Первая буква - заглавная (после среза «Скажу:»). */
function capitalized(text: string): string {
  return text === '' ? text : text.charAt(0).toUpperCase() + text.slice(1);
}

/** Текст без самих кодов: «(no_price)», «статус unknown_column»; строки и числа не трогаются. */
function withoutCodes(text: string, request: string): string {
  const known = (code: string): boolean => request.includes(code);
  const lead = new RegExp(`\\s*${CODE_LEAD}(${INTERNAL_CODE.source})\\s*\\)?`, 'gu');
  const cleaned = text
    .replace(lead, (whole, code: string) => (known(code) ? whole : ''))
    .replace(INTERNAL_CODE, (code) => (known(code) ? code : ''));
  return cleaned.replace(/[ \t]{2,}/gu, ' ').replace(/[ \t]+([.,;:!?])/gu, '$1');
}

/**
 * Ответ без рассуждений. Явные рассуждения - есть признак (служебный код, имя инструмента или
 * поля) И фраза о себе («я должен…», «нужно согласие сотрудника») либо «Скажу:»: всё от начала
 * до последней фразы с признаком убирается, после «Скажу:» берётся текст после него, фразы о
 * себе в остатке убираются. Иначе (обычный отчёт, список, таблица с кодом) удаляются только сами
 * коды: строки и числа остаются, переводы строк сохраняются. Блоки кода не меняются.
 */
export function cleanReasoning(
  text: string,
  request: string,
  log?: InternalCodesLog,
): ReasoningCut {
  const unchanged: ReasoningCut = { text, found: false, empty: false };
  if (text.split('\n').some((line) => FENCE.test(line))) return unchanged;
  const parts = text
    .split('\n')
    .flatMap((line, row) =>
      (LIST_LINE.test(line) ? [line] : line.split(SENTENCE_BREAK))
        .filter((sentence) => sentence.trim() !== '')
        .map((sentence) => ({ sentence, row })),
    );
  const sentences = parts.map((part) => part.sentence);
  const marked = sentences.map(
    (sentence) => hasCode(sentence, request) || hasName(sentence, request),
  );
  if (!marked.includes(true)) return unchanged;
  const explicit = sentences.some(isSelfTalk) || SAY_MARK.test(text);
  let result: string;
  let empty = false;
  if (explicit) {
    const last = marked.lastIndexOf(true);
    // До последней пометки уходят рассуждения; отчётные фразы остаются (только без кода).
    const kept = parts
      .map((part, index) => ({ ...part, index }))
      .filter(
        ({ sentence, index }) =>
          index > last || (isReport(sentence) && !isSelfTalk(sentence)),
      )
      .map(({ sentence, row, index }) => ({
        row,
        sentence: index > last ? sentence : withoutCodes(sentence, request),
      }));
    const say = SAY_MARK.exec(kept.map((item) => item.sentence).join(' '));
    const rest = say === null ? kept : afterSay(kept, say);
    const lines: string[] = [];
    for (const { sentence, row } of rest) {
      if (isSelfTalk(sentence)) continue;
      lines[row] = `${lines[row] ?? ''}${lines[row] === undefined ? '' : ' '}${sentence}`;
    }
    result = lines.filter((line) => line.trim() !== '').join('\n').trim();
    empty = !rest.some((item) => !isSelfTalk(item.sentence) && isSubstantive(item.sentence));
  } else {
    result = withoutCodes(text, request);
    if (result === text) return unchanged;
  }
  try {
    log?.('reply_internal_code_dropped', { chars: text.length - result.length });
  } catch {
    // Журнал не должен ломать ответ.
  }
  return { text: result, found: true, empty };
}
