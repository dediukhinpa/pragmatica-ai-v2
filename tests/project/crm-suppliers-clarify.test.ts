import { beforeEach, describe, expect, test } from 'bun:test';
import type { ChatMessage } from '@business-ai/core';
import {
  runSupplierCrmPass,
  type SupplierCrmItem,
  type SupplierCrmSyncResult,
} from '../../src/agents/suppliers/crm-sync';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { crmSyncReportText } from '../../src/background-crm-sync';
import {
  CRM_FINDING_TITLES,
  crmFindingsOf,
  isCrmFindingResolved,
} from '../../src/crm-suppliers-findings';
import {
  CRM_REPORTED_NAMESPACE,
  CRM_REPORT_MAX_PARTS,
  sendCrmReport,
  type CrmReportDeps,
} from '../../src/crm-suppliers-report';
import { OPTIONS, build, company, seed, type World } from '../agents/suppliers-crm-sync-support';
import { INN_ALPHA, INN_BETA } from '../agents/suppliers-support';

/**
 * Карточки, которые завёл проход CRM: раздел «уточнить тип и вид» в отчёте руководителю
 * закупок (решение владельца 02.12). Пункт держится, пока у карточки не заданы и тип, и вид,
 * без повторов. Данные синтетические.
 */

const TIMEZONE = 'Europe/Moscow';
const THREAD = 'prices/15';
const REPORTED_LIMIT = 500;
const TITLE = CRM_FINDING_TITLES.clarify;

/** Чат, который запоминает сообщения. */
class RecordingChat {
  readonly sent: Array<{ threadId: string; text: string }> = [];

  async reply(threadId: string, message: ChatMessage): Promise<void> {
    this.sent.push({ threadId, text: message.text });
  }
}

let world: World;
let chat: RecordingChat;
let deps: CrmReportDeps;

beforeEach(() => {
  world = build();
  chat = new RecordingChat();
  deps = { state: world.state, clock: world.clock, timezone: TIMEZONE, chat, threadId: THREAD };
});

const reported = async (): Promise<string[]> =>
  (await world.state.list(CRM_REPORTED_NAMESPACE, null, REPORTED_LIMIT)).map(({ key }) => key);

/** Ночь: проход по CRM с записью и отчёт по нему. */
async function night(): Promise<{ result: SupplierCrmSyncResult; status: string }> {
  const result = await runSupplierCrmPass(world.deps, OPTIONS);
  const { status } = await sendCrmReport(deps, result);
  return { result, status };
}

async function edit(id: string, patch: Partial<SupplierCard>): Promise<void> {
  const card = await world.suppliers.getCard(id);
  if (card === null) throw new Error('нет карточки');
  await world.suppliers.saveCard({ ...card, ...patch });
}

/** Первая ночь: компания из CRM заводит карточку. Возвращает её id. */
async function firstNight(): Promise<string> {
  world.crm.set(company(1, 1, { title: 'Альфа Завод', inn: INN_ALPHA }));
  const { result } = await night();
  const id = result.items[0]?.supplierId;
  if (id === undefined || id === null) throw new Error('карточка не заведена');
  return id;
}

describe('раздел «уточнить тип и вид» в отчёте руководителю закупок', () => {
  test('новая карточка: название и что уточнить, без значений карточки', async () => {
    const id = await firstNight();
    expect(chat.sent).toHaveLength(1);
    const text = chat.sent[0]?.text ?? '';
    expect(text).toContain(`[B]${TITLE}[/B]\n• «Альфа Завод» (№ 1): не указаны тип и вид.`);
    for (const value of [id, INN_ALPHA]) expect(text).not.toContain(value);
    expect(await reported()).toEqual(['clarify:1']);
  });

  test('пока не задано одно из двух, пункт остаётся и не повторяется', async () => {
    const id = await firstNight();
    expect((await night()).status).toBe('nothing_new');
    await edit(id, { statuses: ['active'], status: 'active' });
    expect((await night()).status).toBe('nothing_new');
    expect(await reported()).toEqual(['clarify:1']);
    await edit(id, { statuses: undefined, status: 'new', supplierKinds: ['stock'] });
    expect((await night()).status).toBe('nothing_new');
    expect(await reported()).toEqual(['clarify:1']);
    expect(chat.sent).toHaveLength(1);
  });

  test('заданы и тип, и вид - пункт снят; если снова пусто - сообщат снова', async () => {
    const id = await firstNight();
    await edit(id, { statuses: ['new'], status: 'new', supplierKinds: ['contract'] });
    expect((await night()).status).toBe('nothing_new');
    expect(await reported()).toEqual([]);
    await edit(id, { statuses: undefined, status: 'new' });
    expect((await night()).status).toBe('sent');
    expect(chat.sent.at(-1)?.text).toContain('«Альфа Завод» (№ 1): не указан тип.');
  });

  test('прежний тип «не действующий» без набора типов тип не просит', async () => {
    const id = await firstNight();
    await edit(id, { statuses: undefined, status: 'inactive', supplierKinds: ['branding'] });
    await night();
    expect(await reported()).toEqual([]);
  });

  test('карточка, которую завёл не проход, в раздел не попадает', async () => {
    const card = await seed(world, { name: 'Бета Снаб', inn: INN_BETA });
    world.crm.set(company(2, 1, { title: card.name, inn: INN_BETA }));
    const { result, status } = await night();
    expect(result.items[0]).toMatchObject({ supplierId: card.id, action: 'unchanged' });
    expect(status).toBe('nothing_new');
  });

  test('сбой отправки: пункт приходит следующей ночью, хотя карточка уже не новая', async () => {
    world.crm.set(company(1, 1, { title: 'Альфа Завод' }));
    const created = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(await sendCrmReport({ ...deps, threadId: undefined }, created)).toMatchObject({
      status: 'no_recipient',
      pending: 1,
    });
    const { result, status } = await night();
    expect(result.items[0]?.action).toBe('unchanged');
    expect(status).toBe('sent');
    expect(chat.sent[0]?.text).toContain(TITLE);
  });
});

