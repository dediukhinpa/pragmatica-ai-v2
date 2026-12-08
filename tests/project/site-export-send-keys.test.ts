import { describe, expect, test } from 'bun:test';
import { MemoryIdempotencyStore, executeTool } from '@business-ai/adapters';
import type { JsonValue } from '@business-ai/core';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import { recordSend } from '../../src/agents/site-export/send-ledger';
import { THREAD_ID, buildTemplateWorld, type TemplateWorld } from '../agents/site-template-support';

/**
 * patch-141: выдача рабочей книги сайта. Ключ канала был на идентификаторе вызова, а его рантайм
 * не обязан давать: без него идентификатор - «имя + аргументы», одинаковый в каждой реплике, и
 * та же версия в новой реплике молча отбрасывалась каналом при ответе «доставлено». Теперь ключ -
 * версия + тред + реплика. Данные синтетические.
 */

const SECOND_TURN = 2;

/** Вызов рантаймом без идентификатора вызова модели (его даёт не каждый рантайм). */
function runIn(world: TemplateWorld, workbookId: string, turnNumber: number): Promise<JsonValue> {
  const { operationId: _unused, ...turn } = { ...world.ctx, turnNumber };
  const ctx = {
    agentId: 'site-export',
    deps: world.deps,
    validators: [],
    idempotency: new MemoryIdempotencyStore(),
    inFlight: new Map<string, Promise<unknown>>(),
  };
  return executeTool(ctx, sendTemplateFile, { workbookId }, { turn });
}

const filesOf = (world: TemplateWorld) =>
  world.deps.chat.outboxOf(THREAD_ID).filter((record) => record.file !== undefined);

describe('sendTemplateFile (site-export): ключ канала «на ход»', () => {
  test('та же версия в новой реплике без идентификатора вызова - второй файл', async () => {
    const world = await buildTemplateWorld();
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    expect(await runIn(world, workbookId, 1)).toMatchObject({ alreadySent: false });
    expect(await runIn(world, workbookId, SECOND_TURN)).toMatchObject({ alreadySent: false });
    expect(filesOf(world)).toHaveLength(2);
  });

  test('тот же идентификатор вызова в новой реплике - второй файл', async () => {
    const world = await buildTemplateWorld();
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    await sendTemplateFile.execute({ workbookId }, world.deps, world.ctx);
    const nextTurn = { ...world.ctx, turnNumber: SECOND_TURN };
    await sendTemplateFile.execute({ workbookId }, world.deps, nextTurn);
    expect(filesOf(world)).toHaveLength(2);
  });

  test('повтор хода после потери отметки о выдаче - канал не задваивает файл', async () => {
    const world = await buildTemplateWorld();
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    await sendTemplateFile.execute({ workbookId }, world.deps, world.ctx);
    // Отметка о выдаче пропала (сбой после доставки), повтор хода идёт под другим вызовом.
    await recordSend(world.deps, workbookId, { turnNumber: 0, revision: 0, sends: 0 });
    await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-retry'));
    expect(filesOf(world)).toHaveLength(1);
  });
});
