import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import { configureFinalNumbersGuard } from '../../src/assembly/final-numbers-guard';
import {
  notePhotos,
  photoTallyOf,
  resetTransferTally,
  withSiteBudgetTools,
} from '../../src/assembly/site-budget-guard';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** Число фото в итоге называет код из результатов подбора (бой site/2508: фото у 16 из 214). */

const AGENT_ID = 'photo-note-agent';
const THREAD = 'site/t-photo-note';
const SHORT = 'Готово. Перенесено 214 из 214 строк. Файл отправлен.';
const keys = (from: number, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `SKU-${from + i}`);

let next: Record<string, unknown> = {};
const photoTool = defineTool<{ q: string }, Record<string, unknown>, unknown>({
  name: 'extractCatalogPhotos',
  description: 'Фото',
  inputSchema: z.object({ q: z.string() }),
  outputSchema: z.record(z.string(), z.unknown()),
  async execute() {
    return next;
  },
});
const declaration: AgentDeclaration = withSiteBudgetTools({
  id: AGENT_ID,
  prompt: 'Тест',
  tools: [photoTool as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});

function result(found: number, absent: number, remaining: number): Record<string, unknown> {
  const missing = [...keys(1000, absent), ...keys(2000, remaining)];
  return {
    status: 'ok',
    found: keys(0, found).map((sku) => ({ sku, photos: [] })),
    notFound: missing.map((sku) => ({ sku, reason: 'x' })),
    remaining: keys(2000, remaining),
  };
}

beforeEach(() => {
  resetTransferTally();
  configureFinalNumbersGuard({ enabled: true, agentId: AGENT_ID });
});
afterAll(() => configureFinalNumbersGuard({ enabled: false }));

async function turn(output: string): Promise<string> {
  const { runtime, spec } = scriptedRuntime(declaration, {}, [
    callTool('p1', 'extractCatalogPhotos', { q: 'a' }),
    say(output),
  ]);
  return (await runtime.run(spec, THREAD, 'заполни шаблон')).output;
}

describe('число фото в итоге', () => {
  test('подсчёт: найдено, без фото на сайте, не успели', () => {
    notePhotos(THREAD, 'extractCatalogPhotos', result(16, 14, 100));
    expect(photoTallyOf(THREAD)).toEqual({ found: 16, withoutPhoto: 14, notReached: 100 });
  });

  test('короткий итог дополняется числами и просьбой продолжить', async () => {
    next = result(16, 14, 100);
    const out = await turn(SHORT);
    expect(out).toContain(SHORT);
    expect(out).toContain('найдено для 16 из 130 позиций, без фото: 14');
    expect(out).toContain('Ещё не проверено позиций: 100');
    expect(out).toContain('напишите «Продолжить»');
  });

  test('всё проверено: числа без просьбы продолжить', async () => {
    next = result(16, 14, 0);
    const out = await turn(SHORT);
    expect(out).toContain('найдено для 16 из 30 позиций, без фото: 14');
    expect(out).not.toContain('Продолжить');
  });

  test('модель сама назвала те же числа: дописывать нечего', async () => {
    next = result(16, 14, 0);
    const said = 'Готово. Фото найдено для 16 из 30 позиций. Файл отправлен.';
    expect(await turn(said)).toBe(said);
  });

  test('в ходе не было подбора фото: итог не меняется', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [say(SHORT)]);
    expect((await runtime.run(spec, THREAD, 'привет')).output).toBe(SHORT);
  });
});
