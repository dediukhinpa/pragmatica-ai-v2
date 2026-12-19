import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryFileSource, MemoryScheduler } from '@business-ai/adapters';
import type { IdGenerator } from '@business-ai/core';
import {
  exactNameMatches,
  normalizedNameWords,
  parseSupplierChoice,
  priceFileSupplierName,
  similarSuppliers,
} from '../../src/agents/prices/disk-sync-file-name';
import {
  PRICE_DISK_SYNC_RUN_TASK,
  runPriceDiskSync,
} from '../../src/agents/prices/price-disk-sync';
import type { PriceFileSupplierJudgeInput } from '../../src/kit/ports/price-file-supplier-judge';
import type { Supplier } from '../../src/kit/domain/models';
import {
  RESPONSIBLE_THREAD,
  buildFullPricesDeps,
  encode,
  type FullPricesDeps,
} from './prices-support';
import { SUPPLIER_ID } from './support';
import { buildInitialImportSummary } from '../../src/agents/prices/initial-import-summary';
import {
  writeSupplierAnswer,
  listPendingSupplierFiles,
} from '../../src/agents/prices/disk-sync-pending';

/**
 * П.4 доработок 07.12: поставщик в имени файла прайса. Точное и нормализованное совпадение -
 * код без модели; неточное - модель (здесь заглушка) выбирает из кандидатов кода, ответ проверяет
 * код; не нашлось - вопрос с названием из имени файла отдельным вариантом, карточка - только
 * ответом сотрудника (решение владельца от 08.12 (вечер) заменяет ответ по п.4 от 08.12 про
 * черновик карточки); старые имена - как раньше (папка, шапка).
 */

let counter = 0;
const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };
const MTIME = 1_000;
const BODY = 'Наименование,Цена\nБолт,';
/** Поставщик базы, на которого похожи имена файлов сценариев. */
const NORTH_ID = 's-north';
const NORTH_NAME = 'Северный Ветер';

let deps: FullPricesDeps;
let scheduler: MemoryScheduler;
let sequence = 0;
let calls: PriceFileSupplierJudgeInput[];
let logs: { event: string; fields: Record<string, unknown> }[];

const put = (path: string, header = ''): void => {
  sequence += 1;
  const text = `${header}${header === '' ? '' : '\n'}${BODY}${sequence}`;
  (deps.files as MemoryFileSource).put(path, encode(text), MTIME);
};
const queued = async (): Promise<string[]> =>
  (await scheduler.claimDue(new Date('2100-01-01T00:00:00Z')))
    .filter((task) => task.name === PRICE_DISK_SYNC_RUN_TASK)
    .map((task) => task.payload);
const questions = (): string[] =>
  deps.chat.outbox
    .filter((item) => item.threadId === RESPONSIBLE_THREAD)
    .map((item) => item.message?.text ?? '');
const allSuppliers = () => deps.suppliers.listPage(null, 100);
const modelLogs = () =>
  logs.filter((item) => item.event === 'price_disk_supplier_model').map((item) => item.fields);