/** Итог прохода из готовых пунктов (без портала и базы). */
function resultOf(items: SupplierCrmItem[]): SupplierCrmSyncResult {
  return {
    dryRun: false,
    stoppedBy: 'none',
    needsReview: [],
    passes: 'companyType-SUPPLIER',
    scanned: items.length,
    replayed: 0,
    markerMismatch: 0,
    created: 0,
    enriched: 0,
    unchanged: items.length,
    ambiguous: 0,
    skippedOwn: 0,
    noName: 0,
    rejected: 0,
    linkReset: 0,
    linkMismatch: 0,
    conflicts: 0,
    duplicates: 0,
    items,
    missing: [],
    missingCheck: 'done',
    filterSuspects: [],
    unreadableRows: 0,
    unread: 0,
    overLimit: 0,
    linked: items.length,
    newlyMissing: 0,
    boundLegalEntity: 0,
    boundMerged: 0,
    disputed: 0,
  };
}

function fresh(id: string, overrides: Partial<SupplierCrmItem> = {}): SupplierCrmItem {
  return {
    companyId: id,
    title: `Завод ${id}`,
    action: 'unchanged',
    supplierId: `sup-${id}`,
    supplierName: `Завод ${id}`,
    fields: [],
    differences: [],
    candidates: [],
    clarify: ['type', 'kind'],
    ...overrides,
  };
}

describe('снятие пункта', () => {
  const key = 'clarify:1';
  const resolved = (item: SupplierCrmItem | undefined, checked = true): boolean => {
    const result = resultOf(item === undefined ? [] : [item]);
    const items = new Map(result.items.map((entry) => [entry.companyId, entry]));
    const missingCheck = checked ? 'done' : 'incomplete';
    return isCrmFindingResolved(key, { ...result, missingCheck }, items);
  };

  test('не заданы тип или вид - не снят; заданы оба - снят', () => {
    expect(resolved(fresh('1', { clarify: ['type'] }))).toBe(false);
    expect(resolved(fresh('1', { clarify: ['kind'] }))).toBe(false);
    expect(resolved(fresh('1', { clarify: [] }))).toBe(true);
  });

  test('карточку не читали - не снят; компании нет в неполном списке - не снят', () => {
    const { clarify: _none, ...unread } = fresh('1', { action: 'unread' });
    expect(resolved(unread)).toBe(false);
    expect(resolved(undefined, false)).toBe(false);
    expect(resolved(undefined, true)).toBe(true);
  });

  test('длинный список: не уместившееся приходит следующей ночью', async () => {
    const total = 400;
    const items = Array.from({ length: total }, (_, index) => fresh(String(index + 1)));
    expect(crmFindingsOf(resultOf(items))).toHaveLength(total);
    const first = await sendCrmReport(deps, resultOf(items));
    expect(chat.sent).toHaveLength(CRM_REPORT_MAX_PARTS);
    expect(first.pending).toBeGreaterThan(0);
    const second = await sendCrmReport(deps, resultOf(items));
    expect(second.sent + second.pending).toBe(first.pending);
    expect(second.sent).toBeGreaterThan(0);
  });
});

describe('ручная команда', () => {
  test('пробный проход называет новые карточки в разделе «уточнить тип и вид»', async () => {
    world.crm.set(company(1, 1, { title: 'Альфа Завод' }));
    const result = await runSupplierCrmPass(world.deps, { ...OPTIONS, dryRun: true });
    const text = crmSyncReportText(result);
    expect(text).toContain(`${TITLE} (всего 1)\n- «Альфа Завод» (№ 1): не указаны тип и вид.`);
  });
});
