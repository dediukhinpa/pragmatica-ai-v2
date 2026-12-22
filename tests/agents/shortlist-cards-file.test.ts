import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryAuditRepository, MemoryPairNoteStore } from '@business-ai/adapters';
import {
  DomainError,
  createToolContext,
  isDomainError,
  joinKey,
  recordWorkOwner,
  writeState,
  type ToolContext,
} from '@business-ai/core';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  SHORTLIST_CARDS_AUDIT_ACTION,
  SHORTLIST_CARDS_NAMESPACE,
  SHORTLIST_CARDS_TTL_MS,
  SHORTLIST_CARD_FIELDS,
  buildShortlistCardsSheet,
  buildShortlistCardsSheets,
  buildShortlistContactsSheet,
  buildShortlistFileSheets,
  FILE_EXTRA_COLUMN,
  FILE_SOURCE_COLUMN,
  grantShortlistCards,
  sendShortlistCards,
} from '../../src/agents/order-calc/shortlist-cards-file';
import { loadProposal, saveProposal } from '../../src/agents/order-calc/state';
import { workSubject } from '../../src/agents/shared/work-owner.owned';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { ShortlistProposal } from '../../src/kit/domain/shortlist';
import { SHORTLIST_ARTICLES_IN_CHAT } from '../../src/kit/domain/shortlist-articles';
import { MANAGER_THREAD } from './support';
import { SwitchableAccess } from './suppliers-support';
import { MAIL_OWNER, REQUEST_ID, buildOrderDeps, type OrderTestDeps } from './order-support';

/**
 * Файл карточек шорт-листа (решение владельца 01.12.2026, ответ 2): белый список полей и право
 * только на свой показанный список.
 */

const FILE_START = 'Карточки_';
const open = (key: string): string => `ОТКРЫТО-${key}`;
const secret = (key: string): string => `СЕКРЕТ-${key}`;

