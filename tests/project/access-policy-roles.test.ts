import { beforeEach, describe, expect, test } from 'bun:test';
import {
  ExtraDepartmentHeads,
  MemoryDepartmentHeads,
  MemoryDirectoryService,
  RulesAccessPolicy,
} from '@business-ai/adapters';
import { createAccessRulesSchema, knownAccessActions } from '@business-ai/core';
import { confirmCardVerdict } from '../../src/agents/suppliers/confirm-card-right';
import { priceWriteVerdict } from '../../src/price-write-right';
import { pragmatikaProject } from '../../src/project';

/**
 * Боты открыты всем сотрудникам, а цены, карточки и выгрузка - только прежнему списку (решение
 * владельца 01.12.2026). Проверяется настоящим кодом политики на каталоге с условными id.
 */

const BOTS = ['documents', 'prices', 'order-calc', 'site-export'];
const ROOT = 'department:1000';
const PURCHASING = 'department:1010';
const PURCHASING_CHILD = 'department:1011';
const SALES = 'department:1020';
const LISTED = { departments: ['1010'], users: ['listed-head', 'listed-user', 'extra-head'] };
const EVERYONE = { departments: ['1000'] };

/** Прежний список: свой отдел закупок, дочерний отдел и личные доступы. */
const CURRENT: Record<string, string[]> = {
  'purchasing-head': [ROOT, PURCHASING],
  'purchasing-user': [ROOT, PURCHASING],
  'child-user': [ROOT, PURCHASING, PURCHASING_CHILD],
  'listed-head': [ROOT, SALES],
  'listed-user': [ROOT, SALES],
  'extra-head': [ROOT, SALES],
};
const NEWCOMERS = ['outside-head', 'newcomer'];
const EXPORTERS = ['purchasing-head', 'listed-head', 'extra-head'];

const known = knownAccessActions(pragmatikaProject.accessActions);
const schema = createAccessRulesSchema(known);
const { headOnlyActions = [], ruleRequiredActions = [] } = pragmatikaProject.accessRestrictions;

const listedRule = (...names: string[]) =>
  Object.fromEntries(names.map((name) => [name, { allow: LISTED }]));

/** Файл правил: доступ к ботам и правила действий; запись цен проверяется только у `prices`. */
function rulesOf(allow: object, cardActions: string[], writeAction: boolean) {
  const bots = BOTS.map((bot) => {
    const write = writeAction && bot === 'prices' ? ['prices.write_base'] : [];
    return [bot, { allow, actions: listedRule(...cardActions, ...write) }];
  });
  return schema.parse({ version: 1, bots: Object.fromEntries(bots) });
}

const OLD_RULES = rulesOf(LISTED, ['suppliers.manage_cards'], false);
const NEW_RULES = rulesOf(
  EVERYONE,
  ['suppliers.manage_cards', 'suppliers.confirm_card', 'suppliers.export'],
  true,
);

let directory: MemoryDirectoryService;
let heads: MemoryDepartmentHeads;

beforeEach(() => {
  directory = new MemoryDirectoryService();
  for (const [id, groups] of Object.entries(CURRENT)) directory.set(id, groups);
  for (const id of NEWCOMERS) directory.set(id, [ROOT, SALES]);
  heads = new MemoryDepartmentHeads();
  heads.set('purchasing-head', 'listed-head', 'outside-head');
});

const policyOf = (rules: typeof NEW_RULES) =>
  new RulesAccessPolicy(rules, directory, known, {
    heads: new ExtraDepartmentHeads(heads, ['extra-head']),
    restrictions: pragmatikaProject.accessRestrictions,
  });
const mayWrite = (access: RulesAccessPolicy, userId: string) =>
  priceWriteVerdict({ access }, { initiator: { kind: 'user', userId }, threadId: 'chat' });

describe('боты открыты всем, запись и выгрузка - прежнему списку', () => {
  test('права прежнего списка не изменились', async () => {
    const before = policyOf(OLD_RULES);
    const after = policyOf(NEW_RULES);
    for (const userId of Object.keys(CURRENT)) {
      for (const botId of BOTS) {
        for (const action of known.filter((name) => name !== 'prices.write_base')) {
          const request = { userId, botId, action };
          expect([request, await after.isAllowed(request)]).toEqual([
            request,
            await before.isAllowed(request),
          ]);
        }
        const subject = { userId, botId };
        expect(await confirmCardVerdict(after, subject)).toBe('allowed');
        expect(await confirmCardVerdict(before, subject)).toBe('allowed');
      }
      // Раньше цены мог писать каждый, кому открыт бот; теперь тот же круг - по правилу.
      expect(await mayWrite(after, userId)).toBe('allowed');
    }
  });

  test('выгрузка: руководитель И прежний список, дополнительный руководитель тоже', async () => {
    const after = policyOf(NEW_RULES);
    for (const botId of BOTS) {
      const allowed: string[] = [];
      for (const userId of [...Object.keys(CURRENT), ...NEWCOMERS]) {
        const request = { userId, botId, action: 'suppliers.export' };
        if (await after.isAllowed(request)) allowed.push(userId);
      }
      expect(allowed.sort()).toEqual([...EXPORTERS].sort());
    }
  });

  test('новые, в том числе руководители: только общение с ботами', async () => {
    const after = policyOf(NEW_RULES);
    for (const userId of NEWCOMERS) {
      for (const botId of BOTS) {
        for (const action of ['chat.message', 'chat.button', 'chat.file']) {
          expect(await after.isAllowed({ userId, botId, action })).toBe(true);
        }
        for (const action of [...headOnlyActions, ...ruleRequiredActions, 'mail.send_draft']) {
          expect(await after.isAllowed({ userId, botId, action })).toBe(false);
        }
        expect(await confirmCardVerdict(after, { userId, botId })).toBe('denied');
      }
      expect(await mayWrite(after, userId)).toBe('denied');
    }
  });

  test('без явных правил посторонний руководитель получил бы карточки и выгрузку', async () => {
    const naive = policyOf(rulesOf(EVERYONE, ['suppliers.manage_cards'], true));
    for (const action of headOnlyActions) {
      const request = { botId: 'order-calc', action };
      expect(await naive.isAllowed({ ...request, userId: 'outside-head' })).toBe(true);
      expect(await naive.isAllowed({ ...request, userId: 'newcomer' })).toBe(false);
    }
  });

  test('код с прежним файлом правил: запись цен из чата закрыта всем', async () => {
    for (const userId of Object.keys(CURRENT)) {
      expect(await mayWrite(policyOf(OLD_RULES), userId)).toBe('denied');
    }
  });
});

describe('сбои справочников закрывают доступ', () => {
  test('каталог сотрудников недоступен: закрыто всё и всем', async () => {
    directory.failing = true;
    const after = policyOf(NEW_RULES);
    for (const userId of [...Object.keys(CURRENT), ...NEWCOMERS]) {
      for (const botId of BOTS) {
        for (const action of known) {
          expect(await after.isAllowed({ userId, botId, action })).toBe(false);
        }
        expect(await confirmCardVerdict(after, { userId, botId })).toBe('unavailable');
      }
      expect(await mayWrite(after, userId)).toBe('unavailable');
    }
  });

  test('справочник руководителей недоступен: выгрузка и карточки закрыты', async () => {
    heads.failing = true;
    const after = policyOf(NEW_RULES);
    const subject = { userId: 'listed-head', botId: 'order-calc' };
    expect(await after.isAllowed({ ...subject, action: 'suppliers.export' })).toBe(false);
    expect(await confirmCardVerdict(after, subject)).toBe('unavailable');
  });
});
