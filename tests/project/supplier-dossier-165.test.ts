import { beforeEach, describe, expect, test } from 'bun:test';
import {
  MemoryAuditRepository,
  MemoryPairNoteStore,
  MemoryWorkflowStateStore,
} from '@business-ai/adapters';
import { createToolContext, isDomainError, recordWorkOwner } from '@business-ai/core';
import type { AgentDeclaration, AnyToolDefinition, ToolContext } from '@business-ai/core';
import { askManagerToChoose } from '../../src/agents/order-calc/ask-manager-to-choose';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { searchKnowledgeSuppliers } from '../../src/agents/order-calc/search-sources';
import {
  SHORTLIST_CARDS_TTL_MS,
  grantShortlistCards,
  sendShortlistCards,
  settleShortlistFills,
} from '../../src/agents/order-calc/shortlist-cards-file';
import { workSubject } from '../../src/agents/shared/work-owner.owned';
import { loadProposal, saveProposal } from '../../src/agents/order-calc/state';
import type { ShortlistEntry, ShortlistProposal } from '../../src/kit/domain/shortlist';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  CARD_EXTERNAL_TEXT,
  CARD_MISSING_TEXT,
  CARD_PRESENT_TEXT,
  DOSSIER_CONTACTS_SHEET,
  SUPPLIER_DOSSIER_AUDIT_ACTION,
  SUPPLIER_DOSSIER_TOOL,
  WEB_NOT_COLLECTED_TEXT,
  WEB_NOT_FOUND_TEXT,
  buildCompositionSheet,
  buildWebSheet,
  sendSupplierDossier,
  withSupplierDossierTool,
} from '../../src/supplier-dossier';
import {
  DOSSIER_INTENT_MAX_AGE_MS,
  hasDossierMarker,
  noteDossierIntent,
} from '../../src/supplier-dossier-intent';
import {
  DIRECT_DOSSIER_FAIL_TEXT,
  DOSSIER_SENT_TEXT,
  DIRECT_DOSSIER_CONFIRM,
  directDossierPlan,
  dossierAnswer,
} from '../../src/assembly/direct-dossier-plan';
import { MANAGER_THREAD } from '../agents/support';
import { SwitchableAccess } from '../agents/suppliers-support';
import {
  MAIL_OWNER,
  REQUEST_ID,
  buildOrderDeps,
  type OrderTestDeps,
} from '../agents/order-support';

/**
 * Досье кодом (patch-165, .29): файл по всем поставщикам показанного списка, полные контакты
 * людей только с правом карточек, модели - только числа. Данные синтетические.
 */

const FULL_NAME = 'Тестов Тест Тестович';
const PHONE = '+79000000001';
const EMAIL = 'person@metall.test';
const MESSENGER = '@test_person';
const SECOND_NAME = 'Пробная Проба Пробовна';
const VALUES = [FULL_NAME, PHONE, EMAIL, MESSENGER, SECOND_NAME];

let deps: OrderTestDeps;
let audit: MemoryAuditRepository;
let access: SwitchableAccess;
let notes: string[];
let events: string[];
let turns = 0;
const NOW = new Date('2026-12-10T08:00:00Z');

const turn = (operationId: string, extra: Partial<ToolContext> = {}): ToolContext =>
  createToolContext({
    threadId: MANAGER_THREAD,
    agentId: 'order-calc',
    operationId,
    // Каждый вызов - свой ход: ключ отправки файла «на ход».
    turnNumber: (turns += 1),
    initiator: { kind: 'user', userId: MAIL_OWNER },
    noteShown: (text: string) => void notes.push(text),
    ...extra,
  });

async function show(context: ToolContext): Promise<string> {
  const input = { requestId: REQUEST_ID };
  await searchKnowledgeSuppliers.execute(input, deps, context);
  const built = await buildShortlist.execute(input, deps, context);
  await askManagerToChoose.execute({ ...input, version: built.version }, deps, context);
  // Записи показа списка - не досье: проверяется только то, что пишет инструмент досье.
  notes = [];
  return built.version;
}

