import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';

import { describeSupplierCard } from '../../src/agents/suppliers/card-view';
import {
  findSupplierTable,
} from '../../src/agents/suppliers/import-suppliers-file';
import { parseSupplierRow } from '../../src/agents/suppliers/import-row';
import {
  SUPPLIER_TEMPLATE_COLUMNS,
  matchSupplierHeaders,
  resolveSupplierColumn,
} from '../../src/agents/suppliers/supplier-template';
import { sanitizeSupplierCard } from '../../src/agents/suppliers/card-sanitize';
import {
  CATEGORIES_FIELD_LABEL,
  MAX_SUPPLY_ITEMS,
  validateSupplierCard,
  type SupplierCard,
} from '../../src/kit/domain/supplier-card';
import { findUpdateForm } from '../../src/agents/suppliers/update-form-import';

/** Пакет 86, R8: одна подпись поля categories, прежние названия понимаются на входе. */
const LABEL = 'Виды товарных групп работы / производства';
const OLD_NAMES = ['Категория', 'Категории', 'Товарная группа', 'Товарные группы'];

const card: SupplierCard = {
  id: 's',
  name: 'ООО «Альфа»',
  status: 'active',
  contacts: [],
  supplies: { categories: ['пледы'], brands: [], regions: [] },
  terms: {},
  notes: [],
};

describe('подпись поля категорий', () => {
  test('карточка, шаблон и проверки называют поле одинаково', () => {
    expect(CATEGORIES_FIELD_LABEL).toBe(LABEL);
    expect(describeSupplierCard(card, 'Карточка')).toContain(`${LABEL}: пледы`);
    const column = SUPPLIER_TEMPLATE_COLUMNS.find((item) => item.key === 'categories');
    expect(column?.header).toBe(LABEL);
    const many = Array.from({ length: MAX_SUPPLY_ITEMS + 1 }, (_, i) => `вид ${i}`);
    const long = { ...card, supplies: { ...card.supplies, categories: many } };
    expect(validateSupplierCard(long).map((issue) => issue.message).join()).toContain(LABEL);
    expect(sanitizeSupplierCard(long).warnings.join()).toContain(LABEL);
  });

  test('прежние названия и новое попадают в то же поле', () => {
    for (const name of [...OLD_NAMES, LABEL]) {
      expect(resolveSupplierColumn(name)?.key).toBe('categories');
    }
  });

  test('файл со старым и с новым заголовком загружается в categories', () => {
    for (const header of [...OLD_NAMES, LABEL]) {
      const table = [
        ['Название', 'ИНН', header],
        ['ООО «Бета»', '7707083893', 'пледы; кружки'],
      ];
      expect(matchSupplierHeaders(table[0] ?? [])?.get('categories')).toBe(2);
      const found = findSupplierTable([table]);
      const row = found?.rows[0];
      if (found === null || found === undefined || row === undefined) throw new Error('нет');
      const parsed = parseSupplierRow(row.cells, found.columns);
      expect(JSON.stringify(parsed)).toContain('"categories":["пледы","кружки"]');
    }
  });

  test('готовый шаблон xlsx пересобран с новой подписью', async () => {
    const bytes = await readFile('docs/templates/supplier-template.xlsx');
    const script =
      'import sys,io,zipfile;z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));' +
      'print("".join(z.read(n).decode() for n in z.namelist() if n.endswith(".xml")))';
    const read = Bun.spawnSync(['python3', '-I', '-c', script], { stdin: bytes });
    const text = read.stdout.toString();
    expect(text).toContain(LABEL);
    expect(text).not.toContain('>Товарные группы<');
  });
});

test('анкета обновления, выданная до переименования: столбец категорий читается', () => {
  for (const header of ['Товарные группы', 'Виды товарных групп работы / производства']) {
    const form = findUpdateForm([
      [
        ['ID карточки', 'Название', header],
        ['s1', 'Тест', 'пледы'],
      ],
    ]);
    expect(form?.cards?.columns.get('categories')).toBe(2);
  }
});
