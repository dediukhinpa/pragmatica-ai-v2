import { describe, expect, test } from 'bun:test';
import { DomainError, createToolContext } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import type { ContactAutosaveEvidence } from '../../src/agents/order-calc/deps';
import { candidateOfCard } from '../../src/agents/order-calc/search-sources';
import type { SupplierCardsDeps } from '../../src/agents/suppliers/deps';
import { findSupplierCard } from '../../src/agents/suppliers/supplier-tools';
import {
  AUTO_CONTACT_SOURCE_PREFIX,
  MAX_CONTACTS,
  type SupplierCard,
  type SupplierContact,
} from '../../src/kit/domain/supplier-card';
import { EGRUL_SOURCE_NAME, type EgrulLookup, type EgrulSource } from '../../src/egrul-client';
import { createContactAutosave } from '../../src/supplier-contact-autosave';
import {
  EMPLOYEE,
  INN_ALPHA,
  INN_BETA,
  buildDiscoveryWorld,
  employeeContext,
  schedulerContext,
  type DiscoveryWorld,
} from './supplier-discovery-support';

/**
 * Запись контактов без ответа сотрудника (доработки 01.12.2026, ответ 3): право, подтверждение
 * поставщика, только пустые поля. Данные синтетические.
 */

const SITE = 'https://elka-opt.test';
const REGISTRY = 'https://checko.ru/company/elka-1';
const DIRECTOR = 'Руководов Иван Петрович';
const OWNER = 'Владелина Анна Сергеевна';
const SITE_TEXT = 'Отдел продаж.\nТел. +7 843 555-01-02, почта sales@elka-opt.test';
const DATE = '2026-01-15';

interface PageOptions {
  inn?: string;
  site?: string;
  director?: string;
  owners?: readonly string[];
}

/** Страница реестра: юрлицо, ИНН, сайт, руководитель и учредители. */
function registryPage(options: PageOptions = {}): { url: string; html: string } {
  const owners = (options.owners ?? [OWNER]).map((name) => `<li>${name}</li><li>Доля 50%</li>`);
  const org = { '@type': 'Organization', name: 'ООО "Ёлка-Опт"', taxID: options.inn ?? INN_ALPHA };
  return {
    url: `${REGISTRY}?from=search`,
    html: `<script type="application/ld+json">${JSON.stringify(org)}</script>
<strong>Веб-сайт</strong> <a href="${options.site ?? SITE}/">сайт</a>
<div>Руководитель</div><div>Генеральный директор</div><div>${options.director ?? DIRECTOR}</div>
<div>Учредители (1)</div><ul>${owners.join('')}</ul><div>Финансы</div>`,
  };
}

const evidenceOf = (patch: Partial<ContactAutosaveEvidence> = {}): ContactAutosaveEvidence => ({
  supplierId: 'elka',
  registryPages: [registryPage()],
  sitePages: [{ url: `${SITE}/contacts?utm=1`, text: SITE_TEXT }],
  ...patch,
});

interface Autosave extends DiscoveryWorld {
  cards: SupplierCardsDeps;
  logged: Array<{ event: string; fields: unknown }>;
}

/** Мир с одной карточкой: по умолчанию ИНН есть, сайта и контактов нет. */
async function worldWith(
  card: { inn?: string | undefined; website?: string; contacts?: SupplierContact[] } = {
    inn: INN_ALPHA,
  },
): Promise<Autosave> {
  const world = await buildDiscoveryWorld({ hitsBySearch: [] });
  const logged: Autosave['logged'] = [];
  const cards = world.deps.supplierCards;
  if (cards === undefined) throw new Error('нет карточек');
  cards.log = (event, fields) => logged.push({ event, fields });
  await world.deps.suppliers.saveCard({
    id: 'elka',
    name: 'ООО «Ёлка-Опт»',
    status: 'new',
    contacts: card.contacts ?? [],
    ...(card.inn === undefined ? {} : { inn: card.inn }),
    ...(card.website === undefined ? {} : { website: card.website }),
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
  });
  return { ...world, cards, logged };
}

async function cardOf(world: Autosave): Promise<SupplierCard> {
  const card = await world.deps.suppliers.getCard('elka');
  if (card === null) throw new Error('нет карточки');
  return card;
}

/** Выполнить запись и вернуть контакты карточки. */
async function run(
  world: Autosave,
  evidence = evidenceOf(),
  context: ToolContext = employeeContext(),
): Promise<SupplierContact[]> {
  const session = await createContactAutosave(world.cards).start(context);
  await session?.save(evidence);
  return (await cardOf(world)).contacts;
}

