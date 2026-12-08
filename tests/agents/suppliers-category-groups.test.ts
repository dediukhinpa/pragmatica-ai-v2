import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryAccessPolicy, MemoryTableExporter } from '@business-ai/adapters';
import type { ExportedFile, TableExporter, TableFormat, TableSheet } from '@business-ai/core';
import { exportSuppliers } from '../../src/agents/suppliers/export-suppliers';
import { findSupplierCard } from '../../src/agents/suppliers/supplier-tools';
import { issueSupplierUpdateForm } from '../../src/agents/suppliers/update-form-tool';
import { FORM_CARDS_SHEET } from '../../src/agents/suppliers/update-form-layout';
import type {
  FormSheet,
  FormWorkbookBuilder,
} from '../../src/agents/suppliers/update-form-workbook';
import { ACTION_EXPORT_SUPPLIERS } from '../../src/kit/domain/access.owned';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  SwitchableAccess,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  turnContext,
  type SupplierWorld,
} from './suppliers-support';

/**
 * Товарные группы-синонимы (04.12.2026) в выгрузке, анкете и поиске карточек: общая группа
 * («персонализация») находит частные виды в категориях, видах персонализации и технологиях;
 * запрос вне группы ищется прежней подстрокой. Карточки выдуманные.
 */

const BOT = 'prices';
const NOTE = 'Товарная группа «персонализация» - искала: персонализация, нанесение';

/** Выгрузка, запоминающая листы: тест видит, какие поставщики попали в файл. */
class RecordingExporter implements TableExporter {
  sheets: TableSheet[] = [];
  async export(
    sheets: readonly TableSheet[],
    format: TableFormat,
    fileName: string,
  ): Promise<ExportedFile> {
    this.sheets = [...sheets];
    return new MemoryTableExporter().export(sheets, format, fileName);
  }
}

/** Сборщик анкеты-заглушка: число карточек на листе карточек. */
class CountingWorkbook implements FormWorkbookBuilder {
  cards = 0;
  build(sheets: readonly FormSheet[]): Uint8Array {
    const cards = sheets.find((sheet) => sheet.name === FORM_CARDS_SHEET);
    this.cards += (cards?.rows.length ?? 1) - 1;
    return new Uint8Array([1]);
  }
}

let world: SupplierWorld;
let exporter: RecordingExporter;
const ctx = () => turnContext(USER_A, THREAD_A, BOT);

async function seed(
  id: string,
  name: string,
  categories: string[],
  extra: Partial<SupplierCard> = {},
): Promise<void> {
  await world.suppliers.saveCard({
    id,
    name,
    status: 'active',
    contacts: [],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
    ...extra,
  });
}

/** Названия поставщиков в последнем файле выгрузки (первый столбец - название). */
function exportedNames(): string[] {
  const rows = exporter.sheets[0]?.rows ?? [];
  return rows.map((row) => String(row[0])).sort();
}

beforeEach(async () => {
  world = buildSupplierWorld();
  const access = new MemoryAccessPolicy();
  access.allow({ userId: USER_A, botId: BOT, action: ACTION_EXPORT_SUPPLIERS });
  world.deps.access = access;
  exporter = new RecordingExporter();
  world.deps.tableExporter = exporter;
  await seed('g-laser', 'Гравёр Север', ['Лазерная гравировка']);
  await seed('g-foil', 'Тиснение Плюс', ['тиснение кожи']);
  await seed('g-thread', 'Нитка', ['вышивка на текстиле']);
  await seed('g-gift', 'Сувенир-Мастер', ['сувениры с гравировкой']);
  await seed('g-pad', 'Тампо Юг', ['ручки'], { personalizationTypes: ['Тампопечать'] });
  await seed('g-uv', 'Ультра', ['кружки'], { technologies: ['УФ-печать'] });
  await seed('g-shoe', 'Обувь Плюс', ['обувь', 'персонализация обуви']);
  await seed('g-logo', 'Футболка-Принт', ['одежда с логотипом']);
  await seed('s-medal', 'Медальон', ['медали и кубки']);
  await seed('s-honey', 'Пасека', ['Мёд']);
  await seed('m-bolt', 'Металл', ['крепёж']);
});

const PERSONALIZED = [
  'Гравёр Север',
  'Нитка',
  'Обувь Плюс',
  'Сувенир-Мастер',
  'Тампо Юг',
  'Тиснение Плюс',
  'Ультра',
  'Футболка-Принт',
].sort();

