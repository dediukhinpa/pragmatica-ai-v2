import { beforeEach, describe, expect, test } from 'bun:test';
import { FixedClock } from '@business-ai/adapters';
import type { DocumentParser, ParsedDocument } from '@business-ai/core';
import { DomainError } from '@business-ai/core';
import { prepareSupplierDocument } from '../../src/agents/documents/prepare-supplier-document';
import {
  registryNameNeedle,
  yearsText,
} from '../../src/agents/documents/registry-check';
import { searchContractRegistry } from '../../src/agents/documents/contract-registry';
import { createDocumentsAgent } from '../../src/agents/documents/declaration';
import { CTX, buildDocumentsDeps, putFile } from './support';

// Синтетика: вымышленные поставщики, ИНН и номера; настоящих реестров здесь нет.
const DIR = 'Юридическая документация';
const PR_NDA = 'Шаблон_ПР_Соглашение_NDA.docx';
const MG_NDA = 'МГ Соглашение NDA.docx';
const PR_READY = 'Шаблон_ПР_Договора_на_поставку_готовой_продукции.docx';
const HEADER = ['№ п/п', 'Номер договора', 'Дата договора', 'Контрагент', 'ИНН', 'Предмет'];
const SUPPLIER = 'sup-romashka';
const SUPPLIER_INN = '7700000016';

const file = (year: number, entity: string): string =>
  `${DIR}/${year} год Реестр заключенных договоров ${entity}.xlsx`;

/** Парсер-заглушка: таблица по имени файла (имя без папки), отказ - по имени. */
class RegistryParser implements DocumentParser {
  tables = new Map<string, string[][]>();
  failing = new Set<string>();
  async parse(name: string): Promise<ParsedDocument> {
    if (this.failing.has(name)) throw new DomainError('invalid_input', 'файл повреждён');
    return {
      text: '',
      tables: [this.tables.get(name) ?? [HEADER]],
      tableNames: ['Реестр'],
      needsOcr: false,
      hasHiddenContent: false,
      hiddenSheets: [],
      truncated: false,
      warnings: [],
    };
  }
}

let deps: Awaited<ReturnType<typeof buildDocumentsDeps>>;
let parser: RegistryParser;

/** Положить реестр юрлица за год (путь от корня шаблонов) со строками данных. */
function registry(path: string, rows: string[][]): void {
  putFile(deps, path, 'x');
  parser.tables.set(path.split('/').at(-1) ?? path, [HEADER, ...rows]);
}

const romashka = (number: string, date: string, subject = 'Поставка сувениров'): string[] => [
  '1',
  number,
  date,
  'ООО "Ромашка"',
  SUPPLIER_INN,
  subject,
];

beforeEach(async () => {
  deps = await buildDocumentsDeps();
  deps.clock = new FixedClock(new Date('2026-12-09T12:00:00.000Z'));
  parser = new RegistryParser();
  Object.assign(deps, { parser });
  await deps.suppliers.upsert({ id: SUPPLIER, name: 'ООО «Ромашка»', inn: SUPPLIER_INN });
});

const prepare = (input: Record<string, unknown>) =>
  prepareSupplierDocument.execute({ kind: 'contract', supplierId: SUPPLIER, ...input }, deps, CTX);

const nda = (templateFields?: Record<string, string>, templatePath = PR_NDA) =>
  prepare({ templatePath, ...(templateFields === undefined ? {} : { templateFields }) });

/** Реестры обоих юрлиц за оба года без записей о поставщике. */
function emptyRegistries(): void {
  for (const year of [2025, 2026]) {
    for (const entity of ['Прагматика', 'Мастер Гифтс']) registry(file(year, entity), []);
  }
}

