import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { AuditEntry, ToolContext } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { contactsLineOf } from '../../src/kit/domain/contact-phone';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import {
  WEB_FILL_SOURCE_PREFIX,
  supplierFromCard,
  type SupplierCard,
  type SupplierContact,
} from '../../src/kit/domain/supplier-card';
import { parseCardFillCliArgs, reportRollback } from '../../src/supplier-card-fill-cli';
import {
  CARD_FILL_NAMESPACE,
  listCardFills,
  rollbackCardFills,
  writeListFillToCards,
  writeResultLines,
  writeSummaryText,
  type CardFillWriteDeps,
} from '../../src/supplier-card-fill-write';
import type { FilledValue, ListFill } from '../../src/supplier-list-fill';
import { repositorySiteOwners } from '../../src/supplier-site-owners';

/**
 * Запись найденного дозаполнением в карточки (patch-171): только пустые телефон и почта, только
 * карточке с тем же сайтом, с пометкой и источником; аудит и откат; контакт из интернета не
 * становится адресом отправки и не идёт в договор. Данные синтетические, категории разные.
 */

const CHECKED_AT = '2026-12-11T08:00:00.000Z';
const NOW = new Date('2026-12-11T09:00:00.000Z');

/** Синтетические поставщики разных категорий: сайт, название, категория. */
const KINDS = [
  { id: 'cup', site: 'kruzhka-print.test', name: 'ООО «Кружка-Принт»', category: 'Посуда' },
  { id: 'bolt', site: 'krepezh-sever.test', name: 'АО «Крепёж Север»', category: 'Метизы' },
  { id: 'tex', site: 'tkani-yug.test', name: 'ИП Тканин', category: 'Текстиль' },
] as const;

function cardOf(id: string, patch: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name: `Поставщик ${id}`,
    status: 'new',
    contacts: [],
    supplies: { categories: ['Прочее'], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...patch,
  };
}

function entryOf(id: string): ShortlistEntry {
  return { supplierId: id, name: `Поставщик ${id}`, sources: [], score: 1, references: [] };
}

/** Найденное значение; телефон и почта - из подписанной строки (`writable`). */
function found(
  field: FilledValue['field'],
  value: string,
  url: string,
  inn?: string,
): FilledValue {
  const base: FilledValue = { field, value, quote: value, url, checkedAt: CHECKED_AT };
  const contact = field === 'phone' || field === 'email';
  const signed: FilledValue = contact ? { ...base, writable: true } : base;
  return inn === undefined ? signed : { ...signed, inn };
}

/** Синтетические ИНН юрлиц (10 цифр с верной контрольной суммой). */
const INN_A = '7701000001';
const INN_B = '7701000019';

function employee(operation = 'op-fill'): ToolContext {
  return createToolContext({
    threadId: 'chat-171',
    agentId: 'order-calc',
    operationId: operation,
    initiator: { kind: 'user', userId: 'employee-1' },
  });
}

interface World {
  deps: CardFillWriteDeps;
  repo: MemorySupplierRepository;
  state: MemoryWorkflowStateStore;
  audit: AuditEntry[];
  logged: string[];
}

async function worldWith(cards: readonly SupplierCard[]): Promise<World> {
  // Каждая запись - своя версия (как updated_at в базе): иначе конфликт версии не виден.
  let tick = 0;
  const repo = new MemorySupplierRepository(() => new Date(NOW.getTime() + ++tick).toISOString());
  for (const card of cards) await repo.saveCard(card, { createOnly: true });
  const state = new MemoryWorkflowStateStore();
  const audit: AuditEntry[] = [];
  const logged: string[] = [];
  return {
    repo,
    state,
    audit,
    logged,
    deps: {
      suppliers: repo,
      siteOwners: repositorySiteOwners(repo),
      state,
      clock: { now: () => NOW },
      audit: {
        async append(entry) {
          audit.push(entry);
        },
        async list() {
          return audit;
        },
      },
      log: (event) => logged.push(event),
    },
  };
}

function fillOf(...suppliers: Array<[string, FilledValue[]]>): ListFill {
  return {
    complete: true,
    suppliers: suppliers.map(([supplierId, values]) => ({ supplierId, status: 'filled', values })),
  };
}

