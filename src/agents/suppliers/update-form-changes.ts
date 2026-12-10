import {
  SINGLE_CONTACT_ROLES,
  directorFieldContact,
  findDuplicateKeys,
  normalizeEmail,
  normalizePhone,
  type ContactRole,
  type SupplierCard,
  type SupplierContact,
} from '../../kit/domain/supplier-card';
import {
  LOCATION_KIND_LABELS,
  LOCATION_TEXT_KEYS,
  OFFERING_KIND_LABELS,
  OFFERING_TEXT_KEYS,
  type SupplierLocation,
  type SupplierOffering,
} from '../../kit/domain/supplier-card-extra';
import { stableHash } from '@business-ai/core';
import {
  applyFieldsToCard,
  cardFromFields,
  hasAnyField,
  type CardBuildContext,
  type SupplierCardFields,
} from './card-fields';
import { sanitizeSupplierCard } from './card-sanitize';
import { parseContactRoles, parseSupplierCells } from './import-row';
import {
  FORM_CARD_COLUMNS,
  FORM_ERASE_WORD,
  FORM_RECORD_LAYOUTS,
  FORM_RECORD_SHEETS,
  FORM_YES_WORD,
  cardRecordCells,
  contactCells,
  formCardText,
  formHash,
  locationCells,
  normalizeFormText,
  offeringCells,
  recordCodes,
  recordHash,
  type FormCardKey,
  type FormRecordCells,
  type FormRecordLayout,
} from './update-form-layout';
import type { FormCardChanges, FormCellChange, FormRecordChange } from './update-form-schema';
import {
  FORM_CARRIER_KEY,
  setLocationCarrier,
  translateLegacyLocationCodes,
} from './update-form-addresses';
import { withCarrier } from '../../kit/domain/location-carrier';
import { isTurnoverEntitiesNotice } from './turnover-entities-notice';

/**
 * Изменения карточки по заполненной анкете. Показ сотруднику и запись в базу вызывают одну
 * функцию `applyFormChanges`: записывается ровно то, что было показано.
 *
 * Правила ячейки: пустая ничего не меняет, «удалить» стирает, остальное заменяет значение
 * целиком (и списки тоже). Непринятое значение прежнее не стирает.
 */

/** Одно изменение для показа: что было и что станет (пустая строка - значения нет). */
export interface FormChangeLine {
  field: string;
  before: string;
  after: string;
}

export interface FormApplyResult {
  card: SupplierCard;
  /** Пусто - карточка не меняется. */
  lines: FormChangeLine[];
  /** Замечания без значений ячеек. */
  warnings: string[];
}

const fold = (value: string): string => value.trim().toLowerCase().replaceAll('ё', 'е');

export function isEraseWord(text: string): boolean {
  return fold(text) === FORM_ERASE_WORD;
}

export function isYesWord(text: string): boolean {
  return fold(text) === FORM_YES_WORD;
}

const IDENTITY_REPLACED_TEXT =
  'в строке сразу другие название и ИНН, похоже на другого поставщика. Карточка не меняется.';

/** Колонки ссылок: обе хранятся в одном списке материалов карточки. */
const MATERIAL_KIND_BY_COLUMN = {
  presentations: 'presentation',
  portfolioLinks: 'portfolio',
} as const;

/** Копия карточки без значения колонки: новое значение заменяет прежнее, а не дополняет. */
function clearColumn(source: SupplierCard, key: FormCardKey): SupplierCard {
  const card: SupplierCard = {
    ...source,
    supplies: { ...source.supplies },
    terms: { ...source.terms },
  };
  switch (key) {
    case 'name':
    case 'status':
    case 'note':
      // Название и тип обязательны и заменяются целиком, заметки только добавляются.
      return card;
    case 'categories':
    case 'brands':
    case 'regions':
      card.supplies[key] = [];
      return card;
    case 'payment':
    case 'delivery':
    case 'minBatch':
    case 'leadTime':
    case 'discounts':
      delete card.terms[key];
      return card;
    case 'presentations':
    case 'portfolioLinks': {
      const kind = MATERIAL_KIND_BY_COLUMN[key];
      card.materials = (source.materials ?? []).filter((item) => item.kind !== kind);
      return card;
    }
    case 'agencyDiscount':
      delete card.agencyDiscountPercent;
      return card;
    case 'vat':
      delete card.vatMode;
      delete card.vatRatePercent;
      return card;
    case 'turnover':
      delete card.turnoverByYear;
      delete card.turnoverRub;
      return card;
    default:
      delete card[key];
      return card;
  }
}

