import {
  WEB_FILL_NOTE,
  checkedContacts,
  contactNameForUse,
  isWebFillContact,
  primaryContact,
  type SupplierContact,
} from './supplier-card';

/**
 * Строка «Контакты» шорт-листа (patch-158, .23). На бою 10.12 у всех 10 поставщиков телефон в
 * карточке был, но у основного контакта - только почта, и в шорт-листе телефонов не было
 * вовсе. Теперь: основной контакт (ФИО, телефон, почта), а если у него нет телефона - телефон
 * следующего по порядку контакта с телефоном, вместе с его ФИО. Только записанное в карточке.
 */

/** Значение поля без пробелов по краям; пустое - undefined. */
function filled(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

/**
 * Первый после основного контакт с телефоном; у основного телефон есть или телефона нет ни у
 * кого - undefined.
 */
export function phoneFallbackContact(
  contacts: readonly SupplierContact[],
): SupplierContact | undefined {
  const main = primaryContact(contacts);
  if (main === undefined || filled(main.phone) !== undefined) return undefined;
  return contacts.find((contact) => contact !== main && filled(contact.phone) !== undefined);
}

/** Части одного контакта для строки: ФИО (если его можно называть), телефон, почта. */
function contactParts(contact: SupplierContact, withEmail: boolean): string[] {
  return [
    contactNameForUse(contact),
    filled(contact.phone),
    withEmail ? filled(contact.email) : undefined,
  ].filter((part): part is string => part !== undefined);
}

/**
 * Строка контактов карточки: основной контакт, затем через «; » - контакт с телефоном, если у
 * основного его нет (почта второго не нужна: она есть у основного или в карточке). Нет ни
 * одного сведения - undefined.
 */
export function contactsLineOf(contacts: readonly SupplierContact[]): string | undefined {
  // patch-171: проверенные контакты - как раньше; записанные из интернета - в конце, с пометкой.
  const checked = checkedContacts(contacts);
  const main = primaryContact(checked);
  const groups = main === undefined ? [] : [contactParts(main, true)];
  const extra = phoneFallbackContact(checked);
  if (extra !== undefined) groups.push(contactParts(extra, false));
  const shown = groups.filter((parts) => parts.length > 0).map((parts) => parts.join(', '));
  const web = contacts
    .filter(isWebFillContact)
    .flatMap((contact) => [filled(contact.phone), filled(contact.email)])
    .filter((part): part is string => part !== undefined);
  if (web.length > 0) shown.push(`${web.join(', ')} (${WEB_FILL_NOTE})`);
  return shown.length === 0 ? undefined : shown.join('; ');
}
