import { afterAll, describe, expect, test } from 'bun:test';
import type { AgentDeclaration } from '@business-ai/core';
import { say, scriptedRuntime } from '@business-ai/testing';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { resetAssemblyGuards } from './guards-reset';

afterAll(resetAssemblyGuards);

/** Бой 28.12: в ответе сотруднику стояли служебные слова инструмента. */

const RAW = 'Есть три choices (match), status=need_choice.';
const CLEAN = 'Есть три варианты (вариант), статус.';
const KEPT =
  'Файл «match.xlsx», ссылка https://a.ru/match?choices=1, позиции Perfect match 100 г, ' +
  'Чай match, 100 г и Набор (чай match).';

async function answer(agentId: string, text: string, streamed = false): Promise<string> {
  configureTurnRuntimeWrap({
    enabled: false, stepTextEnabled: false, pricesAgentId: PRICES_AGENT_ID, foreignGuard: true,
  });
  const declaration = {
    id: agentId, prompt: 'п', model: agentId, tools: [], validators: [],
  } as AgentDeclaration;
  const { runtime, spec } = scriptedRuntime(declaration, {}, [say(text)]);
  if (!streamed) return (await runtime.run(spec, `t-${agentId}`, 'удали')).output;
  let output = '';
  for await (const event of runtime.stream(spec, `s-${agentId}`, 'удали')) {
    if (event.type === 'done') output = event.result.output;
  }
  return output;
}

describe('D2: служебные слова в ответе агента прайсов', () => {
  test.each([false, true])('заменяются на русские (поток: %p)', async (stream) => {
    expect(await answer(PRICES_AGENT_ID, RAW, stream)).toBe(CLEAN);
  });

  test('имена файлов, ссылки и латинские названия не меняются', async () => {
    expect(await answer(PRICES_AGENT_ID, KEPT)).toBe(KEPT);
  });

  test.each([
    ['передам `match` и «match»', 'передам `вариант` и «вариант»'],
    ['match=all, match: название', 'вариант=all, вариант: название'],
  ])('match в разметке заменяется: %s', async (raw, clean) => {
    expect(await answer(PRICES_AGENT_ID, raw)).toBe(clean);
  });

  test('другие агенты не затронуты', async () => {
    expect(await answer('order-calc', RAW)).toBe(RAW);
  });
});