/** Заглушка модели: отвечает заданным текстом (или падает) и запоминает, что ей дали. */
function judgeAnswers(answer: string | Error): void {
  deps.supplierNameJudge = {
    choose: async (input) => {
      calls.push(input);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  scheduler = new MemoryScheduler(ids);
  calls = [];
  logs = [];
  deps.log = (event, fields = {}) => {
    logs.push({ event, fields });
  };
  await deps.suppliers.upsert({ id: NORTH_ID, name: NORTH_NAME });
  await runPriceDiskSync(deps, scheduler);
  judgeAnswers('0');
});

describe('название поставщика из имени файла (чистые функции)', () => {
  const wordsOf = (path: string): string[] | null => {
    const name = priceFileSupplierName(path);
    return name === null ? null : normalizedNameWords(name);
  };

  test('срезаются даты, месяцы, «прайс», служебные слова, расширение, ОПФ и кавычки', () => {
    for (const path of [
      'Ромашка прайс 12.2026.xlsx',
      'Прайс-лист ООО «Ромашка» декабрь 2026.xlsx',
      'РОМАШКА_прайс_01-12-26.xls',
      'price Ромашка.csv',
      'Прайс ромашка от 01.12.2026г.xlsx',
      'Ромашка прайс 15 декабря 2026.xlsx',
      'Ромашка прайс декабрь-2026.xlsx',
      'Копия прайс Ромашка (2).xlsx',
      'Общество с ограниченной ответственностью «Ромашка» прайс.xlsx',
      'папка/подпапка/Ромашка прайс.pdf',
    ]) {
      expect(wordsOf(path)).toEqual(['ромашка']);
    }
  });

  test('«ё», регистр и ИП; месяц через дефис - часть названия, «Мартин» - не месяц', () => {
    expect(wordsOf('ИП Ёлкин прайс.xlsx')).toEqual(['елкин']);
    expect(wordsOf('Индивидуальный предприниматель ЁЛКИН прайс.xlsx')).toEqual(['елкин']);
    expect(wordsOf('Май-Маркет прайс май 2026.xlsx')).toEqual(['май', 'маркет']);
    expect(wordsOf('Мартин прайс.xlsx')).toEqual(['мартин']);
  });

  test('без поставщика в имени - null (дальше прежний путь)', () => {
    const bare = ['Прайс.xlsx', 'Прайс 12.2026.xlsx', 'Прайс 1.csv', 'Новинки декабрь.xlsx'];
    for (const path of bare) {
      expect(priceFileSupplierName(path)).toBeNull();
    }
  });

  const base: Supplier[] = [
    { id: 'a', name: 'ООО «Ромашка»' },
    { id: 'b', name: 'Ёлкин' },
    { id: 'c', name: 'МеталлТорг' },
    { id: 'd', name: 'Ромашка-Опт' },
    { id: 'e', name: 'Лотос Плюс' },
  ];
  const idsOf = (items: readonly Supplier[]): string[] => items.map((item) => item.id);

  test('точное и нормализованное совпадение: регистр, «ё», ОПФ, слитно, латинские двойники', () => {
    expect(idsOf(exactNameMatches('ромашка', base))).toEqual(['a']);
    expect(idsOf(exactNameMatches('ЕЛКИН', base))).toEqual(['b']);
    expect(idsOf(exactNameMatches('Металл-Торг', base))).toEqual(['c']);
    expect(idsOf(exactNameMatches('Металл Торг', base))).toEqual(['c']);
    expect(idsOf(exactNameMatches('РомашкаОпт', base))).toEqual(['d']);
    // «о» латинская в кириллическом слове.
    expect(idsOf(exactNameMatches('Рoмашка', base))).toEqual(['a']);
    expect(exactNameMatches('Ромашкаа', base)).toEqual([]);
    expect(exactNameMatches('Лотос', base)).toEqual([]);
  });

  test('кандидаты неточного совпадения отбирает код: вхождение, похожесть, общее слово', () => {
    expect(idsOf(similarSuppliers('Ромашкаа', base))).toEqual(['a', 'd']);
    expect(idsOf(similarSuppliers('Лотос', base))).toEqual(['e']);
    expect(similarSuppliers('Гранит', base)).toEqual([]);
    expect(similarSuppliers('Ли', base)).toEqual([]);
  });

  test('ответ модели проверяет код: номер из списка или 0, остальное непригодно', () => {
    expect(parseSupplierChoice('1', 3)).toEqual({ kind: 'match', index: 0 });
    expect(parseSupplierChoice(' 2. ', 3)).toEqual({ kind: 'match', index: 1 });
    expect(parseSupplierChoice('{"match": 3}', 3)).toEqual({ kind: 'match', index: 2 });
    expect(parseSupplierChoice('0', 3)).toEqual({ kind: 'none' });
    for (const bad of ['4', '-1', 'да', '1, 2', 'Ответ: 1', '', '1 или 2']) {
      expect(parseSupplierChoice(bad, 3)).toEqual({ kind: 'invalid' });
    }
  });
});

describe('поставщик из имени файла в проходе по диску', () => {
  test('точное совпадение: импорт на поставщика, модель не зовётся', async () => {
    put('Прайс МЕТАЛЛТОРГ от 01.12.2026.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 1, suppliersCreated: 0, suppliersAsked: 0 });
    expect((await queued())[0]).toContain(`supplierId=${SUPPLIER_ID}`);
    expect(calls).toEqual([]);
    expect(result.supplierModelCalls ?? 0).toBe(0);
  });

  test('нормализованное совпадение (дефис, латинские буквы, «ё»): без модели', async () => {
    await deps.suppliers.upsert({ id: 's-elkin', name: 'ИП Ёлкин' });
    put('Металл-Торг прайс.csv');
    put('MeталлTopг прайс 2026.csv');
    put('елкин ПРАЙС.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 3, suppliersCreated: 0, suppliersAsked: 0 });
    const payloads = await queued();
    expect(payloads.filter((text) => text.includes(`supplierId=${SUPPLIER_ID}`))).toHaveLength(2);
    expect(payloads.filter((text) => text.includes('supplierId=s-elkin'))).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test('неточное, модель отвечает номером: импорт на выбранного, без вопроса', async () => {
    judgeAnswers('1');
    put('Северный прайс декабрь.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 1, suppliersAsked: 0, suppliersCreated: 0 });
    expect(result.supplierModelCalls).toBe(1);
    expect((await queued())[0]).toContain(`supplierId=${NORTH_ID}`);
    // Модели - имя файла, выделенное название и кандидаты кода; номер проверен кодом.
    expect(calls).toEqual([
      { fileName: 'Северный прайс декабрь.csv', name: 'Северный', candidates: [NORTH_NAME] },
    ]);
    // В журнале только исход и число кандидатов, без названий.
    expect(modelLogs()).toEqual([{ candidates: 1, outcome: 'match' }]);
    expect(JSON.stringify(logs)).not.toContain('Северн');
  });

  test('неточное, модель «нет»: вопрос с кандидатами и вариантом, карточки нет', async () => {
    judgeAnswers('0');
    put('Северный прайс.csv');
    const before = (await allSuppliers()).length;
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, suppliersCreated: 0, suppliersAsked: 1 });
    expect(await queued()).toEqual([]);
    expect(questions()[0]).toContain(`Возможно: ${NORTH_NAME}.`);
    expect(questions()[0]).toContain('Или: новый поставщик «Северный»');
    expect(await allSuppliers()).toHaveLength(before);
    expect(modelLogs()).toEqual([{ candidates: 1, outcome: 'none' }]);
  });

  test('неточное, мусор или номер вне списка: вопрос с вариантами кода, карточки нет', async () => {
    judgeAnswers('Да, это они');
    put('Северный прайс 1.csv');
    put('Северный прайс 2.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, suppliersCreated: 0, suppliersAsked: 2 });
    for (const text of questions()) expect(text).toContain(`Возможно: ${NORTH_NAME}.`);
    expect(await allSuppliers()).toHaveLength(2);
    expect(modelLogs()).toEqual([
      { candidates: 1, outcome: 'invalid' },
      { candidates: 1, outcome: 'invalid' },
    ]);
    // Номер вне списка - тоже непригоден.
    judgeAnswers('7');
    put('Северный прайс третий.csv');
    await runPriceDiskSync(deps, scheduler);
    expect(modelLogs().at(-1)).toEqual({ candidates: 1, outcome: 'invalid' });
    expect(questions()).toHaveLength(3);
  });

  test('сбой модели: вопрос с вариантами, в журнале код ошибки, проход не падает', async () => {
    judgeAnswers(new TypeError('сеть'));
    put('Северный прайс.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, suppliersAsked: 1, suppliersCreated: 0 });
    expect(questions()[0]).toContain(`Возможно: ${NORTH_NAME}.`);
    expect(modelLogs()).toEqual([{ candidates: 1, outcome: 'failed', error: 'TypeError' }]);
  });

  test('предел вызовов за проход: сверх него вопрос без модели, исход limit', async () => {
    judgeAnswers('1');
    deps.supplierNameJudgeMaxCalls = 1;
    put('Северный прайс 1.csv');
    put('Северный прайс 2.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ enqueued: 1, suppliersAsked: 1, supplierModelCalls: 1 });
    expect(modelLogs().map((item) => item.outcome)).toEqual(['match', 'limit']);
  });

  test('предел считается на весь проход, с продолжениями (метка прохода)', async () => {
    judgeAnswers('1');
    deps.supplierNameJudgeMaxCalls = 1;
    put('Северный прайс 1.csv');
    await runPriceDiskSync(deps, scheduler, { passId: 'pass-1' });
    put('Северный прайс 2.csv');
    // Продолжение того же прохода: вызов уже потрачен.
    await runPriceDiskSync(deps, scheduler, { passId: 'pass-1' });
    expect(calls).toHaveLength(1);
    // Новый проход - новый счёт.
    put('Северный прайс 3.csv');
    await runPriceDiskSync(deps, scheduler, { passId: 'pass-2' });
    expect(calls).toHaveLength(2);
  });

  test('модель выключена: неточное - вопрос с вариантами кода', async () => {
    deps.supplierNameJudge = undefined;
    put('Северный прайс.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, suppliersAsked: 1, suppliersCreated: 0 });
    expect(questions()[0]).toContain(`Возможно: ${NORTH_NAME}.`);
    expect(modelLogs()).toEqual([]);
  });

  test('похожих нет: вопрос с вариантом «новый поставщик» без модели, карточки нет', async () => {
    put('Гранит прайс 12.2026.csv');
    const before = (await allSuppliers()).length;
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, suppliersCreated: 0, suppliersAsked: 1 });
    expect(questions()[0]).toContain('Вариант: новый поставщик «Гранит»');
    expect(questions()[0]).not.toContain('Возможно');
    expect(await allSuppliers()).toHaveLength(before);
    expect(calls).toEqual([]);
  });

  test('старые имена: папка и шапка решают как раньше, имя файла модель не зовёт', async () => {
    put('produkciya/МеталлТорг/прайс.csv');
    put('produkciya/Ромашка/прайс.csv');
    put('Разное/прайс.csv', 'Поставщик: ООО «Лотос», ИНН 7707083893\n');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 3, suppliersCreated: 2, suppliersAsked: 0 });
    expect(calls).toEqual([]);
    const names = (await allSuppliers()).map((item) => item.name);
    expect(names).toContain('Ромашка');
    expect(names.some((name) => name.includes('Лотос'))).toBe(true);
  });

  test('модель «нет», шапки нет: папка поставщиком не берётся, вопрос (доп. 07.12 п.4)', async () => {
    put('produkciya/Ромашка/Северный прайс.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    // Раньше карточка заводилась по папке; в папке бывает категория, поэтому теперь вопрос.
    expect(result).toMatchObject({ enqueued: 0, suppliersCreated: 0, suppliersAsked: 1 });
    expect(calls).toHaveLength(1);
    const names = (await allSuppliers()).map((item) => item.name);
    expect(names).not.toContain('Ромашка');
    expect(names).not.toContain('Северный');
  });

  test('спорная папка: точное имя файла выбирает карточку, без него - вопрос', async () => {
    await deps.suppliers.upsert({ id: 's-r', name: 'Ромашка' });
    await deps.suppliers.upsert({ id: 's-l', name: 'Лотос' });
    // В названии папки обе карточки: по папке спорно, имя файла называет одну.
    put('produkciya/Ромашка Лотос/Лотос прайс.csv');
    put('produkciya/Ромашка Лотос/прайс.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 1, suppliersAsked: 1, suppliersCreated: 0 });
    expect((await queued())[0]).toContain('supplierId=s-l');
    expect(questions()[0]).toContain('Ромашка');
    expect(questions()[0]).toContain('Лотос');
    expect(calls).toEqual([]);
  });
});

describe('переименование файла, который ждёт ответа (ревью patch-135, находка 5)', () => {
  const CONTENT = 'Наименование,Цена\nБолт,77';
  const putAs = (path: string): void => {
    (deps.files as MemoryFileSource).put(path, encode(CONTENT), MTIME);
  };
  const rename = (from: string, to: string): void => {
    (deps.files as MemoryFileSource).remove(from);
    putAs(to);
  };

  test('новое имя точно называет поставщика: импорт в него, вопрос снят, без модели', async () => {
    judgeAnswers('1');
    putAs('Прайс 1.csv');
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ suppliersAsked: 1 });
    rename('Прайс 1.csv', 'МеталлТорг прайс 12.2026.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 1, suppliersAsked: 0, suppliersCreated: 0 });
    expect((await queued())[0]).toContain(`supplierId=${SUPPLIER_ID}`);
    expect(await listPendingSupplierFiles(deps.state!)).toEqual([]);
    expect(questions()).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test('новое имя без точного совпадения: ждёт дальше, без модели и нового вопроса', async () => {
    judgeAnswers('1');
    putAs('Прайс 1.csv');
    await runPriceDiskSync(deps, scheduler);
    rename('Прайс 1.csv', 'Северный прайс.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 0, suppliersAsked: 0, suppliersCreated: 0 });
    expect(await queued()).toEqual([]);
    expect(await listPendingSupplierFiles(deps.state!)).toHaveLength(1);
    expect(questions()).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test('имя не менялось: ждёт ответа как раньше, повторной сверки нет', async () => {
    putAs('Прайс 1.csv');
    await runPriceDiskSync(deps, scheduler);
    await deps.suppliers.upsert({ id: 's-p', name: 'Прайс' });
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ enqueued: 0 });
    expect(await listPendingSupplierFiles(deps.state!)).toHaveLength(1);
  });
});

describe('вопрос «чей прайс» один на папку (ревью 3, п.3-4)', () => {
  const FOLDER = 'produkciya/Берёза';
  const FILES = [1, 2, 3, 4].map((n) => `${FOLDER}/Северный прайс ${n}.csv`);

  test('4 файла одной папки: один вопрос с числом и именами, повторов нет', async () => {
    for (const path of FILES) put(path);
    const first = await runPriceDiskSync(deps, scheduler);
    expect(first).toMatchObject({ enqueued: 0, suppliersAsked: 1, suppliersCreated: 0 });
    expect(questions()).toHaveLength(1);
    expect(questions()[0]).toContain('файлов: 4');
    expect(questions()[0]).toContain('«Северный прайс 1.csv»');
    expect(questions()[0]).not.toContain('Северный прайс 4.csv');
    // Все четыре файла ждут ответа, повторный тик вопросов не добавляет.
    expect(await listPendingSupplierFiles(deps.state!)).toHaveLength(4);
    expect(await runPriceDiskSync(deps, scheduler)).toMatchObject({ suppliersAsked: 0 });
    expect(questions()).toHaveLength(1);
  });

  test('ответ по одному файлу: следующий проход ставит в работу все файлы папки', async () => {
    for (const path of FILES) put(path);
    await runPriceDiskSync(deps, scheduler);
    const [one] = await listPendingSupplierFiles(deps.state!);
    await writeSupplierAnswer(deps.state!, one?.hash ?? '', {
      supplierId: NORTH_ID,
      answeredAt: deps.clock.now().toISOString(),
    });
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ enqueued: 4, suppliersAsked: 0 });
    expect((await queued()).filter((payload) => payload.includes(`supplierId=${NORTH_ID}`))).toHaveLength(4);
    expect(await listPendingSupplierFiles(deps.state!)).toHaveLength(0);
    expect(questions()).toHaveLength(1);
  });

  test('файлы разных папок - отдельные вопросы', async () => {
    put('produkciya/Берёза/Северный прайс 1.csv');
    put('produkciya/Ель/Северный прайс 2.csv');
    const result = await runPriceDiskSync(deps, scheduler);
    expect(result).toMatchObject({ suppliersAsked: 2 });
    expect(questions()).toHaveLength(2);
  });

  test('сводка первичного импорта называет число файлов, ждущих ответа', () => {
    const text = buildInitialImportSummary([], false, { files: 4, folders: 1 });
    expect(text).toContain('Ждут ответа «чей прайс»: файлов 4 (папок 1)');
    expect(buildInitialImportSummary([], false)).not.toContain('Ждут ответа');
  });
});