/** Карточка, в которой заполнено всё; `futureScore` - поле, которого в модели ещё нет. */
const FULL_CARD = {
  id: secret('id'),
  name: open('name'),
  inn: open('inn'),
  kpp: open('kpp'),
  ogrn: open('ogrn'),
  legalAddress: open('legalAddress'),
  bankName: secret('bankName'),
  bik: secret('bik'),
  settlementAccount: secret('settlementAccount'),
  correspondentAccount: secret('correspondentAccount'),
  // В карточке есть контакт-директор: поле реквизитов в файл не идёт (контакт главнее).
  directorName: secret('directorName'),
  website: open('website'),
  status: 'active',
  statuses: ['active', 'inactive'],
  contacts: [
    {
      fullName: open('fullName'),
      position: open('position'),
      phone: open('phone'),
      email: open('email'),
      messenger: secret('messenger'),
      source: open('contactSource'),
      roles: ['director'],
      isPrimary: true,
    },
    {
      fullName: open('autoName'),
      phone: open('autoPhone'),
      source: `Найдено автоматически: ${open('autoSource')}`,
      roles: ['owner'],
      isPrimary: false,
    },
    { roles: ['pragmatika_manager'], email: open('managerEmail'), isPrimary: false },
  ],
  supplies: { categories: [open('cat')], brands: [secret('brand')], regions: [secret('region')] },
  terms: {
    payment: open('payment'),
    delivery: open('delivery'),
    minBatch: open('minBatch'),
    leadTime: open('leadTime'),
    discounts: open('discounts'),
  },
  notes: [{ text: secret('note'), authorId: secret('author'), createdAt: secret('noteAt') }],
  createdBy: secret('createdBy'),
  createdAt: secret('createdAt'),
  updatedBy: secret('updatedBy'),
  updatedAt: secret('updatedAt'),
  source: secret('source'),
  productionCity: secret('productionCity'),
  // Дубли «Адресов» с patch-148 в файл не идут: значения не должны появиться.
  address: secret('address'),
  // Оценка поставщика (раздел 9) с patch-145 в файле - отдельным блоком колонок.
  strengths: open('strengths'),
  weaknesses: open('weaknesses'),
  defectRatePercent: 77.7,
  logoRef: open('logoRef'),
  supplierKinds: ['branding'],
  analytics: secret('analytics'),
  foundedYear: 1977,
  agencyDiscountPercent: 12.5,
  pricingSystem: open('pricingSystem'),
  minOrderAmount: open('minOrderAmount'),
  samplesAvailable: true,
  samplesQuantity: 3,
  samplesTerms: open('samplesTerms'),
  paymentNotes: open('paymentNotes'),
  vatMode: 'with_vat',
  vatRatePercent: 20,
  freeDelivery: open('freeDelivery'),
  contractNotes: open('contractNotes'),
  legalEntities: [{ name: open('entity'), inn: open('entityInn') }],
  technologies: [open('technology')],
  personalizationTypes: [open('personalization')],
  materials: [
    { kind: 'portfolio', ref: open('portfolioRef'), title: secret('materialTitle') },
    { kind: 'presentation', ref: open('presentationRef') },
  ],
  technicalRequirements: open('technicalRequirements'),
  pragmatikaPortfolio: open('pragmatikaPortfolio'),
  transportInfo: secret('transportInfo'),
  locations: [
    {
      kind: 'warehouse',
      city: open('city'),
      address: open('placeAddress'),
      schedule: open('schedule'),
      contact: open('placeContact'),
      entry: open('entry'),
      loading: open('loading'),
      note: open('placeNote'),
    },
  ],
  offerings: [
    {
      kind: 'branding',
      name: open('offering'),
      description: open('description'),
      terms: open('offerTerms'),
      prices: open('prices'),
      date: open('date'),
      cases: secret('cases'),
      salesPoints: secret('salesPoints'),
      source: secret('offeringSource'),
    },
  ],
  marketingSupport: open('marketingSupport'),
  trainingFormats: ['online', 'offline'],
  exclusivity: secret('exclusivity'),
  hasOwnDesigners: true,
  designServices: open('designServices'),
  hasQualityControl: true,
  additionalServices: open('additionalServices'),
  claimsHandling: open('claimsHandling'),
  competitiveAdvantages: open('competitiveAdvantages'),
  customers: open('customers'),
  // Есть обороты по годам - прежняя сумма без года не выводится.
  turnoverRub: 777_000,
  turnoverByYear: [{ year: 2025, rub: 888_000 }],
  okved: open('okved'),
  employeeCount: 999_111,
  rating: secret('rating'),
  futureScore: secret('futureScore'),
} as const;

/** Все значения «ОТКРЫТО-…» карточки, в том числе вложенные. */
function openValues(value: unknown): string[] {
  if (typeof value === 'string') return value.startsWith('ОТКРЫТО-') ? [value] : [];
  return typeof value === 'object' && value !== null
    ? Object.values(value).flatMap(openValues)
    : [];
}

