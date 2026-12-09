import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryAccessPolicy, MemoryTableExporter } from '@business-ai/adapters';
import type { ExportedFile, TableExporter, TableFormat, TableSheet } from '@business-ai/core';
import {
  exportSuppliers,
  matchesSupplierFilter,
  supplierCategoryWords,
} from '../../src/agents/suppliers/export-suppliers';
import { issueSupplierUpdateForm } from '../../src/agents/suppliers/update-form-tool';
import { FORM_CARDS_SHEET } from '../../src/agents/suppliers/update-form-layout';
import type {
  FormSheet,
  FormWorkbookBuilder,
} from '../../src/agents/suppliers/update-form-workbook';
import { MemoryPriceRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { ACTION_EXPORT_SUPPLIERS } from '../../src/kit/domain/access.owned';
import type { PriceItem } from '../../src/kit/domain/models';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  SwitchableAccess,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  turnContext,
  type SupplierWorld,
} from '../agents/suppliers-support';

/**
 * patch-147: фильтр товарной группы анкеты и выгрузки - по основам слов, с ослаблением до
 * главного существительного и с поставщиками из прайсов. Живой случай: «керамические кружки»
 * целой фразой не находили никого, хотя «кружки» в базе есть. Карточки и прайсы выдуманные.
 */

const BOT = 'prices';
const ctx = () => turnContext(USER_A, THREAD_A, BOT);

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

/** Сборщик анкеты-заглушка: названия поставщиков на листе карточек. */
class NamesWorkbook implements FormWorkbookBuilder {
  names: string[] = [];
  build(sheets: readonly FormSheet[]): Uint8Array {
    const cards = sheets.find((sheet) => sheet.name === FORM_CARDS_SHEET);
    // Первая строка - заголовки, во втором столбце - название карточки.
    this.names.push(...(cards?.rows.slice(1).map((row) => row[1]?.text ?? '') ?? []));
    return new Uint8Array([1]);
  }
}

let world: SupplierWorld;
let exporter: RecordingExporter;
let prices: MemoryPriceRepository;

function card(id: string, name: string, categories: string[], extra: Partial<SupplierCard> = {}) {
  return {
    id,
    name,
    status: 'active' as const,
    contacts: [],
    supplies: { categories, brands: [], regions: [] },
    terms: {},
    notes: [],
    ...extra,
  };
}

function priceItem(supplierId: string, productName: string): PriceItem {
  return { supplierId, productName, price: 100, currency: 'RUB', date: '2026-05-01' };
}

beforeEach(async () => {
  world = buildSupplierWorld();
  const access = new MemoryAccessPolicy();
  access.allow({ userId: USER_A, botId: BOT, action: ACTION_EXPORT_SUPPLIERS });
  world.deps.access = access;
  exporter = new RecordingExporter();
  world.deps.tableExporter = exporter;
  prices = new MemoryPriceRepository();
  world.deps.prices = prices;
  for (const item of [
    card('c-mug', 'Кружка-Опт', ['Кружки']),
    card('c-mug2', 'Посуда Север', ['кружка эмалированная']),
    card('c-cer', 'Керамика Юг', ['Керамическая посуда']),
    card('c-lace', 'Кружево', ['кружевные салфетки']),
    card('c-pen', 'Ручки-Принт', ['ручки']),
  ]) {
    await world.suppliers.saveCard(item);
  }
});

/** Названия поставщиков в последнем файле выгрузки (первый столбец - название). */
function exportedNames(): string[] {
  return (exporter.sheets[0]?.rows ?? []).map((row) => String(row[0])).sort();
}

async function exportBy(category: string) {
  return exportSuppliers.execute({ fields: ['инн'], category }, world.host, ctx());
}

describe('слова товарной группы: основы и главное существительное', () => {
  test('прилагательное и существительное: главное - существительное', () => {
    expect(supplierCategoryWords({ category: 'керамические кружки' })).toMatchObject({
      phrase: 'керамические кружки',
      all: ['керамические', 'кружки'],
      head: 'кружки',
    });
    expect(supplierCategoryWords({ category: 'кружки керамические' })?.head).toBe('кружки');
    // Группа словаря - прежний путь, слов нет.
    expect(supplierCategoryWords({ category: 'персонализация' })).toBeUndefined();
  });

  test('единственное и множественное число находят друг друга, кружево - нет', () => {
    const mugs = card('x', 'X', ['Кружки']);
    const mug = card('y', 'Y', ['кружка эмалированная']);
    const lace = card('z', 'Z', ['кружевные салфетки']);
    for (const category of ['кружки', 'кружка', 'Кружек']) {
      expect(matchesSupplierFilter(mugs, { category })).toBe(true);
      expect(matchesSupplierFilter(mug, { category })).toBe(true);
      expect(matchesSupplierFilter(lace, { category })).toBe(false);
    }
  });

  test('все слова фразы - в категориях, видах или технологиях карточки', () => {
    const both = card('b', 'B', ['кружки'], { technologies: ['керамическое литьё'] });
    expect(matchesSupplierFilter(both, { category: 'керамические кружки' })).toBe(true);
    const mugsOnly = card('m', 'M', ['кружки']);
    expect(matchesSupplierFilter(mugsOnly, { category: 'керамические кружки' })).toBe(false);
    expect(matchesSupplierFilter(mugsOnly, { category: 'керамические кружки' }, 'relaxed')).toBe(
      true,
    );
  });
});

