import { beforeEach, describe, expect, test } from 'bun:test';
import {
  MemoryAuditRepository,
  MemoryPairNoteStore,
} from '@business-ai/adapters';
import { createToolContext, isDomainError } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  CARDS_FILE_PROMISE,
  sendShortlistCards,
  settleShortlistFills,
} from '../../src/agents/order-calc/shortlist-cards-file';
import { loadProposal, saveProposal } from '../../src/agents/order-calc/state';
import type { ShortlistEntry, ShortlistProposal } from '../../src/kit/domain/shortlist';
import { sendSupplierDossier } from '../../src/supplier-dossier';
import { MANAGER_THREAD } from '../agents/support';
import { SwitchableAccess } from '../agents/suppliers-support';
import {
  MAIL_OWNER,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';

/** R9 (задача 86): в файле карточек и досье - только поставщики из нашей базы. */

let deps: OrderTestDeps;
let turns = 0;
let filled: string[][];

const turn = (operationId: string): ToolContext =>
  createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId,
    turnNumber: (turns += 1),
    initiator: { kind: 'user', userId: MAIL_OWNER },
  });

const outside = (supplierId: string, name: string, source: 'web' | 'telegram'): ShortlistEntry => ({
  supplierId,
  name,
  sources: [source],
  references: [],
  score: 0,
});

const WEB = outside('ext-web', 'Сувениры Онлайн', 'web');
const CHANNEL = outside('ext-tg', 'Канальный Поставщик', 'telegram');
const LOST = outside('s9', 'Удалённая Карточка', 'web');
const OUTSIDE = [WEB, CHANNEL, LOST];

/** Показать список из собранных строк базы, переделанных функцией `change`. */
async function show(
  change: (base: ShortlistEntry[]) => ShortlistEntry[],
): Promise<ShortlistProposal> {
  const input = { requestId: REQUEST_ID };
  await searchKnowledgeSuppliers.execute(input, deps, turn('search'));
  const built = await buildShortlist.execute(input, deps, turn('build'));
  const proposal = (await loadProposal(deps, REQUEST_ID)) as ShortlistProposal;
  const next = { ...proposal, entries: change(proposal.entries) };
  await saveProposal(deps, next);
  await askManagerToChoose.execute({ ...input, version: built.version }, deps, turn('ask'));
  await settleShortlistFills();
  return next;
}

const filesOf = (prefix: string): string[] =>
  deps.chat.outbox.flatMap((record) =>
    'file' in record && record.file.name.startsWith(prefix)
      ? [new TextDecoder().decode(record.file.content as Uint8Array)]
      : [],
  );
const chat = (): string =>
  deps.chat.outbox.map((record) => record.message?.text ?? '').join('\n');
const dossier = () =>
  sendSupplierDossier.execute({ requestId: REQUEST_ID }, deps, turn('dossier'));
const resend = () => sendShortlistCards.execute({ requestId: REQUEST_ID }, deps, turn('resend'));
const failure = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'sent',
    (error: unknown) => (isDomainError(error) ? error.message : 'unexpected'),
  );

beforeEach(async () => {
  deps = await buildOrderDeps();
  deps.supplierCards = {
    suppliers: deps.suppliers,
    chat: deps.chat,
    clock: deps.clock,
    state: deps.state,
    pairNotes: new MemoryPairNoteStore(),
    audit: new MemoryAuditRepository(),
    access: new SwitchableAccess(),
  };
  filled = [];
  deps.supplierListFill = {
    linesFor: async (_context, _requestId, entries) => {
      filled.push(entries.map((entry) => entry.supplierId));
      return new Map();
    },
  };
});

describe('R9: только поставщики из базы', () => {
  test('база + Telegram + интернет: в файле и досье только база, список в чате прежний', async () => {
    const shown = await show((base) => [...base, ...OUTSIDE]);
    for (const entry of OUTSIDE) expect(chat()).toContain(entry.name);
    expect(chat()).toContain(CARDS_FILE_PROMISE);
    const base = shown.entries.length - OUTSIDE.length;
    expect((await resend()).suppliers).toBe(base);
    const out = await dossier();
    expect([out.suppliers, out.cards]).toEqual([base, base]);
    for (const file of [...filesOf('Карточки_'), ...filesOf('Досье_')]) {
      expect(file).toContain('МеталлТорг');
      for (const entry of OUTSIDE) expect(file).not.toContain(entry.name);
    }
    expect(filled.length).toBeGreaterThan(0);
    expect(filled.flat().filter((id) => id !== 's1' && id !== 's2')).toEqual([]);
  });

  test('только интернет и Telegram: ни файла, ни обещания, досье отказывает', async () => {
    await show(() => OUTSIDE);
    expect(chat()).toContain(CHANNEL.name);
    expect(chat()).not.toContain(CARDS_FILE_PROMISE);
    expect(filesOf('Карточки_')).toEqual([]);
    expect(await failure(resend())).toContain('нет поставщиков из нашей базы');
    expect(await failure(dossier())).toContain('нет поставщиков из нашей базы');
    expect(filesOf('Досье_')).toEqual([]);
    expect(filled).toEqual([]);
  });

  test('находка канала, сцепленная с карточкой базы, в файле и досье есть', async () => {
    await show((base) => [
      ...base
        .filter((entry) => entry.supplierId === 's1')
        .map((entry) => ({ ...entry, sources: ['telegram' as const] })),
      CHANNEL,
    ]);
    expect(chat()).toContain(CARDS_FILE_PROMISE);
    await dossier();
    for (const file of [...filesOf('Карточки_'), ...filesOf('Досье_')]) {
      expect(file).toContain('МеталлТорг');
      expect(file).not.toContain(CHANNEL.name);
    }
    expect(filesOf('Досье_')).toHaveLength(1);
    expect(filesOf('Карточки_').length).toBeGreaterThan(0);
  });
});
