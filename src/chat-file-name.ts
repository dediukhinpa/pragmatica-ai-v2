/**
 * Имя файла чата, названное моделью, сверяется с настоящими именами кодом (.74, site/2508:
 * после обратной подстановки масок модель писала «Прайс Chokodelika» вместо «CHOKODELIKA» и
 * три раза подряд получала «не найден»). Подбирает код, модель имя не угадывает.
 */

/** Доля общих слов имени, ниже которой подбор по словам не делается. */
const MIN_WORD_SHARE = 0.5;

/** Слова имени без расширения: регистр, скобки и знаки не важны. */
function wordsOf(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/\.[a-z0-9]{1,5}$/u, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

function extensionOf(name: string): string {
  const match = /\.([a-z0-9]{1,5})$/iu.exec(name.trim());
  return match?.[1]?.toLowerCase() ?? '';
}

/**
 * Какой из файлов имеет в виду `wanted`. Порядок: точное имя, имя без учёта регистра, единственный
 * файл с тем же расширением, единственный лучший по общим словам (не меньше половины слов).
 * Два равных кандидата или ни одного - `undefined`: прежний отказ.
 */
export function resolveChatFileName(
  names: readonly string[],
  wanted: string,
): string | undefined {
  const query = wanted.trim();
  const distinct = [...new Set(names)];
  const exact = distinct.find((name) => name === query);
  if (exact !== undefined) return exact;
  const loose = distinct.filter((name) => name.toLowerCase() === query.toLowerCase());
  if (loose.length === 1) return loose[0];
  const extension = extensionOf(query);
  const sameKind =
    extension === '' ? distinct : distinct.filter((item) => extensionOf(item) === extension);
  if (sameKind.length === 1) return sameKind[0];
  const wantedWords = new Set(wordsOf(query));
  if (wantedWords.size === 0) return undefined;
  const scored = sameKind.map((name) => {
    const words = new Set(wordsOf(name));
    const shared = [...words].filter((word) => wantedWords.has(word)).length;
    return { name, score: shared / Math.max(words.size, wantedWords.size) };
  });
  const best = Math.max(0, ...scored.map((item) => item.score));
  const top = scored.filter((item) => item.score === best);
  return best >= MIN_WORD_SHARE && top.length === 1 ? top[0]?.name : undefined;
}