const dossiers = (): string[] =>
  deps.chat.outbox.flatMap((record) =>
    'file' in record && record.file.name.startsWith('Досье_')
      ? [new TextDecoder().decode(record.file.content as Uint8Array)]
      : [],
  );
const send = (context: ToolContext, requestId = REQUEST_ID) =>
  sendSupplierDossier.execute({ requestId }, deps, context);
const codeOf = (context: ToolContext, requestId?: string): Promise<string> =>
  send(context, requestId).then(
    () => 'sent',
    (error: unknown) => (isDomainError(error) ? error.code : 'unexpected'),
  );

beforeEach(async () => {
  deps = await buildOrderDeps();
  audit = new MemoryAuditRepository();
  access = new SwitchableAccess();
  notes = [];
  events = [];
  deps.log = (event) => void events.push(event);
  deps.supplierCards = {
    suppliers: deps.suppliers,
    chat: deps.chat,
    clock: deps.clock,
    state: deps.state,
    pairNotes: new MemoryPairNoteStore(),
    audit,
    access,
  };
  const s1 = (await deps.suppliers.getCard('s1')) as SupplierCard;
  await deps.suppliers.saveCard({
    ...s1,
    website: 'https://metall.test',
    contacts: [
      { fullName: FULL_NAME, phone: PHONE, email: EMAIL, messenger: MESSENGER, isPrimary: true },
    ],
  });
  const s2 = (await deps.suppliers.getCard('s2')) as SupplierCard;
  await deps.suppliers.saveCard({
    ...s2,
    contacts: [{ fullName: SECOND_NAME, phone: '+7 900 000-00-02', isPrimary: true }],
  });
});