describe('белый список полей', () => {
  const sheet = buildShortlistCardsSheet([FULL_CARD as unknown as SupplierCard]);
  const contactsSheet = buildShortlistContactsSheet([FULL_CARD as unknown as SupplierCard]);
  const shown = JSON.stringify([sheet.rows, contactsSheet.rows]);

  test('банка, заметок, служебных и неизвестных полей нет', () => {
    expect(shown).not.toContain('СЕКРЕТ');
    // Оборот по годам есть - прежняя сумма без года в файл не идёт.
    expect(shown).not.toContain('777000');
    for (const number of ['77.7', '2025: 888000', '999111']) expect(shown).toContain(number);
  });

  test('контакты - отдельный лист по ролям ТЗ п.2, с источником, без мессенджера (patch-147)', () => {
    expect(contactsSheet.name).toBe('Контакты');
    // Мессенджера и «Основного контакта» нет: решение 7 patch-141 отменено владельцем 09.12.
    expect(contactsSheet.columns).toEqual([
      'Поставщик', 'Роль', 'ФИО', 'Должность', 'Телефон', 'Email', 'Источник контакта',
    ]);
    const name = open('name');
    expect(contactsSheet.rows).toEqual([
      [
        name, 'генеральный директор', open('fullName'), open('position'), open('phone'),
        open('email'), open('contactSource'),
      ],
      [
        name, 'владелец', open('autoName'), null, open('autoPhone'), null,
        `Найдено автоматически: ${open('autoSource')}`,
      ],
      [
        name, 'ответственный за работу с Прагматикой', null, null, null, open('managerEmail'),
        null,
      ],
    ]);
    // В листе карточек контактов нет: один факт - одно место.
    expect(sheet.columns).not.toContain('Контакты');
  });

  test('порядок по ролям, контакт без роли - в конце, нет роли - «нет данных»', () => {
    const card = {
      ...FULL_CARD,
      directorName: undefined,
      contacts: [
        { fullName: open('plain'), phone: open('p1'), isPrimary: true },
        { fullName: open('manager'), roles: ['pragmatika_manager'], isPrimary: false },
        { fullName: '  ', roles: ['owner', 'director'], phone: open('p2'), isPrimary: false },
      ],
    } as unknown as SupplierCard;
    const rows = buildShortlistContactsSheet([card]).rows.map((row) => row.slice(1, 3));
    expect(rows).toEqual([
      ['генеральный директор, владелец', null],
      ['ответственный за работу с Прагматикой', open('manager')],
      ['другой контакт', open('plain')],
    ]);
    const bare = { ...card, contacts: [] } as unknown as SupplierCard;
    expect(buildShortlistContactsSheet([bare]).rows.map((row) => row.slice(1, 3))).toEqual([
      ['генеральный директор', 'нет данных'],
      ['владелец', 'нет данных'],
      ['ответственный за работу с Прагматикой', 'нет данных'],
    ]);
  });

  test('руководитель из реквизитов - контактом с ролью, без отдельной колонки (решение 17)', () => {
    const card = {
      ...FULL_CARD,
      directorName: open('director'),
      contacts: [{ fullName: open('manager'), roles: ['pragmatika_manager'], isPrimary: true }],
    } as unknown as SupplierCard;
    const [first] = buildShortlistContactsSheet([card]).rows;
    expect(first?.slice(1, 3)).toEqual(['генеральный директор', open('director')]);
    expect(first?.at(-1)).toBe('поле «Руководитель» карточки (реквизиты)');
    expect(buildShortlistCardsSheet([card]).columns).not.toContain('Руководитель');
    // Есть контакт-директор - поле реквизитов второй строкой не выводится.
    const both = { ...FULL_CARD, directorName: open('director') } as unknown as SupplierCard;
    expect(JSON.stringify(buildShortlistContactsSheet([both]).rows)).not.toContain(
      open('director'),
    );
  });

  test('файл - два листа: «Карточки» и «Контакты»', () => {
    const names = buildShortlistCardsSheets([FULL_CARD as unknown as SupplierCard]).map(
      (item) => item.name,
    );
    expect(names).toEqual(['Карточки', 'Контакты']);
  });

  test('разрешённые поля на месте', () => {
    for (const value of openValues(FULL_CARD)) expect(shown).toContain(value);
    // Скидки для агентства и вида поставщика в файле нет (patch-147: решение 7 отменено).
    expect(shown).not.toContain('12.5');
    expect(sheet.columns).not.toContain('Вид поставщика');
  });

  test('поля ТЗ из ответа 3б: тип, год, материалы по видам, обучение (ответ 02.12)', () => {
    const cell = (title: string): unknown =>
      sheet.rows[0]?.[SHORTLIST_CARD_FIELDS.findIndex((field) => field.title === title)];
    expect(cell('Тип')).toBe('действующий, не действующий');
    expect(cell('Год основания')).toBe(1977);
    expect(cell('Презентации')).toBe(open('presentationRef'));
    expect(cell('Портфолио')).toBe(open('portfolioRef'));
    expect(cell('Обучение менеджеров')).toBe('онлайн; офлайн');
    const bare = {
      ...FULL_CARD,
      statuses: undefined,
      foundedYear: undefined,
      materials: undefined,
      trainingFormats: undefined,
    } as unknown as SupplierCard;
    const [row] = buildShortlistCardsSheet([bare]).rows;
    const at = (title: string): unknown =>
      row?.[SHORTLIST_CARD_FIELDS.findIndex((field) => field.title === title)];
    // Без набора типов - единственный `status`; пустое - пустая ячейка, а не «0» или «;».
    expect(at('Тип')).toBe('действующий');
    for (const title of ['Год основания', 'Презентации', 'Портфолио', 'Обучение менеджеров']) {
      expect(at(title)).toBeNull();
    }
  });

  test('состав столбцов закреплён: новый столбец меняет этот тест', () => {
    expect(SHORTLIST_CARD_FIELDS.map((field) => field.title)).toEqual([
      'Поставщик', 'Тип', 'ИНН', 'КПП', 'ОГРН',
      'Юридический адрес', 'Год основания', 'Юридические лица', 'Сайт', 'Логотип',
      'Офисы, склады, производства', 'Виды товарных групп работы / производства',
      'Контрактная продукция и нанесение', 'Технологии', 'Виды персонализации',
      'Технические требования', 'Презентации', 'Портфолио', 'Портфолио заказов в Прагматике',
      'Система ценообразования', 'Срок', 'Оплата', 'Комментарии по оплате',
      'Минимальная партия', 'Минимальная сумма заказа', 'Скидки',
      'НДС', 'Образцы', 'Доставка', 'Бесплатная доставка',
      'Упаковка', 'Документооборот', 'Договор и соглашения', 'Маркетинговая поддержка',
      'Обучение менеджеров', 'Дизайн', 'Контроль качества', 'Дополнительные услуги',
    ]);
    // Лист: белый список, затем отдельный блок «Оценка поставщика» (patch-145).
    expect(sheet.columns.slice(SHORTLIST_CARD_FIELDS.length)).toEqual([
      'Оценка поставщика: сильные стороны', 'Оценка поставщика: слабые стороны',
      'Оценка поставщика: процент брака', 'Оценка поставщика: работа с рекламациями',
      'Оценка поставщика: конкурентные преимущества', 'Оценка поставщика: заказчики',
      'Оценка поставщика: оборот по годам, руб.', 'Оценка поставщика: основной ОКВЭД',
      'Оценка поставщика: численность сотрудников',
    ]);
  });

  test('ячейка не становится формулой, длинный текст обрезан', () => {
    const risky = {
      ...FULL_CARD,
      name: '=HYPERLINK("x")',
      // Колонка, которая в файле есть: адрес (patch-148) и сводка (patch-147) сняты.
      legalAddress: 'я'.repeat(40_000),
    } as unknown as SupplierCard;
    const [row] = buildShortlistCardsSheet([risky]).rows;
    expect(row?.[0]).toBe('\'=HYPERLINK("x")');
    expect(JSON.stringify(row).length).toBeLessThan(36_000);
  });
});