/** Ссылки одной колонки не должны стирать ссылки другой и свои прежние названия. */
function withOtherMaterials(
  card: SupplierCard,
  key: FormCardKey,
  fields: SupplierCardFields,
): SupplierCardFields {
  if (key !== 'presentations' && key !== 'portfolioLinks') return fields;
  const kind = MATERIAL_KIND_BY_COLUMN[key];
  const known = card.materials ?? [];
  const next = (fields.materials ?? []).map(
    (item) => known.find((old) => old.kind === kind && old.ref === item.ref) ?? item,
  );
  return { ...fields, materials: [...known.filter((item) => item.kind !== kind), ...next] };
}

/** Колонки, которые стереть нельзя, и что ответить. */
const NOT_ERASABLE: Partial<Record<FormCardKey, string>> = {
  name: 'название удалить нельзя, только заменить.',
  status: 'тип удалить нельзя, укажите другой.',
  note: 'прежние заметки анкета не удаляет.',
};

/** Наложить одну ячейку основного листа. `existing` - карточка до всех изменений анкеты. */
function applyCell(
  existing: SupplierCard,
  card: SupplierCard,
  change: FormCellChange,
  context: CardBuildContext,
  warnings: string[],
): SupplierCard {
  const column = FORM_CARD_COLUMNS.find((item) => item.key === change.key);
  if (column === undefined) return card;
  const { key, header, hint } = column;
  const text = normalizeFormText(change.text);
  const current = formCardText(existing, key);
  // Такое значение в карточке уже есть: анкету загрузили повторно или его внёс кто-то ещё.
  if (text === '' || text === current) return card;
  if (key === 'note' && existing.notes.some((note) => normalizeFormText(note.text) === text)) {
    return card;
  }
  if (isEraseWord(text)) {
    const refusal = NOT_ERASABLE[key];
    if (refusal !== undefined) {
      warnings.push(`«${header}»: ${refusal}`);
      return card;
    }
    if (current === '') return card;
  }
  if (change.base !== undefined && change.base !== formHash(current)) {
    warnings.push(
      `«${header}»: после выдачи анкеты это поле уже изменили. Проверьте, что было и что станет.`,
    );
  }
  if (isEraseWord(text)) return clearColumn(card, key);
  const parsedCells = parseSupplierCells((wanted) => (wanted === key ? text : undefined));
  const { fields } = parsedCells;
  if (hasAnyField(fields)) {
    const next = applyFieldsToCard(
      clearColumn(card, key),
      withOtherMaterials(card, key, fields),
      context,
    );
    // Неверное значение (ИНН, сайт) очистка сделала бы пустым и стёрла бы верное прежнее.
    const accepted = formCardText(sanitizeSupplierCard(next).card, key) !== '';
    // Оборот по юрлицам (patch-148): сотрудник видит, что записана сумма, а разбивка - заметкой.
    if (accepted) warnings.push(...parsedCells.warnings.filter(isTurnoverEntitiesNotice));
    if (key === 'note' || accepted) return next;
  }
  warnings.push(`«${header}»: значение не принято, прежнее не меняется. Как писать: ${hint}`);
  return card;
}

/**
 * В строке сменились и название, и ИНН: так выглядит не правка, а строка другого поставщика
 * (сдвиг или сортировка части колонок). Менять по ней карточку нельзя.
 */
