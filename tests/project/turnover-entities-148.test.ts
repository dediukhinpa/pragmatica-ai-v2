import { describe, expect, test } from 'bun:test';
import { parseTurnoverByEntity } from '../../src/kit/domain/turnover-entities';
import { cardFromFields } from '../../src/agents/suppliers/card-fields';
import { parseSupplierCells } from '../../src/agents/suppliers/import-row';
import { applyFormChanges } from '../../src/agents/suppliers/update-form-changes';
import { supplierCardFieldsSchema } from '../../src/agents/suppliers/card-fields';

/**
 * Оборот по юрлицам (patch-148, TASKS п.2): «ООО А (ИНН): 2024 - …; ООО Б (ИНН): 2024 - …».
 * Структура не меняется: сумма по годам в «Оборот по годам», разбивка - заметкой. ИНН
 * вымышленные, с верной контрольной суммой.
 */

const INN_A = '7707083893';
const INN_B = '7736050003';
const MLN = 1_000_000;
const CONTEXT = { userId: 'u1', nowIso: '2026-05-01T10:00:00.000Z', source: 'file' as const };
const WRITTEN = 'записана сумма по 2 юрлицам, разбивка - в заметке';
const TWO = `ООО А (${INN_A}): 2024 - 100 млн, 2023 - 90 млн; ООО Б (${INN_B}): 2024 - 50 млн`;

describe('разбор оборота по юрлицам', () => {
  test('сумма по годам; год записан, только если суммы всех юрлиц разобраны', () => {
    expect(parseTurnoverByEntity(TWO)).toEqual({
      ok: true,
      years: [
        { year: 2024, rub: 150 * MLN },
        { year: 2023, rub: 90 * MLN },
      ],
      entities: 2,
      skippedYears: [],
    });
    const broken = `ООО А (${INN_A}): 2024 - 100 млн; 2023 - много\nООО Б (${INN_B}): 2023 - 5 млн`;
    expect(parseTurnoverByEntity(broken)).toEqual({
      ok: true,
      years: [{ year: 2024, rub: 100 * MLN }],
      entities: 2,
      skippedYears: [2023],
    });
  });

  test('не этот формат: обычный оборот по годам, текст без юрлица в начале, часть без года', () => {
    expect(parseTurnoverByEntity('2024 - 100 млн').ok).toBe(false);
    expect(parseTurnoverByEntity(`итого; ООО А (${INN_A}): 2024 - 1 млн`).ok).toBe(false);
    expect(parseTurnoverByEntity(`ООО А (${INN_A}): много`).ok).toBe(false);
  });
});

describe('анкета и шаблон: строка по юрлицам не режется', () => {
  test('разбор ячейки: сумма в обороте, разбивка заметкой, сообщение сотруднику', () => {
    const parsed = parseSupplierCells((key) => (key === 'turnover' ? TWO : undefined));
    expect(parsed.fields.turnoverByYear).toEqual([
      { year: 2024, rub: 150 * MLN },
      { year: 2023, rub: 90 * MLN },
    ]);
    expect(parsed.fields.note).toBe(`Оборот по юрлицам: ${TWO}`);
    expect(parsed.warnings.join('\n')).toContain(WRITTEN);
  });

  test('заметка строки и разбивка - одной заметкой', () => {
    const parsed = parseSupplierCells((key) =>
      key === 'turnover' ? TWO : key === 'note' ? 'работали в 2024' : undefined,
    );
    expect(parsed.fields.note).toBe(`работали в 2024\nОборот по юрлицам: ${TWO}`);
  });

  test('анкета: сообщение в отчёте; повторная загрузка заметку не повторяет', () => {
    const card = cardFromFields({ name: 'ООО «Альфа»' }, CONTEXT, 's1');
    const changes = { cells: [{ key: 'turnover', text: TWO }], records: [] };
    const first = applyFormChanges(card, changes, CONTEXT);
    expect(first.card.turnoverByYear?.[0]).toEqual({ year: 2024, rub: 150 * MLN });
    expect(first.warnings.join('\n')).toContain(WRITTEN);
    expect(first.card.notes.map((note) => note.text)).toEqual([`Оборот по юрлицам: ${TWO}`]);
    const again = applyFormChanges(first.card, changes, CONTEXT);
    expect(again.card.notes).toHaveLength(1);
  });

  test('запись со слов сотрудника: подсказка формата в описании поля', () => {
    const description = supplierCardFieldsSchema.shape.turnoverByYear.description ?? '';
    expect(description).toContain('ООО А (ИНН): 2024');
    expect(description).toContain('note');
  });
});
