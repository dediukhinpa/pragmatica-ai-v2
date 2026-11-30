import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { confirmSupplierRequest } from '../../src/agents/suppliers/card-decision';
import { prepareSupplierCard } from '../../src/agents/suppliers/supplier-tools';
import { prepareContactsFromSite } from '../../src/supplier-site-contacts';
import {
  AGENT_ID,
  EMPLOYEE,
  THREAD,
  buildDiscoveryWorld,
  companyPage,
  shownCards,
  sitePages,
  type DiscoveryWorld,
} from './supplier-discovery-support';

/** Контакты с сайтов в карточки и «да, всех» на несколько показов. Данные синтетические. */

const SITE = 'beton-shop.test';
const PHONE = '+7 843 555-01-02';

/** Проход рантайма: показы одного прохода имеют общий `segmentId`. */
function turn(segmentId: string) {
  return createToolContext({
    threadId: THREAD,
    agentId: AGENT_ID,
    operationId: `op-${segmentId}`,
    segmentId,
    initiator: { kind: 'user', userId: EMPLOYEE },
  });
}

async function show(world: DiscoveryWorld, name: string, website: string, segment: string) {
  return prepareSupplierCard.execute(
    { name, website, source: 'chat' },
    world.deps,
    turn(segment),
  );
}

async function saveOne(world: DiscoveryWorld, name: string, website: string): Promise<string> {
  await show(world, name, website, `show-${name}`);
  await confirmSupplierRequest.execute({ decision: 'save' }, world.deps, turn(`ok-${name}`));
  const found = await world.deps.suppliers.findDuplicates({ name, contacts: [] });
  return found[0]?.supplierId ?? '';
}

describe('контакты с сайта для сохранённых карточек', () => {
  test('телефон и почта показаны сотруднику, модели не отданы, записаны после ответа', async () => {
    const page = companyPage({ legal: 'ООО «Бетон»', phone: PHONE, mailbox: `info@${SITE}` });
    const pages = sitePages({ [SITE]: page });
    const world = await buildDiscoveryWorld({ hitsBySearch: [], pages });
    const id = await saveOne(world, 'Бетон Шоп', `https://${SITE}`);
    const out = await prepareContactsFromSite.execute(
      { supplierIds: [id] },
      world.deps,
      turn('site'),
    );
    expect(out.results[0]?.status).toBe('shown');
    expect(JSON.stringify(out)).not.toContain(`info@${SITE}`);
    expect(shownCards(world.deps).at(-1)).toContain(`info@${SITE}`);
    expect((await world.deps.suppliers.getCard(id))?.contacts).toEqual([]);
    const requestId = out.results[0]?.requestId ?? '';
    await confirmSupplierRequest.execute({ decision: 'save', requestId }, world.deps, turn('ok'));
    const saved = JSON.stringify((await world.deps.suppliers.getCard(id))?.contacts);
    expect(saved).toContain(`info@${SITE}`);
    expect(saved.replace(/\D/gu, '')).toContain('78435550102');
    const again = await prepareContactsFromSite.execute(
      { supplierIds: [id] },
      world.deps,
      turn('again'),
    );
    expect(again.results[0]?.status).toBe('no_changes');
  });

  test('сайт не открылся - честный итог без показа', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [] });
    const id = await saveOne(world, 'Бетон Шоп', `https://${SITE}`);
    const before = shownCards(world.deps).length;
    const out = await prepareContactsFromSite.execute(
      { supplierIds: [id] },
      world.deps,
      turn('site'),
    );
    expect(out.results[0]?.status).toBe('not_read');
    expect(shownCards(world.deps)).toHaveLength(before);
  });
});

describe('несколько карточек в одном показе', () => {
  test('ответ без requestId ничего не пишет, с requestId сохраняются все карточки', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [] });
    const names = ['Альфа Декор', 'Бета Дерево', 'Гамма Фарфор'];
    const ids: string[] = [];
    for (const [index, name] of names.entries()) {
      ids.push((await show(world, name, `https://site${index}.test`, 'one')).requestId ?? '');
    }
    const error = await Promise.resolve(
      confirmSupplierRequest.execute({ decision: 'save' }, world.deps, turn('answer')),
    ).catch((cause: unknown) => cause);
    expect(String(error)).toContain('ничего не записано');
    for (const id of ids) expect(String(error)).toContain(id);
    for (const requestId of ids) {
      const saved = await confirmSupplierRequest.execute(
        { decision: 'save', requestId },
        world.deps,
        turn('answer'),
      );
      expect(saved.status).toBe('saved');
    }
    for (const name of names) {
      const found = await world.deps.suppliers.findDuplicates({ name, contacts: [] });
      expect(found.length).toBeGreaterThan(0);
    }
  });

  test('показ прошлого хода не мешает ответу на новый', async () => {
    const world = await buildDiscoveryWorld({ hitsBySearch: [] });
    await show(world, 'Старая Карточка', 'https://old.test', 'first');
    await show(world, 'Новая Карточка', 'https://new.test', 'second');
    const saved = await confirmSupplierRequest.execute(
      { decision: 'save' },
      world.deps,
      turn('answer'),
    );
    expect(saved.status).toBe('saved');
    const probe = { name: 'Старая Карточка', contacts: [] };
    const old = await world.deps.suppliers.findDuplicates(probe);
    expect(old).toEqual([]);
  });
});