function identityReplaced(before: SupplierCard, after: SupplierCard): boolean {
  const was = findDuplicateKeys(before);
  const now = findDuplicateKeys(after);
  if (was.inn === undefined || now.inn === undefined) return false;
  return was.inn !== now.inn && was.name !== now.name;
}

/** Изменились ли признаки, по которым ищут дубли: название, ИНН, адреса почты. */
export function duplicateKeysChanged(before: SupplierCard, after: SupplierCard): boolean {
  const keys = (card: SupplierCard): string => {
    const { inn, name, emails } = findDuplicateKeys(card);
    return stableHash([inn ?? '', name, [...emails].sort()]);
  };
  return keys(before) !== keys(after);
}

/** Роли из ячейки; null - хоть одна не распознана. Разбор общий с загрузкой шаблона. */
function parseRoles(text: string): ContactRole[] | null {
  return parseContactRoles(text);
}

/** Код перечисления по подписи или самому коду; null - не распознан. */
function kindOf<K extends string>(labels: Readonly<Record<K, string>>, text: string): K | null {
  const wanted = fold(text);
  const codes = Object.keys(labels) as K[];
  return codes.find((code) => code === wanted || fold(labels[code]) === wanted) ?? null;
}

/** Карточка для проверки одного контакта: своих данных в ней нет. */
const PROBE_CONTEXT: CardBuildContext = {
  userId: 'form',
  nowIso: new Date(0).toISOString(),
  source: 'file',
};

/** Примет ли карточка почту или телефон контакта: неверные очистка сделала бы пустыми. */
function contactValueAccepted(contact: SupplierContact, key: 'email' | 'phone'): boolean {
  const probe = cardFromFields({ name: 'Проверка' }, PROBE_CONTEXT, 'form-probe');
  const contacts = [{ isPrimary: true, [key]: contact[key] }];
  return sanitizeSupplierCard({ ...probe, contacts }).card.contacts[0]?.[key] !== undefined;
}

/** Записать ячейку в копию записи (пустой текст стирает); null - значение не принято. */
type SetCell<T> = (item: T, key: string, text: string) => T | null;

const setContactCell: SetCell<SupplierContact> = (source, key, text) => {
  const contact: SupplierContact = { ...source };
  switch (key) {
    case 'roles': {
      const roles = parseRoles(text);
      return roles === null ? null : { ...contact, roles };
    }
    case 'isPrimary':
      if (isYesWord(text)) return { ...contact, isPrimary: true };
      // Отметку снимает только назначение другого: основной контакт должен быть всегда.
      return source.isPrimary ? null : contact;
    case 'fullName':
    case 'position':
    case 'messenger':
    case 'source':
    case 'email':
    case 'phone':
      if (text === '') {
        delete contact[key];
        return contact;
      }
      contact[key] = text;
      if (key !== 'email' && key !== 'phone') return contact;
      return contactValueAccepted(contact, key) ? contact : null;
    default:
      return null;
  }
};

const setLocationCell: SetCell<SupplierLocation> = (source, key, text) => {
  if (key === 'kind') {
    const kind = kindOf(LOCATION_KIND_LABELS, text);
    return kind === null ? null : { ...source, kind };
  }
  // «Для перевозчика» (patch-148): одна ячейка на пять полей места.
  if (key === FORM_CARRIER_KEY) return setLocationCarrier(source, text);
  const field = LOCATION_TEXT_KEYS.find((item) => item === key);
  if (field === undefined) return null;
  const next = { ...source };
  if (text === '') delete next[field];
  else next[field] = text;
  // Место без города и адреса при записи пропало бы: для этого есть отметка «Удалить запись».
  return next.city === undefined && next.address === undefined ? null : next;
};

