import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { withPriceCopyTools } from '../../src/assembly/price-copy-tools';
import { updatePriceSheet } from '../../src/price-sheet-tool';
import {
  configureTurnFileBuffer,
  resetTurnFileBufferForTests,
  turnFileChat,
} from '../../src/turn-file-buffer';
import {
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  type FullPricesDeps,
} from '../agents/prices-support';
import { HEADERS, NAMES, sweets } from './price-rows-fixture';
import { buildPragmatika } from './support';

afterAll(removeTempDirs);

/** `createFile` не пересобирает прайс сотрудника (жалоба 23.12). */

const XLS_HEAD = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_HEAD = [0x50, 0x4b, 0x03, 0x04, 1, 2, 3];
const ctx = employeeContext('u-guard', EMPLOYEE_THREAD);
let deps: FullPricesDeps;
let sent: string[];

beforeEach(async () => {
  resetTurnFileBufferForTests();
  deps = await buildFullPricesDeps();
  sent = [];
  deps.chat.sendFile = async (_thread, file) => {
    sent.push(file.name);
  };
});

/** createFile агента прайсов из собранного приложения. */
function createFile(input: object) {
  const { app } = buildPragmatika({});
  const base = app.registry.get('prices');
  const declaration = withPriceCopyTools(base, { copy: true, sheet: true });
  const tool = declaration.tools.find(({ name }) => name === 'createFile');
  if (tool === undefined) throw new Error('нет createFile');
  return tool.execute(tool.inputSchema.parse(input), deps, ctx);
}

const table = (names: readonly string[], columns: readonly string[] = HEADERS) => ({
  kind: 'xlsx',
  fileName: 'Копия',
  columns: [...columns],
  rows: names.map((name) => columns.map((_c, i) => (i === 0 ? name : '1'))),
});

/** 9 из 10 позиций, один заголовок и одно название искажены. */
const DISTORTED = table(
  ['Мармелад Другой', ...NAMES.slice(1, 9)],
  [...HEADERS.slice(0, 4), 'Код товара'],
);

const putPrice = () => deps.intake.put(EMPLOYEE_THREAD, 'Сладости.xlsx', sweets());

describe('createFile у агента цен', () => {
  test('повтор присланного прайса отклоняется и называет updatePriceSheet', async () => {
    const { path } = await putPrice();
    await expect(createFile(DISTORTED)).rejects.toThrow(`updatePriceSheet с path="${path}"`);
    expect(sent).toEqual([]);
  });

  test('два столбца, лишний столбец, csv и посторонняя таблица проходят', async () => {
    await putPrice();
    await createFile(table(NAMES, ['Название', 'Цена за кг']));
    await createFile(table(NAMES, [HEADERS[0] ?? '', 'Название', ...HEADERS.slice(1), 'Остаток']));
    await createFile({ ...table(NAMES), kind: 'csv' });
    await createFile(table(['Стул', 'Стол', 'Шкаф'], HEADERS));
    await createFile({ kind: 'docx', fileName: 'Письмо', text: 'Здравствуйте' });
    expect(sent).toHaveLength(5);
  });

  test('выборка строк теми же столбцами отклоняется и называет keep=true', async () => {
    await putPrice();
    for (const count of [1, 3]) {
      await expect(createFile(table(NAMES.slice(0, count)))).rejects.toThrow('keep=true');
    }
    expect(sent).toEqual([]);
  });

  test('повтор последнего отправленного файла', async () => {
    const { path } = await putPrice();
    const input = updatePriceSheet.inputSchema.parse({
      path, fills: [{ source: 'Цена за кг', target: 'Цена за кг', factors: [2] }],
    });
    // Кэш последнего файла заполняет отправка через буфер хода
    configureTurnFileBuffer({ enabled: false });
    deps.chat = turnFileChat(deps.chat) as FullPricesDeps['chat'];
    await updatePriceSheet.execute(input, deps, ctx);
    deps.intake.list = async () => [];
    await expect(createFile(DISTORTED)).rejects.toThrow('path="last"');
  });

  test('xls читается тем же разбором, что и readIntakeFile', async () => {
    await deps.intake.put(EMPLOYEE_THREAD, 'Старый.xls', new Uint8Array(XLS_HEAD));
    const rows = [HEADERS, ...NAMES.map((name) => [name, '1кг', '10', '17', '460'])];
    deps.parser = {
      parse: async () => ({
        tables: [rows], text: '', needsOcr: false, hasHiddenContent: false, hiddenSheets: [],
        truncated: false, warnings: [],
      }),
    } as unknown as FullPricesDeps['parser'];
    await expect(createFile(DISTORTED)).rejects.toThrow('updatePriceSheet');
  });

  test('сбой сравнения не мешает создать файл', async () => {
    await deps.intake.put(EMPLOYEE_THREAD, 'Битый.xlsx', new Uint8Array(ZIP_HEAD));
    await createFile(DISTORTED);
    expect(sent).toHaveLength(1);
  });
});
