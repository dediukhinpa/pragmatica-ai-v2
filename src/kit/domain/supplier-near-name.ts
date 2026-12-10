import { damerauLevenshtein } from '@business-ai/core';
import { normalizeSupplierName } from './shortlist';

/**
 * Название поставщика с опечаткой (patch-165). Бой 10.12: «поставщик - из базы фврфор
 * сысерти» (одна буква) -> «не найден в базе», договор ушёл с названием-опечаткой и пустыми
 * реквизитами, хотя карточка «ООО «ФАРФОР СЫСЕРТИ»» была. Допуск строгий: чужие реквизиты
 * при слабом сходстве хуже маркеров. Сравниваются названия без формы (ООО, АО) и кавычек.
 */

/** Короче этого (без формы и кавычек) название сравнивается только точно: «Агат» ~ «Акат». */
export const NEAR_NAME_MIN_LENGTH = 8;
/** С этой длины допускаются две правки (буква, перестановка соседних), короче - одна. */
export const NEAR_NAME_TWO_EDITS_LENGTH = 16;

/** Сколько правок допускается для названия такой длины (0 - только точное совпадение). */
function allowedEdits(length: number): number {
  if (length < NEAR_NAME_MIN_LENGTH) return 0;
  return length < NEAR_NAME_TWO_EDITS_LENGTH ? 1 : 2;
}

/**
 * Название из базы - то же, что назвал сотрудник, с поправкой на опечатку: те же слова по
 * числу, та же первая буква, правок не больше допуска по длине (по более короткому названию).
 */
export function isNearSupplierName(said: string, stored: string): boolean {
  const wanted = normalizeSupplierName(said);
  const own = normalizeSupplierName(stored);
  if (wanted === '' || own === '') return false;
  if (wanted === own) return true;
  if (wanted.split(' ').length !== own.split(' ').length || wanted[0] !== own[0]) return false;
  const limit = allowedEdits(Math.min(Array.from(wanted).length, Array.from(own).length));
  return limit > 0 && damerauLevenshtein(wanted, own) <= limit;
}