const setOfferingCell: SetCell<SupplierOffering> = (source, key, text) => {
  if (key === 'kind') {
    const kind = kindOf(OFFERING_KIND_LABELS, text);
    return kind === null ? null : { ...source, kind };
  }
  if (key === 'name') return text === '' ? null : { ...source, name: text };
  const field = OFFERING_TEXT_KEYS.find((item) => item === key);
  if (field === undefined) return null;
  const next = { ...source };
  if (text === '') delete next[field];
  else next[field] = text;
  return next;
};

function rejectedCell(layout: FormRecordLayout, title: string, key: string): string {
  const column = layout.columns.find((item) => item.key === key);
  const hint = column === undefined ? '' : ` Как писать: ${column.hint}`;
  return (
    `${layout.noun} ${title}, «${column?.header ?? key}»: значение не принято, ` +
    `прежнее не меняется.${hint}`
  );
}

/** Подпись записи для показа и предупреждений. */
function recordTitle(layout: FormRecordLayout, cells: FormRecordCells): string {
  const keys: Record<FormRecordLayout['sheet'], readonly string[]> = {
    contacts: ['fullName', 'email', 'phone', 'messenger'],
    locations: ['city', 'address'],
    offerings: ['name'],
  };
  const text = keys[layout.sheet].map((key) => cells[key]).find((item) => item !== undefined);
  const kind = layout.sheet === 'locations' ? cells['kind'] : undefined;
  return `«${[kind, text].filter((item) => item !== undefined).join(', ') || 'без названия'}»`;
}

/** Правка существующих записей листа: каждая найдена по коду исходного содержимого. */
function editRecords<T>(
  layout: FormRecordLayout,
  current: readonly T[],
  changes: readonly FormRecordChange[],
  toCells: (item: T) => FormRecordCells,
  set: SetCell<T>,
  warnings: string[],
  onEdited: (items: T[], index: number, before: T) => void = () => undefined,
): T[] {
  const cells = current.map(toCells);
  const codes = recordCodes(cells);
  const hashes = new Set(cells.map(recordHash));
  const items = [...current];
  const removed = new Set<number>();
  for (const change of changes) {
    if (change.code === undefined) continue;
    const index = codes.indexOf(change.code);
    const before = items[index];
    if (before === undefined) {
      // Анкету загрузили повторно: запись уже ровно такая.
      if (change.remove !== true && hashes.has(recordHash(change.cells))) continue;
      warnings.push(
        `${layout.noun} ${recordTitle(layout, change.cells)}: после выдачи анкеты запись ` +
          'изменили или удалили, строка пропущена.',
      );
      continue;
    }
    if (change.remove === true) {
      removed.add(index);
      continue;
    }
    let next: T = before;
    for (const [key, raw] of Object.entries(change.cells)) {
      const text = normalizeFormText(raw);
      if (text === '' || text === (cells[index]?.[key] ?? '')) continue;
      const updated = set(next, key, isEraseWord(text) ? '' : text);
      if (updated === null) {
        warnings.push(rejectedCell(layout, recordTitle(layout, cells[index] ?? {}), key));
      } else {
        next = updated;
      }
    }
    items[index] = next;
    onEdited(items, index, before);
  }
  return items.filter((_item, index) => !removed.has(index));
}

/** Директор и ответственный по одному, основной контакт тоже: отметка переходит к новому. */
function moveSingleMarks(items: SupplierContact[], index: number, before: SupplierContact): void {
  const edited = items[index];
  if (edited === undefined) return;
  const taken = SINGLE_CONTACT_ROLES.filter(
    (role) => edited.roles?.includes(role) === true && before.roles?.includes(role) !== true,
  );
  const becamePrimary = edited.isPrimary && !before.isPrimary;
  items.forEach((item, position) => {
    if (position === index) return;
    const next: SupplierContact = { ...item };
    if (becamePrimary) next.isPrimary = false;
    if (item.roles !== undefined) next.roles = item.roles.filter((role) => !taken.includes(role));
    items[position] = next;
  });
}

/** Ячейки-заготовки: сами по себе новой записи не создают. */
const PREFILLED_KEYS: readonly string[] = ['roles', 'kind'];