describe('выгрузка по товарной группе', () => {
  test('«персонализация» находит виды нанесения, в том числе в доп. полях карточки', async () => {
    const out = await exportSuppliers.execute(
      { fields: ['инн'], category: 'персонализация' },
      world.host,
      ctx(),
    );
    expect(exportedNames()).toEqual(PERSONALIZED);
    expect(out.message).toContain(NOTE);
    expect(out.message).toContain('по каким словам искала');
    const [entry] = await world.audit.list();
    expect(entry?.details).toContain('filters=category group=personalization');
    // В журнале ключ группы, а не значение фильтра.
    expect(entry?.details).not.toContain('персонализ');
  });

  test('«персонализация обуви» не расширяется: прежняя подстрока', async () => {
    const out = await exportSuppliers.execute(
      { fields: ['инн'], category: 'персонализация обуви' },
      world.host,
      ctx(),
    );
    expect(exportedNames()).toEqual(['Обувь Плюс']);
    expect(out.message).not.toContain('искала');
    const [entry] = await world.audit.list();
    expect(entry?.details).not.toContain('group=');
  });

  test('смесь групп («одежда с логотипом») не расширяется', async () => {
    await exportSuppliers.execute(
      { fields: ['инн'], category: 'одежда с логотипом' },
      world.host,
      ctx(),
    );
    expect(exportedNames()).toEqual(['Футболка-Принт']);
  });

  test('«сладости» находят мёд, но не медали', async () => {
    await exportSuppliers.execute({ fields: ['инн'], category: 'сладости' }, world.host, ctx());
    expect(exportedNames()).toEqual(['Пасека']);
  });

  test('без группы сводка прежняя, байт в байт', async () => {
    const out = await exportSuppliers.execute(
      { fields: ['инн'], category: 'крепёж' },
      world.host,
      ctx(),
    );
    expect(exportedNames()).toEqual(['Металл']);
    expect(out.message).toBe(
      'Файл отправлен в чат: 1 поставщиков, столбцов 2. ' +
        'Скажи сотруднику коротко, что отправил файл и какие в нём поля; значения не пересказывай.',
    );
    const [entry] = await world.audit.list();
    expect(entry?.details).toBe('rows=1 fields=name,inn filters=category');
  });

  test('пустая выборка по группе говорит, по каким словам искала', async () => {
    const run = exportSuppliers.execute(
      { fields: ['инн'], category: 'полиграфия' },
      world.host,
      ctx(),
    );
    await expect(run).rejects.toThrow('Товарная группа «полиграфия» - искала: полиграфия');
  });
});

describe('анкета и поиск карточек по товарной группе', () => {
  test('анкета по «нанесению логотипа» берёт всю группу и называет слова', async () => {
    const workbook = new CountingWorkbook();
    world.deps.access = new SwitchableAccess();
    world.deps.formWorkbook = workbook;
    const out = await issueSupplierUpdateForm.execute(
      { category: 'нанесение логотипа' },
      world.host,
      ctx(),
    );
    expect(out.suppliers).toBe(PERSONALIZED.length);
    expect(workbook.cards).toBe(PERSONALIZED.length);
    expect(out.message).toContain(NOTE);
    const [entry] = await world.audit.list();
    expect(entry?.details).toContain('group=personalization');
  });

  test('findSupplierCard: группа расширяется, searchedWords - слова словаря', async () => {
    const out = await findSupplierCard.execute({ category: 'персонализация' }, world.host, ctx());
    expect(out.cards.map((card) => card.name).sort()).toEqual(PERSONALIZED);
    expect(out.searchedWords?.startsWith(NOTE)).toBe(true);
    // Значений карточек в строке нет: только словарь.
    expect(out.searchedWords).not.toContain('Лазерная');
  });

  test('findSupplierCard без группы: ответ прежний, без searchedWords', async () => {
    const out = await findSupplierCard.execute({ category: 'крепёж' }, world.host, ctx());
    expect(Object.keys(out).sort()).toEqual(['cards', 'count']);
    expect(out.cards.map((card) => card.name)).toEqual(['Металл']);
    const shoe = await findSupplierCard.execute(
      { category: 'персонализация обуви' },
      world.host,
      ctx(),
    );
    expect(shoe.cards.map((card) => card.name)).toEqual(['Обувь Плюс']);
    expect(shoe.searchedWords).toBeUndefined();
  });
});
