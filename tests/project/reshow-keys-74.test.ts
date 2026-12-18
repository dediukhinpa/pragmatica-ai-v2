import { beforeEach, describe, expect, test } from 'bun:test';
import type { AgentDeclaration, AnyToolDefinition, ChatChannel } from '@business-ai/core';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers, searchWeb } from '../../src/agents/order-calc/search-sources';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { clearReshow, markReshow, withShortlistReshow } from '../../src/shortlist-reshow';
import { CTX } from '../agents/support';
import { REQUEST_ID, buildOrderDeps, type OrderTestDeps } from '../agents/order-support';

/**
 * Патч 74: повторный показ той же версии шорт-листа кодом. Канал Битрикса не шлёт сообщение с
 * уже виденным ключом отправки, и показ уходил в тишину; метка повтора идёт и в ключи отправок.
 */

/** Канал, который, как портал, молча отбрасывает повторный ключ. */
function dedupingChannel(inner: ChatChannel): ChatChannel {
  const seen = new Set<string>();
  return {
    onEvent: (handler) => inner.onEvent(handler),
    reply: async (threadId, message, key) => {
      if (seen.has(`r:${key}`)) return;
      seen.add(`r:${key}`);
      await inner.reply(threadId, message, key);
    },
    sendFile: async (threadId, file, key) => {
      if (seen.has(`f:${key}`)) return;
      seen.add(`f:${key}`);
      await inner.sendFile(threadId, file, key);
    },
  };
}

const wrapped = (): AnyToolDefinition => {
  const declaration = withShortlistReshow({
    id: 'order-calc',
    prompt: 'Тест',
    tools: [askManagerToChoose as unknown as AnyToolDefinition],
    validators: [],
    model: 'm',
  } as AgentDeclaration);
  return declaration.tools[0] as AnyToolDefinition;
};

describe('повторный показ шорт-листа кодом', () => {
  let base: OrderTestDeps;
  let deps: OrderCalcDeps;
  let version = '';

  beforeEach(async () => {
    base = await buildOrderDeps();
    deps = Object.create(base, {
      chat: { value: dedupingChannel(base.chat), enumerable: true },
    }) as OrderCalcDeps;
    clearReshow(CTX.threadId);
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, CTX);
    await searchWeb.execute(input, deps, CTX);
    version = (await buildShortlist.execute(input, deps, CTX)).version;
  });

  const sent = (): number => base.chat.outbox.length;
  const show = (): Promise<unknown> =>
    wrapped().execute({ requestId: REQUEST_ID, version }, deps, CTX);

  test('без метки тот же ключ молча отбрасывается (так было), с меткой - два показа', async () => {
    await show();
    const first = sent();
    expect(first).toBeGreaterThan(0);
    await show();
    expect(sent()).toBe(first);
    markReshow(CTX.threadId, REQUEST_ID);
    await show();
    expect(sent()).toBe(first * 2);
    clearReshow(CTX.threadId);
  });

  test('ретрай того же шага хода (та же метка) второго сообщения не даёт', async () => {
    await show();
    markReshow(CTX.threadId, REQUEST_ID);
    await show();
    const afterReshow = sent();
    await show();
    expect(sent()).toBe(afterReshow);
    clearReshow(CTX.threadId);
  });
});
