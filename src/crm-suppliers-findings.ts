import { stableHash } from '@business-ai/core';
import type {
  SupplierCrmAction,
  SupplierCrmClarify,
  SupplierCrmDifference,
  SupplierCrmItem,
  SupplierCrmSyncResult,
} from './agents/suppliers/crm-sync';

/**
 * Что из прохода по CRM требует внимания человека: пункты отчёта руководителю закупок и
 * читаемого файла ручной команды. Текст собирает код, модель не участвует. Контактов (ФИО,
 * телефонов, почты) в тексте нет: у контактов названо только поле, а случайно попавшие в
 * название, адрес или сайт почта и телефон закрываются. У новых карточек называется только то,
 * что в них не указано (тип, вид), без значений карточки.
 */

/** Разделы отчёта в порядке важности. */
export const CRM_FINDING_SECTIONS = [
  'problem',
  'review',
  'difference',
  'missing',
  'clarify',
] as const;
export type CrmFindingSection = (typeof CRM_FINDING_SECTIONS)[number];

/** Заголовки разделов: одни и те же в сообщении руководителю и в файле ручной команды. */
export const CRM_FINDING_TITLES: Readonly<Record<CrmFindingSection, string>> = {
  problem: 'Проблемы обновления:',
  review: 'Нужно решить по компаниям:',
  difference: 'Данные в Битрикс24 и в карточке различаются, карточка не изменена:',
  missing: 'Компаний больше нет в разделе поставщиков Битрикс24, карточки сохранены:',
  clarify: 'Новые карточки из Битрикс24, у них нужно уточнить тип и вид поставщика:',
};

/**
 * Поля расхождений, о которых не сообщают ни руководителю, ни в читаемом отчёте (patch-139,
 * поручение владельца 08.12): название в Битрикс24 и в карточке почти всегда «одно содержит
 * другое» или «бренд против юрлица». Такие расхождения остаются только в `report.json` и Word
 * ручной команды. Ключ - поле расхождения (`NAME_FIELD` прохода).
 */
export const CRM_UNREPORTED_DIFFERENCE_FIELDS: ReadonlySet<string> = new Set(['name']);

/** Пункт отчёта. */
export interface CrmFinding {
  section: CrmFindingSection;
  /** Постоянный ключ пункта: по нему помнится, о чём уже сообщали. */
  key: string;
  /** Отпечаток содержания: изменился - сообщаем снова. */
  fingerprint: string;
  text: string;
}

const MAX_LABEL_CHARS = 100;
const MAX_VALUE_CHARS = 120;
/** Сколько карточек-кандидатов назвать: остальные - числом. */
const MAX_CANDIDATES = 5;
/** Управляющие и невидимые знаки, переводы строк и абзацев. */
const CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const EMAIL_IN_TEXT = /[^\s@<>()"',;]+@[^\s@<>()"',;]+/gu;
/** Телефон: от 10 цифр подряд с обычными разделителями. */
const PHONE_IN_TEXT = /\+?\d(?:[\s().-]*\d){9,}/gu;
const HIDDEN = '(скрыто)';
/** Реквизиты - те же длинные цифры, что и телефон: их скрывать нельзя, и лишнего в них нет. */
const DIGIT_FIELDS: ReadonlySet<string> = new Set(['inn', 'kpp', 'ogrn']);

const FIELD_LABELS: Readonly<Record<string, string>> = {
  name: 'название',
  inn: 'ИНН',
  kpp: 'КПП',
  ogrn: 'ОГРН',
  legalAddress: 'юридический адрес',
  website: 'сайт',
  contacts: 'контакты',
  // patch-139: в карточку дописаны люди из CRM; часть не вошла из-за предела числа контактов.
  contactsAppended: 'контакты дописаны',
  contactsOverLimit: 'контакты сверх предела',
  details: 'поля компании',
  requisites: 'реквизиты',
};

/** Что не указано у новой карточки: только названия, значений карточки в отчёте нет. */
const CLARIFY_LABELS: Readonly<Record<SupplierCrmClarify, string>> = {
  type: 'тип',
  kind: 'вид',
};

/** «не указан вид», «не указаны тип и вид». */
function clarifyText(clarify: readonly SupplierCrmClarify[]): string {
  const missing = clarify.map((part) => CLARIFY_LABELS[part]).join(' и ');
  return clarify.length > 1 ? `не указаны ${missing}` : `не указан ${missing}`;
}

/** Название поля по-русски. */
export function crmFieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field;
}