describe('NDA: основной договор из реестра (patch-147)', () => {
  test('один основной договор: номер и дата подставлены, источник - строка реестра', async () => {
    emptyRegistries();
    registry(file(2026, 'Прагматика'), [
      ['1', 'ПР-2026-0001', '15.01.2026', 'АО Василёк', '7700000023', 'Поставка'],
      romashka('ПР-2026-0005', '01.03.2026'),
    ]);
    const out = await nda();
    const check = out.registryCheck;
    expect(check?.status).toBe('found');
    expect(check?.substituted).toEqual({
      registry: 'Прагматика',
      year: 2026,
      line: 3,
      number: 'ПР-2026-0005',
      date: '01.03.2026',
    });
    expect(out.document?.templateFields?.['contract_number']).toBe('ПР-2026-0005');
    expect(out.document?.templateFields?.['contract_date']).toBe('01.03.2026');
    expect(out.document?.fieldSources?.['templateFields.contract_number']).toBe('knowledge');
    expect(check?.summary).toContain(
      'В реестре „Прагматика“ за 2026 год, строка 3: договор № ПР-2026-0005 от 01.03.2026.',
    );
    expect(check?.summary).toContain('источник: реестр „Прагматика“, строка 3');
  });

  test('нет договоров: готовая фраза с реестрами и годами, поля NDA пустые', async () => {
    emptyRegistries();
    const out = await nda();
    expect(out.registryCheck?.status).toBe('not_found');
    expect(out.registryCheck?.summary).toBe(
      'Проверил реестры договоров „Прагматика“ и „Мастер Гифтс“ за 2025 и 2026 годы: ' +
        'договоров с ООО «Ромашка» нет - номер оставил для заполнения.',
    );
    expect(out.document?.templateFields?.['contract_number']).toBeUndefined();
    expect(out.ready).toBe(true);
  });

  test('два основных договора: ничего не подставлено, список совпадений', async () => {
    emptyRegistries();
    registry(file(2025, 'Прагматика'), [romashka('ПР-2025-0040', '10.10.2025')]);
    registry(file(2026, 'Прагматика'), [romashka('ПР-2026-0005', '01.03.2026')]);
    const out = await nda();
    expect(out.registryCheck?.substituted).toBeUndefined();
    expect(out.registryCheck?.matches.map((m) => m.number)).toEqual([
      'ПР-2025-0040',
      'ПР-2026-0005',
    ]);
    expect(out.registryCheck?.summary).toContain('несколько');
    expect(out.document?.templateFields?.['contract_number']).toBeUndefined();
  });

  test('NDA и допсоглашение - не основной договор: маркеры, записи показаны', async () => {
    emptyRegistries();
    registry(file(2026, 'Прагматика'), [
      romashka('ПР-2026-0007', '02.03.2026', 'Соглашение о неразглашении (NDA)'),
      romashka('ПР-2026-0008', '03.03.2026', 'Дополнительное соглашение'),
    ]);
    const out = await nda();
    expect(out.registryCheck?.status).toBe('found');
    expect(out.registryCheck?.matches.every((m) => !m.main)).toBe(true);
    expect(out.registryCheck?.substituted).toBeUndefined();
    expect(out.registryCheck?.summary).toContain('не основной договор');
    expect(out.registryCheck?.summary).toContain('номер и дату оставил для заполнения');
  });

  test('договор в реестре другого юрлица к NDA шаблона не подставляется', async () => {
    emptyRegistries();
    registry(file(2026, 'Мастер Гифтс'), [romashka('МГ-2026-0003', '05.02.2026')]);
    const pr = await nda();
    expect(pr.registryCheck?.substituted).toBeUndefined();
    expect(pr.registryCheck?.summary).toContain(
      'Основного договора в реестре „Прагматика“ нет',
    );
    const mg = await nda(undefined, MG_NDA);
    expect(mg.document?.templateFields?.['contract_number']).toBe('МГ-2026-0003');
  });

  test('номер назвал сотрудник: реестр не перекрывает его слова', async () => {
    emptyRegistries();
    registry(file(2026, 'Прагматика'), [romashka('ПР-2026-0005', '01.03.2026')]);
    const out = await nda({ contract_number: 'Д-17' });
    expect(out.document?.templateFields?.['contract_number']).toBe('Д-17');
    expect(out.document?.templateFields?.['contract_date']).toBeUndefined();
    expect(out.registryCheck?.substituted).toBeUndefined();
    expect(out.registryCheck?.summary).toContain('назвал сотрудник');
  });

  test('дата в реестре не распознана: номер подставлен, дата осталась маркером', async () => {
    emptyRegistries();
    registry(file(2026, 'Прагматика'), [romashka('ПР-2026-0005', '46082')]);
    const out = await nda();
    expect(out.document?.templateFields?.['contract_number']).toBe('ПР-2026-0005');
    expect(out.document?.templateFields?.['contract_date']).toBeUndefined();
    expect(out.registryCheck?.summary).toContain('Номер основного договора подставил');
  });
});

