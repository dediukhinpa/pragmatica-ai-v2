import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryChatChannel, MemoryCrm, type PgClient, type PgRow } from '@business-ai/adapters';
import { createToolContext } from '@business-ai/core';
import type { FileSource, KnowledgeHit, ProjectAgents } from '@business-ai/core';
import { composeProduction, type ProductionConfig } from '@business-ai/core/compose';
import { loadProductionConfig, removeTempDirs, tempDir } from '@business-ai/testing';
import { pragmatikaProject, type PragmatikaConfig } from '../../src';
import type { DocumentsDeps } from '../../src/agents/documents/deps';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { findSupplierFilesOn } from '../../src/agents/order-calc/find-supplier-files';
import { searchDiskContentOn } from '../../src/agents/order-calc/search-disk-content';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { configureEmptyReplyGuard } from '../../src/assembly/empty-reply-guard';
import { configureFillReportGuard } from '../../src/assembly/fill-report-guard';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import type { KnowledgeSearch } from '../../src/kit/ports/knowledge-search.owned';
import {
  CLOSED_REFETCH_MAX,
  closeFilesForSupplierSearch,
  closeKnowledgeForSupplierSearch,
  isClosedForSupplierSearch,
  type SourceAwareKnowledge,
} from '../../src/supplier-search-closed';
import { resetTurnFileBufferForTests } from '../../src/turn-file-buffer';
import { buildOrderDeps } from '../agents/order-support';
import { nullDb, pragmatikaEnv } from './support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * D10 (19.12): договоры, реестры, отчётность и «Маркетинговый бонус» закрыты для «Поиска
 * поставщика»; агент договоров и NDA, прайсы, наборы и сертификаты остаются. Пути и имена
 * синтетические.
 */

const CONTRACT = 'zakupki/Договоры с поставщиками/Студия Икс/Договор поставки 2025.pdf';
const REGISTRY = 'reestr/Реестры договоров 2025/Реестр 2025.xlsx';
const BONUS = 'zakupki/Маркетинговый бонус/Бонус 2025.xlsx';
const REPORT = 'zakupki/Отчетность ОЗ/Отчёт за квартал.xlsx';
const PRICE = 'produkciya/Подарки/Студия Икс/Прайс 2026.xlsx';
const SET_PRICE = 'zakupki/Наборы сувенирные/Набор Икс/Прайс набора.xlsx';
const CERT = 'zakupki/Сертификаты  от поставщиков 2026/Сертификат Икс.pdf';
const MAIL = 'mail:1:1000000000:1';

afterAll(() => {
  removeTempDirs();
  configureEmptyReplyGuard({ enabled: false });
  configureFillReportGuard({ enabled: false });
  configureTurnRuntimeWrap({
    enabled: false,
    stepTextEnabled: false,
    pricesAgentId: PRICES_AGENT_ID,
  });
  resetTurnFileBufferForTests();
});

describe('политика пути', () => {
  test.each([
    CONTRACT,
    REGISTRY,
    BONUS,
    REPORT,
    'reestr/любой файл.docx',
    'reestr',
    'zakupki/Договоры с поставщиками',
    'produkciya/Образцы/Договор №5.docx',
    'produkciya/Образцы/Реестр договоров поставки.xlsx',
    'sait/Доп. соглашение к договору.pdf',
    'produkciya/Dogovor_postavki.docx',
  ])('закрыто: %s', (path) => {
    expect(isClosedForSupplierSearch(path)).toBe(true);
  });

  test.each([
    PRICE,
    SET_PRICE,
    CERT,
    'zakupki/Контакты поставщиков/Контакты.xlsx',
    'zakupki/Регламент ОЗ_2026 с приложениями/Регламент.pdf',
    'produkciya/Подарки/Прайс, договорная цена.xlsx',
    'produkciya/Подарки/Договорные цены 2026.xlsx',
    'produkciya/reestr_not/Прайс.xlsx',
    MAIL,
    'supplier-note',
    'email',
    '',
  ])('открыто: %s', (path) => {
    expect(isClosedForSupplierSearch(path)).toBe(false);
  });

  test('нормализация: регистр, ё/е, слэши, пробелы, ./, .., NFD, диск, хвостовая точка', () => {
    expect(isClosedForSupplierSearch('REESTR\\x.xlsx')).toBe(true);
    expect(isClosedForSupplierSearch('zakupki/ОТЧЁТНОСТЬ  ОЗ/a.xlsx')).toBe(true);
    expect(isClosedForSupplierSearch('./zakupki/./Договоры с поставщиками/a.pdf')).toBe(true);
    expect(isClosedForSupplierSearch('produkciya/../reestr/a.xlsx')).toBe(true);
    expect(isClosedForSupplierSearch('zakupki/Договоры с поставщиками/../Наборы/a.xlsx')).toBe(
      false,
    );
    expect(isClosedForSupplierSearch('K:/reestr/a.xlsx')).toBe(true);
    expect(isClosedForSupplierSearch('zakupki/reestr./a.xlsx')).toBe(true);
    expect(isClosedForSupplierSearch('zakupki/Реестры/Договор.xlsx'.normalize('NFD'))).toBe(true);
    expect(isClosedForSupplierSearch('zakupki/Маркетинговый\u00a0бонус/a.xlsx')).toBe(true);
    expect(isClosedForSupplierSearch('zakupki/Маркетинговый бонус 2026/a.xlsx')).toBe(true);
    expect(isClosedForSupplierSearch('zakupki/Маркетинговый бонусник/a.xlsx')).toBe(false);
  });
});

