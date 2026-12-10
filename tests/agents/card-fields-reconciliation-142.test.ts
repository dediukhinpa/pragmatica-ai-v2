import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { FORM_CARRIER_KEY } from '../../src/agents/suppliers/update-form-addresses';
import { CARRIER_KEYS } from '../../src/kit/domain/location-carrier';
import {
  cardFromFields,
  supplierCardFieldsSchema,
} from '../../src/agents/suppliers/card-fields';
import { applyFormChanges } from '../../src/agents/suppliers/update-form-changes';
import { DIRECTOR_FIELD_SOURCE, directorFieldContact } from '../../src/kit/domain/supplier-card';
import { parseSupplierCells } from '../../src/agents/suppliers/import-row';
import {
  FORM_CARD_COLUMNS,
  FORM_EXCLUDED_FIELDS,
  FORM_RECORD_LAYOUTS,
  FORM_RECORD_SHEETS,
  contactCells,
  formCardExample,
  type FormRecordSheet,
} from '../../src/agents/suppliers/update-form-layout';
import {
  SHORTLIST_CARD_FILE_EXCLUDED,
  shortlistCardFilePaths,
} from '../../src/agents/order-calc/shortlist-cards-file';

/**
 * Сверка полей карточки (patch-142, исполнитель C): вход правки карточки (= поля инструкции в
 * карточке) -> анкета -> файл карточек шорт-листа. Тест общий для анкеты и файла: поле, которого
 * нет ни в одной из них и нет в списке исключений с причиной, - красный тест. Поля, скрытые 08.12,
 * - ни в анкете, ни в файле (решение 7 отменено владельцем 09.12, patch-147); руководитель -
 * контактом с ролью (решение 17).
 */

const RECORD_FIELDS: Readonly<Record<FormRecordSheet, string>> = {
  contacts: 'contacts',
  locations: 'locations',
  offerings: 'offerings',
};

