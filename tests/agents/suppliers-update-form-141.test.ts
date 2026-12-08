import { beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  cardFromFields,
  supplierCardFieldsSchema,
  type SupplierCardFields,
} from '../../src/agents/suppliers/card-fields';
import { parseSupplierCells } from '../../src/agents/suppliers/import-row';
import { applyFormChanges } from '../../src/agents/suppliers/update-form-changes';
import {
  FORM_CARDS_SHEET,
  FORM_CARD_COLUMNS,
  FORM_CONTROL_HEADER,
  FORM_EXCLUDED_FIELDS,
  FORM_ID_HEADER,
  FORM_RECORD_LAYOUTS,
  FORM_RECORD_SHEETS,
  FORM_RESTORED_COLUMN_KEYS,
  formCardExample,
  formCardText,
  normalizeFormText,
  type FormRecordSheet,
} from '../../src/agents/suppliers/update-form-layout';
import { issueSupplierUpdateForm } from '../../src/agents/suppliers/update-form-tool';
import type {
  FormSheet,
  FormWorkbookBuilder,
} from '../../src/agents/suppliers/update-form-workbook';
import {
  SwitchableAccess,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  turnContext,
  type SupplierWorld,
} from './suppliers-support';

/**
 * Анкета поставщиков, patch-141 (решение владельца 08.12.2026 по п.13): все редактируемые поля
 * карточки в анкете или явно исключены с причиной.
 */

const CONTEXT = { userId: 'u1', nowIso: '2026-05-01T10:00:00.000Z', source: 'chat' as const };

/** Ключ поля правки карточки, который даёт лист записей анкеты. */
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
    for (const column of FORM_RECORD_LAYOUTS[sheet].columns) covered.add(`${field}.${column.key}`);
  }
  return covered;
}

describe('поля анкеты: полнота (п.13, patch-141)', () => {
  test('каждое поле правки карточки есть в анкете или исключено с причиной', () => {
    const covered = formPaths();
    const excluded = new Set(Object.keys(FORM_EXCLUDED_FIELDS));
    const top = (path: string): string => path.split('.')[0] ?? path;
    // Поле, исключённое целиком, исключает и свои вложенные поля.
    const missing = editablePaths().filter(
      (path) => !covered.has(path) && !excluded.has(path) && !excluded.has(top(path)),
    );
    expect(missing).toEqual([]);
    // Причина у каждого исключения, исключённое поле действительно есть и в анкете его нет.
    const paths = new Set(editablePaths());
    for (const [path, reason] of Object.entries(FORM_EXCLUDED_FIELDS)) {
      expect(reason.length).toBeGreaterThan(0);
      expect(paths.has(path)).toBe(true);
      expect(covered.has(path)).toBe(false);
    }
  });

  test('поля, которых не было после 26.11, теперь в анкете', () => {
    const covered = formPaths();
    for (const path of [
      'supplierKinds',
      'brands',
      'regions',
      'productionCity',
      'agencyDiscountPercent',
      'exclusivity',
      'materials',
      'materials.kind',
      'materials.ref',
      'pricingSystem',
      'contacts.roles',
    ]) {
      expect(covered.has(path)).toBe(true);
    }
    const headers = FORM_CARD_COLUMNS.map((column) => column.header);
    for (const header of [
      'Вид поставщика',
      'Скидка для агентства, %',
      'Бренды',
      'Регионы',
      'Город производства',
      'Эксклюзивное партнёрство',
    ]) {
      expect(headers).toContain(header);
    }
    expect(FORM_RESTORED_COLUMN_KEYS).toHaveLength(6);
  });

  test('пример каждой колонки принимается проверкой и попадает в карточку', () => {
    const card = cardFromFields({ name: 'ООО «Проба»' }, CONTEXT, 'sup-probe');
    const cells = FORM_CARD_COLUMNS.map((column) => ({
      key: column.key,
      text: formCardExample(column.key),
    }));
    const result = applyFormChanges(card, { cells, records: [] }, CONTEXT);
    expect(result.warnings).toEqual([]);
    for (const column of FORM_CARD_COLUMNS) {
      expect(formCardExample(column.key)).not.toBe('');
      if (column.key === 'note') continue;
      expect(formCardText(result.card, column.key)).not.toBe('');
    }
    expect(result.card.notes.map((note) => note.text)).toContain(formCardExample('note'));
  });
});

/** Сборщик-заглушка: запоминает листы каждого файла. */
class RecordingWorkbook implements FormWorkbookBuilder {
  files: FormSheet[][] = [];
  build(sheets: readonly FormSheet[]): Uint8Array {
    this.files.push([...sheets]);
    return new Uint8Array([this.files.length]);
  }
}

let world: SupplierWorld;
let workbook: RecordingWorkbook;

async function save(id: string, fields: SupplierCardFields): Promise<SupplierCard> {
  return world.suppliers.saveCard(cardFromFields(fields, CONTEXT, id));
}

/** Лист файла по названию. */
function sheetOf(file: readonly FormSheet[] | undefined, name: string): FormSheet {
  const found = file?.find((sheet) => sheet.name === name);
  if (found === undefined) throw new Error(`нет листа ${name}`);
  return found;
}

const headersOf = (sheet: FormSheet): string[] =>
  (sheet.rows[0] ?? []).map((cell) => normalizeFormText(cell.text));

beforeEach(async () => {
  world = buildSupplierWorld();
  workbook = new RecordingWorkbook();
  world.deps.access = new SwitchableAccess();
  world.deps.formWorkbook = workbook;
  await save('sup-1', {
    name: 'ООО «Альфа»',
    supplierKinds: ['stock', 'branding'],
    brands: ['Альфа-Бренд'],
    regions: ['Казань'],
    productionCity: 'Казань',
    agencyDiscountPercent: 7,
    exclusivity: 'по ручкам',
  });
});

describe('выдача анкеты с возвращёнными полями', () => {
  test('вся карточка: новые колонки заполнены значениями карточки', async () => {
    await issueSupplierUpdateForm.execute({}, world.host, turnContext(USER_A, THREAD_A));
    const cards = sheetOf(workbook.files[0], FORM_CARDS_SHEET);
    const headers = headersOf(cards);
    const value = (header: string): string => cards.rows[1]?.[headers.indexOf(header)]?.text ?? '';
    expect(value('Вид поставщика')).toBe('готовая складская продукция; услуги по нанесению');
    expect(value('Бренды')).toBe('Альфа-Бренд');
    expect(value('Регионы')).toBe('Казань');
    expect(value('Город производства')).toBe('Казань');
    expect(value('Скидка для агентства, %')).toBe('7');
    expect(value('Эксклюзивное партнёрство')).toBe('по ручкам');
  });

  test('сотрудник назвал возвращённые поля словами: они в анкете', async () => {
    await issueSupplierUpdateForm.execute(
      { fields: ['бренды', 'вид поставщика', 'сайт'] },
      world.host,
      turnContext(USER_A, THREAD_A),
    );
    const cards = sheetOf(workbook.files[0], FORM_CARDS_SHEET);
    expect(headersOf(cards)).toEqual([
      FORM_ID_HEADER,
      'Название',
      'Вид поставщика',
      'ИНН',
      'Сайт',
      'Бренды',
      FORM_CONTROL_HEADER,
    ]);
  });
});
