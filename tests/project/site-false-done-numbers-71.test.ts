import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { defineTool, type AgentDeclaration, type AnyToolDefinition } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import type { SiteExportDeps } from '../../src/agents/site-export/deps';
import { markFillAttempt } from '../../src/agents/site-export/photo-rows';
import { rememberLastWorkbook } from '../../src/agents/site-export/template-store';
import { configureFinalNumbersGuard } from '../../src/assembly/final-numbers-guard';
import { noteWorkbook } from '../../src/assembly/model-failure-salvage';
import { configureSiteFalseDone } from '../../src/assembly/site-false-done-guard';
import { noteTransfer, resetTransferTally } from '../../src/assembly/site-budget-guard';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Обе проверки итога вместе, в порядке сборки агентов (итоговые числа, затем ложный успех
 * внешней): ложный итог b5 «25 из 30 ... Файл отправлен.» при реальных 20 из 20 и неотправленном
 * файле. Сводка чисел кода не должна стоять рядом с неотправленным файлом без пояснения.
 */

const AGENT_ID = 'site-both';
const THREAD = 'site/t-both';
const BOOK = 'wb-both-1';
const TURN = 1;
const WRONG_TEXT =
  'Готово. Перенесено строк: 25 из 30, 5 не перенесены, потому что у них нет фото в каталоге. ' +
  'Файл отправлен.';
const NUMBERS = 'Перенесено 20 из 20 строк источника, пропусков нет.';

let deps = { state: new MemoryWorkflowStateStore() } as unknown as SiteExportDeps;

const transfer = defineTool<{ id: string }, { status: string }, unknown>({
  name: 'transferTemplateRows',
  description: 'Перенос',
  inputSchema: z.object({ id: z.string() }),
  outputSchema: z.object({ status: z.string() }),
  async execute() {
    noteWorkbook(THREAD, BOOK);
    noteTransfer(BOOK, { rowsRead: 20, rowsTransferred: 20, rowsNotTransferred: 0 });
    await rememberLastWorkbook(deps, THREAD, BOOK);
    await markFillAttempt(deps, BOOK, TURN);
    return { status: 'ok' };
  },
});
const declaration: AgentDeclaration = {
  id: AGENT_ID,
  prompt: 'Тест двух проверок итога',
  tools: [transfer as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
};

beforeEach(() => {
  deps = { state: new MemoryWorkflowStateStore() } as unknown as SiteExportDeps;
  resetTransferTally();
  configureFinalNumbersGuard({ enabled: true, agentId: AGENT_ID });
  configureSiteFalseDone({ agentId: AGENT_ID, deps });
});
afterAll(() => {
  configureFinalNumbersGuard({ enabled: false });
  configureSiteFalseDone(undefined);
});

describe('итоговые числа и ложный успех вместе', () => {
  test('run: сводка кода, рядом пояснение, что файл не отправлен', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'transferTemplateRows', { id: BOOK }),
      say(WRONG_TEXT),
    ]);
    const result = await runtime.run(spec, THREAD, 'перенеси');
    expect(result.output).toContain(NUMBERS);
    expect(result.output).toContain('Файл не отправлен');
    expect(result.output).not.toContain('25 из 30');
  });

  test('stream: ни ложных чисел, ни «Файл отправлен» в дельтах, done с пояснением', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      callTool('c0', 'transferTemplateRows', { id: BOOK }),
      say(WRONG_TEXT),
    ]);
    const texts: string[] = [];
    let done = '';
    for await (const event of runtime.stream(spec, THREAD, 'перенеси')) {
      if (event.type === 'text_delta') texts.push(event.text);
      if (event.type === 'done') done = event.result.output;
    }
    expect(done).toContain(NUMBERS);
    expect(done).toContain('Файл не отправлен');
    const shown = texts.join('');
    expect(shown).not.toContain('25 из 30');
    expect(shown).not.toMatch(/Файл отправлен/u);
  });
});
