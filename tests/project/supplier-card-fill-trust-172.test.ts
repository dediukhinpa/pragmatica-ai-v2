import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { applyFieldsToCard } from '../../src/agents/suppliers/card-fields';
import { contactsToAppend } from '../../src/agents/suppliers/crm-sync-apply';
import { cardSenderView, senderTrustBases } from '../../src/agents/suppliers/sender-trust';
import { cardViewForModel } from '../../src/agents/suppliers/supplier-tools';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  WEB_FILL_NOTE,
  WEB_FILL_SOURCE_PREFIX,
  isWebFillContact,
  normalizeSupplierCard,
  type SupplierCard,
} from '../../src/kit/domain/supplier-card';
import {
  CARD_FILL_NAMESPACE,
  rollbackCardFills,
  writeListFillToCards,
  type CardFillWriteDeps,
} from '../../src/supplier-card-fill-write';
import { contactsText } from '../../src/supplier-contacts-show';
import type { FilledValue, ListFill } from '../../src/supplier-list-fill';
import { repositorySiteOwners } from '../../src/supplier-site-owners';

/**
 * patch-172: контакт из интернета - не доверенный. Откат запоминается, правка человеком или CRM
 * снимает пометку, пометка видна везде, где виден контакт, журнал пишется до сохранения.
 * Данные синтетические.
 */

const CHECKED_AT = '2026-12-12T08:00:00.000Z';
const NOW = new Date('2026-12-12T09:00:00.000Z');
const SITE = 'santeh-opt.test';
const PHONE = '+78432223344';
const EMAIL = `opt@${SITE}`;

function cardOf(id: string, patch: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name: 'ООО «Сантех Опт»',
    status: 'new',
    contacts: [],
    supplies: { categories: ['Сантехника'], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...patch,
  };
}

const entry: ShortlistEntry = {
  supplierId: 'st',
  name: 'ООО «Сантех Опт»',
  sources: [],
  score: 1,
  references: [],
};

function found(field: 'phone' | 'email', value: string): FilledValue {
  const url = `https://${SITE}/kontakty`;
  return { field, value, quote: value, url, checkedAt: CHECKED_AT, writable: true };
}

const fillOf = (values: FilledValue[]): ListFill => ({
  complete: true,
  suppliers: [{ supplierId: 'st', status: 'filled', values }],
});

function employee(operation: string): ToolContext {
  return createToolContext({
    threadId: 'chat-172',
    agentId: 'order-calc',
    operationId: operation,
    initiator: { kind: 'user', userId: 'employee-2' },
  });
}

async function worldWith(
  cards: readonly SupplierCard[],
  state = new MemoryWorkflowStateStore(),
): Promise<{ repo: MemorySupplierRepository; deps: CardFillWriteDeps }> {
  let tick = 0;
  const repo = new MemorySupplierRepository(() => new Date(NOW.getTime() + ++tick).toISOString());
  for (const card of cards) await repo.saveCard(card, { createOnly: true });
  return {
    repo,
    deps: {
      suppliers: repo,
      siteOwners: repositorySiteOwners(repo),
      state,
      clock: { now: () => NOW },
    },
  };
}

async function writtenCard(): Promise<SupplierCard> {
  const { repo, deps } = await worldWith([cardOf('st', { website: `https://${SITE}` })]);
  await writeListFillToCards(deps, employee('op-1'), [entry], fillOf([found('email', EMAIL)]));
  const card = await repo.getCard('st');
  if (card === null) throw new Error('нет карточки');
  return card;
}