async function card(world: World, id: string): Promise<SupplierCard> {
  const got = await world.repo.getCard(id);
  if (got === null) throw new Error('нет карточки');
  return got;
}

describe('patch-171: запись найденного в карточки', () => {
  for (const kind of KINDS) {
    test(`${kind.category}: телефон и почта - контактом с пометкой и источником`, async () => {
      const world = await worldWith([
        cardOf(kind.id, {
          name: kind.name,
          website: `https://${kind.site}`,
          supplies: { categories: [kind.category], brands: [], regions: [] },
        }),
      ]);
      const page = `https://www.${kind.site}/contacts`;
      const report = await writeListFillToCards(
        world.deps,
        employee(),
        [entryOf(kind.id)],
        fillOf([
          kind.id,
          [
            found('phone', '+7 (843) 555-01-02', page),
            found('email', `sales@${kind.site}`, page),
            found('leadTime', '5 дней', page),
          ],
        ]),
        'req-1',
      );
      expect(report.suppliers[0]?.written).toEqual(['phone', 'email', 'leadTime']);
      const saved = await card(world, kind.id);
      const web = saved.contacts.find((contact) => contact.email === `sales@${kind.site}`);
      expect(web?.source).toBe(`${WEB_FILL_SOURCE_PREFIX}${page}, 2026-12-11`);
      expect(web?.phone).toBe('+78435550102');
      expect(saved.updatedBy).toBe('user:employee-1');
      // п.6: адресом отправки и ФИО записи не становится.
      expect(supplierFromCard(saved).email).toBeUndefined();
      // Прежняя запись поставщика (адрес письма) не правит контакт из интернета.
      await world.repo.upsert({ id: kind.id, name: kind.name, email: `boss@${kind.site}` });
      const after = await card(world, kind.id);
      expect(after.contacts.find((contact) => contact.source === web?.source)?.email).toBe(
        `sales@${kind.site}`,
      );
      // п.2: при следующем чтении из базы - с пометкой.
      expect(contactsLineOf(saved.contacts)).toContain('из интернета, не проверено');
      // п.3: журнал для отката и аудит.
      const records = await listCardFills(world.state, {});
      const fields = records.map((item) => item.record.field).sort();
      expect(fields).toEqual(['email', 'leadTime', 'phone']);
      expect(records[0]?.record).toMatchObject({
        previous: 'empty',
        actor: 'user:employee-1',
        operationId: 'op-fill',
        url: page,
        requestId: 'req-1',
      });
      expect(world.audit.map((entry) => entry.action)).toEqual(['suppliers.web_fill']);
      // patch-172: срок - в своё поле, пометка с источником - в webMarks.
      expect(saved.terms.leadTime).toBe('5 дней');
      expect(saved.webMarks).toEqual([
        { field: 'leadTime', value: '5 дней', url: page, checkedAt: CHECKED_AT },
      ]);
      // п.8: что записано и что нет - с причиной.
      const first = report.suppliers[0] ?? { supplierId: '', written: [], skipped: [] };
      const lines = writeResultLines(first);
      expect(lines[0]).toContain('записано: телефон, почта, срок');
    });
  }

  test('п.1: заполненные телефон, сайт и срок не перезаписываются', async () => {
    const own: SupplierContact = { fullName: 'Иванов', phone: '+74950000001', isPrimary: true };
    const world = await worldWith([
      cardOf('a', { website: 'https://alfa-pack.test', contacts: [own] }),
    ]);
    const page = 'https://alfa-pack.test/contacts';
    const report = await writeListFillToCards(
      world.deps,
      employee(),
      [entryOf('a')],
      fillOf([
        'a',
        [found('phone', '+7 843 555-01-02', page), found('email', 'info@alfa-pack.test', page)],
      ]),
    );
    expect(report.suppliers[0]?.written).toEqual(['email']);
    expect(report.suppliers[0]?.skipped).toEqual([{ field: 'phone', reason: 'filled' }]);
    const saved = await card(world, 'a');
    expect(saved.contacts.filter((contact) => contact.phone !== undefined)).toHaveLength(1);
    expect(saved.contacts[0]?.phone).toBe('+74950000001');
  });

  test('п.1: сотрудник заполнил между чтением и записью - конфликт, повтор, не пишем', async () => {
    const world = await worldWith([cardOf('b', { website: 'https://beta-tara.test' })]);
    const save = world.repo.saveCard.bind(world.repo);
    let raced = false;
    world.deps.suppliers = {
      getCard: (id) => world.repo.getCard(id),
      searchCards: (query) => world.repo.searchCards(query),
      async saveCard(next, options) {
        if (!raced) {
          raced = true;
          const current = await card(world, 'b');
          await save({
            ...current,
            updatedAt: '2026-12-11T08:59:00.000Z',
            contacts: [{ fullName: 'Петрова', email: 'petrova@beta-tara.test', isPrimary: true }],
          });
        }
        return save(next, options);
      },
    };
    const page = 'https://beta-tara.test/';
    const report = await writeListFillToCards(
      world.deps,
      employee(),
      [entryOf('b')],
      fillOf(['b', [found('email', 'zakaz@beta-tara.test', page)]]),
    );
    expect(report.suppliers[0]?.written).toEqual([]);
    expect(report.suppliers[0]?.skipped).toEqual([{ field: 'email', reason: 'filled' }]);
    expect((await card(world, 'b')).contacts.map((contact) => contact.email)).toEqual([
      'petrova@beta-tara.test',
    ]);
  });

  test('п.4: без сайта в карточке, чужой домен, две карточки с сайтом - не пишем', async () => {
    const world = await worldWith([
      cardOf('nosite', { name: 'ООО «Гамма»' }),
      cardOf('other', { website: 'https://gamma-opt.test' }),
      cardOf('twin1', { website: 'https://delta.test' }),
      cardOf('twin2', { website: 'http://www.delta.test/' }),
    ]);
    const report = await writeListFillToCards(
      world.deps,
      employee(),
      ['nosite', 'other', 'twin1', 'twin2'].map(entryOf),
      fillOf(
        ['nosite', [found('phone', '+7 843 555-01-02', 'https://gamma.test/')]],
        ['other', [found('phone', '+7 843 555-01-03', 'https://catalog-portal.test/gamma')]],
        ['twin1', [found('phone', '+7 843 555-01-04', 'https://delta.test/')]],
      ),
    );
    expect(report.suppliers.map((item) => item.skipped[0]?.reason)).toEqual([
      'no_card_site',
      'other_domain',
      'ambiguous',
    ]);
    for (const id of ['nosite', 'other', 'twin1']) {
      expect((await card(world, id)).contacts).toEqual([]);
    }
    expect(await listCardFills(world.state, {})).toEqual([]);
  });

  test('п.4: почта не на домене сайта и почта другой карточки - не пишем', async () => {
    const world = await worldWith([
      cardOf('e', { website: 'https://epsilon.test' }),
      cardOf('z', {
        website: 'https://zeta.test',
        contacts: [{ email: 'shared@epsilon.test', isPrimary: true }],
      }),
    ]);
    const report = await writeListFillToCards(
      world.deps,
      employee(),
      [entryOf('e')],
      fillOf([
        'e',
        [
          found('email', 'epsilon@freemail.test', 'https://epsilon.test/'),
          found('email', 'shared@epsilon.test', 'https://epsilon.test/'),
        ],
      ]),
    );
    expect(report.suppliers[0]?.written).toEqual([]);
    expect(report.suppliers[0]?.skipped.map((item) => item.reason)).toEqual([
      'other_domain',
      'ambiguous',
    ]);
  });

  test('не ход сотрудника и внешний поставщик - не пишем', async () => {
    const world = await worldWith([cardOf('c', { website: 'https://cup.test' })]);
    const fill = fillOf(['c', [found('phone', '+7 843 555-01-02', 'https://cup.test/')]]);
    const scheduler = createToolContext({
      threadId: 'weekly',
      agentId: 'order-calc',
      operationId: 'op-s',
      initiator: { kind: 'scheduler' },
    });
    const bySchedule = await writeListFillToCards(world.deps, scheduler, [entryOf('c')], fill);
    expect(bySchedule.suppliers).toEqual([]);
    const external = fillOf(['ext-1', [found('phone', '+7 843 555-01-02', 'https://cup.test/')]]);
    const report = await writeListFillToCards(world.deps, employee(), [entryOf('ext-1')], external);
    expect(report.suppliers[0]?.skipped[0]?.reason).toBe('no_card');
    expect((await card(world, 'c')).contacts).toEqual([]);
  });

  test('п.8: сбой записи не бросает, причина «сбой записи»', async () => {
    const world = await worldWith([cardOf('f', { website: 'https://fail.test' })]);
    world.deps.suppliers = {
      getCard: (id) => world.repo.getCard(id),
      searchCards: (query) => world.repo.searchCards(query),
      saveCard: () => Promise.reject(new Error('база недоступна')),
    };
    const report = await writeListFillToCards(
      world.deps,
      employee(),
      [entryOf('f')],
      fillOf(['f', [found('phone', '+7 843 555-01-02', 'https://fail.test/')]]),
    );
    expect(report.suppliers[0]?.skipped).toEqual([{ field: 'phone', reason: 'failed' }]);
    expect(world.logged).toContain('supplier_card_fill_write_failed');
    expect(writeSummaryText(report)).toContain('Не записано у 1');
  });
});

