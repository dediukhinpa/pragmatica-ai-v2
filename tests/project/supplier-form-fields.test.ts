import { beforeEach, describe, expect, test } from 'bun:test';
import { cardFromFields } from '../../src/agents/suppliers/card-fields';
import {
  FORM_CARDS_SHEET,
  FORM_CARD_COLUMNS,
  FORM_CONTROL_HEADER,
  FORM_ID_HEADER,
} from '../../src/agents/suppliers/update-form-layout';
import {
  isFormIdentityField,
  issueSupplierUpdateForm,
} from '../../src/agents/suppliers/update-form-tool';
import type {
  FormSheet,
  FormWorkbookBuilder,
} from '../../src/agents/suppliers/update-form-workbook';
import {
  INN_ALPHA,
  SwitchableAccess,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  turnContext,
  type SupplierWorld,
} from '../agents/suppliers-support';

/**
 * patch-147, Дополнение 3. Живая жалоба: модель передала `fields=[name, inn]`, хотя сотрудник
 * полей не называл, и основной лист анкеты сузился до названия и ИНН. Название и ИНН в анкете
 * есть всегда, поэтому fields из одних опознающих полей - «поля не названы»: основной лист
 * целиком. Названо хоть одно другое поле - прежнее поведение. Карточка вымышленная.
 */

const CONTEXT = { userId: 'u1', nowIso: '2026-05-01T10:00:00.000Z', source: 'chat' as const };
const CONTACTS_SHEET = 'Контакты';
const PLACES_SHEET = 'Адреса';

/** Сборщик анкеты-заглушка: запоминает листы каждого файла. */
class RecordingWorkbook implements FormWorkbookBuilder {
  files: FormSheet[][] = [];
  build(sheets: readonly FormSheet[]): Uint8Array {
    this.files.push([...sheets]);
    return new Uint8Array([this.files.length]);
  }
}

let world: SupplierWorld;
let workbook: RecordingWorkbook;

beforeEach(async () => {
  world = buildSupplierWorld();
  workbook = new RecordingWorkbook();
  world.deps.access = new SwitchableAccess();
  world.deps.formWorkbook = workbook;
  await world.suppliers.saveCard(
    cardFromFields(
      { name: 'ООО «Альфа»', inn: INN_ALPHA, website: 'alfa.example.ru' },
      CONTEXT,
      'sup-1',
    ),
  );
});

type FormInput = Parameters<typeof issueSupplierUpdateForm.execute>[0];

/** Выдать анкету; вернуть заголовки основного листа и имена листов файла. */
async function issue(input: FormInput): Promise<{ headers: string[]; sheets: string[] }> {
  await issueSupplierUpdateForm.execute(input, world.host, turnContext(USER_A, THREAD_A));
  const file = workbook.files.at(-1) ?? [];
  const cards = file.find((sheet) => sheet.name === FORM_CARDS_SHEET);
  return {
    headers: (cards?.rows[0] ?? []).map((cell) => cell.text),
    sheets: file.map((sheet) => sheet.name),
  };
}

/** Основной лист всей карточки: id, все колонки анкеты, служебная колонка. */
const FULL_HEADERS = [
  FORM_ID_HEADER,
  ...FORM_CARD_COLUMNS.map((column) => column.header),
  FORM_CONTROL_HEADER,
];

describe('fields из одних опознающих полей - поля не названы', () => {
  test('[name, inn], «название, ИНН», один ИНН, [] и без fields - вся карточка', async () => {
    for (const input of [
      { fields: ['name', 'inn'] },
      { fields: ['название', 'ИНН'] },
      { fields: ['inn'] },
      { fields: [] },
      {},
    ]) {
      const { headers, sheets } = await issue(input);
      expect(headers).toEqual(FULL_HEADERS);
      expect(sheets).toContain(CONTACTS_SHEET);
      expect(sheets).toContain(PLACES_SHEET);
    }
  });

  test('живой вызов: name, inn и листы - основной лист целиком, листы - названные', async () => {
    const { headers, sheets } = await issue({ fields: ['name', 'inn'], sections: ['contacts'] });
    expect(headers).toEqual(FULL_HEADERS);
    expect(sheets).toContain(CONTACTS_SHEET);
    expect(sheets).not.toContain(PLACES_SHEET);
  });

  test('названы только листы, без полей - прежнее поведение: название и ИНН', async () => {
    const { headers } = await issue({ sections: ['contacts'] });
    expect(headers).toEqual([FORM_ID_HEADER, 'Название', 'ИНН', FORM_CONTROL_HEADER]);
  });
});

describe('названо другое поле - прежнее поведение', () => {
  test('fields=[name, inn, сайт] - опознающие и сайт', async () => {
    const { headers } = await issue({ fields: ['name', 'inn', 'сайт'] });
    expect(headers).toEqual([FORM_ID_HEADER, 'Название', 'ИНН', 'Сайт', FORM_CONTROL_HEADER]);
  });

  test('группа с ИНН и другими полями («реквизиты») сужает анкету', async () => {
    expect(isFormIdentityField('реквизиты')).toBe(false);
    const { headers } = await issue({ fields: ['реквизиты'] });
    expect(headers).toContain('ИНН');
    expect(headers).toContain('КПП');
    expect(headers).not.toContain('Сайт');
  });

  test('опознающее поле - только название и ИНН, словами и ключами', () => {
    for (const field of ['name', 'inn', 'Название', 'инн']) {
      expect(isFormIdentityField(field)).toBe(true);
    }
    for (const field of ['сайт', 'телефон', 'нет такого поля']) {
      expect(isFormIdentityField(field)).toBe(false);
    }
  });
});
