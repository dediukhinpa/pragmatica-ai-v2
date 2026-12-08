import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryIdempotencyStore, executeTool } from '@business-ai/adapters';
import type { AnyToolDefinition, JsonValue } from '@business-ai/core';
import { sendSpecification, sendSpecificationFromFile } from '../../src/specification-tools';
import { SUPPLIER_ID, buildDocument } from '../agents/support';
import { buildFormsWorld, encode, type FormsWorld } from './document-forms-support';

/**
 * patch-141: ключи отправки спецификации «на ход». Раньше ключ операции был без реплики, и та же
 * спецификация в новой реплике получала из кэша «отправлено» без файла. Проверка идёт через
 * рантайм (хранилище ключей операций + ключ канала), а не прямым вызовом execute.
 * Данные синтетические.
 */

const THREAD = 'documents/u-spec-keys';
const OTHER_THREAD = 'documents/u-spec-other';
const SECOND_TURN = 2;
const TEMPLATE = '2026_МГ_Шаблон_Договора_на_поставку_контрактной_продукции.docx';
const APPENDIX = 'Спецификация № {{spec_number}} к договору {{contract_number}}: {{items.name}}';
const LABELS = ['spec_number', 'contract_number', 'items.name'];
const OLD = { name: 'Договор.docx', text: 'Договор № 55. Кружка старая 7 штук по 999' };
const LINES = [{ name: 'Термос', quantity: 10, unitPrice: 500 }];
const SAID = 'Спецификация № 3 от 05.12.2026 к договору № 103/11: термос 10 штук по 500 рублей';

const contract = () =>
  buildDocument({
    kind: 'contract',
    number: '103/11',
    seller: 'МеталлТорг',
    supplierId: SUPPLIER_ID,
    issuedAt: '2026-11-01',
    templateFields: {},
  });

let store: MemoryIdempotencyStore;

beforeEach(() => {
  store = new MemoryIdempotencyStore();
});

/** Вызов инструмента рантаймом в ходе `turnNumber` треда `threadId`. */
function runIn(
  world: FormsWorld,
  tool: AnyToolDefinition,
  input: unknown,
  threadId: string,
  turnNumber: number,
): Promise<JsonValue> {
  const { operationId: _unused, ...turn } = world.context({ threadId, turnNumber });
  const ctx = {
    agentId: 'documents',
    deps: world.deps,
    validators: [],
    idempotency: store,
    inFlight: new Map<string, Promise<unknown>>(),
  };
  return executeTool(ctx, tool, input, { turn });
}

describe('sendSpecification: ключ «на ход»', () => {
  async function ownWorld(): Promise<FormsWorld> {
    const world = await buildFormsWorld(THREAD);
    world.deps.files.put(TEMPLATE, encode('полный договор'), 1);
    world.forms.appendix = { text: APPENDIX, placeholders: LABELS };
    return world;
  }
  const input = () => ({ templatePath: TEMPLATE, document: contract() });
  const sent = { status: 'sent' };

  test('две реплики подряд - два файла и два списка', async () => {
    const world = await ownWorld();
    expect(await runIn(world, sendSpecification, input(), THREAD, 1)).toMatchObject(sent);
    const again = await runIn(world, sendSpecification, input(), THREAD, SECOND_TURN);
    expect(again).toMatchObject(sent);
    expect(world.chat.files(THREAD)).toHaveLength(2);
    expect(world.chat.texts(THREAD)).toHaveLength(2);
  });

  test('повтор в том же ходе - один файл и один список', async () => {
    const world = await ownWorld();
    await runIn(world, sendSpecification, input(), THREAD, 1);
    await runIn(world, sendSpecification, input(), THREAD, 1);
    expect(world.chat.files(THREAD)).toHaveLength(1);
    expect(world.chat.texts(THREAD)).toHaveLength(1);
  });

  test('результат операции потерян: канал не задваивает файл того же хода', async () => {
    const world = await ownWorld();
    await runIn(world, sendSpecification, input(), THREAD, 1);
    store = new MemoryIdempotencyStore();
    await runIn(world, sendSpecification, input(), THREAD, 1);
    expect(world.chat.files(THREAD)).toHaveLength(1);
  });

  test('другой тред - свой файл', async () => {
    const world = await ownWorld();
    await runIn(world, sendSpecification, input(), THREAD, 1);
    await runIn(world, sendSpecification, input(), OTHER_THREAD, 1);
    expect(world.chat.files(THREAD)).toHaveLength(1);
    expect(world.chat.files(OTHER_THREAD)).toHaveLength(1);
  });
});

describe('sendSpecificationFromFile: ключ «на ход»', () => {
  async function fileWorld(): Promise<FormsWorld> {
    const world = await buildFormsWorld(THREAD, [OLD]);
    await world.say(SAID);
    return world;
  }
  const input = { lines: LINES };

  test('две реплики подряд - два файла', async () => {
    const world = await fileWorld();
    await runIn(world, sendSpecificationFromFile, input, THREAD, 1);
    await runIn(world, sendSpecificationFromFile, input, THREAD, SECOND_TURN);
    expect(world.chat.files(THREAD)).toHaveLength(2);
  });

  test('повтор в том же ходе - один файл', async () => {
    const world = await fileWorld();
    await runIn(world, sendSpecificationFromFile, input, THREAD, 1);
    await runIn(world, sendSpecificationFromFile, input, THREAD, 1);
    expect(world.chat.files(THREAD)).toHaveLength(1);
    // Результат операции потерян: повтор доходит до канала, и ключ канала держит один файл.
    store = new MemoryIdempotencyStore();
    await runIn(world, sendSpecificationFromFile, input, THREAD, 1);
    expect(world.chat.files(THREAD)).toHaveLength(1);
  });
});