describe('досье по показанному списку', () => {
  test('с правом: все поставщики, ФИО полностью, телефон, почта; модели - числа', async () => {
    await show(turn('op-1'));
    const before = dossiers().length;
    const out = await send(turn('op-2'));
    expect(out.status).toBe('sent');
    expect(out.cards).toBe(2);
    const [file] = dossiers().slice(before);
    for (const value of VALUES) expect(file).toContain(value);
    expect(file).toContain('МеталлТорг');
    expect(file).toContain('Болтик');
    expect(file).toContain('https://metall.test');
    expect(file).toContain(`# ${DOSSIER_CONTACTS_SHEET}`);
    expect(file).toContain('# Шорт-лист');
    expect(file).toContain(`;${CARD_PRESENT_TEXT}`);
    expect(file).toContain(WEB_NOT_COLLECTED_TEXT);
    // Модели и в историю - без значений.
    const forModel = JSON.stringify([out, notes]);
    for (const value of VALUES) expect(forModel).not.toContain(value);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('с карточкой в базе 2');
    const own = (await audit.list()).filter(
      (item) => item.action === SUPPLIER_DOSSIER_AUDIT_ACTION,
    );
    const [entry] = own;
    expect(own).toHaveLength(1);
    expect(entry?.result).toBe('ok');
    expect(entry?.details).toContain('rows=2');
    expect(entry?.details).toMatch(/suppliers=s\d,s\d$/u);
    expect(JSON.stringify(own)).not.toMatch(/Тестов|@|metall/u);
  });

  test('без права карточек и при недоступном справочнике - всё равно с контактами', async () => {
    // patch-166, решение владельца: контакты - всем сотрудникам с доступом к боту.
    for (const mode of ['deny', 'down'] as const) {
      access.mode = mode;
      await show(turn(`op-show-${mode}`));
      const out = await send(turn(`op-${mode}`));
      expect(out.status).toBe('sent');
      const file = dossiers().at(-1) ?? '';
      for (const value of VALUES) expect(file).toContain(value);
      expect(file).toContain(`# ${DOSSIER_CONTACTS_SHEET}`);
    }
  });

  test('не показан, чужой сотрудник, другой тред, другая заявка - отказ', async () => {
    expect(await codeOf(turn('op-0'))).toBe('access_denied');
    await show(turn('op-1'));
    const other = { initiator: { kind: 'user', userId: 'other-user' } } as const;
    expect(await codeOf(turn('op-a', other))).toBe('access_denied');
    expect(await codeOf(turn('op-b', { threadId: 'other-thread' }))).toBe('access_denied');
    expect(await codeOf(turn('op-c', { depth: 1 }))).toBe('access_denied');
    expect(await codeOf(turn('op-d'), 'REQ-OTHER')).toBe('access_denied');
    expect(dossiers()).toHaveLength(0);
    const denied = (await audit.list()).filter((entry) => entry.result === 'access_denied');
    // Ход не сотрудника отсекается до сборки: записи нет.
    expect(denied.length).toBeGreaterThanOrEqual(3);
  });

  test('список пересобран или просрочен - отказ', async () => {
    const version = await show(turn('op-1'));
    const proposal = (await loadProposal(deps, REQUEST_ID)) as ShortlistProposal;
    await saveProposal(deps, { ...proposal, version: `${version}-new` });
    expect(await codeOf(turn('op-a'))).toBe('conflict');
    await saveProposal(deps, proposal);
    deps.clock.advance(SHORTLIST_CARDS_TTL_MS - 1);
    expect(await codeOf(turn('op-b'))).toBe('sent');
    deps.clock.advance(1);
    expect(await codeOf(turn('op-c'))).toBe('access_denied');
  });

  test('поставщик, которого не показывали, в досье не попадает', async () => {
    await show(turn('op-1'));
    const proposal = (await loadProposal(deps, REQUEST_ID)) as ShortlistProposal;
    const [first] = proposal.entries;
    if (first === undefined) throw new Error('список пуст');
    const added = { ...first, supplierId: 's3', name: 'БезКонтакта' };
    await saveProposal(deps, { ...proposal, entries: [...proposal.entries, added] });
    const out = await send(turn('op-2'));
    expect(out.cards).toBe(2);
    expect(dossiers().at(-1)).not.toContain('БезКонтакта');
  });

  test('строки из интернета - по поставщику, с адресом; сбой их не отменяет досье', async () => {
    await show(turn('op-1'));
    const asked: string[] = [];
    deps.supplierListFill = {
      linesFor: async (_context, requestId, entries) => {
        asked.push(requestId);
        return new Map(
          entries.map((entry) => [
            entry.supplierId,
            [`Срок: срок-${entry.supplierId} (https://page.test/${entry.supplierId})`],
          ]),
        );
      },
      // patch-172: сводка записи в карточки - отдельной строкой в чат после файла.
      summaryFor: async () => 'Найденное в интернете записано в карточки у 1 из 2 поставщиков',
    };
    await send(turn('op-2'));
    const texts = deps.chat.outbox.flatMap((record) =>
      record.message === undefined ? [] : [record.message.text],
    );
    expect(texts.at(-1)).toBe('Найденное в интернете записано в карточки у 1 из 2 поставщиков');
    expect(asked).toEqual([REQUEST_ID]);
    expect(dossiers().at(-1)).toContain('https://page.test/s1');
    expect(dossiers().at(-1)).toContain('срок-s2');
    deps.supplierListFill = {
      linesFor: async () => {
        throw new Error('сбой');
      },
    };
    expect((await send(turn('op-3'))).status).toBe('sent');
    expect(events).toContain('supplier_dossier_web_failed');
    expect(dossiers().at(-1)).toContain(WEB_NOT_FOUND_TEXT);
  });

  test('повтор того же хода второго файла не шлёт, новая просьба - шлёт', async () => {
    await show(turn('op-0'));
    const same = turn('op-x');
    await send(same);
    await send(same);
    expect(dossiers()).toHaveLength(1);
    await send(turn('op-y'));
    expect(dossiers()).toHaveLength(2);
    await show(turn('op-1'));
    const predecessor = sendSupplierDossier.idempotencyPredecessor;
    if (predecessor === undefined) throw new Error('нет предшественника');
    const input = { requestId: REQUEST_ID };
    const first = await predecessor(input, deps, MANAGER_THREAD, 1);
    expect(await predecessor(input, deps, MANAGER_THREAD, 2)).not.toBe(first);
    expect(sendSupplierDossier.endsTurn).toBe(true);
  });
});