describe('право на файл', () => {
  let deps: OrderTestDeps;
  let audit: MemoryAuditRepository;
  let events: string[];

  const turn = (operationId: string, extra: Partial<ToolContext> = {}): ToolContext =>
    createToolContext({
      threadId: MANAGER_THREAD,
      agentId: 'order-calc',
      operationId,
      initiator: { kind: 'user', userId: MAIL_OWNER },
      ...extra,
    });

  beforeEach(async () => {
    deps = await buildOrderDeps();
    audit = new MemoryAuditRepository();
    events = [];
    const denied = new SwitchableAccess();
    denied.mode = 'deny';
    deps.log = (event) => void events.push(event);
    deps.supplierCards = {
      suppliers: deps.suppliers,
      chat: deps.chat,
      clock: deps.clock,
      state: deps.state,
      pairNotes: new MemoryPairNoteStore(),
      audit,
      // Права на карточки и выгрузку нет: для этого файла оно не нужно.
      access: denied,
    };
    deps.access = denied;
  });

  /** Собрать и показать шорт-лист; возвращает его версию. */
  async function show(context: ToolContext): Promise<string> {
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, context);
    const built = await buildShortlist.execute(input, deps, context);
    await askManagerToChoose.execute({ ...input, version: built.version }, deps, context);
    return built.version;
  }

  const files = (): string[] =>
    deps.chat.outbox.flatMap((record) =>
      'file' in record && record.file.name.startsWith(FILE_START)
        ? [new TextDecoder().decode(record.file.content as Uint8Array)]
        : [],
    );
  const resend = (context: ToolContext, requestId = REQUEST_ID) =>
    sendShortlistCards.execute({ requestId }, deps, context);
  const codeOf = (context: ToolContext, requestId?: string): Promise<string> =>
    resend(context, requestId).then(
      () => 'sent',
      (error: unknown) => (isDomainError(error) ? error.code : 'unexpected'),
    );
  const results = async (): Promise<Array<string | undefined>> =>
    (await audit.list())
      .filter((entry) => entry.action === SHORTLIST_CARDS_AUDIT_ACTION)
      .map((entry) => entry.result);

  test('после показа файл уходит сам; без прав и только по поставщикам списка', async () => {
    const version = await show(turn('op-1'));
    expect(files()).toHaveLength(1);
    expect(files()[0]).toContain('МеталлТорг');
    expect(files()[0]).toContain('Болтик');
    expect(files()[0]).not.toContain('БезКонтакта');
    // Повтор того же хода второго файла не шлёт.
    const again = { requestId: REQUEST_ID, version };
    await askManagerToChoose.execute(again, deps, turn('op-1'));
    expect(files()).toHaveLength(1);
    const [entry] = await audit.list(`user:${MAIL_OWNER}`);
    expect(entry?.result).toBe('ok');
    expect(entry?.details).toContain('rows=2');
    expect(entry?.details).toMatch(/suppliers=s\d,s\d$/u);
    expect(JSON.stringify(await audit.list())).not.toMatch(/МеталлТорг|@|Болтик/u);
  });

  test('повторная просьба - новый файл, повтор хода - нет', async () => {
    await show(turn('op-1'));
    expect((await resend(turn('op-2'))).suppliers).toBe(2);
    await resend(turn('op-2'));
    expect(files()).toHaveLength(2);
    await resend(turn('op-3'));
    expect(files()).toHaveLength(3);
  });

  test('чужой сотрудник, другой тред, не сотрудник и другая заявка - отказ с записью', async () => {
    await show(turn('op-1'));
    const other = { initiator: { kind: 'user', userId: 'other-user' } } as const;
    expect(await codeOf(turn('op-a', other))).toBe('access_denied');
    expect(await codeOf(turn('op-b', { threadId: 'other-thread' }))).toBe('access_denied');
    expect(await codeOf(turn('op-c', { initiator: { kind: 'unknown' } }))).toBe('access_denied');
    expect(await codeOf(turn('op-d', { depth: 1 }))).toBe('access_denied');
    expect(await codeOf(turn('op-e'), 'REQ-OTHER')).toBe('access_denied');
    expect(files()).toHaveLength(1);
    expect((await results()).filter((result) => result === 'access_denied')).toHaveLength(5);
  });

  test('срок вышел или не читается, список пересобран - отказ', async () => {
    const version = await show(turn('op-1'));
    const proposal = (await loadProposal(deps, REQUEST_ID)) as ShortlistProposal;
    await saveProposal(deps, { ...proposal, version: `${version}-new` });
    expect(await codeOf(turn('op-a'))).toBe('conflict');
    await saveProposal(deps, proposal);
    deps.clock.advance(SHORTLIST_CARDS_TTL_MS - 1);
    expect(await codeOf(turn('op-b'))).toBe('sent');
    deps.clock.advance(1);
    expect(await codeOf(turn('op-c'))).toBe('access_denied');
    expect(files()).toHaveLength(2);
  });

  test('срок права не читается как дата - отказ, а не бессрочное право', async () => {
    const version = await show(turn('op-1'));
    const proposal = (await loadProposal(deps, REQUEST_ID)) as ShortlistProposal;
    const grant = {
      requestId: REQUEST_ID,
      version,
      threadId: MANAGER_THREAD,
      userId: MAIL_OWNER,
      supplierIds: proposal.entries.map((entry) => entry.supplierId),
      expiresAt: 'не дата',
    };
    const key = joinKey(MANAGER_THREAD, REQUEST_ID);
    await writeState(deps.state, SHORTLIST_CARDS_NAMESPACE, key, grant, { done: true });
    expect(await codeOf(turn('op-a'))).toBe('access_denied');
    expect(files()).toHaveLength(1);
  });

  test('поставщик, которого не было при показе, в файл не попадает', async () => {
    await show(turn('op-1'));
    const proposal = (await loadProposal(deps, REQUEST_ID)) as ShortlistProposal;
    const [first] = proposal.entries;
    if (first === undefined) throw new Error('список пуст');
    const added = { ...first, supplierId: 's3', name: 'БезКонтакта' };
    await saveProposal(deps, { ...proposal, entries: [...proposal.entries, added] });
    expect((await resend(turn('op-2'))).suppliers).toBe(2);
    expect(files().at(-1)).not.toContain('БезКонтакта');
  });

  test('колонки «Источник» и «Дополнительные сведения» - по supplierId строки', () => {
    const entry = {
      supplierId: 'ext-a',
      name: 'Строка Списка',
      sources: ['web' as const],
      references: [],
      score: 0,
    };
    const [cardsOut] = buildShortlistFileSheets(
      [{ kind: 'list', entry, inBase: false }],
      new Map([['ext-a', 'Телефон с сайта: +7 900 000-00-02']]),
    );
    const columns = cardsOut?.columns ?? [];
    expect(columns.slice(-2)).toEqual([FILE_SOURCE_COLUMN, FILE_EXTRA_COLUMN]);
    const [row] = cardsOut?.rows ?? [];
    expect(row?.at(-1)).toBe('Телефон с сайта: +7 900 000-00-02');
    expect(row?.at(-2)).toBe('нет в базе поставщиков; источник: веб');
    expect(row?.[0]).toBe('Строка Списка');
  });

  test('интернет-кандидат: строка списка с источником, карточку по его id не читаем', async () => {
    await show(turn('op-1'));
    const proposal = (await loadProposal(deps, REQUEST_ID)) as ShortlistProposal;
    const [first] = proposal.entries;
    if (first === undefined) throw new Error('список пуст');
    const name = 'Кандидат из интернета';
    await deps.suppliers.saveCard({
      id: 'ext-1',
      name,
      status: 'new',
      legalAddress: 'Адрес из чужой карточки',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    });
    const web = { ...first, supplierId: 'ext-1', name, sources: ['web' as const] };
    const next = { ...proposal, entries: [...proposal.entries, web] };
    await saveProposal(deps, next);
    expect(await grantShortlistCards(deps, turn('op-2'), next)).toBe(true);
    expect((await resend(turn('op-3'))).suppliers).toBe(3);
    expect(files().at(-1)).toContain(name);
    expect(files().at(-1)).toContain('нет в базе поставщиков; источник: веб');
    expect(files().at(-1)).not.toContain('Адрес из чужой карточки');
  });

  test('в файле все поставщики списка по порядку: база, интернет, Telegram', async () => {
    await show(turn('op-1'));
    const proposal = (await loadProposal(deps, REQUEST_ID)) as ShortlistProposal;
    const [first] = proposal.entries;
    if (first === undefined) throw new Error('список пуст');
    const bare = { references: [], score: 0, sources: [] };
    const web = {
      ...bare,
      supplierId: 'ext-web',
      name: 'Сувениры Онлайн',
      sources: ['web' as const],
      references: ['https://suveniry-online.example/'],
      city: 'Тверь',
      contacts: 'Пётр, +7 900 000-00-01',
      email: 'sales@suveniry-online.example',
    };
    const channel = {
      ...bare,
      supplierId: 'ext-tg',
      name: 'Канальный Поставщик',
      sources: ['telegram' as const],
      leadTime: '10 дней',
    };
    const lost = {
      ...bare,
      supplierId: 's9',
      name: 'Удалённая Карточка',
      sources: ['knowledge' as const],
    };
    const next = { ...proposal, entries: [...proposal.entries, web, channel, lost] };
    await saveProposal(deps, next);
    expect(await grantShortlistCards(deps, turn('op-2'), next)).toBe(true);
    expect((await resend(turn('op-3'))).suppliers).toBe(next.entries.length);
    const file = files().at(-1) ?? '';
    for (const entry of next.entries) expect(file).toContain(entry.name);
    expect(file).toContain('база поставщиков');
    expect(file).toContain('https://suveniry-online.example/');
    expect(file).toContain('Пётр, +7 900 000-00-01');
    expect(file).toContain('sales@suveniry-online.example');
    expect(file).toContain('нет в базе поставщиков; источник: из Telegram-канала');
    expect(file).toContain('10 дней');
    expect(file).toContain('карточка в базе не найдена; источник: база знаний');
    // Порядок строк - порядок списка.
    const at = next.entries.map((entry) => file.indexOf(entry.name));
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const [record] = (await audit.list()).filter((item) => item.details.includes('ext-web'));
    expect(record?.details).toContain(`rows=${next.entries.length}`);
    expect(JSON.stringify(await audit.list())).not.toMatch(/Сувениры|Пётр/u);
  });

  test('сбой чтения состояния или карточек - отказ, файла нет', async () => {
    await show(turn('op-1'));
    const getCards = deps.suppliers.getCards.bind(deps.suppliers);
    deps.suppliers.getCards = () => Promise.reject(new Error('база недоступна'));
    expect(await codeOf(turn('op-a'))).toBe('unexpected');
    deps.suppliers.getCards = getCards;
    const get = deps.state.get.bind(deps.state);
    deps.state.get = () => Promise.reject(new Error('состояние недоступно'));
    expect(await codeOf(turn('op-b'))).toBe('unexpected');
    deps.state.get = get;
    expect(files()).toHaveLength(1);
  });

  test('список чужой заявки или заявка без владельца права не дают', async () => {
    const stranger = turn('op-0', {
      threadId: 'stranger-thread',
      initiator: { kind: 'user', userId: 'stranger' },
    });
    await recordWorkOwner(deps.state, workSubject.order(REQUEST_ID), stranger);
    const input = { requestId: REQUEST_ID };
    await searchKnowledgeSuppliers.execute(input, deps, stranger);
    const built = await buildShortlist.execute(input, deps, stranger);
    const ask = { ...input, version: built.version };
    expect((await askManagerToChoose.execute(ask, deps, turn('op-1'))).asked).toBe(true);
    expect(files()).toHaveLength(0);
    expect(events).toContain('shortlist_cards_failed');
    expect(await codeOf(turn('op-2'))).toBe('access_denied');

    const fresh = await buildOrderDeps();
    const list = { ...((await loadProposal(deps, REQUEST_ID)) as ShortlistProposal) };
    const granted = grantShortlistCards(fresh, turn('op-3'), list).then(
      (value) => value,
      (error: unknown) => (isDomainError(error) ? error.code : 'unexpected'),
    );
    expect(await granted).toBe('access_denied');
  });

  test('ход не сотрудника: список показан, права и файла нет', async () => {
    await show(turn('op-1', { initiator: { kind: 'unknown' } }));
    expect(files()).toHaveLength(0);
    expect(await codeOf(turn('op-2'))).toBe('access_denied');
  });

  test('в списке только интернет-кандидаты: файла нет', async () => {
    await show(turn('op-1'));
    const proposal = (await loadProposal(deps, REQUEST_ID)) as ShortlistProposal;
    const entries = proposal.entries.map((entry) => ({ ...entry, supplierId: 'ext-1' }));
    await saveProposal(deps, { ...proposal, entries: entries.slice(0, 1) });
    expect(await codeOf(turn('op-2'))).toBe('not_found');
    expect(files()).toHaveLength(1);
  });

  test('выгрузка упала или модуль карточек выключен: список показан, файла нет', async () => {
    const exporter = deps.tableExporter;
    deps.tableExporter = {
      export: () => Promise.reject(new Error('сервис недоступен')),
    } as unknown as OrderTestDeps['tableExporter'];
    await show(turn('op-1'));
    expect(files()).toHaveLength(0);
    expect(events).toContain('shortlist_cards_failed');
    expect(await results()).toEqual(['unexpected']);
    deps.tableExporter = exporter;
    deps.supplierCards = undefined;
    expect(await codeOf(turn('op-2'))).toBe('not_configured');
    expect(files()).toHaveLength(0);
  });

  test('не ушла и пометка «Excel не отправлен»: файл карточек всё равно ушёл', async () => {
    // Портал отказал и файлу Excel, и пометке о нём. Шорт-лист уже показан: инструмент не
    // падает, а файл карточек уходит, как при удачной пометке (находка 3 перепроверки 02.12).
    const reply = deps.chat.reply.bind(deps.chat);
    deps.chat.reply = async (threadId, message, key) => {
      if (key.endsWith(':xlsx-failed')) throw new DomainError('external_failure', 'портал');
      return reply(threadId, message, key);
    };
    const sendFile = deps.chat.sendFile.bind(deps.chat);
    deps.chat.sendFile = async (threadId, file, key) => {
      if (key.endsWith(':xlsx')) throw new DomainError('external_failure', 'портал');
      return sendFile(threadId, file, key);
    };
    const input = { requestId: REQUEST_ID };
    const context = turn('op-1');
    await searchKnowledgeSuppliers.execute(input, deps, context);
    const built = await buildShortlist.execute(input, deps, context);
    const saved = await loadProposal(deps, REQUEST_ID);
    if (saved === null) throw new Error('шорт-лист не сохранён');
    // Артикулов больше, чем помещается в чат: сообщение сокращено и ссылается на файл Excel.
    const articles = Array.from({ length: SHORTLIST_ARTICLES_IN_CHAT + 2 }, (_, n) => ({
      item: 'Болт',
      sku: `B-${n}`,
      amount: 10 + n,
      currency: 'RUB',
    }));
    const entries = saved.entries.map((row) => ({ ...row, kinds: ['stock' as const], articles }));
    await saveProposal(deps, { ...saved, entries });
    const ask = { ...input, version: built.version };
    expect((await askManagerToChoose.execute(ask, deps, context)).asked).toBe(true);
    expect(events).toContain('shortlist_xlsx_failed');
    expect(events).toContain('shortlist_xlsx_note_failed');
    expect(files()).toHaveLength(1);
    expect(await results()).toEqual(['ok']);
  });

  test('сбой журнала после отправки виден в логе, ответ остаётся «отправлено»', async () => {
    await show(turn('op-1'));
    audit.append = () => Promise.reject(new Error('журнал недоступен'));
    expect(await codeOf(turn('op-2'))).toBe('sent');
    expect(events).toContain('shortlist_cards_audit_failed');
  });

  test('ответ модели без данных карточек', async () => {
    await show(turn('op-1'));
    const out = JSON.stringify(await resend(turn('op-2')));
    expect(out).not.toMatch(/МеталлТорг|Болтик|@/u);
    expect(JSON.stringify(sendShortlistCards.inputSchema.parse({ requestId: 'r', ids: ['s3'] })))
      .toBe('{"requestId":"r"}');
  });
});