/** Что обязательно в новой записи: хотя бы одно поле из списка. */
const REQUIRED_KEYS: Readonly<Record<FormRecordLayout['sheet'], readonly string[]>> = {
  contacts: ['fullName', 'email', 'phone', 'messenger'],
  locations: ['city', 'address'],
  offerings: ['name'],
};

/** Ячейки новых записей листа: заготовки без данных пропускаются молча, неполные - нет. */
function newRecords(
  layout: FormRecordLayout,
  changes: readonly FormRecordChange[],
  warnings: string[],
): FormRecordCells[] {
  const result: FormRecordCells[] = [];
  for (const change of changes) {
    if (change.code !== undefined || change.remove === true) continue;
    const cells: FormRecordCells = {};
    for (const [key, raw] of Object.entries(change.cells)) {
      const text = normalizeFormText(raw);
      if (text !== '' && !isEraseWord(text)) cells[key] = text;
    }
    const filled = Object.keys(cells);
    if (filled.every((key) => PREFILLED_KEYS.includes(key))) continue;
    const required = REQUIRED_KEYS[layout.sheet];
    if (required.some((key) => cells[key] !== undefined)) {
      result.push(cells);
      continue;
    }
    const names = layout.columns
      .filter((column) => required.includes(column.key))
      .map((column) => `«${column.header}»`);
    warnings.push(`${layout.noun}, новая запись: заполните ${names.join(' или ')}.`);
  }
  return result;
}

/** Заполнить новую запись ячейками; непринятые ячейки остаются пустыми с предупреждением. */
function fillRecord<T>(
  layout: FormRecordLayout,
  blank: T,
  cells: FormRecordCells,
  set: SetCell<T>,
  warnings: string[],
): T {
  let item = blank;
  for (const [key, text] of Object.entries(cells)) {
    const next = set(item, key, text);
    if (next === null) warnings.push(rejectedCell(layout, recordTitle(layout, cells), key));
    else item = next;
  }
  return item;
}

/**
 * Такой контакт уже есть: каждое заполненное поле новой записи совпадает с его полем. Общее
 * слияние узнаёт контакт только по почте и ФИО, поэтому без этой проверки контакт с одним
 * телефоном добавлялся бы заново при каждой загрузке того же файла. Отметка основного контакта
 * не сравнивается: её после записи мог получить другой. В файле телефон и почта записаны так,
 * как их набрал сотрудник, а в карточке - в едином виде, поэтому сначала приводятся к нему.
 */
function hasContact(contacts: readonly SupplierContact[], added: SupplierContact): boolean {
  const { phone, email } = added;
  const { isPrimary: _primary, ...wanted } = contactCells({
    ...added,
    ...(phone === undefined ? {} : { phone: normalizePhone(phone) }),
    ...(email === undefined ? {} : { email: normalizeEmail(email) }),
  });
  return contacts.some((contact) => {
    const cells = contactCells(contact);
    return Object.entries(wanted).every(([key, text]) => cells[key] === text);
  });
}

/**
 * Строка руководителя из реквизитов, выведенная заготовкой (`blankRecords`), которую сотрудник
 * не менял: это показ поля карточки, а не новый контакт. Изменённая строка (телефон, почта,
 * другое ФИО) записывается обычным контактом с ролью - так руководитель переходит в контакты.
 */
function untouchedDirectorRow(card: SupplierCard, item: SupplierContact): boolean {
  const director = directorFieldContact(card);
  if (director === undefined) return false;
  return recordHash(contactCells(item)) === recordHash(contactCells(director));
}