describe('поиск поставщика в реестре: название и ИНН', () => {
  test('форма собственности и кавычки не мешают, слово целиком', () => {
    expect(registryNameNeedle('ООО «Ромашка»')).toBe('ромашка');
    expect(registryNameNeedle('Общество с ограниченной ответственностью "Ромашка"')).toBe(
      'ромашка',
    );
  });

  test('по ИНН находится запись с другим написанием названия', async () => {
    emptyRegistries();
    registry(file(2026, 'Прагматика'), [
      ['1', 'ПР-2026-0009', '04.04.2026', 'Ромашка-Сувенир', SUPPLIER_INN, 'Поставка'],
    ]);
    const out = await nda();
    expect(out.registryCheck?.substituted?.number).toBe('ПР-2026-0009');
  });

  test('то же название с чужим ИНН и «Ромашкаторг» - не наш поставщик', async () => {
    emptyRegistries();
    registry(file(2026, 'Прагматика'), [
      ['1', 'ПР-2026-0010', '04.04.2026', 'ООО Ромашка', '7700000030', 'Поставка'],
      ['2', 'ПР-2026-0011', '05.04.2026', 'ООО Ромашкаторг', '', 'Поставка'],
    ]);
    const out = await nda();
    expect(out.registryCheck?.status).toBe('not_found');
  });

  test('поставщика нет в базе: ищется по названию со слов сотрудника', async () => {
    emptyRegistries();
    registry(file(2026, 'Прагматика'), [
      ['1', 'ПР-2026-0012', '06.04.2026', 'ИП Лютиков', '', 'Поставка'],
    ]);
    const out = await prepare({
      supplierId: 'ИП Лютиков',
      supplierName: 'ИП Лютиков',
      templatePath: PR_NDA,
    });
    expect(out.supplierInBase).toBe(false);
    expect(out.registryCheck?.substituted?.number).toBe('ПР-2026-0012');
  });

  test('в выходе нет чужих ячеек: ни предмета, ни ИНН, ни других контрагентов', async () => {
    emptyRegistries();
    registry(file(2026, 'Прагматика'), [
      ['1', 'ПР-2026-0001', '15.01.2026', 'АО Василёк', '7700000023', 'Поставка гаек'],
      romashka('ПР-2026-0005', '01.03.2026', 'Поставка болтов'),
    ]);
    const text = JSON.stringify((await nda()).registryCheck);
    expect(text).not.toContain('Поставка болтов');
    expect(text).not.toContain('Василёк');
    expect(text).not.toContain(SUPPLIER_INN);
  });
});

describe('годы реестра: текущий и предыдущий, подпапка прошлого года', () => {
  test('31 декабря: 2025 из подпапки «Реестры договоров 2025» и 2026 из корня папки', async () => {
    deps.clock = new FixedClock(new Date('2026-12-31T23:30:00.000Z'));
    for (const entity of ['Прагматика', 'Мастер Гифтс']) {
      const stem = `2025 год Реестр заключенных договоров ${entity}`;
      registry(`${DIR}/Реестры договоров 2025/${stem}.xlsx`, []);
      registry(file(2026, entity), []);
    }
    const out = await nda();
    expect(out.registryCheck?.registries.every((r) => r.status === 'read')).toBe(true);
    expect(out.registryCheck?.summary).toContain('за 2025 и 2026 годы');
  });

  test('1 января: файла нового года нет - итог по прошлому году, не unavailable', async () => {
    deps.clock = new FixedClock(new Date('2027-01-01T00:30:00.000Z'));
    registry(file(2026, 'Прагматика'), [romashka('ПР-2026-0005', '01.03.2026')]);
    registry(file(2026, 'Мастер Гифтс'), []);
    const out = await nda();
    const check = out.registryCheck;
    expect(check?.status).toBe('found');
    expect(check?.registries.map((r) => `${r.registry}:${r.year}:${r.status}`)).toEqual([
      'Прагматика:2026:read',
      'Прагматика:2027:not_found',
      'Мастер Гифтс:2026:read',
      'Мастер Гифтс:2027:not_found',
    ]);
    expect(check?.substituted?.number).toBe('ПР-2026-0005');
    expect(check?.summary).toContain(
      'Реестр не найден: „Прагматика“ и „Мастер Гифтс“ за 2027 год.',
    );
  });

  test('нет файла текущего года: в фразе только реально проверенный год', async () => {
    deps.clock = new FixedClock(new Date('2027-01-01T00:30:00.000Z'));
    registry(file(2026, 'Прагматика'), []);
    registry(file(2026, 'Мастер Гифтс'), []);
    const out = await nda();
    expect(out.registryCheck?.status).toBe('not_found');
    expect(out.registryCheck?.summary).toStartWith(
      'Проверил реестры договоров „Прагматика“ и „Мастер Гифтс“ за 2026 год: договоров с',
    );
    expect(out.registryCheck?.summary).not.toContain('2027 год:');
  });

  test('подпапка другого года и чужая подпапка не считаются', async () => {
    const stem = '2025 год Реестр заключенных договоров';
    registry(`${DIR}/Реестры договоров 2024/${stem} Прагматика.xlsx`, []);
    registry(`${DIR}/Архив/${stem} Мастер Гифтс.xlsx`, []);
    const out = await nda();
    expect(out.registryCheck?.status).toBe('unavailable');
  });

  test('yearsText: один год и несколько лет', () => {
    expect(yearsText([2026])).toBe('2026 год');
    expect(yearsText([2026, 2025, 2026])).toBe('2025 и 2026 годы');
  });
});

