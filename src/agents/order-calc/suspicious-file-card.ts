import { hasUnclearName, type SupplierCard } from '../../kit/domain/supplier-card';
import type { SupplierRepository } from '../../kit/ports/repositories.owned';

/**
 * Подозрительная карточка поставщика, заведённая из файла (задача 207, бой 16.12: в шорт-лист
 * попал «поставщик» «на услуги по Дизайну для Заказчиков с» - обрывок фразы из имени файла).
 * Признаки по имени (любой) + ОТСУТСТВИЕ следов настоящей компании (ИНН, сайт, способ связи).
 * Только источник `file`: карточки из чата и писем не трогаются. Карточка остаётся в базе для
 * ручного разбора, из подбора скрывается только на время запроса (не удаляется и не правится).
 */

/** Слова, на которых имя не заканчивается (обрыв фразы): предлоги и союзы. */
const TRAILING_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  'на', 'для', 'по', 'с', 'со', 'в', 'во', 'к', 'о', 'об', 'от', 'из', 'за', 'и', 'а',
  'но', 'или', 'при', 'у', 'до', 'под', 'над', 'про', 'без', 'как', 'что', 'the', 'of', 'for',
  'and', 'to', 'with',
]);
/** Служебное начало имени файла. */
const SERVICE_PREFIX_RE =
  /^(?:копия|на\s+услуги|прайс|каталог|прил|приложение|образец|шаблон|список|скан|файл|fwd|re)(?![\p{L}])/iu;
/** Слова файла внутри имени (в любой части, регистр не важен). */
const FILE_WORD_PARTS: readonly string[] = ['каталог', 'прайс', 'catalog', 'price list'];
/** Расширение файла в имени. */
const FILE_EXTENSION_RE = /\.(?:xlsx?|docx?|pdf|csv|pptx?|zip|rar|txt|jpe?g|png)(?![\p{L}\p{N}])/iu;
/** Имя короче этого - не название компании. */
const MIN_NAME_LENGTH = 4;

function lastToken(name: string): string {
  const tokens = name.toLowerCase().split(/[\s"«»()]+/u).filter((token) => token !== '');
  return tokens[tokens.length - 1] ?? '';
}

/** Признаки имени, по которым оно похоже на обрывок файла; пусто - имя нормальное. */
export function fileNameSigns(rawName: string): string[] {
  const name = rawName.trim();
  const lower = name.toLowerCase();
  const signs: string[] = [];
  const last = lastToken(name);
  if (last.length === 1 || TRAILING_FUNCTION_WORDS.has(last)) signs.push('trailing_fragment');
  if (SERVICE_PREFIX_RE.test(name)) signs.push('service_prefix');
  if (FILE_WORD_PARTS.some((part) => lower.includes(part))) signs.push('file_word');
  if (FILE_EXTENSION_RE.test(name)) signs.push('file_extension');
  if (name.length < MIN_NAME_LENGTH) signs.push('too_short');
  return signs;
}

/** Есть ли у карточки следы настоящей компании: ИНН, сайт, почта или телефон. */
export function hasCompanyEvidence(
  card: Pick<SupplierCard, 'website' | 'contacts'> & { inn?: string | undefined },
): boolean {
  if ((card.inn ?? '').trim() !== '') return true;
  if ((card.website ?? '').trim() !== '') return true;
  return (card.contacts ?? []).some(
    (contact) => (contact.email ?? '').trim() !== '' || (contact.phone ?? '').trim() !== '',
  );
}

/** Карточка из файла с именем-обрывком и без следов настоящей компании. */
export function isSuspiciousFileCard(
  card: Pick<SupplierCard, 'name' | 'source' | 'website' | 'contacts'> & {
    inn?: string | undefined;
  },
): boolean {
  if (card.source !== 'file') return false;
  if (hasCompanyEvidence(card)) return false;
  return fileNameSigns(card.name).length > 0;
}

/**
 * Название карточки надо уточнить (пакет 86): действующая пометка или прежний признак обрывка
 * из файла. Такая карточка в подбор не идёт.
 */
export function needsNameClarification(
  card: Parameters<typeof isSuspiciousFileCard>[0] & { unclearName?: string | undefined },
): boolean {
  return hasUnclearName(card) || isSuspiciousFileCard(card);
}

/** Пометка у карточки в ответах инструментов. */
export const UNCLEAR_NAME_NOTE = 'название надо уточнить';

/** Ответ сотруднику, назвавшему такого поставщика. */
export function unclearNameText(name: string): string {
  return (
    `название карточки «${name}» надо уточнить: исправьте его, ` +
    'и поставщик вернётся в подбор'
  );
}

/** Что нужно от хранилища, чтобы отсеять помеченные карточки. */
type MarkSource = Pick<SupplierRepository, 'getCards' | 'unclearNameIds'>;

/**
 * Id тех из названных поставщиков, у чьей карточки действует пометка. Обрывки из файлов
 * (`isSuspiciousFileCard`) отсеиваются там, где карточка уже прочитана, до попадания в строки.
 */
export async function unclearSupplierIds(
  suppliers: MarkSource,
  ids: Iterable<string | undefined>,
): Promise<Set<string>> {
  const wanted = [...new Set(ids)].filter((id): id is string => id !== undefined);
  if (wanted.length === 0) return new Set();
  if (suppliers.unclearNameIds !== undefined) {
    return new Set(await suppliers.unclearNameIds(wanted));
  }
  const cards = await suppliers.getCards(wanted);
  return new Set(cards.filter(hasUnclearName).map((card) => card.id));
}

/** Строки любого источника без поставщиков, чьё название надо уточнить. */
export async function withoutUnclearRows<T extends { supplierId?: string | undefined }>(
  suppliers: MarkSource,
  rows: readonly T[],
): Promise<T[]> {
  const hidden = await unclearSupplierIds(
    suppliers,
    rows.map((row) => row.supplierId),
  );
  return rows.filter((row) => row.supplierId === undefined || !hidden.has(row.supplierId));
}

/** То же для сохранённых результатов источников поиска. */
export async function withoutUnclearResults<
  R extends { candidates: Array<{ supplierId?: string | undefined }> },
>(suppliers: MarkSource, results: readonly R[]): Promise<R[]> {
  const hidden = await unclearSupplierIds(
    suppliers,
    results.flatMap((result) => result.candidates.map((candidate) => candidate.supplierId)),
  );
  if (hidden.size === 0) return [...results];
  return results.map((result) => ({
    ...result,
    candidates: result.candidates.filter(
      (candidate) => candidate.supplierId === undefined || !hidden.has(candidate.supplierId),
    ),
  }));
}