const entry = (supplierId: string, name: string): ShortlistEntry =>
  ({ supplierId, name, sources: ['knowledge'], score: 1, references: [] }) as ShortlistEntry;

describe('листы досье', () => {
  const entries = [entry('s1', 'Первый'), entry('ext-web-1', 'Веб'), entry('s9', 'Пропал')];

  test('«Состав»: каждая строка списка и что с карточкой', () => {
    const cards = new Map([['s1', { id: 's1', name: 'Первый' } as SupplierCard]]);
    const sheet = buildCompositionSheet(entries, cards);
    expect(sheet.rows.map((row) => row[3])).toEqual([
      CARD_PRESENT_TEXT,
      CARD_EXTERNAL_TEXT,
      CARD_MISSING_TEXT,
    ]);
  });

  test('«Из интернета»: место под каждого поставщика, чужие и пустые строки - нет', () => {
    const empty = buildWebSheet(entries, undefined);
    expect(empty.rows).toHaveLength(3);
    expect(empty.rows[0]?.[2]).toBe(WEB_NOT_COLLECTED_TEXT);
    const lines = new Map([
      ['s1', ['Сайт: site.test - из интернета', 'Телефон: +7 1 - из интернета', ' ']],
      ['чужой', ['Сайт: x.test']],
    ]);
    const full = buildWebSheet(entries, lines);
    expect(full.rows.filter((row) => row[1] === 's1')).toHaveLength(2);
    expect(JSON.stringify(full.rows)).not.toContain('x.test');
    expect(full.rows.at(-1)?.[2]).toBe(WEB_NOT_FOUND_TEXT);
    expect(JSON.stringify(full.rows)).toContain('+7 1');
  });
});

