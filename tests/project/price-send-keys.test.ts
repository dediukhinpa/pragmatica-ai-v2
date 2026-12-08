import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryIdempotencyStore, executeTool } from '@business-ai/adapters';
import type { AnyToolDefinition, DocumentParser, JsonValue } from '@business-ai/core';
import { editPricesInSourceFile } from '../../src/agents/prices/price-edit-source';
import { stagePriceRows } from '../../src/agents/prices/stage-price-rows';
import { createPriceFileCopy } from '../../src/assembly/price-file-copy';
import { MemoryPriceFileEditor } from '../../src/kit/adapters/memory/price-file-editor';
import type { EditPricesRequest, EditedPriceFile } from '../../src/kit/ports/price-file-editor';
import { createAddPriceColumn } from '../../src/price-column';
import { editPriceInFile } from '../../src/price-edit-direct';
import { createScanPriceCopy } from '../../src/scan-price-copy';
import { SUPPLIER_ID } from '../agents/support';
import {
  COLUMNS,
  EMPLOYEE_THREAD,
  buildFullPricesDeps,
  employeeContext,
  type FullPricesDeps,
} from '../agents/prices-support';
import { MUG_INVOICE, PNG_HEAD, recognizedScan, scanParserOf } from './scan-fixtures';

/**
 * patch-141: файлы правки цены уходят «на ход». Раньше ключ операции был только из входа (путь,
 * правки): тот же файл, присланный заново (те же байты - тот же путь приёма), с той же просьбой
 * в новой реплике получал из кэша «отправлено» без файла. Проверка через рантайм (хранилище
 * ключей операций + ключ канала). Данные синтетические.
 */

const SECOND_TURN = 2;
const USER = 'u-price-keys';
const XLSX_HEAD = new TextEncoder().encode('PK\u0003\u0004');
const PPTX_HEAD = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const SLIDE = [
  ['Позиция', 'Цена'],
  ['Саморез', '680'],
];
const TEXT = '## Слайд 1: Метизы\n\n| Позиция | Цена |\n| --- | --- |\n| Саморез | 680 |';

let deps: FullPricesDeps;
let store: MemoryIdempotencyStore;

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  store = new MemoryIdempotencyStore();
});

/** Вызов инструмента рантаймом в ходе `turnNumber` треда сотрудника. */
function runIn(tool: AnyToolDefinition, input: unknown, turnNumber: number): Promise<JsonValue> {
  const { operationId: _unused, ...turn } = {
    ...employeeContext(USER, EMPLOYEE_THREAD),
    turnNumber,
  };
  const ctx = {
    agentId: turn.agentId,
    deps,
    validators: [],
    idempotency: store,
    inFlight: new Map<string, Promise<unknown>>(),
  };
  return executeTool(ctx, tool, input, { turn });
}

const sentFiles = () => deps.chat.outbox.filter((record) => record.file !== undefined);

describe('addPriceColumn: ключ «на ход»', () => {
  const tool = createAddPriceColumn({ add: async () => ({ sheets: [], bytes: XLSX_HEAD }) });
  const inputOf = async () => {
    const { path } = await deps.intake.put(EMPLOYEE_THREAD, 'прайс.xlsx', XLSX_HEAD);
    return { path, title: 'РРЦ', factor: 1.7 };
  };

  test('две реплики подряд - два файла', async () => {
    const input = await inputOf();
    expect(await runIn(tool, input, 1)).toMatchObject({ status: 'sent' });
    await runIn(tool, input, SECOND_TURN);
    expect(sentFiles()).toHaveLength(2);
  });

  test('повтор в том же ходе - один файл, и при потерянном результате тоже', async () => {
    const input = await inputOf();
    await runIn(tool, input, 1);
    await runIn(tool, input, 1);
    expect(sentFiles()).toHaveLength(1);
    store = new MemoryIdempotencyStore();
    await runIn(tool, input, 1);
    expect(sentFiles()).toHaveLength(1);
  });
});