/** База знаний в памяти: первые `limit` документов по порядку, как у настоящей. */
function memoryKnowledge(
  corpus: readonly KnowledgeHit[],
  sources: Record<string, string> = {},
): SourceAwareKnowledge & { calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    async search(_query: string, limit: number): Promise<KnowledgeHit[]> {
      calls.push(limit);
      return corpus.slice(0, limit);
    },
    async supplierIdsOf(ids: readonly string[]): Promise<Map<string, string>> {
      return new Map(ids.map((id) => [id, 'sup-1']));
    },
    async sourcesOf(ids: readonly string[]): Promise<Map<string, string>> {
      const found = new Map<string, string>();
      for (const id of ids) {
        const source = sources[id];
        if (source !== undefined) found.set(id, source);
      }
      return found;
    },
  };
}

const hit = (documentId: string, score = 1): KnowledgeHit => ({
  documentId,
  snippet: `отрывок ${documentId}`,
  score,
});

describe('база знаний «Поиска поставщика»', () => {
  test('вопросы про договор, реестр, бонус, отчётность: закрытое не отдаётся', async () => {
    const knowledge = closeKnowledgeForSupplierSearch(
      memoryKnowledge([hit(CONTRACT), hit(REGISTRY), hit(BONUS), hit(REPORT), hit(PRICE)]),
    );
    const found = await knowledge.search('договор поставки реестр бонус отчётность', 5);
    expect(found.map((item) => item.documentId)).toEqual([PRICE]);
  });

  test('закрытые документы не вытесняют разрешённые из лимита', async () => {
    const closed = Array.from({ length: 215 }, (_, index) =>
      hit(`zakupki/Договоры с поставщиков/x${index}.pdf`.replace('поставщиков', 'поставщиками')),
    );
    const open = [hit(PRICE), hit(SET_PRICE), hit(CERT)];
    const inner = memoryKnowledge([...closed, ...open]);
    const found = await closeKnowledgeForSupplierSearch(inner).search('договор', 3);
    expect(found.map((item) => item.documentId)).toEqual([PRICE, SET_PRICE, CERT]);
    expect(inner.calls.length).toBeGreaterThan(1);
    expect(Math.max(...inner.calls)).toBeLessThanOrEqual(CLOSED_REFETCH_MAX);
  });

  test('выдача кончилась: цикл не бесконечен, без закрытых', async () => {
    const inner = memoryKnowledge([hit(CONTRACT), hit(REGISTRY)]);
    expect(await closeKnowledgeForSupplierSearch(inner).search('договор', 3)).toEqual([]);
    expect(inner.calls.length).toBeLessThanOrEqual(2);
  });

  test('закрытость по источнику, когда id пути не говорит', async () => {
    const inner = memoryKnowledge([hit('note:1'), hit('doc-7'), hit(PRICE)], {
      'doc-7': 'zakupki/Договоры с поставщиками/x.pdf',
      'note:1': 'supplier-note',
    });
    const found = await closeKnowledgeForSupplierSearch(inner).search('что угодно', 3);
    expect(found.map((item) => item.documentId)).toEqual(['note:1', PRICE]);
  });

  test('почта и заметки не закрываются, привязка к поставщику идёт без закрытых id', async () => {
    const inner = memoryKnowledge([hit(MAIL), hit(CONTRACT)], { [MAIL]: 'email' });
    const knowledge: KnowledgeSearch = closeKnowledgeForSupplierSearch(inner);
    expect((await knowledge.search('договор', 5)).map((item) => item.documentId)).toEqual([MAIL]);
    const bound = await knowledge.supplierIdsOf?.([MAIL, CONTRACT]);
    expect([...(bound?.keys() ?? [])]).toEqual([MAIL]);
  });
});

