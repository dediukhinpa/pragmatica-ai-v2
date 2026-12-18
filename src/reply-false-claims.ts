/**
 * Ложные утверждения бота об источниках и файлах (жалобы 9г и 12, 18.12).
 *
 * 1. «Ищем только по базе (1С)?»: никакой 1С у нас нет, база - это карточки Битрикс24, диск и
 *    почта. Слово придумала модель, и сотрудник согласился на несуществующий источник. Если
 *    сотрудник сам не писал «1С», слово из ответа убирается.
 * 2. «Файлы на диске не читаются» и «пришлите сам файл», когда путь к файлу на диске уже назван:
 *    прайсы диска читает индексатор, цены из них уже в базе, а просить файл не нужно. Такие
 *    фразы вырезаются из ответа. Просьба прислать файл без названного пути диска (правка прайса,
 *    загрузка таблицы) не трогается.
 * Слов товаров и поставщиков здесь нет; промпты говорят то же самое, код - предохранитель.
 */

/** Журнал страховки: только числа. */
export type FalseClaimsLog = (event: string, fields: Record<string, number>) => void;

/** Событие журнала: из ответа вырезаны ложные фразы. */
export const FALSE_CLAIMS_EVENT = 'reply_false_claim_cut';

/** «1С» латиницей или кириллицей, отдельным словом. */
const ONE_C = /(?<![\p{L}\p{N}])1[СC](?![\p{L}\p{N}])/iu;
const ONE_C_PARENS = /\s*[(«"]\s*1[СC]\s*[)»"]/giu;
const ONE_C_AFTER_BASE = /((?:баз|систем)\p{L}*)\s+1[СC](?![\p{L}\p{N}])/giu;
/** Граница предложений: после «.!?…» с пробелом. */
const SENTENCE_BREAK = /(?<=[.!?…])\s+/u;
/** Символ внутри предложения: точка в имени файла («прайс.xlsx») конца предложения не даёт. */
const INNER = '(?:[^.!?\\n]|\\.(?=\\S))';
/** «Файлы (на диске) не читаются / не открываются / автоматически не читаются». */
const NOT_READ = new RegExp(
  '(?:файл|диск|прайс|документ)\\p{L}*' + INNER + '{0,60}?' +
    'не\\s+(?:чита|открыва|разбира|просматрива)\\p{L}+',
  'iu',
);
/** «Пришлите (сам) файл (сюда в чат)», «отправьте файл». */
const ASK_FILE = new RegExp(
  '(?:пришл|отправ|загруз|скин|приложи)\\p{L}*' + INNER + '{0,40}?(?:сам\\s+)?файл' +
    '(?![\\p{L}\\p{N}]*\\s+(?:найден|на\\s+диске))',
  'iu',
);
/** Путь к файлу на диске с расширением (корень диска задаёт буква, папки не зашиты). */
const DISK_FILE = /(?<![\p{L}\p{N}])[A-Za-z]:[\\/][^\n`*|]*?\.([A-Za-z0-9]{2,5})(?![\p{L}\p{N}])/gu;
/** Файлы, которые прочитать действительно нельзя: макеты и картинки. */
const UNREADABLE_EXT: ReadonlySet<string> = new Set([
  'cdr', 'psd', 'ai', 'eps', 'jpg', 'jpeg', 'png', 'gif', 'bmp', 'tif', 'tiff', 'webp',
]);
/** Правдивая причина «не читается»: такое предложение остаётся. */
const TRUE_REASON = /скан|картинк|изображен|фото|повреждён|повреждена|пароль|защищ|зашифр/iu;
/** Строка списка (идёт за вырезанным «…:»). */
const LIST_LINE = /^\s*(?:[-*•]|\d+[.)])\s/u;

/** Запрос или ответ упоминает «1С» как слово. */
const mentionsOneC = (text: string): boolean => ONE_C.test(text);

/** Ответ без придуманной «1С» (сотрудник её не называл). */
export function withoutInventedOneC(text: string, request: string): string {
  if (!mentionsOneC(text) || mentionsOneC(request)) return text;
  const trimmed = text.replace(ONE_C_PARENS, '').replace(ONE_C_AFTER_BASE, '$1');
  if (!mentionsOneC(trimmed)) return trimmed;
  return trimmed
    .split('\n')
    .map((line) =>
      line
        .split(SENTENCE_BREAK)
        .filter((sentence) => !mentionsOneC(sentence))
        .join(' '),
    )
    .join('\n');
}

/** В ответе назван путь диска к читаемому файлу (не макет и не картинка). */
function hasReadableDiskPath(text: string): boolean {
  return [...text.matchAll(DISK_FILE)].some(
    (match) => !UNREADABLE_EXT.has((match[1] ?? '').toLowerCase()),
  );
}

/** Ответ без «файлы не читаются» и «пришлите файл» там, где читаемый файл диска уже найден. */
export function withoutFalseFileClaims(text: string): string {
  if (!hasReadableDiskPath(text)) return text;
  // Правдивая причина в ответе («скан», «повреждён»): просьба прислать файл тоже правдива.
  const truthful = TRUE_REASON.test(text);
  let dropped = false;
  const out: string[] = [];
  let skipList = false;
  for (const line of text.split('\n')) {
    if (skipList && LIST_LINE.test(line)) continue;
    skipList = false;
    const sentences = line.split(SENTENCE_BREAK);
    const kept = sentences.filter((sentence) => {
      const claim = NOT_READ.test(sentence) || (!truthful && ASK_FILE.test(sentence));
      const cut = claim && !TRUE_REASON.test(sentence);
      if (cut && sentence.trimEnd().endsWith(':')) skipList = true;
      dropped ||= cut;
      return !cut;
    });
    const joined = kept.join(' ');
    // Строка, целиком состоявшая из вырезанного, не оставляет пустого места.
    if (joined.trim() === '' && line.trim() !== '') continue;
    out.push(joined);
  }
  // Без вырезанных фраз текст остаётся байт в байт.
  return dropped ? out.join('\n').replace(/\n{3,}/gu, '\n\n').trim() : text;
}

/**
 * Очистка итога хода от ложных утверждений. Если после очистки ничего не осталось, ответ не
 * меняется (лучше неточная фраза, чем пустой ответ).
 */
export function cleanFalseClaims(text: string, request: string, log?: FalseClaimsLog): string {
  const cleaned = withoutFalseFileClaims(withoutInventedOneC(text, request));
  if (cleaned === text || cleaned.trim() === '') return text;
  try {
    log?.(FALSE_CLAIMS_EVENT, { chars: text.length - cleaned.length });
  } catch {
    // Журнал не должен ломать ответ.
  }
  return cleaned;
}