describe('editPriceInFile: ключ «на ход»', () => {
  class EchoEditor extends MemoryPriceFileEditor {
    override async editPrices(request: EditPricesRequest): Promise<EditedPriceFile> {
      const bytes = new TextEncoder().encode('edited');
      return { fileName: request.fileName, mimeType: PPTX_MIME, bytes, changed: 1, skipped: [] };
    }
  }
  const inputOf = async () => {
    const parser: DocumentParser = {
      parse: async () => ({
        text: TEXT,
        tables: [SLIDE],
        needsOcr: false,
        hasHiddenContent: false,
        hiddenSheets: [],
        truncated: false,
        warnings: [],
      }),
    };
    deps = { ...deps, parser, priceFileEditor: new EchoEditor() };
    const { path } = await deps.intake.put(EMPLOYEE_THREAD, 'Прайс.pptx', PPTX_HEAD);
    return { path, edits: [{ oldPrice: 680, newPrice: 700, slide: 1 }] };
  };

  test('две реплики подряд - два файла', async () => {
    const input = await inputOf();
    expect(await runIn(editPriceInFile, input, 1)).toMatchObject({ status: 'sent' });
    expect(await runIn(editPriceInFile, input, SECOND_TURN)).toMatchObject({ status: 'sent' });
    expect(sentFiles()).toHaveLength(2);
  });

  test('повтор в том же ходе - один файл', async () => {
    const input = await inputOf();
    await runIn(editPriceInFile, input, 1);
    await runIn(editPriceInFile, input, 1);
    expect(sentFiles()).toHaveLength(1);
  });
});

describe('createPriceFileCopy: ключ «на ход»', () => {
  const TABLE = [
    ['Название', 'Цена'],
    ['Стекло', '140р'],
  ];
  const FACTOR = 2;
  const inputOf = async () => {
    const parser: DocumentParser = {
      parse: async () => ({
        text: '',
        tables: [TABLE],
        needsOcr: false,
        hasHiddenContent: false,
        hiddenSheets: [],
        truncated: false,
        warnings: [],
      }),
    };
    deps = { ...deps, parser };
    const { path } = await deps.intake.put(EMPLOYEE_THREAD, 'прайс.docx', PPTX_HEAD);
    return { path, multiplier: FACTOR };
  };

  test('две реплики подряд - два файла, повтор хода - без дубля', async () => {
    const input = await inputOf();
    expect(await runIn(createPriceFileCopy, input, 1)).toMatchObject({ status: 'sent' });
    await runIn(createPriceFileCopy, input, 1);
    expect(sentFiles()).toHaveLength(1);
    await runIn(createPriceFileCopy, input, SECOND_TURN);
    expect(sentFiles()).toHaveLength(2);
  });
});

describe('editPricesInSourceFile: ключ «на ход»', () => {
  const CSV = 'Наименование,Цена,Артикул\nБолт,100,B1\nШайба,10.50,S1';
  const PERCENT = 10;
  const inputOf = async () => {
    const csv = new TextEncoder().encode(CSV);
    const stored = await deps.intake.put(EMPLOYEE_THREAD, 'price.csv', csv);
    const staged = await stagePriceRows.execute(
      { path: stored.path, supplierId: SUPPLIER_ID, columns: COLUMNS, reset: true },
      deps,
      employeeContext(USER, EMPLOYEE_THREAD),
    );
    return {
      supplierId: SUPPLIER_ID,
      fileHash: staged.fileHash,
      mode: 'percent',
      percent: PERCENT,
    };
  };

  test('две реплики подряд - два файла, повтор хода - без дубля', async () => {
    const input = await inputOf();
    expect(await runIn(editPricesInSourceFile, input, 1)).toMatchObject({ status: 'sent' });
    await runIn(editPricesInSourceFile, input, 1);
    expect(sentFiles()).toHaveLength(1);
    await runIn(editPricesInSourceFile, input, SECOND_TURN);
    expect(sentFiles()).toHaveLength(2);
  });
});

describe('createScanPriceCopy: ключ «на ход»', () => {
  const NEW_PRICE = 239;

  test('две реплики подряд - два файла, повтор хода - без дубля', async () => {
    deps.parser = scanParserOf(recognizedScan(MUG_INVOICE));
    const { path } = await deps.intake.put(EMPLOYEE_THREAD, 'счёт.png', PNG_HEAD);
    const input = { path, edits: [{ match: 'кружек', newPrice: NEW_PRICE }] };
    expect(await runIn(createScanPriceCopy, input, 1)).toMatchObject({ status: 'sent' });
    await runIn(createScanPriceCopy, input, 1);
    expect(sentFiles()).toHaveLength(1);
    await runIn(createScanPriceCopy, input, SECOND_TURN);
    expect(sentFiles()).toHaveLength(2);
  });
});
