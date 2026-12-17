import { describe, expect, test } from 'bun:test';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { classifyMessage, emptyBoard } from '../../src/task-switch';
import { loadBoard, noteIncoming } from '../../src/task-switch-state';

/** fix/urgent-63: служебная просьба про сводку не создаёт задачу и не паркует текущую. */

const THREAD = 'order/t-63';
const T0 = new Date('2026-12-17T10:00:00Z');
const SERVICE_PHRASES = [
  'не отправляй мне эти планы каждый день',
  'не присылай сводку',
  'включи сводку',
  // Реплика боя order/1952 с опечаткой.
  'планы каждый них нет необходимости',
];

describe('служебная просьба: доска задач не меняется', () => {
  test.each(SERVICE_PHRASES)('«%s» - класс service', (text) => {
    expect(classifyMessage({ text, board: emptyBoard() }).kind).toBe('service');
  });

  test('на пустой доске задача не заводится', async () => {
    const store = new MemoryWorkflowStateStore();
    for (const text of SERVICE_PHRASES) await noteIncoming(store, THREAD, text, T0);
    const { board } = await loadBoard(store, THREAD, T0);
    expect(board.current).toBeNull();
    expect(board.parked).toEqual([]);
  });

  test('текущая задача не паркуется и не меняется', async () => {
    const store = new MemoryWorkflowStateStore();
    await noteIncoming(store, THREAD, 'нужны вазы 200 шт', T0);
    const before = (await loadBoard(store, THREAD, T0)).board;
    for (const text of SERVICE_PHRASES) {
      const outcome = await noteIncoming(store, THREAD, text, T0);
      expect(outcome?.change).toEqual({ kind: 'none' });
    }
    const after = (await loadBoard(store, THREAD, T0)).board;
    expect(after).toEqual(before);
    expect(after.parked).toEqual([]);
  });

  test('обычные реплики классифицируются как раньше', () => {
    expect(classifyMessage({ text: 'нужны вазы 200 шт', board: emptyBoard() }).kind).toBe('new');
  });
});