function fileSource(paths: readonly string[]): FileSource & { reads: string[] } {
  const reads: string[] = [];
  const entry = (path: string) => ({ path, mtimeMs: 1, hash: 'h' });
  return {
    reads,
    list: async () => paths.map(entry),
    stat: async (path: string) => (paths.includes(path) ? entry(path) : null),
    read: async (path: string) => {
      reads.push(path);
      return new Uint8Array();
    },
    openFile: async (path: string) => {
      reads.push(path);
      return { path, size: 0 };
    },
    changesSince: async () => paths.map((path) => ({ kind: 'added' as const, entry: entry(path) })),
  };
}

describe('диск «Поиска поставщика»', () => {
  const PATHS = [CONTRACT, REGISTRY, BONUS, REPORT, PRICE, SET_PRICE];

  test('список, stat, изменения без закрытых; read и openFile не доходят до диска', async () => {
    const inner = fileSource(PATHS);
    const closed = closeFilesForSupplierSearch(inner);
    expect((await closed.list()).map((item) => item.path)).toEqual([PRICE, SET_PRICE]);
    expect(await closed.stat(CONTRACT)).toBeNull();
    expect((await closed.stat(PRICE))?.path).toBe(PRICE);
    expect((await closed.changesSince([])).map((c) => c.entry.path)).toEqual([PRICE, SET_PRICE]);
    await expect(closed.read(REGISTRY)).rejects.toThrow();
    await expect(closed.read('produkciya/../reestr/Реестр 2025.xlsx')).rejects.toThrow();
    await expect(closed.openFile?.(BONUS)).rejects.toThrow();
    expect(inner.reads).toEqual([]);
    await closed.read(PRICE);
    expect(inner.reads).toEqual([PRICE]);
  });

  async function setup(corpus: readonly KnowledgeHit[]): Promise<OrderCalcDeps> {
    const deps = await buildOrderDeps({ request: null });
    deps.knowledge = closeKnowledgeForSupplierSearch(memoryKnowledge(corpus));
    deps.diskFiles = closeFilesForSupplierSearch(fileSource(PATHS));
    return deps;
  }

  test('searchDiskContent: договор и реестр закрыты, прайс рядом остаётся', async () => {
    const deps = await setup([hit(CONTRACT), hit(REGISTRY), hit(BONUS), hit(PRICE), hit(MAIL)]);
    const out = await searchDiskContentOn(deps, { query: 'договор поставки Икс прайс' });
    const shown = out.files.map((file) => file.path).join('\n');
    expect(shown).toContain(PRICE);
    expect(shown).not.toMatch(/Договор|reestr|Маркетинговый|Отчетность/u);
    // Документ почты без расширения в выдачу диска не попадает.
    expect(shown).not.toContain('mail:');
  });

  test('searchDiskContent: по имени закрытый файл тоже не находится', async () => {
    const deps = await setup([]);
    const out = await searchDiskContentOn(deps, { query: 'реестр договоров' });
    expect(out.status).toBe('not_found');
    const bonus = await searchDiskContentOn(deps, { query: 'маркетинговый бонус' });
    expect(bonus.files).toEqual([]);
  });

  test('searchDiskContent: закрытые документы не вытесняют лимит', async () => {
    const closed = Array.from({ length: 215 }, (_, i) =>
      hit(`zakupki/Договоры с поставщиками/Папка/д${i}.pdf`),
    );
    const deps = await setup([...closed, hit(PRICE)]);
    const out = await searchDiskContentOn(deps, { query: 'Икс', limit: 3 });
    expect(out.files.map((file) => file.path)).toContain(`K:/${PRICE}`);
  });

  test('findSupplierFiles: договор поставщика не находится, прайс находится', async () => {
    const deps = await setup([]);
    if (deps.diskFiles === undefined) throw new Error('нет диска');
    const contract = await findSupplierFilesOn(deps.diskFiles, { query: 'договор Икс' });
    expect(contract.files.map((file) => file.path).join()).not.toContain('Договор');
    const price = await findSupplierFilesOn(deps.diskFiles, { query: 'прайс Икс' });
    expect(price.files.map((file) => file.path)).toContain(`K:/${PRICE}`);
  });
});

/** Сборка проекта: что получают агенты (обёртки стоят только у «Поиска поставщика»). */
interface Assembled {
  agents: ProjectAgents;
  root: string;
}