describe('patch-172: сайт и срок с пометкой', () => {
  const SITES = [
    { id: 'pen', site: 'ruchki-opt.test', category: 'Канцелярия', lead: 'Изготовление 7 дней' },
    { id: 'box', site: 'korobka-pak.test', category: 'Упаковка', lead: 'Отгрузка за 3 дня' },
  ] as const;
  for (const kind of SITES) {
    test(`${kind.category}: сайт по ИНН, затем телефон и срок с его домена`, async () => {
      const world = await worldWith([
        cardOf(kind.id, {
          inn: INN_A,
          supplies: { categories: [kind.category], brands: [], regions: [] },
        }),
      ]);
      const site = `https://${kind.site}`;
      const page = `${site}/contacts`;
      const report = await writeListFillToCards(
        world.deps,
        employee(),
        [entryOf(kind.id)],
        fillOf([
          kind.id,
          [
            found('site', site, `${site}/about`, INN_A),
            found('phone', '+7 (843) 555-01-07', page),
            found('leadTime', kind.lead, page),
            found('description', 'Артикул 1: металл', page),
          ],
        ]),
      );
      expect(report.suppliers[0]?.written).toEqual(['website', 'phone', 'leadTime']);
      expect(report.suppliers[0]?.skipped).toEqual([
        { field: 'description', reason: 'not_card_field' },
      ]);
      const saved = await card(world, kind.id);
      expect(saved.website).toBe(site);
      expect(saved.terms.leadTime).toBe(kind.lead);
      expect(saved.webMarks?.map((mark) => [mark.field, mark.url])).toEqual([
        ['website', `${site}/about`],
        ['leadTime', page],
      ]);
      // Человек поправил сайт - пометка снимается, откат сайт не трогает.
      await world.repo.saveCard({ ...saved, website: `https://www.${kind.site}/ru` });
      const edited = await card(world, kind.id);
      expect(edited.webMarks?.map((mark) => mark.field)).toEqual(['leadTime']);
      const done = await rollbackCardFills(world.deps, { supplierId: kind.id }, {
        apply: true,
        actor: 'system:test',
      });
      const outcomes = Object.fromEntries(done.map((item) => [item.record.field, item.outcome]));
      expect(outcomes).toEqual({ website: 'changed', phone: 'removed', leadTime: 'removed' });
      const after = await card(world, kind.id);
      expect(after.website).toBe(`https://www.${kind.site}/ru`);
      expect(after.terms.leadTime).toBeUndefined();
      expect(after.webMarks).toBeUndefined();
    });
  }

  test('п.4: на сайте нет ИНН карточки, чужой ИНН, ИНН у двух карточек - не пишем', async () => {
    const world = await worldWith([
      cardOf('noinn', { inn: INN_A }),
      cardOf('other', { inn: INN_B }),
      cardOf('twinA', { inn: '7701000033' }),
      cardOf('twinB', { inn: '7701000033' }),
    ]);
    const site = 'https://sosed.test';
    const report = await writeListFillToCards(
      world.deps,
      employee(),
      ['noinn', 'other', 'twinA'].map(entryOf),
      fillOf(
        ['noinn', [found('site', site, site), found('phone', '+7 843 555-01-08', site)]],
        ['other', [found('site', site, site, INN_A)]],
        ['twinA', [found('site', site, site, '7701000033')]],
      ),
    );
    expect(report.suppliers.map((item) => item.skipped)).toEqual([
      [
        { field: 'site', reason: 'no_inn' },
        { field: 'phone', reason: 'no_card_site' },
      ],
      [{ field: 'site', reason: 'no_inn' }],
      [{ field: 'site', reason: 'ambiguous' }],
    ]);
    for (const id of ['noinn', 'other', 'twinA']) {
      expect((await card(world, id)).website).toBeUndefined();
    }
  });

  test('п.4: найденный сайт - площадка или уже у другой карточки - не пишем', async () => {
    const MARKET = 'https://www.ozon.ru/seller/mp';
    const world = await worldWith([
      cardOf('mp', { inn: INN_A }),
      cardOf('hold', { inn: INN_B }),
      cardOf('sister', { website: 'https://holding-x.test' }),
    ]);
    const report = await writeListFillToCards(
      world.deps,
      employee(),
      ['mp', 'hold'].map(entryOf),
      fillOf(
        ['mp', [found('site', MARKET, MARKET, INN_A)]],
        [
          'hold',
          [
            found('site', 'https://holding-x.test', 'https://holding-x.test', INN_B),
            found('phone', '+7 843 555-01-09', 'https://holding-x.test/contacts'),
          ],
        ],
      ),
    );
    expect(report.suppliers.map((item) => item.skipped)).toEqual([
      [{ field: 'site', reason: 'platform_site' }],
      [
        { field: 'site', reason: 'ambiguous' },
        { field: 'phone', reason: 'no_card_site' },
      ],
    ]);
  });

  test('п.1: заполненные сайт и срок не перезаписываются', async () => {
    const world = await worldWith([
      cardOf('full', { inn: INN_A, website: 'https://svoi.test', terms: { leadTime: '10 дней' } }),
    ]);
    const report = await writeListFillToCards(
      world.deps,
      employee(),
      [entryOf('full')],
      fillOf([
        'full',
        [
          found('site', 'https://drugoi.test', 'https://drugoi.test', INN_A),
          found('leadTime', '2 дня', 'https://svoi.test/dostavka'),
        ],
      ]),
    );
    expect(report.suppliers[0]?.skipped).toEqual([
      { field: 'site', reason: 'filled' },
      { field: 'leadTime', reason: 'filled' },
    ]);
    const saved = await card(world, 'full');
    expect([saved.website, saved.terms.leadTime, saved.webMarks]).toEqual([
      'https://svoi.test',
      '10 дней',
      undefined,
    ]);
  });
});

