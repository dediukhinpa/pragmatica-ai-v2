import { describe, expect, test } from 'bun:test';
import type { DocumentParser, ParsedDocument } from '@business-ai/core';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import {
  sendTemplateFile,
  UNFILLED_SEND_MESSAGE,
} from '../../src/agents/site-export/send-template-file';
import { transferTemplateRows } from '../../src/agents/site-export/transfer-template-rows';
import { buildTemplateWorld } from '../agents/site-template-support';

/**
 * Бот отправил незаполненный шаблон как готовый результат после отказанного переноса (стенд .71).
 * Теперь: в ходе была попытка заполнить книгу, ничего не записано - отправка отклоняется;
 * чистый шаблон без попытки заполнения уходит как раньше.
 */

const FIRST_TURN = 3;
const NEXT_TURN = 4;
const table = [
  ['Наименование', 'Срок годности', 'Цена, руб.', 'Артикул'],
  ['Набор «Первый»', '10', '100', 'A-1'],
  ['Набор «Второй»', '12', '200', 'A-2'],
];
const parser = {
  async parse(): Promise<ParsedDocument> {
    return {
      text: 'x', tables: [table], needsOcr: false, hasHiddenContent: false,
      hiddenSheets: [], truncated: false, warnings: [],
    } as unknown as ParsedDocument;
  },
} as unknown as DocumentParser;

const PRICE_TO = 'Стоимость при минимальном тираже, руб./шт. С НДС';
const call = { tableIndex: 0, overwrite: false, requestedByEmployee: false, stampManager: true };

async function setup() {
  const world = await buildTemplateWorld();
  world.deps.parser = parser;
  world.setChatFile('прайс.csv', new Uint8Array([1]));
  const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
  const ctx = (turn: number, op: string) => ({ ...world.ctxOf(op), turnNumber: turn });
  const transfer = (mapping: unknown[], turn = FIRST_TURN) =>
    transferTemplateRows.execute(
      { ...call, workbookId, file: 'прайс.csv', headerRows: 1, mapping } as never,
      world.deps,
      ctx(turn, 'op-t'),
    );
  const send = (turn = FIRST_TURN, op = 'op-s') =>
    sendTemplateFile.execute({ workbookId }, world.deps, ctx(turn, op));
  const sentFiles = () =>
    world.deps.chat.outbox.flatMap((item: { file?: unknown }) => ('file' in item ? [item] : []));
  return { world, workbookId, transfer, send, sentFiles, ctx };
}

describe('отправка после попытки заполнить книгу', () => {
  test('перенос отказан (цена из «Срок годности»), отправка отклонена', async () => {
    const { transfer, send, sentFiles } = await setup();
    const refused = await transfer([
      { from: 'Наименование', to: 'Название' },
      { from: 'Срок годности', to: PRICE_TO, multiplier: 1.7 },
    ]);
    expect(refused.status).toBe('refused');
    const sent = await send();
    expect(sent.delivered).toBe(false);
    expect(sent.message).toBe(UNFILLED_SEND_MESSAGE);
    expect(sent.revision).toBe(0);
    expect(sentFiles()).toHaveLength(0);
  });

  test('запись fillTemplateRows без единой записанной ячейки: отправка отклонена', async () => {
    const { world, workbookId, send, sentFiles, ctx } = await setup();
    const out = await fillTemplateRows.execute(
      { workbookId, items: [{ cells: [{ column: 'Раздел', value: 'Наборы' }] }] } as never,
      world.deps,
      ctx(FIRST_TURN, 'op-f'),
    );
    expect(out.written).toBe(0);
    expect((await send()).delivered).toBe(false);
    expect(sentFiles()).toHaveLength(0);
  });

  test('чистый шаблон без попытки заполнения отправляется как раньше', async () => {
    const { send, sentFiles } = await setup();
    const sent = await send();
    expect(sent.delivered).toBe(true);
    expect(sent.message).toBeUndefined();
    expect(sentFiles()).toHaveLength(1);
  });

  test('успешный перенос: файл отправляется', async () => {
    const { transfer, send, sentFiles } = await setup();
    const ok = await transfer([
      { from: 'Наименование', to: 'Название' },
      { from: 'Артикул', to: 'Артикул' },
    ]);
    expect(ok.status).toBe('ok');
    const sent = await send();
    expect(sent.delivered).toBe(true);
    expect(sentFiles()).toHaveLength(1);
  });

  test('отказ, исправленный перенос в том же ходе: файл отправляется', async () => {
    const { transfer, send } = await setup();
    await transfer([{ from: 'Срок годности', to: PRICE_TO, multiplier: 1.7 }]);
    await transfer([{ from: 'Наименование', to: 'Название' }]);
    expect((await send()).delivered).toBe(true);
  });

  test('в следующем ходе без попытки заполнения чистый шаблон уходит', async () => {
    const { transfer, send } = await setup();
    await transfer([{ from: 'Срок годности', to: PRICE_TO, multiplier: 1.7 }]);
    expect((await send(FIRST_TURN, 'op-a')).delivered).toBe(false);
    expect((await send(NEXT_TURN, 'op-b')).delivered).toBe(true);
  });

  test('правка уже записанных ячеек в следующем ходе: отправка разрешена', async () => {
    const { world, workbookId, transfer, send, sentFiles, ctx } = await setup();
    await transfer([{ from: 'Наименование', to: 'Название' }]);
    expect((await send(FIRST_TURN, 'op-a')).delivered).toBe(true);
    const fix = await fillTemplateRows.execute(
      {
        workbookId,
        requestedByEmployee: true,
        confirmedByEmployee: true,
        overwrite: true,
        items: [{ row: 12, cells: [{ column: 'Название', value: 'Набор «Исправленный»' }] }],
      } as never,
      world.deps,
      ctx(NEXT_TURN, 'op-f'),
    );
    expect(fix.written).toBeGreaterThan(0);
    const sent = await send(NEXT_TURN, 'op-b');
    expect(sent.delivered).toBe(true);
    expect(sent.message).toBeUndefined();
    expect(sentFiles()).toHaveLength(2);
  });

  test('перенос без новых строк при книге, заполненной прошлым ходом: отправка разрешена',
    async () => {
      const { transfer, send, sentFiles } = await setup();
      const mapping = [{ from: 'Наименование', to: 'Название' }];
      await transfer(mapping);
      expect((await send(FIRST_TURN, 'op-a')).delivered).toBe(true);
      // Тот же перенос в следующем ходе: строки заняты, новых записей нет.
      await transfer(mapping, NEXT_TURN);
      const sent = await send(NEXT_TURN, 'op-b');
      expect(sent.delivered).toBe(true);
      expect(sentFiles()).toHaveLength(2);
    });

  test('сбой чтения отметки попытки не блокирует отправку', async () => {
    const { world, send } = await setup();
    const state = world.deps.state;
    const original = state.get.bind(state);
    state.get = (async (...args: unknown[]) => {
      if (String(args[0]).includes('site-fill-attempt')) throw new Error('сбой');
      return (original as (...a: unknown[]) => unknown)(...args);
    }) as never;
    expect((await send()).delivered).toBe(true);
  });
});
