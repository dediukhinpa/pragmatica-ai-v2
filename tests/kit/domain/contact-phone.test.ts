import { describe, expect, test } from 'bun:test';
import { contactsLineOf, phoneFallbackContact } from '../../../src/kit/domain/contact-phone';
import type { SupplierContact } from '../../../src/kit/domain/supplier-card';

// Синтетика: вымышленные имена, телефоны и почты на .test.

const MAIN: SupplierContact = {
  fullName: 'Анна Морозова',
  email: 'sales@vazy.test',
  isPrimary: true,
};
const PHONE_ONE: SupplierContact = {
  fullName: 'Иван Лесков',
  phone: '+79990001122',
  isPrimary: false,
};
const PHONE_TWO: SupplierContact = {
  fullName: 'Олег Тихонов',
  phone: '+79990003344',
  isPrimary: false,
};

describe('строка «Контакты» шорт-листа: телефон не теряется (patch-158)', () => {
  test('у основного нет телефона - телефон следующего контакта с телефоном и его ФИО', () => {
    const contacts = [MAIN, { fullName: 'Без телефона', email: 'b@vazy.test', isPrimary: false }];
    expect(contactsLineOf([...contacts, PHONE_ONE, PHONE_TWO])).toBe(
      'Анна Морозова, sales@vazy.test; Иван Лесков, +79990001122',
    );
    expect(phoneFallbackContact([...contacts, PHONE_ONE, PHONE_TWO])).toBe(PHONE_ONE);
  });

  test('телефона нет ни у кого - только основной контакт, как раньше', () => {
    const contacts = [MAIN, { fullName: 'Без телефона', email: 'b@vazy.test', isPrimary: false }];
    expect(contactsLineOf(contacts)).toBe('Анна Морозова, sales@vazy.test');
    expect(phoneFallbackContact(contacts)).toBeUndefined();
  });

  test('у основного телефон есть - второй контакт не добавляется', () => {
    const main = { ...MAIN, phone: '+79990005566' };
    expect(contactsLineOf([main, PHONE_ONE])).toBe(
      'Анна Морозова, +79990005566, sales@vazy.test',
    );
  });

  test('пустой телефон - не телефон; основной не первым - берётся первый другой по порядку', () => {
    const blank = { fullName: 'Пробелы', phone: '  ', isPrimary: false };
    expect(contactsLineOf([PHONE_TWO, blank, MAIN])).toBe(
      'Анна Морозова, sales@vazy.test; Олег Тихонов, +79990003344',
    );
    expect(contactsLineOf([MAIN, blank])).toBe('Анна Морозова, sales@vazy.test');
  });

  test('у основного ничего нет - строка из контакта с телефоном; контактов нет - undefined', () => {
    expect(contactsLineOf([{ isPrimary: true }, PHONE_ONE])).toBe('Иван Лесков, +79990001122');
    expect(contactsLineOf([{ isPrimary: true }])).toBeUndefined();
    expect(contactsLineOf([])).toBeUndefined();
  });
});