describe('patch-171: откат', () => {
  async function written(): Promise<World> {
    const world = await worldWith([cardOf('r', { website: 'https://rollback.test' })]);
    const page = 'https://rollback.test/contacts';
    await writeListFillToCards(
      world.deps,
      employee('op-r'),
      [entryOf('r')],
      fillOf([
        'r',
        [found('phone', '+7 843 555-01-02', page), found('email', 'opt@rollback.test', page)],
      ]),
    );
    return world;
  }

  test('пробный проход ничего не меняет, --apply убирает контакт целиком', async () => {
    const world = await written();
    const dry = await rollbackCardFills(world.deps, { operationId: 'op-r' }, {
      apply: false,
      actor: 'system:test',
    });
    expect(dry.map((item) => item.outcome)).toEqual(['removed', 'removed']);
    expect((await card(world, 'r')).contacts).toHaveLength(1);
    const done = await rollbackCardFills(world.deps, { operationId: 'op-r' }, {
      apply: true,
      actor: 'system:test',
    });
    expect(done.map((item) => item.outcome)).toEqual(['removed', 'removed']);
    expect((await card(world, 'r')).contacts).toEqual([]);
    const rolled = world.audit.filter((entry) => entry.action === 'suppliers.web_fill_rollback');
    expect(rolled).toHaveLength(2);
    const again = await rollbackCardFills(world.deps, { supplierId: 'r' }, {
      apply: true,
      actor: 'system:test',
    });
    expect(again.map((item) => item.outcome)).toEqual(['done_before', 'done_before']);
  });

  test('поле, изменённое человеком после записи, откат не трогает', async () => {
    const world = await written();
    const current = await card(world, 'r');
    await world.repo.saveCard({
      ...current,
      contacts: current.contacts.map((contact) => ({ ...contact, phone: '+74950000009' })),
    });
    const done = await rollbackCardFills(world.deps, { supplierId: 'r' }, {
      apply: true,
      actor: 'system:test',
    });
    expect(done.map((item) => [item.record.field, item.outcome])).toEqual([
      ['email', 'removed'],
      ['phone', 'changed'],
    ]);
    const after = await card(world, 'r');
    expect(after.contacts.map((contact) => contact.phone)).toEqual(['+74950000009']);
    expect(after.contacts[0]?.email).toBeUndefined();
  });

  test('подтверждённый сотрудником контакт (другой source) не трогается', async () => {
    const world = await written();
    const current = await card(world, 'r');
    await world.repo.saveCard({
      ...current,
      contacts: current.contacts.map((contact) => ({ ...contact, source: 'проверено звонком' })),
    });
    const done = await rollbackCardFills(world.deps, { supplierId: 'r' }, {
      apply: true,
      actor: 'system:test',
    });
    expect(done.map((item) => item.outcome)).toEqual(['changed', 'changed']);
    expect((await card(world, 'r')).contacts).toHaveLength(1);
    // Подтверждённый - уже адрес отправки.
    expect(supplierFromCard(await card(world, 'r')).email).toBe('opt@rollback.test');
  });

  /** Две карточки разных категорий с записями; сбой сохранения - у первой. */
  async function twoWritten(): Promise<World> {
    const world = await worldWith([
      cardOf('bad', { website: 'https://rollback.test' }),
      cardOf('good', { website: 'https://drugoy.test' }),
    ]);
    await writeListFillToCards(
      world.deps,
      employee('op-two'),
      ['bad', 'good'].map(entryOf),
      fillOf(
        ['bad', [found('phone', '+7 843 555-01-02', 'https://rollback.test/c')]],
        ['good', [found('email', 'sales@drugoy.test', 'https://drugoy.test/c')]],
      ),
    );
    return world;
  }

  /** Репозиторий, у которого сохранение карточки `id` падает; текст ошибки несёт значение. */
  function brokenSave(world: World, id: string): CardFillWriteDeps {
    const suppliers = Object.create(world.repo) as MemorySupplierRepository;
    suppliers.saveCard = async (next, options) => {
      if (next.id === id) throw new TypeError('+7 843 555-01-02');
      return world.repo.saveCard(next, options);
    };
    return { ...world.deps, suppliers };
  }

  test('сбой на карточке не прерывает откат: перечень без значений, код 1, повтор', async () => {
    const world = await twoWritten();
    const options = { apply: true, actor: 'system:test' };
    const done = await rollbackCardFills(brokenSave(world, 'bad'), { operationId: 'op-two' },
      options);
    expect(done.map((item) => [item.record.supplierId, item.outcome])).toEqual([
      ['bad', 'failed'],
      ['good', 'removed'],
    ]);
    expect((await card(world, 'good')).contacts).toEqual([]);
    expect((await card(world, 'bad')).contacts).toHaveLength(1);
    const lines: string[] = [];
    expect(reportRollback(done, true, (line) => lines.push(line))).toBe(1);
    const report = lines.join('\n');
    expect(report).toContain('НЕ СНЯТО записей: 1');
    expect(lines.at(-1)).toContain(' bad ');
    expect(lines.at(-1)).toContain('(TypeError)');
    expect(report).not.toContain('555-01-02');
    const again = await rollbackCardFills(world.deps, { operationId: 'op-two' }, options);
    expect(again.map((item) => item.outcome)).toEqual(['removed', 'done_before']);
    expect((await card(world, 'bad')).contacts).toEqual([]);
    expect(reportRollback(again, true, () => {})).toBe(0);
  });

  test('отметка «снято» при неснятом значении: повтор всё равно снимает', async () => {
    const world = await twoWritten();
    // Сбой и сохранения карточки, и возврата журнала: отметка об откате остаётся.
    const state = Object.create(world.state) as MemoryWorkflowStateStore;
    let puts = 0;
    state.put = async (namespace, key, value) => {
      if (namespace === CARD_FILL_NAMESPACE && ++puts > 1) throw new Error('нет связи');
      return world.state.put(namespace, key, value);
    };
    const options = { apply: true, actor: 'system:test' };
    const done = await rollbackCardFills({ ...brokenSave(world, 'bad'), state },
      { supplierId: 'bad' }, options);
    expect(done.map((item) => item.outcome)).toEqual(['failed']);
    const [stuck] = await listCardFills(world.state, { supplierId: 'bad' });
    expect(stuck?.record.rolledBackAt).toBeDefined();
    const again = await rollbackCardFills(world.deps, { supplierId: 'bad' }, options);
    expect(again.map((item) => item.outcome)).toEqual(['removed']);
    expect((await card(world, 'bad')).contacts).toEqual([]);
  });

  test('сбой аудита: поле снято, строка об этом и код 1', async () => {
    const world = await twoWritten();
    const deps: CardFillWriteDeps = {
      ...world.deps,
      audit: {
        append: async () => {
          throw new Error('аудит недоступен');
        },
        list: async () => [],
      },
    };
    const done = await rollbackCardFills(deps, { operationId: 'op-two' }, {
      apply: true,
      actor: 'system:test',
    });
    expect(done.map((item) => item.outcome)).toEqual(['removed', 'removed']);
    const lines: string[] = [];
    expect(reportRollback(done, true, (line) => lines.push(line))).toBe(1);
    expect(lines.join('\n')).toContain('Снято без записи в аудит: 2');
  });

  test('записи журнала живут без done (ретенция их не удаляет)', async () => {
    const world = await written();
    const open = await world.state.list(CARD_FILL_NAMESPACE, null, 10, { openOnly: true });
    expect(open).toHaveLength(2);
  });

  test('CLI: откат без отбора не запускается, --since проверяется', () => {
    expect(parseCardFillCliArgs(['rollback'])).toHaveProperty('error');
    expect(parseCardFillCliArgs(['rollback', '--since', 'вчера'])).toHaveProperty('error');
    expect(parseCardFillCliArgs(['rollback', '--operation', 'op-r', '--apply'])).toEqual({
      command: 'rollback',
      filter: { operationId: 'op-r' },
      apply: true,
    });
    expect(parseCardFillCliArgs(['list'])).toEqual({ command: 'list', filter: {}, apply: false });
  });
});

describe('patch-172: сводка записи для чата', () => {
  test('у скольких что записано и у скольких нет', () => {
    const text = writeSummaryText({
      suppliers: [
        { supplierId: 'a', written: ['phone', 'website'], skipped: [] },
        { supplierId: 'b', written: ['phone'], skipped: [] },
        { supplierId: 'c', written: [], skipped: [{ field: 'email', reason: 'other_domain' }] },
      ],
    });
    expect(text).toBe(
      'Найденное в интернете записано в карточки у 2 из 3 поставщиков, ' +
        'с пометкой «из интернета, не проверено»:\n• телефон - 2\n• сайт - 1\n\n' +
        'Не записано у 1 - причины в файле карточек, «Дополнительные сведения».',
    );
    const none = writeSummaryText({
      suppliers: [{ supplierId: 'c', written: [], skipped: [{ field: 'site', reason: 'no_inn' }] }],
    });
    expect(none).toStartWith('Найденное в интернете в карточки не записано ни у одного из 1');
    expect(writeSummaryText({ suppliers: [] })).toBeUndefined();
  });
});