describe('реестр недоступен: документ собирается, причина точная', () => {
  test('папки нет и путь не задан: unavailable, файл не останавливается', async () => {
    const out = await nda();
    expect(out.ready).toBe(true);
    expect(out.document).toBeDefined();
    expect(out.registryCheck?.status).toBe('unavailable');
    expect(out.registryCheck?.reason).toContain('CONTRACT_REGISTRY_PATH не задан');
    expect(out.registryCheck?.reason).toContain(`папка «${DIR}» не найдена`);
    expect(out.registryCheck?.summary).toContain('Реестры договоров не проверены');
  });

  test('все файлы не читаются: unavailable с именем файла и причиной', async () => {
    emptyRegistries();
    for (const year of [2025, 2026]) {
      for (const entity of ['Прагматика', 'Мастер Гифтс']) {
        parser.failing.add(`${year} год Реестр заключенных договоров ${entity}.xlsx`);
      }
    }
    const out = await nda();
    expect(out.registryCheck?.status).toBe('unavailable');
    expect(out.registryCheck?.reason).toContain('ошибка чтения файла 2025 год Реестр');
    expect(out.registryCheck?.reason).toContain('файл повреждён');
  });

  test('список файлов падает: unavailable, а не отказ сборки', async () => {
    deps.files.list = async () => {
      throw new DomainError('external_failure', 'диск недоступен');
    };
    const out = await nda();
    expect(out.ready).toBe(true);
    expect(out.registryCheck?.status).toBe('unavailable');
    expect(out.registryCheck?.reason).toContain('диск недоступен');
  });
});

describe('договор на поставку и прочие документы', () => {
  test('договор: реестр проверен, номер нового договора - маркер', async () => {
    emptyRegistries();
    registry(file(2026, 'Прагматика'), [romashka('ПР-2026-0005', '01.03.2026')]);
    const out = await prepare({ templatePath: PR_READY });
    expect(out.registryCheck?.status).toBe('found');
    expect(out.registryCheck?.substituted).toBeUndefined();
    expect(out.document?.number).toBe('');
    expect(out.registryCheck?.summary).toContain('Номер нового договора оставил для заполнения.');
  });

  test('не договор (счёт): реестр не читается', async () => {
    emptyRegistries();
    const out = await prepareSupplierDocument.execute(
      { kind: 'invoice', supplierId: SUPPLIER, number: 'С-1' },
      deps,
      CTX,
    );
    expect(out.registryCheck).toBeUndefined();
  });
});

describe('промпт и фраза «посмотрите в реестре»', () => {
  const LOOK_IN_REGISTRY = /посмотр\S*\s+(?:номер\s+)?в\s+реестр/i;

  test('в промпте нет отсылки сотрудника в реестр без проверки', () => {
    const prompt = createDocumentsAgent({ model: 'm' }).prompt;
    expect(prompt).not.toMatch(LOOK_IN_REGISTRY);
    expect(prompt).toContain('registryCheck.summary');
    expect(searchContractRegistry.description).not.toMatch(LOOK_IN_REGISTRY);
  });

  test('выход инструмента несёт готовую фразу при любом итоге', async () => {
    const unavailable = await nda();
    emptyRegistries();
    const notFound = await nda();
    for (const out of [unavailable, notFound]) {
      expect(out.registryCheck?.summary).not.toMatch(LOOK_IN_REGISTRY);
      expect(out.registryCheck?.summary.length).toBeGreaterThan(0);
    }
  });
});
