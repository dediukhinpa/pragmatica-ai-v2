import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ToolContext, WorkflowStateStore } from '@business-ai/core';
import type { AgentDeclaration } from '@business-ai/core';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { DOCUMENTS_AGENT_ID } from '../../src/agents/documents/deps';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc/deps';
import {
  MINPROMTORG_INDEX_KEY,
  MINPROMTORG_NAMESPACE,
  type RegistryIndex,
} from '../../src/minpromtorg-registry';
import {
  CHECK_CONTRACTORS_IN_REGISTRY_TOOL,
  CHECK_SUPPLIERS_IN_REGISTRY_TOOL,
  LOAD_MINPROMTORG_REGISTRY_TOOL,
  checkContractorsInRegistry,
  checkSuppliersInRegistry,
  withMinpromtorgTools,
} from '../../src/minpromtorg-tools';
import type { CrmContractorsReader } from '../../src/crm-contractors';
import {
  clearPragmatikaRuntime,
  setPragmatikaRuntime,
  type PragmatikaRuntime,
} from '../../src/runtime';

const CONTEXT = {} as unknown as ToolContext;

function index(): RegistryIndex {
  return {
    loadedAt: '2026-11-30T04:00:00.000Z',
    source: 'gisp',
    sheet: 'Продукция',
    rowCount: 3,
    innCount: 1,
    byInn: {
      '7714672850': {
        inn: '7714672850',
        name: 'ООО «Модерн»',
        productCount: 19,
        products: ['Поло'],
      },
    },
  };
}

/** Состояние с одной записью индекса (или без неё, если `stored` не задан). */
function stateWith(stored: RegistryIndex | null): WorkflowStateStore {
  return {
    get: async (namespace: string, key: string) =>
      namespace === MINPROMTORG_NAMESPACE && key === MINPROMTORG_INDEX_KEY ? stored : null,
  } as unknown as WorkflowStateStore;
}

function useRuntime(state: WorkflowStateStore): void {
  setPragmatikaRuntime({ state } as unknown as PragmatikaRuntime);
}

beforeEach(() => {
  clearPragmatikaRuntime();
});

afterEach(() => {
  clearPragmatikaRuntime();
});

describe('checkSuppliersInRegistry.execute', () => {
  test('без рантайма — not_available', async () => {
    const out = await checkSuppliersInRegistry.execute({ inns: ['7714672850'] }, {}, CONTEXT);
    expect(out.status).toBe('not_available');
  });

  test('индекс не загружен — not_loaded', async () => {
    useRuntime(stateWith(null));
    const out = await checkSuppliersInRegistry.execute({ inns: ['7714672850'] }, {}, CONTEXT);
    expect(out.status).toBe('not_loaded');
    expect(out.loadedAt).toBeNull();
  });

  test('сверка делит список на найденных, отсутствующих и непохожих', async () => {
    useRuntime(stateWith(index()));
    const out = await checkSuppliersInRegistry.execute(
      { inns: ['7714672850', '9999999999', 'мусор'] },
      {},
      CONTEXT,
    );
    expect(out.status).toBe('ok');
    expect(out.loadedAt).toBe('2026-11-30T04:00:00.000Z');
    expect(out.foundCount).toBe(1);
    expect(out.found[0]?.name).toBe('ООО «Модерн»');
    expect(out.missing).toEqual(['9999999999']);
    expect(out.invalid).toEqual(['мусор']);
  });
});

/** Рантайм с состоянием и (опционально) читателем контрагентов. */
function useRuntimeWithContractors(
  state: WorkflowStateStore,
  contractors: CrmContractorsReader | undefined,
): void {
  setPragmatikaRuntime({ state, contractors } as unknown as PragmatikaRuntime);
}