function applyContacts(
  card: SupplierCard,
  changes: readonly FormRecordChange[],
  context: CardBuildContext,
  warnings: string[],
): SupplierCard {
  const layout = FORM_RECORD_LAYOUTS.contacts;
  const contacts = editRecords(
    layout,
    card.contacts,
    changes,
    contactCells,
    setContactCell,
    warnings,
    moveSingleMarks,
  );
  const added = newRecords(layout, changes, warnings)
    .map((cells) => fillRecord(layout, { isPrimary: false }, cells, setContactCell, warnings))
    // Осталась одна неверная почта или телефон: записывать нечего.
    .filter((item) => item.fullName ?? item.email ?? item.phone ?? item.messenger)
    .filter((item) => !hasContact(contacts, item))
    .filter((item) => !untouchedDirectorRow(card, item));
  const next = { ...card, contacts };
  return added.length === 0 ? next : applyFieldsToCard(next, { contacts: added }, context);
}

function applyLocations(
  card: SupplierCard,
  changes: readonly FormRecordChange[],
  context: CardBuildContext,
  warnings: string[],
): SupplierCard {
  const layout = FORM_RECORD_LAYOUTS.locations;
  // Анкета до patch-148 (восемь колонок): её коды записей - отпечатки прежних ячеек.
  const translated = translateLegacyLocationCodes(card.locations ?? [], changes, recordCodes);
  const locations = editRecords(
    layout,
    card.locations ?? [],
    translated,
    locationCells,
    setLocationCell,
    warnings,
  );
  const added: SupplierLocation[] = [];
  for (const { kind: kindText = '', ...cells } of newRecords(layout, changes, warnings)) {
    const kind = kindOf(LOCATION_KIND_LABELS, kindText);
    if (kind === null) {
      warnings.push(`${layout.noun}, новая запись: укажите «Вид места».`);
      continue;
    }
    const texts = LOCATION_TEXT_KEYS.map((key) => [key, cells[key]]);
    const place = { kind, ...Object.fromEntries(texts.filter(([, text]) => text !== undefined)) };
    const carrier = cells[FORM_CARRIER_KEY];
    added.push(carrier === undefined ? place : withCarrier(place, carrier));
  }
  const next = card.locations === undefined ? card : { ...card, locations };
  return added.length === 0 ? next : applyFieldsToCard(next, { locations: added }, context);
}

function applyOfferings(
  card: SupplierCard,
  changes: readonly FormRecordChange[],
  context: CardBuildContext,
  warnings: string[],
): SupplierCard {
  const layout = FORM_RECORD_LAYOUTS.offerings;
  const offerings = editRecords(
    layout,
    card.offerings ?? [],
    changes,
    offeringCells,
    setOfferingCell,
    warnings,
  );
  const added: SupplierOffering[] = [];
  for (const { kind: kindText = '', ...cells } of newRecords(layout, changes, warnings)) {
    const kind = kindOf(OFFERING_KIND_LABELS, kindText);
    if (kind === null) {
      warnings.push(`${layout.noun}, новая запись: укажите «Вид предложения».`);
      continue;
    }
    const blank: SupplierOffering = { kind, name: cells['name'] ?? '' };
    added.push(fillRecord(layout, blank, cells, setOfferingCell, warnings));
  }
  const next = card.offerings === undefined ? card : { ...card, offerings };
  return added.length === 0 ? next : applyFieldsToCard(next, { offerings: added }, context);
}

function recordText(layout: FormRecordLayout, cells: FormRecordCells): string {
  return layout.columns
    .flatMap((column) => {
      const text = cells[column.key];
      return text === undefined ? [] : [`${column.header}: ${text}`];
    })
    .join('; ');
}

/** Номер самой похожей прежней записи (совпало хотя бы одно поле, кроме вида и ролей); -1 - нет. */
function closestRecord(candidates: readonly FormRecordCells[], cells: FormRecordCells): number {
  const ignored = [...PREFILLED_KEYS, 'isPrimary'];
  const keys = Object.keys(cells).filter((key) => !ignored.includes(key));
  let best = -1;
  let bestScore = 0;
  candidates.forEach((candidate, index) => {
    const score = keys.filter((key) => candidate[key] === cells[key]).length;
    if (score > bestScore) {
      best = index;
      bestScore = score;
    }
  });
  return best;
}