describe('patch-172: доверие к контакту из интернета', () => {
  test('откат запоминается: следующее дозаполнение то же значение не пишет', async () => {
    const { repo, deps } = await worldWith([cardOf('st', { website: `https://${SITE}` })]);
    const values = [found('phone', PHONE), found('email', EMAIL)];
    await writeListFillToCards(deps, employee('op-1'), [entry], fillOf(values));
    const options = { apply: true, actor: 'ops' };
    const rolled = await rollbackCardFills(deps, { supplierId: 'st' }, options);
    expect(rolled.map((item) => item.outcome)).toEqual(['removed', 'removed']);
    const again = await writeListFillToCards(deps, employee('op-2'), [entry], fillOf(values));
    expect(again.suppliers[0]?.written).toEqual([]);
    expect(again.suppliers[0]?.skipped.map((item) => item.reason)).toEqual([
      'rolled_back',
      'rolled_back',
    ]);
    expect((await repo.getCard('st'))?.contacts).toEqual([]);
  });

  test('без подписанной строки, мобильный, заглушка и чужой номер не пишутся', async () => {
    const other = cardOf('other', { website: 'https://drugaya.test' });
    other.contacts = [{ phone: '8 (843) 555-66-77 доб. 12', isPrimary: true }];
    const { repo, deps } = await worldWith([other, cardOf('st', { website: `https://${SITE}` })]);
    const unsigned = { ...found('email', EMAIL) };
    delete unsigned.writable;
    const values = [
      unsigned,
      found('phone', '+79172223344'),
      found('phone', '+78430000000'),
      found('phone', '+78435556677'),
    ];
    const report = await writeListFillToCards(deps, employee('op-1'), [entry], fillOf(values));
    expect(report.suppliers[0]?.skipped.map((item) => item.reason)).toEqual([
      'unconfirmed_line',
      'not_work_phone',
      'not_work_phone',
      'ambiguous',
    ]);
    expect((await repo.getCard('st'))?.contacts).toEqual([]);
  });

  test('журнал - до сохранения: журнал недоступен - карточка не меняется', async () => {
    const state = new MemoryWorkflowStateStore();
    state.put = async () => {
      throw new Error('хранилище недоступно');
    };
    const { repo, deps } = await worldWith([cardOf('st', { website: `https://${SITE}` })], state);
    const report = await writeListFillToCards(
      deps,
      employee('op-1'),
      [entry],
      fillOf([found('phone', PHONE)]),
    );
    expect(report.suppliers[0]?.written).toEqual([]);
    expect((await repo.getCard('st'))?.contacts).toEqual([]);
  });

  test('сохранение не удалось - запись журнала убирается', async () => {
    const state = new MemoryWorkflowStateStore();
    const { repo, deps } = await worldWith([cardOf('st', { website: `https://${SITE}` })], state);
    repo.saveCard = async () => {
      throw new Error('база недоступна');
    };
    await writeListFillToCards(deps, employee('op-1'), [entry], fillOf([found('phone', PHONE)]));
    expect(await state.list(CARD_FILL_NAMESPACE, null, 10)).toEqual([]);
  });

  test('контакт из интернета не делает отправителя доверенным', async () => {
    const card = await writtenCard();
    expect(card.contacts.some(isWebFillContact)).toBe(true);
    const bases = senderTrustBases(
      EMAIL,
      { dkimAligned: false, replyToOurs: false },
      cardSenderView(card),
    );
    expect(bases).not.toContain('card_address');
    expect(bases).not.toContain('card_domain');
  });

  test('пометка видна в показе контактов и в данных для модели', async () => {
    const card = await writtenCard();
    expect(contactsText(card)).toContain(`${WEB_FILL_NOTE}: https://${SITE}/kontakty`);
    expect(cardViewForModel(card).contacts[0]?.note).toBe(WEB_FILL_NOTE);
  });

  test('правка сотрудником снимает пометку с этого контакта', async () => {
    const card = await writtenCard();
    const edited = applyFieldsToCard(
      card,
      { contacts: [{ email: EMAIL, fullName: 'Ольга Смирнова', isPrimary: true }] },
      { userId: 'employee-2', nowIso: NOW.toISOString(), source: 'chat' },
    );
    expect(edited.contacts.filter(isWebFillContact)).toEqual([]);
    expect(edited.contacts[0]?.email).toBe(EMAIL);
  });

  test('CRM приносит то же значение: дубль из интернета уходит, остаётся проверенный', async () => {
    const card = await writtenCard();
    const { append } = contactsToAppend(card, [{ email: EMAIL, fullName: 'Из CRM' }]);
    expect(append).toHaveLength(1);
    const fromCrm = append.map((item) => ({ ...item, isPrimary: false }));
    const merged = normalizeSupplierCard({ ...card, contacts: [...card.contacts, ...fromCrm] });
    expect(merged.contacts.filter(isWebFillContact)).toEqual([]);
    expect(merged.contacts.map((item) => item.email)).toEqual([EMAIL]);
    expect(merged.contacts.some((item) => item.source?.startsWith(WEB_FILL_SOURCE_PREFIX))).toBe(
      false,
    );
  });
});