describe('checkContractorsInRegistry.execute', () => {
  test('без рантайма — not_available', async () => {
    const out = await checkContractorsInRegistry.execute({}, {}, CONTEXT);
    expect(out.status).toBe('not_available');
  });

  test('без читателя контрагентов — not_configured', async () => {
    useRuntimeWithContractors(stateWith(index()), undefined);
    const out = await checkContractorsInRegistry.execute({}, {}, CONTEXT);
    expect(out.status).toBe('not_configured');
  });

  test('индекс не загружен — not_loaded', async () => {
    useRuntimeWithContractors(stateWith(null), { listContractors: async () => [] });
    const out = await checkContractorsInRegistry.execute({}, {}, CONTEXT);
    expect(out.status).toBe('not_loaded');
  });

  test('сверяет контрагентов из CRM с реестром', async () => {
    const reader: CrmContractorsReader = {
      listContractors: async () => [
        { id: '1', title: 'Модерн', inn: '7714672850' },
        { id: '2', title: 'Чужая', inn: '9999999999' },
        { id: '3', title: 'Без ИНН' },
      ],
    };
    useRuntimeWithContractors(stateWith(index()), reader);
    const out = await checkContractorsInRegistry.execute({}, {}, CONTEXT);
    expect(out.status).toBe('ok');
    expect(out.scanned).toBe(3);
    expect(out.inRegistryCount).toBe(1);
    expect(out.inRegistry[0]?.name).toBe('ООО «Модерн»');
    expect(out.notInRegistryCount).toBe(1);
    expect(out.withoutInn).toEqual(['Без ИНН']);
  });

  test('сбой CRM — external_error', async () => {
    const reader: CrmContractorsReader = {
      listContractors: async () => {
        throw new Error('портал упал');
      },
    };
    useRuntimeWithContractors(stateWith(index()), reader);
    const out = await checkContractorsInRegistry.execute({}, {}, CONTEXT);
    expect(out.status).toBe('external_error');
  });
});

describe('withMinpromtorgTools', () => {
  function declaration(id: string): AgentDeclaration {
    return { id, tools: [], prompt: 'база' } as unknown as AgentDeclaration;
  }

  test('добавляет сверку и запасную загрузку агенту prices', () => {
    const result = withMinpromtorgTools(declaration(PRICES_AGENT_ID));
    const names = result.tools.map((tool) => tool.name);
    expect(names).toContain(CHECK_SUPPLIERS_IN_REGISTRY_TOOL);
    expect(names).toContain(LOAD_MINPROMTORG_REGISTRY_TOOL);
    expect(result.prompt).toContain('реестр');
  });

  test('агенту documents даёт сверку ИНН и контрагентов, без загрузки файлом', () => {
    const result = withMinpromtorgTools(declaration(DOCUMENTS_AGENT_ID));
    const names = result.tools.map((tool) => tool.name);
    expect(names).toContain(CHECK_SUPPLIERS_IN_REGISTRY_TOOL);
    expect(names).toContain(CHECK_CONTRACTORS_IN_REGISTRY_TOOL);
    expect(names).not.toContain(LOAD_MINPROMTORG_REGISTRY_TOOL);
  });

  test('агенту order-calc даёт только сверку контрагентов', () => {
    const result = withMinpromtorgTools(declaration(ORDER_CALC_AGENT_ID));
    const names = result.tools.map((tool) => tool.name);
    expect(names).toEqual([CHECK_CONTRACTORS_IN_REGISTRY_TOOL]);
    expect(names).not.toContain(CHECK_SUPPLIERS_IN_REGISTRY_TOOL);
    expect(names).not.toContain(LOAD_MINPROMTORG_REGISTRY_TOOL);
  });

  test('не трогает посторонних агентов', () => {
    const result = withMinpromtorgTools(declaration('site-export'));
    expect(result.tools).toHaveLength(0);
    expect(result.prompt).toBe('база');
  });

  test('повторное применение не задваивает инструмент', () => {
    const once = withMinpromtorgTools(declaration(PRICES_AGENT_ID));
    const twice = withMinpromtorgTools(once);
    const count = twice.tools.filter((tool) => tool.name === CHECK_SUPPLIERS_IN_REGISTRY_TOOL);
    expect(count).toHaveLength(1);
  });
});