const LONG_AGO_MS = 86_400_000;
const FILE_PATHS = [CONTRACT, REGISTRY, PRICE];
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function assemble(db: PgClient = nullDb()): Assembled {
  const root = tempDir();
  const old = new Date(Date.now() - LONG_AGO_MS);
  for (const path of FILE_PATHS) {
    const full = join(root, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, 'x');
    utimesSync(full, old, old);
  }
  let captured: ProjectAgents | undefined;
  const project = {
    ...pragmatikaProject,
    agents: (ctx: Parameters<typeof pragmatikaProject.agents>[0]) => {
      captured = pragmatikaProject.agents(ctx);
      return captured;
    },
  };
  const config = loadProductionConfig(
    pragmatikaEnv({
      PRICES_FILES_ROOT: root,
      STABLE_SECONDS: '0',
      SUPPLIER_FILES_ENABLED: 'true',
      SUPPLIER_CARDS_ENABLED: 'true',
      CONTRACT_REGISTRY_PATH: 'files:reestr',
    }),
  ) as unknown as ProductionConfig<PragmatikaConfig>;
  const extra = pragmatikaProject.ports?.({ config, portal: undefined, db });
  composeProduction(
    config,
    { chat: new MemoryChatChannel(), crm: new MemoryCrm(new Map()), ...(extra ? { extra } : {}) },
    project,
    { db },
  );
  if (captured === undefined) throw new Error('агенты не собраны');
  return { agents: captured, root };
}

/** БД, отдающая поиску закрытые и открытые документы. */
function searchDb(rows: readonly string[]): PgClient {
  const base = nullDb();
  const client: PgClient = {
    ...base,
    async query(text, params): Promise<PgRow[]> {
      if (text.includes('hybrid_search')) {
        return rows.map((id) => ({ document_id: id, snippet: 'отрывок', score: 1 }));
      }
      if (text.includes('document_id, source')) {
        return rows.map((id) => ({ document_id: id, source: id }));
      }
      return base.query(text, params);
    },
  };
  return client;
}

describe('сборка', () => {
  test('у «Поиска поставщика» диск и знания закрыты, у «Документов» - прежние', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ vectors: [[0.1]], model: 'm', dim: 1 }), {
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    const { agents } = assemble(searchDb([CONTRACT, REGISTRY, PRICE]));
    const order = agents.deps[ORDER_CALC_AGENT_ID] as OrderCalcDeps;
    const documents = agents.deps.documents as DocumentsDeps;

    const orderFiles = (await order.diskFiles?.list())?.map((entry) => entry.path);
    expect(orderFiles).toEqual([PRICE]);
    expect(order.diskFiles).toBeDefined();

    const orderHits = await order.knowledge.search('договор', 3);
    expect(orderHits.map((item) => item.documentId)).toEqual([PRICE]);
    const documentHits = await documents.knowledge.search('договор', 3);
    expect(documentHits.map((item) => item.documentId).sort()).toEqual(
      [CONTRACT, PRICE, REGISTRY].sort(),
    );
  });

  test('агент договоров и NDA: registryFiles и registryFolder как на базе', async () => {
    const { agents } = assemble();
    const documents = agents.deps.documents as DocumentsDeps;
    const all = ((await documents.registryFiles?.list()) ?? []).map((entry) => entry.path).sort();
    expect(all).toEqual([...FILE_PATHS].sort());
    const folder = documents.registryFolder;
    expect(folder).toBeDefined();
    const inFolder = (await folder?.list())?.map((entry) => entry.path) ?? [];
    expect(inFolder.length).toBeGreaterThan(0);
    expect(inFolder.join('\n')).toContain('Реестр 2025.xlsx');
    const bytes = await documents.registryFiles?.read(REGISTRY);
    expect(bytes?.length ?? 0).toBeGreaterThan(0);
  });

  test('карточка: файлы диска без договоров у заказов, у «Документов» прежние', async () => {
    const { agents } = assemble();
    const card = {
      id: 'c1',
      name: 'Студия Икс',
      status: 'active',
      contacts: [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    };
    const shown = async (agentId: string): Promise<string> => {
      const tool = agents.declarations
        .find((declaration) => declaration.id === agentId)
        ?.tools.find((item) => item.name === 'findSupplierCard');
      if (tool === undefined) throw new Error(`нет findSupplierCard у ${agentId}`);
      const deps = agents.deps[agentId] as { supplierCards?: { suppliers: unknown } };
      const host = {
        ...deps,
        supplierCards: { ...deps.supplierCards, suppliers: { getCard: async () => card } },
      };
      const out = await tool.execute(
        { id: 'c1' },
        host as never,
        createToolContext({ threadId: 't-1', agentId, operationId: 'op-1' }),
      );
      return JSON.stringify(out);
    };
    const order = await shown(ORDER_CALC_AGENT_ID);
    expect(order).toContain('Прайс 2026.xlsx');
    expect(order).not.toContain('Договор поставки');
    const documents = await shown('documents');
    expect(documents).toContain('Договор поставки 2025.pdf');
  });
});