describe('прямой вызов и сборка', () => {
  test('признак «досье»', () => {
    expect(hasDossierMarker('Вышли досье на них')).toBe(true);
    expect(hasDossierMarker('ДОСЬЕ по списку')).toBe(true);
    expect(hasDossierMarker('вышли карточки')).toBe(false);
    expect(hasDossierMarker('досьеры')).toBe(false);
  });

  test('план: реплика о досье и активная заявка; иначе - обычный ход', async () => {
    const store = new MemoryWorkflowStateStore();
    const now = new Date('2026-12-10T08:00:00Z');
    const active = async (): Promise<string | null> => 'REQ-1';
    await noteDossierIntent(store, 't1', 'вышли досье на них', now);
    const plan = await directDossierPlan(store, 't1', now, active);
    expect(plan?.tool).toBe(SUPPLIER_DOSSIER_TOOL);
    expect(plan?.arguments).toEqual({ requestId: 'REQ-1' });
    expect(await directDossierPlan(store, 't1', now, async () => null)).toBeUndefined();
    const late = new Date(now.getTime() + DOSSIER_INTENT_MAX_AGE_MS + 1);
    expect(await directDossierPlan(store, 't1', late, active)).toBeUndefined();
    await noteDossierIntent(store, 't1', 'спасибо', now);
    expect(await directDossierPlan(store, 't1', now, active)).toBeUndefined();
  });

  test('patch-170: отказ и вопрос о досье - не кодом; просьба - с подтверждением', async () => {
    const store = new MemoryWorkflowStateStore();
    const now = new Date('2026-12-10T08:00:00Z');
    const active = async (): Promise<string | null> => 'REQ-2';
    for (const said of [
      'досье не нужно',
      'нет, досье не присылай',
      'что будет в досье?',
      'зачем досье, если есть карточки',
    ]) {
      await noteDossierIntent(store, 't2', said, now);
      const plan = await directDossierPlan(store, 't2', now, active);
      expect([said, plan]).toEqual([said, undefined]);
    }
    for (const said of ['скинь досье по пледам', 'Досье на всех из списка, пожалуйста']) {
      await noteDossierIntent(store, 't2', said, now);
      const plan = await directDossierPlan(store, 't2', now, active);
      expect([said, plan?.confirm]).toEqual([said, DIRECT_DOSSIER_CONFIRM]);
    }
  });

  test('итог хода: отправлено, текст отказа или общий сбой', () => {
    expect(dossierAnswer({ status: 'sent' })).toBe(DOSSIER_SENT_TEXT);
    expect(dossierAnswer({ error: 'Список не показан.', code: 'access_denied' })).toBe(
      'Список не показан.',
    );
    expect(dossierAnswer({})).toBe(DIRECT_DOSSIER_FAIL_TEXT);
  });

  test('инструмент добавляется только агенту с файлом карточек шорт-листа', () => {
    const tool = (name: string) => ({ name }) as unknown as AnyToolDefinition;
    const base = { id: 'x', prompt: 'п', tools: [tool('findSupplierCard')] } as AgentDeclaration;
    expect(withSupplierDossierTool(base)).toBe(base);
    const order = { ...base, tools: [tool('sendShortlistCards')] } as AgentDeclaration;
    const added = withSupplierDossierTool(order);
    expect(added.tools.map((item) => item.name)).toEqual([
      'sendShortlistCards',
      SUPPLIER_DOSSIER_TOOL,
    ]);
    expect(added.prompt).toContain(SUPPLIER_DOSSIER_TOOL);
    expect(withSupplierDossierTool(added)).toBe(added);
  });
});

describe('другая категория и другая формулировка', () => {
  test('досье не зависит от товара: кружки, карточки без показа через поиск', async () => {
    const context = turn('op-other');
    await recordWorkOwner(deps.state, workSubject.order(REQUEST_ID), context);
    for (const [id, name] of [['c1', 'ПосудаТест'], ['c2', 'НанесениеПро']] as const) {
      await deps.suppliers.upsert({ id, name });
      const card = (await deps.suppliers.getCard(id)) as SupplierCard;
      await deps.suppliers.saveCard({
        ...card,
        contacts: [{ fullName: `Сотрудник ${name}`, email: `${id}@cups.test`, isPrimary: true }],
      });
    }
    const proposal = {
      requestId: REQUEST_ID,
      version: 'v-cups',
      createdAt: '2026-12-01T00:00:00Z',
      managerThreadId: MANAGER_THREAD,
      entries: [
        entry('c1', 'ПосудаТест'),
        entry('ext-cups', 'Кружки-веб'),
        entry('c2', 'НанесениеПро'),
      ],
      truncated: 0,
      sources: [],
    } as unknown as ShortlistProposal;
    await saveProposal(deps, proposal);
    expect(await grantShortlistCards(deps, context, proposal)).toBe(true);
    await noteDossierIntent(deps.state, MANAGER_THREAD, 'Пришли ДОСЬЕ по всем из списка', NOW);
    const plan = await directDossierPlan(deps.state, MANAGER_THREAD, NOW, async () => REQUEST_ID);
    expect(plan?.arguments).toEqual({ requestId: REQUEST_ID });
    const out = await send(turn('op-other-2'));
    expect(out.cards).toBe(2);
    expect(out.suppliers).toBe(3);
    const file = dossiers().at(-1) ?? '';
    for (const text of ['Сотрудник ПосудаТест', 'c2@cups.test', 'Кружки-веб', CARD_EXTERNAL_TEXT]) {
      expect(file).toContain(text);
    }
  });
});