describe('выгрузка: ослабление до главного слова и прайсы', () => {
  test('фразы нет ни у кого: берутся все с главным словом, сотруднику сказано честно', async () => {
    const out = await exportBy('керамические кружки');
    expect(exportedNames()).toEqual(['Кружка-Опт', 'Посуда Север']);
    expect(out.message).toContain(
      'Точно «керамические кружки» в категориях нет; взяла всех с «кружки» - 2.',
    );
    const [entry] = await world.audit.list();
    expect(entry?.details).toContain('match=relaxed byCategory=2 byPrice=0');
  });

  test('строгое совпадение есть: без ослабления', async () => {
    await world.suppliers.saveCard(card('c-both', 'Керамкружка', ['керамические кружки']));
    const out = await exportBy('керамические кружки');
    expect(exportedNames()).toEqual(['Керамкружка']);
    expect(out.message).not.toContain('взяла всех');
  });

  test('поставщики с товаром в прайсе добавляются и считаются отдельно', async () => {
    await prices.saveImport('c-pen', [priceItem('c-pen', 'Кружка керамическая 300 мл')], 'k1');
    await prices.saveImport('c-mug', [priceItem('c-mug', 'Кружка стеклянная')], 'k2');
    const out = await exportBy('керамические кружки');
    // Строго: в категориях никого, в прайсах - «Ручки-Принт»; ослабление и по прайсам.
    expect(exportedNames()).toEqual(['Кружка-Опт', 'Посуда Север', 'Ручки-Принт']);
    expect(out.message).toContain('По категории 2, по прайсам 1.');
  });

  test('ничего и после ослабления: пусто, с объяснением', async () => {
    await expect(exportBy('фарфоровые тарелки')).rejects.toThrow(
      'Искала «фарфоровые тарелки», затем «тарелки»',
    );
  });

  test('одно слово: пусто - прежний отказ; только по категориям - прежняя сводка', async () => {
    await expect(exportBy('крепёж')).rejects.toThrow('поставщиков в базе нет');
    const out = await exportBy('кружки');
    expect(exportedNames()).toEqual(['Кружка-Опт', 'Посуда Север']);
    expect(out.message).toBe(
      'Файл отправлен в чат: 2 поставщиков, столбцов 2. ' +
        'Скажи сотруднику коротко, что отправил файл и какие в нём поля; значения не пересказывай.',
    );
  });
});

describe('товарная группа словаря - как раньше', () => {
  test('группа не ищет по прайсам и не ослабляется', async () => {
    await world.suppliers.saveCard(
      card('c-uv', 'Ультра', ['ручки'], { personalizationTypes: ['Тампопечать'] }),
    );
    let priceCalls = 0;
    prices.searchSuppliersByProduct = async () => {
      priceCalls += 1;
      return [];
    };
    const out = await exportBy('персонализация');
    expect(exportedNames()).toEqual(['Ультра']);
    expect(priceCalls).toBe(0);
    expect(out.message).not.toContain('по прайсам');
  });
});

describe('анкета: тот же отбор и сводка «по категории N, по прайсам M»', () => {
  test('«керамические кружки»: ослабление, прайсы и честная сводка в чате', async () => {
    await prices.saveImport('c-pen', [priceItem('c-pen', 'Кружки керамические')], 'k1');
    const workbook = new NamesWorkbook();
    world.deps.access = new SwitchableAccess();
    world.deps.formWorkbook = workbook;
    const out = await issueSupplierUpdateForm.execute(
      { category: 'керамические кружки' },
      world.host,
      ctx(),
    );
    expect(out.suppliers).toBe(3);
    expect(workbook.names.sort()).toEqual(['Кружка-Опт', 'Посуда Север', 'Ручки-Принт']);
    expect(out.message).toContain('взяла всех с «кружки» - 2');
    expect(out.message).toContain('По категории 2, по прайсам 1.');
    const [entry] = await world.audit.list();
    expect(entry?.details).toContain('match=relaxed byCategory=2 byPrice=1');
    expect(entry?.details).not.toContain('кружк');
  });

  test('сбой поиска по прайсам не ломает анкету: отбор по категориям и пометка', async () => {
    prices.searchSuppliersByProduct = async () => {
      throw new Error('сбой базы');
    };
    world.deps.access = new SwitchableAccess();
    world.deps.formWorkbook = new NamesWorkbook();
    const out = await issueSupplierUpdateForm.execute({ category: 'кружки' }, world.host, ctx());
    expect(out.suppliers).toBe(2);
    expect(out.message).toContain('Прайсы проверить не удалось.');
  });
});