/** Одна строка без разметки чата: квадратные скобки в Битрикс24 - это BB-коды. */
function plain(text: string, maxChars: number): string {
  const line = text
    .replace(CONTROL_CHARS, ' ')
    .replaceAll('[', '(')
    .replaceAll(']', ')')
    .replace(/\s+/gu, ' ')
    .trim();
  return line.length > maxChars ? `${line.slice(0, maxChars).trimEnd()}...` : line;
}

/** Текст из CRM или карточки для показа: одна строка, без почты и телефонов. */
function shown(text: string, maxChars: number): string {
  // Сначала скрыть, потом обрезать: обрезанный адрес правило уже не узнало бы.
  const safe = text.replace(EMAIL_IN_TEXT, HIDDEN).replace(PHONE_IN_TEXT, HIDDEN);
  return plain(safe, maxChars);
}

function shownValue(field: string, value: string): string {
  return DIGIT_FIELDS.has(field) ? plain(value, MAX_VALUE_CHARS) : shown(value, MAX_VALUE_CHARS);
}

/** Компания для показа: название и номер в CRM (по номеру её находят в Битрикс24). */
export function crmCompanyLabel(companyId: string, title: string): string {
  const name = shown(title, MAX_LABEL_CHARS);
  return name === '' ? `Компания № ${companyId}` : `«${name}» (№ ${companyId})`;
}

/** Расхождение для показа; значения контактов в него не попадают. */
export function crmDifferenceText(difference: SupplierCrmDifference): string {
  const { field, current, proposed } = difference;
  const label = crmFieldLabel(field);
  if (current === undefined || proposed === undefined) {
    return `${label}: в Битрикс24 есть данные, которых нет в карточке`;
  }
  return (
    `${label}: в карточке «${shownValue(field, current)}», ` +
    `в Битрикс24 «${shownValue(field, proposed)}»`
  );
}

/** Карточка для показа. */
function cardLabel(name: string | null): string {
  return name === null ? 'карточка без названия' : `«${shown(name, MAX_LABEL_CHARS)}»`;
}

/** Что решает человек по компании; остальные действия решения не требуют. */
function reviewText(item: SupplierCrmItem): string | null {
  const fields = item.fields.map(crmFieldLabel).join(', ');
  switch (item.action) {
    case 'ambiguous': {
      const listed = item.candidates.slice(0, MAX_CANDIDATES);
      const rest = item.candidates.length - listed.length;
      const names =
        listed.map(({ supplierName }) => cardLabel(supplierName)).join(', ') +
        (rest > 0 ? ` и ещё ${rest}` : '');
      return `не ясно, какая карточка её: ${names}. Ничего не записано`;
    }
    case 'linkMismatch':
      return (
        `ИНН в Битрикс24 не подходит к связанной карточке ${cardLabel(item.supplierName)}. ` +
        'Ничего не записано'
      );
    case 'rejected':
      return 'данные не прошли проверку карточки. Ничего не записано';
    case 'overLimit':
      return (
        `в карточке ${cardLabel(item.supplierName)} слишком много контактов или видов ` +
        `продукции, поэтому не заполнено: ${fields}. Сократите список в карточке`
      );
    case 'unread':
      return `Битрикс24 не отдал часть данных (${fields}). Компания пропущена, проверьте права`;
    case 'noName':
      return 'нет названия, карточку не завести. Заполните название в Битрикс24';
    default:
      return null;
  }
}

/** Проблемы прохода, с которыми нужно что-то делать (разовый сбой портала сюда не входит). */
function problemsOf(result: SupplierCrmSyncResult): CrmFinding[] {
  const problems: CrmFinding[] = [];
  const add = (code: string, fingerprint: string, text: string): void => {
    problems.push({ section: 'problem', key: `problem:${code}`, fingerprint, text });
  };
  if (result.stoppedBy === 'access_denied') {
    add('access', '1', 'Битрикс24 не дал прочитать компании: у вебхука нет прав на CRM.');
  }
  for (const { pass, reason } of result.filterSuspects) {
    add(
      `filter:${pass}`,
      reason,
      reason === 'empty_first_pass'
        ? `По признаку «${pass}» в Битрикс24 нет ни одной компании. Похоже на ошибку в ` +
            'настройке признака или в правах вебхука.'
        : `По признаку «${pass}» Битрикс24 вернул и чужие компании (они пропущены). Похоже, ` +
            'фильтр не работает.',
    );
  }
  if (result.unreadableRows > 0) {
    add('unreadable', '1', `Не удалось разобрать строк списка: ${result.unreadableRows}.`);
  }
  if (result.missingCheck === 'suspicious') {
    add(
      'mass_missing',
      '1',
      `В разделе не нашлось сразу ${result.newlyMissing} из ${result.linked} связанных ` +
        'компаний. Похоже на сбой фильтра или урезанные права, поэтому исчезнувшими они не ' +
        'считаются. Если компании убрали намеренно, скажите администратору.',
    );
  }
  return problems;
}