/** Схема объекта под обёртками (необязательность, список, проверка); null - не объект. */
function objectShape(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> | null {
  let current = schema;
  for (;;) {
    if (current instanceof z.ZodOptional || current instanceof z.ZodNullable) {
      current = current.unwrap();
    } else if (current instanceof z.ZodArray) {
      current = current.element;
    } else if (current instanceof z.ZodEffects) {
      current = current.innerType();
    } else {
      break;
    }
  }
  return current instanceof z.ZodObject ? (current.shape as Record<string, z.ZodTypeAny>) : null;
}

/** Все поля правки карточки: верхние и вложенные через точку. */
function editablePaths(): string[] {
  const shape = supplierCardFieldsSchema.shape as Record<string, z.ZodTypeAny>;
  return Object.entries(shape).flatMap(([key, schema]) => {
    const nested = objectShape(schema);
    return [key, ...Object.keys(nested ?? {}).map((sub) => `${key}.${sub}`)];
  });
}

/** Поля, которые дал разбор ячейки: верхние и вложенные через точку. */
function parsedPaths(fields: Record<string, unknown>): string[] {
  return Object.entries(fields).flatMap(([key, value]) => {
    const items: unknown[] = Array.isArray(value) ? value : [value];
    const nested = items.flatMap((item) =>
      item !== null && typeof item === 'object'
        ? Object.keys(item).map((sub) => `${key}.${sub}`)
        : [],
    );
    return [key, ...nested];
  });
}

/** Что правит анкета: разбор примера каждой колонки и колонки листов записей. */
function formPaths(): Set<string> {
  const covered = new Set<string>();
  for (const column of FORM_CARD_COLUMNS) {
    const example = formCardExample(column.key);
    const { fields } = parseSupplierCells((key) => (key === column.key ? example : undefined));
    for (const path of parsedPaths(fields)) covered.add(path);
  }
  for (const sheet of FORM_RECORD_SHEETS) {
    const field = RECORD_FIELDS[sheet];
    covered.add(field);
    for (const column of FORM_RECORD_LAYOUTS[sheet].columns) {
      // «Для перевозчика» (patch-148) правит пять полей места одной ячейкой.
      const keys = column.key === FORM_CARRIER_KEY ? CARRIER_KEYS : [column.key];
      for (const key of keys) covered.add(`${field}.${key}`);
    }
  }
  return covered;
}

/** Не покрыто: ни в показе, ни в исключениях (исключение верхнего поля - и для вложенных). */
function uncovered(
  shown: ReadonlySet<string>,
  excluded: Readonly<Record<string, string>>,
): string[] {
  const top = (path: string): string => path.split('.')[0] ?? path;
  return editablePaths().filter(
    (path) => !shown.has(path) && excluded[path] === undefined && excluded[top(path)] === undefined,
  );
}

/** Поля раздела 9 «Оценка поставщика» (patch-145: показывать в анкете и в файле карточек). */
const EVALUATION_PATHS = [
  'strengths',
  'weaknesses',
  'defectRatePercent',
  'claimsHandling',
  'competitiveAdvantages',
  'customers',
  'turnoverByYear',
  'okved',
  'employeeCount',
] as const;

/** Поля, скрытые от сотрудника 08.12 (patch-147: снова скрыты в анкете и файле). */
const HIDDEN_0812 = [
  'supplierKinds',
  'analytics',
  'brands',
  'regions',
  'productionCity',
  'agencyDiscountPercent',
  'exclusivity',
  'contacts.messenger',
] as const;

describe('сверка полей карточки: анкета и файл карточек (patch-142)', () => {
  const form = formPaths();
  const file = shortlistCardFilePaths();

  test('каждое поле карточки есть в анкете и в файле или исключено с причиной', () => {
    expect(uncovered(form, FORM_EXCLUDED_FIELDS)).toEqual([]);
    expect(uncovered(file, SHORTLIST_CARD_FILE_EXCLUDED)).toEqual([]);
  });

  test('исключение - с причиной, поле существует и действительно не показано', () => {
    const paths = new Set(editablePaths());
    for (const [shown, excluded] of [
      [form, FORM_EXCLUDED_FIELDS],
      [file, SHORTLIST_CARD_FILE_EXCLUDED],
    ] as const) {
      for (const [path, reason] of Object.entries(excluded)) {
        expect(reason.length).toBeGreaterThan(0);
        expect(paths.has(path)).toBe(true);
        expect(shown.has(path)).toBe(false);
      }
    }
  });

  test('поля, скрытые 08.12, - ни в анкете, ни в файле (решение 7 отменено, patch-147)', () => {
    for (const path of [...HIDDEN_0812, 'contacts.isPrimary']) {
      expect(form.has(path)).toBe(false);
      expect(file.has(path)).toBe(false);
      expect(FORM_EXCLUDED_FIELDS[path]?.length ?? 0).toBeGreaterThan(0);
      expect(SHORTLIST_CARD_FILE_EXCLUDED[path]?.length ?? 0).toBeGreaterThan(0);
    }
  });

  test('руководитель: в файле - контакт с ролью, в анкете - без своей колонки (решение 17)', () => {
    expect(file.has('directorName')).toBe(true);
    expect(form.has('directorName')).toBe(false);
    expect(FORM_EXCLUDED_FIELDS['directorName']).toContain('контакт с ролью');
    expect(form.has('contacts.roles')).toBe(true);
  });

  test('исключения анкеты и файла расходятся только там, где есть причина', () => {
    // Банк правится анкетой, но в файл (для любого сотрудника) не идёт; оценка поставщика с
    // patch-145 - и в анкете, и в файле.
    const onlyFile = Object.keys(SHORTLIST_CARD_FILE_EXCLUDED).filter(
      (path) => form.has(path),
    );
    expect(onlyFile).toContain('bankName');
    expect(onlyFile).not.toContain('strengths');
  });

  test('оценка (раздел 9) - в анкете и в файле, банка и заметок в файле нет (patch-145)', () => {
    for (const path of EVALUATION_PATHS) {
      expect(form.has(path)).toBe(true);
      expect(file.has(path)).toBe(true);
      expect(SHORTLIST_CARD_FILE_EXCLUDED[path]).toBeUndefined();
    }
    // Прежняя сумма оборота без года: в файле - в той же колонке, в анкете - та же колонка.
    expect(file.has('turnoverRub')).toBe(true);
    expect(FORM_EXCLUDED_FIELDS['turnoverRub']).toContain('та же колонка');
    for (const path of ['bankName', 'bik', 'settlementAccount', 'correspondentAccount', 'note']) {
      expect(file.has(path)).toBe(false);
      expect(SHORTLIST_CARD_FILE_EXCLUDED[path]?.length ?? 0).toBeGreaterThan(0);
    }
  });
});

describe('руководитель из реквизитов в анкете - строкой контакта с ролью (решение 17)', () => {
  const CONTEXT = { userId: 'u1', nowIso: '2026-12-08T10:00:00.000Z', source: 'chat' as const };
  const DIRECTOR = 'Тестов Директор Тестович';
  const card = cardFromFields({ name: 'ООО «Проба»', directorName: DIRECTOR }, CONTEXT, 'sup-dir');
  const director = directorFieldContact(card);
  if (director === undefined) throw new Error('нет заготовки руководителя');

  test('заготовка: роль, ФИО и источник; есть контакт-директор - заготовки нет', () => {
    expect(director).toEqual({
      fullName: DIRECTOR,
      roles: ['director'],
      source: DIRECTOR_FIELD_SOURCE,
      isPrimary: false,
    });
    const withContact = cardFromFields(
      {
        name: 'ООО «Проба»',
        directorName: DIRECTOR,
        contacts: [{ email: 'd@x.test', roles: ['director'] }],
      },
      CONTEXT,
      'sup-dir-2',
    );
    expect(directorFieldContact(withContact)).toBeUndefined();
  });

  test('нетронутая строка руководителя при загрузке контактом не становится', () => {
    const result = applyFormChanges(
      card,
      { cells: [], records: [{ sheet: 'contacts', cells: contactCells(director) }] },
      CONTEXT,
    );
    expect(result.warnings).toEqual([]);
    expect(result.card.contacts).toEqual(card.contacts);
  });

  test('строка с телефоном - контакт с ролью директора, заготовки больше нет', () => {
    const cells = { ...contactCells(director), phone: '+7 900 000-00-09' };
    const result = applyFormChanges(
      card,
      { cells: [], records: [{ sheet: 'contacts', cells }] },
      CONTEXT,
    );
    const added = result.card.contacts.find((contact) => contact.fullName === DIRECTOR);
    expect(added?.roles).toEqual(['director']);
    expect(directorFieldContact(result.card)).toBeUndefined();
  });
});