describe('дозаполнение в файле карточек (patch-167)', () => {
  const cardFiles = (): string[] =>
    deps.chat.outbox.flatMap((record) =>
      'file' in record && record.file.name.startsWith('Карточки_')
        ? [new TextDecoder().decode(record.file.content as Uint8Array)]
        : [],
    );

  test('строки порта - в колонке «Дополнительные сведения» по своему поставщику', async () => {
    const seen: string[][] = [];
    deps.supplierListFill = {
      linesFor: async (_context, _requestId, entries) => {
        seen.push(entries.map((entry) => entry.supplierId));
        return new Map([['s2', ['Почта: zakaz@example.test (https://example.test, 2026-12-10)']]]);
      },
    };
    // Показ не ждёт дозаполнения: файл без сведений уходит сразу, вопрос выбора - до него.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inner = deps.supplierListFill;
    deps.supplierListFill = {
      linesFor: async (context, requestId, entries) => {
        await gate;
        return inner.linesFor(context, requestId, entries);
      },
      summaryFor: async () => 'Найденное в интернете записано в карточки у 1 из 2 поставщиков',
    };
    await show(turn('op-1'));
    expect(cardFiles()).toHaveLength(1);
    expect(cardFiles()[0]).not.toContain('zakaz@');
    release();
    await settleShortlistFills();
    // Нашлось - тот же файл ещё раз, со сведениями; сам ход сигнала не передаёт.
    expect(cardFiles()).toHaveLength(2);
    expect(seen.at(-1)).toEqual(['s1', 's2']);
    const file = cardFiles().at(-1) ?? '';
    expect(file).toContain('Дополнительные сведения');
    const row = file.split('\n').find((line) => line.startsWith('Болтик;'));
    expect(row).toContain('zakaz@example.test');
    expect(file.split('\n').find((line) => line.startsWith('МеталлТорг;'))).not.toContain(
      'zakaz@',
    );    // patch-172: после второго файла - строка-сводка записи в карточки.
    const texts = deps.chat.outbox.flatMap((record) =>
      record.message === undefined ? [] : [record.message.text],
    );
    expect(texts.at(-1)).toBe('Найденное в интернете записано в карточки у 1 из 2 поставщиков');
  });

  test('в дозаполнение идут только показанные строки списка', async () => {
    const seen: string[][] = [];
    deps.supplierListFill = {
      linesFor: async (_context, _requestId, entries) => {
        seen.push(entries.map((entry) => entry.supplierId));
        return new Map();
      },
    };
    await show(turn('op-1'));
    const proposal = (await loadProposal(deps, REQUEST_ID)) as ShortlistProposal;
    const [first] = proposal.entries;
    if (first === undefined) throw new Error('список пуст');
    const added = { ...first, supplierId: 's3', name: 'НеПоказан' };
    await saveProposal(deps, { ...proposal, entries: [...proposal.entries, added] });
    await settleShortlistFills();
    await sendShortlistCards.execute({ requestId: REQUEST_ID }, deps, turn('op-2'));
    expect(seen.at(-1)).toEqual(['s1', 's2']);
  });

  test('порт упал - файл карточек всё равно уходит, без сведений', async () => {
    deps.supplierListFill = {
      linesFor: async () => {
        throw new Error('сбой');
      },
    };
    await show(turn('op-1'));
    await settleShortlistFills();
    expect(cardFiles()).toHaveLength(1);
    expect(events).toContain('shortlist_cards_fill_failed');
  });

  test('ничего не нашлось - второго файла нет', async () => {
    deps.supplierListFill = { linesFor: async () => new Map([['s1', []]]) };
    await show(turn('op-1'));
    await settleShortlistFills();
    expect(cardFiles()).toHaveLength(1);
  });
});