const namesOf = (contacts: readonly SupplierContact[]) =>
  contacts.flatMap((item) => (item.fullName === undefined ? [] : [item.fullName]));
const rolesOf = (contacts: readonly SupplierContact[]) =>
  contacts.map((item) => [item.fullName, item.roles ?? []]);

describe('запись контактов', () => {
  test('пустая карточка: рабочие контакты, директор и владелец с источником и датой', async () => {
    const world = await worldWith();
    const date = world.deps.clock.now().toISOString().slice(0, DATE.length);
    const registry = `${AUTO_CONTACT_SOURCE_PREFIX}${REGISTRY}, ${date}`;
    expect(await run(world)).toEqual([
      {
        phone: '+78435550102',
        email: 'sales@elka-opt.test',
        // Метки из адреса страницы в источник не попадают.
        source: `${AUTO_CONTACT_SOURCE_PREFIX}${SITE}/contacts, ${date}`,
        isPrimary: true,
      },
      { fullName: DIRECTOR, roles: ['director'], source: registry, isPrimary: false },
      { fullName: OWNER, roles: ['owner'], source: registry, isPrimary: false },
    ]);
    expect((await cardOf(world)).updatedBy).toBe(EMPLOYEE);
  });

  test('в журнале и аудите только id карточки и числа', async () => {
    const world = await worldWith();
    await run(world);
    const audit = (await world.cards.audit.list()).filter(
      (entry) => entry.action === 'suppliers.contact_autosave',
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toBe(
      'supplier=elka phones=1 emails=1 directors=1 owners=1 rolesOfKnown=0',
    );
    const text = JSON.stringify([audit, world.logged]);
    for (const secret of ['Руководов', 'Владелина', '555', 'sales@', 'checko', 'elka-opt']) {
      expect(text).not.toContain(secret);
    }
  });

  test('повтор ничего не добавляет', async () => {
    const world = await worldWith();
    const first = await run(world);
    expect(await run(world)).toEqual(first);
    expect(world.logged.filter((item) => item.event === 'contact_autosave')).toHaveLength(1);
  });
});

describe('право на запись', () => {
  const agentCall = (): ToolContext => ({ ...employeeContext(), mode: 'call' });
  const childTurn = (): ToolContext => ({ ...employeeContext(), depth: 1 });
  const unknown = (): ToolContext =>
    createToolContext({ threadId: 't', agentId: 'order-calc', operationId: 'op' });

  test('плановый ход, вызов агентом, дочерний и неизвестный ход не пишут', async () => {
    for (const context of [schedulerContext(), agentCall(), childTurn(), unknown()]) {
      const world = await worldWith();
      expect(await run(world, evidenceOf(), context)).toEqual([]);
    }
  });

  test('нет права или нет политики - не пишет', async () => {
    const denied = await worldWith();
    denied.deps.access.mode = 'deny';
    expect(await run(denied)).toEqual([]);
    const noPolicy = await worldWith();
    delete noPolicy.cards.access;
    expect(await run(noPolicy)).toEqual([]);
  });

  test('сбой каталога прав - не пишет, в журнале код', async () => {
    const world = await worldWith();
    world.deps.access.mode = 'down';
    expect(await run(world)).toEqual([]);
    expect(world.logged).toEqual([
      { event: 'contact_autosave_failed', fields: { code: 'rights_unavailable' } },
    ]);
  });
});

describe('подтверждение поставщика', () => {
  const noInn = { website: SITE };

  test('другой ИНН на странице реестра - ни людей, ни контактов с его сайта', async () => {
    const world = await worldWith();
    const evidence = evidenceOf({ registryPages: [registryPage({ inn: INN_BETA })] });
    expect(await run(world, evidence)).toEqual([]);
  });

  test('ИНН в карточке нет: одного названия мало, нужен тот же сайт', async () => {
    expect(await run(await worldWith({}))).toEqual([]);
    expect(namesOf(await run(await worldWith(noInn)))).toEqual([DIRECTOR, OWNER]);
    // Сайта нет ни в карточке, ни в реестре: два пустых значения - не совпадение.
    const noSite = registryPage({ site: 'https://vk.com' });
    const noSites = evidenceOf({ registryPages: [noSite], sitePages: [] });
    expect(await run(await worldWith({}), noSites)).toEqual([]);
    const other = evidenceOf({ registryPages: [registryPage({ site: 'https://other.test' })] });
    const contacts = await run(await worldWith(noInn), other);
    // Реестр не подтверждён, а сайт карточки - да: только общие контакты.
    expect(namesOf(contacts)).toEqual([]);
    expect(contacts.map((item) => item.phone)).toEqual(['+78435550102']);
  });

  test('контакты с чужого сайта, поддомена и портала не берутся', async () => {
    const urls = ['https://other.test/', 'https://shop.elka-opt.test/', 'https://vk.com/elka'];
    for (const url of urls) {
      const world = await worldWith({ website: url === urls[2] ? url : SITE });
      const evidence = evidenceOf({ registryPages: [], sitePages: [{ url, text: SITE_TEXT }] });
      expect(await run(world, evidence)).toEqual([]);
    }
  });

  test('страница, открывшаяся не в реестре, и предприниматель не используются', async () => {
    const moved = { ...registryPage(), url: 'https://other.test/company/elka-1' };
    const evidence = evidenceOf({ registryPages: [moved], sitePages: [] });
    expect(await run(await worldWith(), evidence)).toEqual([]);
    // ИНН из 12 цифр - физлицо. Сайт и название совпали, но люди со страницы не берутся.
    const page = registryPage({ inn: '123456789012' });
    const trader = evidenceOf({ registryPages: [page], sitePages: [] });
    expect(await run(await worldWith(noInn), trader)).toEqual([]);
  });

  test('сайт карточки сменили, пока читались страницы: подтверждения больше нет', async () => {
    const world = await worldWith(noInn);
    const session = await createContactAutosave(world.cards).start(employeeContext());
    const card = await cardOf(world);
    await world.deps.suppliers.saveCard({ ...card, website: 'https://new-site.test' });
    await session?.save(evidenceOf());
    expect((await cardOf(world)).contacts).toEqual([]);
  });
});

describe('роли на страницах реестра: читать ли следующую (перепроверка 02.12)', () => {
  test('только роли, без имён; по тем же проверкам, что у записи', async () => {
    const world = await worldWith();
    const card = await cardOf(world);
    const session = await createContactAutosave(world.cards).start(employeeContext());
    const roles = (pages: Array<{ url: string; html: string }>) =>
      session?.registryRoles?.(card, pages);
    expect(roles([registryPage()])).toEqual(['director', 'owner']);
    expect(roles([registryPage({ owners: [] })])).toEqual(['director']);
    // Другое юрлицо (чужой ИНН) ролей не даёт.
    expect(roles([registryPage({ inn: INN_BETA })])).toEqual([]);
    // Разные директора на страницах: запись не возьмёт ни одного, значит, директор не найден.
    const second = registryPage({ director: 'Другов Олег Олегович', owners: [] });
    expect(roles([registryPage(), second])).toEqual(['owner']);
    // Карточку не меняет и в журнал ничего не пишет.
    expect((await cardOf(world)).contacts).toEqual([]);
    expect(world.logged).toEqual([]);
  });
});

describe('только пустое', () => {
  const person = (fullName: string, patch: Partial<SupplierContact> = {}): SupplierContact => ({
    fullName,
    isPrimary: true,
    ...patch,
  });

  test('телефон и почта, которые уже есть у любого контакта, не добавляются', async () => {
    const own = person('Менеджеров Пётр', { phone: '+78435550909', email: 'own@elka-opt.test' });
    const contacts = await run(await worldWith({ inn: INN_ALPHA, contacts: [own] }));
    expect(contacts[0]).toEqual(own);
    expect(contacts.slice(1).some((item) => item.phone !== undefined)).toBe(false);
    expect(contacts.slice(1).some((item) => item.email !== undefined)).toBe(false);
  });

  test('есть только телефон: добавляется одна почта', async () => {
    const own = person('Менеджеров Пётр', { phone: '+78435550909' });
    const contacts = await run(await worldWith({ inn: INN_ALPHA, contacts: [own] }));
    expect(contacts[1]).toMatchObject({ email: 'sales@elka-opt.test' });
    expect(contacts[1]?.phone).toBeUndefined();
  });

  test('занятая роль не меняется: ни отмеченная, ни понятная по должности', async () => {
    const taken = [
      person('Первых Олег', { roles: ['director', 'owner'] }),
      person('Вторых Олег', { position: 'Директор, учредитель' }),
    ];
    expect(namesOf(await run(await worldWith({ inn: INN_ALPHA, contacts: taken.slice(0, 1) }))))
      .toEqual(['Первых Олег']);
    const byPosition = [person('Вторых Олег', { position: 'Генеральный директор' })];
    const contacts = await run(await worldWith({ inn: INN_ALPHA, contacts: byPosition }));
    expect(namesOf(contacts)).toEqual(['Вторых Олег', OWNER]);
  });

  test('известному человеку добавляется роль, остальное и прежний источник на месте', async () => {
    const own = person('руководов  иван петрович', {
      phone: '+78435550909',
      roles: ['pragmatika_manager'],
      source: 'визитка',
    });
    const world = await worldWith({ inn: INN_ALPHA, contacts: [own] });
    const [saved, ...rest] = await run(world);
    expect(saved).toMatchObject({
      fullName: own.fullName,
      phone: own.phone,
      roles: ['director', 'pragmatika_manager'],
      isPrimary: true,
    });
    expect(saved?.source).toMatch(/^визитка; роль «генеральный директор» из реестра: https:/u);
    expect(namesOf(rest)).toEqual([OWNER]);
  });

  test('директор и владелец - один человек: один контакт с двумя ролями', async () => {
    const evidence = evidenceOf({ registryPages: [registryPage({ owners: [DIRECTOR, OWNER] })] });
    const contacts = await run(await worldWith(), evidence);
    expect(rolesOf(contacts.slice(1))).toEqual([
      [DIRECTOR, ['director', 'owner']],
      [OWNER, ['owner']],
    ]);
    // Источник один и тот же: он не повторяется.
    expect(contacts[1]?.source).not.toContain('роль');
  });

  test('неполное имя с той же фамилией: человек не дублируется и роль не получает', async () => {
    for (const name of ['Руководов И.П.', 'Руководов Иван', 'Иван Руководов']) {
      const world = await worldWith({ inn: INN_ALPHA, contacts: [person(name)] });
      expect(rolesOf(await run(world))[0]).toEqual([name, []]);
      expect(namesOf((await cardOf(world)).contacts)).toEqual([name, OWNER]);
    }
  });

  test('та же фамилия без совпадающих имени или инициалов - другой человек (.84 Q4e)', async () => {
    const cases: Array<[string, string]> = [
      ['Руководов', DIRECTOR],
      ['Руководов А.Б.', DIRECTOR],
      ['Руководов Алексей', DIRECTOR],
      ['Менеджеров', 'Менеджеров Пётр Сергеевич'],
      ['Менеджеров С.П.', 'Менеджеров Пётр Сергеевич'],
    ];
    for (const [known, director] of cases) {
      const world = await worldWith({ inn: INN_ALPHA, contacts: [person(known)] });
      const evidence = evidenceOf({ registryPages: [registryPage({ director })] });
      const names = namesOf(await run(world, evidence));
      expect(names).toContain(director);
      expect(names).toContain(known);
    }
  });

  test('ответственный за Прагматику автоматически не назначается', async () => {
    const roles = (await run(await worldWith())).flatMap((item) => item.roles ?? []);
    expect(roles).not.toContain('pragmatika_manager');
  });

  test('разные директора на страницах: не пишется ни один', async () => {
    const second = registryPage({ director: 'Другов Олег Олегович' });
    const evidence = evidenceOf({ registryPages: [registryPage(), second] });
    expect(namesOf(await run(await worldWith(), evidence))).toEqual([OWNER]);
  });

  test('предел контактов соблюдается, прежние контакты целы', async () => {
    const contacts = Array.from({ length: MAX_CONTACTS }, (_, index) => ({
      fullName: `Контакт ${index}`,
      isPrimary: index === 0,
    }));
    const world = await worldWith({ inn: INN_ALPHA, contacts });
    expect(await run(world)).toEqual(contacts);
    // Место одно: записывается первый человек, а не отбрасывается вся запись.
    const oneLeft = await worldWith({ inn: INN_ALPHA, contacts: contacts.slice(1) });
    const saved = await run(oneLeft, evidenceOf({ sitePages: [] }));
    expect(saved).toHaveLength(MAX_CONTACTS);
    expect(saved.at(-1)?.fullName).toBe(DIRECTOR);
  });
});

describe('личные и чужие контакты', () => {
  const contactsFrom = async (text: string): Promise<SupplierContact[]> => {
    const evidence = evidenceOf({ registryPages: [], sitePages: [{ url: `${SITE}/`, text }] });
    return run(await worldWith({ website: SITE }), evidence);
  };

  test('мобильный, личная почта и почта чужого домена не берутся', async () => {
    const lines = [
      'Тел. +7 900 000-00-02',
      'Почта: ivanov@elka-opt.test',
      'Почта: info@studio.test',
    ];
    for (const line of lines) expect(await contactsFrom(line)).toEqual([]);
  });

  test('номер рядом с именем или должностью и контакты студии сайта не берутся', async () => {
    const texts = [
      `${DIRECTOR}\nТел. +7 843 555-01-02`,
      'Тел. +7 843 555-01-02\nМенеджер по продажам',
      'Разработка сайта: студия, тел. +7 843 555-01-02',
    ];
    for (const text of texts) expect(await contactsFrom(text)).toEqual([]);
    expect(await contactsFrom('Тел. +7 843 555-01-02')).toHaveLength(1);
  });
});

describe('одновременная правка и сбои', () => {
  /** Подменить `saveCard`: первые `conflicts` вызовов отвечают конфликтом версии. */
  function failSaves(world: Autosave, conflicts: number, before?: () => Promise<void>) {
    const { suppliers } = world.cards;
    const original = suppliers.saveCard.bind(suppliers);
    const calls: Array<string | undefined> = [];
    suppliers.saveCard = async (card, options) => {
      calls.push(options?.expectedUpdatedAt);
      if (calls.length <= conflicts) {
        suppliers.saveCard = original;
        await before?.();
        failNext();
        throw new DomainError('conflict', 'правка');
      }
      return original(card, options);
    };
    const wrapped = suppliers.saveCard;
    function failNext(): void {
      suppliers.saveCard = wrapped;
    }
    return calls;
  }

  test('конфликт: запись повторяется от свежей карточки и чужую правку не затирает', async () => {
    const world = await worldWith();
    const own = { fullName: 'Первых Олег', phone: '+78435550909', roles: ['director' as const] };
    const calls = failSaves(world, 1, async () => {
      const card = await cardOf(world);
      await world.deps.suppliers.saveCard({ ...card, contacts: [{ ...own, isPrimary: true }] });
    });
    const contacts = await run(world);
    expect(calls).toHaveLength(2);
    expect(calls.every((version) => version !== undefined)).toBe(true);
    expect(contacts[0]).toEqual({ ...own, isPrimary: true });
    expect(namesOf(contacts)).toEqual(['Первых Олег', OWNER]);
    expect(contacts.filter((item) => item.phone !== undefined)).toHaveLength(1);
  });

  test('второй конфликт подряд - ошибка, карточка не тронута', async () => {
    const world = await worldWith();
    failSaves(world, 2);
    await expect(run(world)).rejects.toThrow('правка');
    expect((await cardOf(world)).contacts).toEqual([]);
  });

  test('отменённый ход не пишет, сбой аудита запись не отменяет', async () => {
    const world = await worldWith();
    const cancelled = { ...employeeContext(), signal: AbortSignal.abort() };
    await expect(run(world, evidenceOf(), cancelled)).rejects.toThrow();
    expect((await cardOf(world)).contacts).toEqual([]);
    world.cards.audit.append = async () => {
      throw new Error('audit');
    };
    expect((await run(world)).length).toBeGreaterThan(0);
    expect(world.logged.map((item) => item.event)).toContain('contact_autosave_audit_failed');
  });
});

describe('что видит модель', () => {
  test('ФИО, записанное без сотрудника, модели и шорт-листу не отдаётся, роль видна', async () => {
    const world = await worldWith();
    await run(world, evidenceOf({ sitePages: [] }));
    const card = await cardOf(world);
    expect(card.contacts[0]?.fullName).toBe(DIRECTOR);
    const input = { id: 'elka' };
    const out = await findSupplierCard.execute(input, world.deps, employeeContext());
    expect(out.cards[0]?.contacts.map((item) => item.roles)).toEqual([
      ['генеральный директор'],
      ['владелец'],
    ]);
    const now = world.deps.clock.now();
    const rating = { value: 1, source: 'rule' as const };
    const candidate = candidateOfCard(card, 1, rating, [], undefined, now);
    for (const secret of ['Руководов', 'Владелина']) {
      expect(JSON.stringify([out, candidate])).not.toContain(secret);
    }
  });

  test('имя, которое внёс сотрудник, видно как раньше, даже с ролью из реестра', async () => {
    const own = { fullName: DIRECTOR, isPrimary: true };
    const world = await worldWith({ inn: INN_ALPHA, contacts: [own] });
    await run(world);
    const out = await findSupplierCard.execute({ id: 'elka' }, world.deps, employeeContext());
    expect(out.cards[0]?.contacts[0]?.fullName).toBe(DIRECTOR);
    expect(JSON.stringify(out)).not.toContain('Владелина');
  });
});

describe('директор из ЕГРЮЛ первым (patch-143, Z2)', () => {
  const EGRUL_HEAD = 'Главов Пётр Ильич';

  /** ЕГРЮЛ на вымышленных ответах: записывает ИНН запросов. */
  function fakeEgrul(result: EgrulLookup): EgrulSource & { inns: string[] } {
    const inns: string[] = [];
    return {
      inns,
      async lookup(inn) {
        inns.push(inn);
        return result;
      },
    };
  }

  async function runWith(
    world: Autosave,
    egrul: EgrulSource,
    evidence = evidenceOf(),
  ): Promise<SupplierContact[]> {
    const session = await createContactAutosave(world.cards, { egrul }).start(employeeContext());
    await session?.save(evidence);
    return (await cardOf(world)).contacts;
  }

  test('директор из ЕГРЮЛ важнее страницы, источник - реестр; владелец - со страницы', async () => {
    const world = await worldWith();
    const egrul = fakeEgrul({ status: 'found', directors: [EGRUL_HEAD] });
    const contacts = await runWith(world, egrul);
    const date = world.deps.clock.now().toISOString().slice(0, DATE.length);
    expect(egrul.inns).toEqual([INN_ALPHA]);
    expect(rolesOf(contacts.filter((item) => item.fullName !== undefined))).toEqual([
      [EGRUL_HEAD, ['director']],
      [OWNER, ['owner']],
    ]);
    const head = contacts.find((item) => item.fullName === EGRUL_HEAD);
    expect(head?.source).toBe(`${AUTO_CONTACT_SOURCE_PREFIX}${EGRUL_SOURCE_NAME}, ${date}`);
    expect(JSON.stringify(world.logged)).not.toContain(EGRUL_HEAD);
  });

  test('без страниц реестров директор всё равно берётся из ЕГРЮЛ', async () => {
    const world = await worldWith();
    const egrul = fakeEgrul({ status: 'found', directors: [EGRUL_HEAD] });
    const contacts = await runWith(world, egrul, evidenceOf({ registryPages: [], sitePages: [] }));
    expect(rolesOf(contacts)).toEqual([[EGRUL_HEAD, ['director']]]);
  });

  test('ЕГРЮЛ на паузе, отказал или без руководителя - директор со страницы', async () => {
    const results: EgrulLookup[] = [
      { status: 'paused' },
      { status: 'blocked' },
      { status: 'error' },
      { status: 'found', directors: [], reject: 'not_director' },
    ];
    for (const result of results) {
      const world = await worldWith();
      const contacts = await runWith(world, fakeEgrul(result));
      expect(namesOf(contacts)).toEqual([DIRECTOR, OWNER]);
    }
  });

  test('директор уже есть или ИНН нет / предпринимателя - ЕГРЮЛ не спрашивается', async () => {
    const known: SupplierContact = {
      fullName: 'Иной Иван Иванович',
      roles: ['director'],
      isPrimary: true,
    };
    for (const card of [
      { inn: INN_ALPHA, contacts: [known] },
      { inn: undefined },
      { inn: '770000000156' },
    ]) {
      const world = await worldWith(card);
      const egrul = fakeEgrul({ status: 'found', directors: [EGRUL_HEAD] });
      await runWith(world, egrul, evidenceOf({ registryPages: [] }));
      expect(egrul.inns).toEqual([]);
    }
  });

  test('ход не сотрудника - ни ЕГРЮЛ, ни записи', async () => {
    const world = await worldWith();
    const egrul = fakeEgrul({ status: 'found', directors: [EGRUL_HEAD] });
    const session = await createContactAutosave(world.cards, { egrul }).start(schedulerContext());
    expect(session).toBeNull();
    expect(egrul.inns).toEqual([]);
  });

  test('занятую роль директора ЕГРЮЛ не меняет', async () => {
    const world = await worldWith({
      inn: INN_ALPHA,
      contacts: [{ fullName: DIRECTOR, roles: ['director'], source: 'визитка', isPrimary: true }],
    });
    const egrul = fakeEgrul({ status: 'found', directors: [EGRUL_HEAD] });
    const contacts = await runWith(world, egrul);
    expect(namesOf(contacts)).not.toContain(EGRUL_HEAD);
  });
});