/** Все пункты прохода, требующие внимания, по разделам. */
export function crmFindingsOf(result: SupplierCrmSyncResult): CrmFinding[] {
  const reviews: CrmFinding[] = [];
  const differences: CrmFinding[] = [];
  const clarifications: CrmFinding[] = [];
  for (const item of result.items) {
    const label = crmCompanyLabel(item.companyId, item.title);
    const review = reviewText(item);
    if (review !== null) {
      reviews.push({
        section: 'review',
        key: `review:${item.companyId}:${item.action}`,
        fingerprint: stableHash([
          item.supplierId,
          [...item.fields].sort(),
          item.candidates.map(({ supplierId }) => supplierId).sort(),
        ]),
        text: `${label}: ${review}.`,
      });
    }
    for (const difference of item.differences) {
      if (CRM_UNREPORTED_DIFFERENCE_FIELDS.has(difference.field)) continue;
      differences.push({
        section: 'difference',
        key: `difference:${item.companyId}:${difference.field}`,
        fingerprint: difference.fingerprint,
        text: `${label}: ${crmDifferenceText(difference)}.`,
      });
    }
    const clarify = item.clarify ?? [];
    if (clarify.length > 0) {
      // Пункт держится, пока тип и вид не заданы оба: проход считает их по карточке каждую ночь,
      // и не уместившееся в отчёт или не доставленное придёт позже. Отпечаток - карточка, а не
      // список недостающего: заданный тип при незаданном виде пункт заново не присылает.
      clarifications.push({
        section: 'clarify',
        key: `clarify:${item.companyId}`,
        fingerprint: item.supplierId ?? '',
        text: `${label}: ${clarifyText(clarify)}.`,
      });
    }
  }
  const missing = result.missing.map(
    ({ companyId, supplierId, supplierName }): CrmFinding => ({
      section: 'missing',
      key: `missing:${companyId}`,
      fingerprint: supplierId,
      text: `${crmCompanyLabel(companyId, supplierName)}.`,
    }),
  );
  return [...problemsOf(result), ...reviews, ...differences, ...missing, ...clarifications];
}

/**
 * Итоги, после которых данные компании с карточкой НЕ сравнивались: прежние расхождения такой
 * компании не пропали, о них просто ничего не известно.
 */
const NOT_COMPARED: ReadonlySet<SupplierCrmAction> = new Set([
  'ambiguous',
  'linkMismatch',
  'rejected',
  'unread',
]);

/**
 * Пункт, о котором сообщали раньше и которого в этом проходе нет, действительно снят, а не
 * остался непроверенным. Снятый пункт забывается: вернётся - о нём сообщат снова. Пункты,
 * которые этот проход проверить не мог, остаются, иначе после каждого сбоя портала отчёт
 * повторялся бы целиком.
 */
export function isCrmFindingResolved(
  key: string,
  result: SupplierCrmSyncResult,
  items: ReadonlyMap<string, SupplierCrmItem>,
): boolean {
  const [section, id = ''] = key.split(':');
  const checked = result.missingCheck === 'done';
  if (section === 'problem') return id === 'mass_missing' ? checked : result.stoppedBy === 'none';
  const item = items.get(id);
  if (section === 'missing') return checked || item !== undefined;
  // Компании в списке нет: вывод «её больше нет» делается только по проверенному списку.
  if (item === undefined) return checked;
  if (section === 'clarify') {
    // Снят, только когда карточку прочитали и у неё заданы и тип, и вид. Карточку не читали
    // (сбой сопоставления или данных) - о её типе и виде ничего не известно, пункт остаётся.
    if (item.clarify === undefined) return !NOT_COMPARED.has(item.action);
    return item.clarify.length === 0;
  }
  return section === 'difference' ? !NOT_COMPARED.has(item.action) : item.action !== 'unread';
}