/** Изменения записей: правка показывается по полям, новая и удалённая запись - целиком. */
function diffRecords(
  layout: FormRecordLayout,
  before: readonly FormRecordCells[],
  after: readonly FormRecordCells[],
): FormChangeLine[] {
  const gone = [...before];
  const fresh = after.filter((cells) => {
    const same = gone.findIndex((old) => recordHash(old) === recordHash(cells));
    if (same >= 0) gone.splice(same, 1);
    return same < 0;
  });
  const lines: FormChangeLine[] = [];
  for (const cells of fresh) {
    const index = closestRecord(gone, cells);
    const old = gone[index];
    if (old === undefined) {
      const field = `${layout.noun}: новая запись`;
      lines.push({ field, before: '', after: recordText(layout, cells) });
      continue;
    }
    gone.splice(index, 1);
    for (const column of layout.columns) {
      const was = old[column.key] ?? '';
      const now = cells[column.key] ?? '';
      if (was === now) continue;
      const field = `${layout.noun} ${recordTitle(layout, old)}, ${column.header}`;
      lines.push({ field, before: was, after: now });
    }
  }
  for (const cells of gone) {
    const field = `${layout.noun}: запись удаляется`;
    lines.push({ field, before: recordText(layout, cells), after: '' });
  }
  return lines;
}

/** Всё, чем отличаются карточки, включая то, что заодно поправила очистка значений. */
function diffCards(before: SupplierCard, after: SupplierCard): FormChangeLine[] {
  const cells = FORM_CARD_COLUMNS.flatMap(({ key, header }): FormChangeLine[] => {
    const was = formCardText(before, key);
    const now = formCardText(after, key);
    return was === now ? [] : [{ field: header, before: was, after: now }];
  });
  const records = FORM_RECORD_SHEETS.flatMap((sheet) =>
    diffRecords(
      FORM_RECORD_LAYOUTS[sheet],
      cardRecordCells(before, sheet),
      cardRecordCells(after, sheet),
    ),
  );
  const notes = after.notes
    .slice(before.notes.length)
    .map((note): FormChangeLine => ({ field: 'Новая заметка', before: '', after: note.text }));
  return [...cells, ...records, ...notes];
}

/**
 * Наложить изменения анкеты на карточку. Возвращает карточку для записи, список «было - станет»
 * и предупреждения. Список сравнивает исходную карточку с итоговой, поэтому в нём видны и
 * побочные правки (например, очищенный заодно неверный телефон).
 */
export function applyFormChanges(
  existing: SupplierCard,
  changes: FormCardChanges,
  context: CardBuildContext,
): FormApplyResult {
  const warnings: string[] = [];
  // Наложение без полей ставит автора и версию правки по общим правилам карточки.
  const stamped = applyFieldsToCard(existing, {}, context);
  let card = stamped;
  for (const change of changes.cells) {
    card = applyCell(existing, card, change, context, warnings);
  }
  if (identityReplaced(existing, card)) {
    return { card: existing, lines: [], warnings: [IDENTITY_REPLACED_TEXT] };
  }
  const recordsOf = (sheet: FormRecordLayout['sheet']): FormRecordChange[] =>
    changes.records.filter((change) => change.sheet === sheet);
  card = applyContacts(card, recordsOf('contacts'), context, warnings);
  card = applyLocations(card, recordsOf('locations'), context, warnings);
  card = applyOfferings(card, recordsOf('offerings'), context, warnings);
  const sanitized = sanitizeSupplierCard({ ...card, updatedAt: stamped.updatedAt });
  // Сама анкета ничего не изменила: ради одной очистки старых значений карточку не пишем.
  const touched = diffCards(sanitizeSupplierCard(existing).card, sanitized.card).length > 0;
  return {
    card: touched ? sanitized.card : existing,
    lines: touched ? diffCards(existing, sanitized.card) : [],
    warnings: [...new Set([...warnings, ...(touched ? sanitized.warnings : [])])],
  };
}
