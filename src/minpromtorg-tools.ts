import { z } from 'zod';
import { defineTool } from '@business-ai/core';
import type { AgentDeclaration, AnyToolDefinition } from '@business-ai/core';
import { DOCUMENTS_AGENT_ID } from './agents/documents/deps';
import { PRICES_AGENT_ID, type PricesDeps } from './agents/prices/deps';
import { openPriceSource } from './agents/prices/price-sources';
import { loadRegistryIndex, matchInns, saveRegistryIndex } from './minpromtorg-registry';
import { pragmatikaRuntime } from './runtime';

/**
 * Инструмент сверки ИНН с реестром российской промышленной продукции (ГИСП, Минпромторг):
 * сотрудник даёт список ИНН контрагентов, инструмент говорит, кто из них в реестре и какая у них
 * продукция. Индекс реестра обновляет суточная задача (серверный забор); инструмент только читает
 * готовый индекс из состояния. Зависимости берутся лениво из `pragmatikaRuntime()`: инструмент
 * висит на агентах `prices` и `documents`, где идёт работа с поставщиками.
 */

/** Имя инструмента сверки. */
export const CHECK_SUPPLIERS_IN_REGISTRY_TOOL = 'checkSuppliersInRegistry';
/** Сколько ИНН принимаем за вызов (против случайного вброса огромного списка). */
export const MAX_INNS_PER_CHECK = 1000;
/** Сколько найденных производителей возвращаем списком (остальное - числом). */
export const MAX_FOUND_IN_OUTPUT = 200;

const inputSchema = z.object({
  /** Список ИНН контрагентов от сотрудника (как есть: с мусором и повторами, 10 или 12 цифр). */
  inns: z.array(z.string()).min(1).max(MAX_INNS_PER_CHECK),
});
interface CheckInput {
  inns: string[];
}

const foundSchema = z.object({
  inn: z.string(),
  name: z.string(),
  productCount: z.number().int().nonnegative(),
  products: z.array(z.string()),
});

const STATUSES = ['ok', 'not_loaded', 'not_available'] as const;

const outputSchema = z.object({
  status: z.enum(STATUSES),
  /** Когда построен индекс реестра (ISO); null - индекс ещё не загружен. */
  loadedAt: z.string().nullable(),
  /** Сколько ИНН из списка найдено в реестре. */
  foundCount: z.number().int().nonnegative(),
  /** Найденные производители (не больше MAX_FOUND_IN_OUTPUT). */
  found: z.array(foundSchema),
  /** Каноничные ИНН из списка, которых в реестре нет. */
  missing: z.array(z.string()),
  /** Значения из списка, не похожие на ИНН. */
  invalid: z.array(z.string()),
  message: z.string(),
});
type CheckOutput = z.infer<typeof outputSchema>;

/** Ответ без сверки (индекс не загружен или состояние недоступно). */
function empty(status: CheckOutput['status'], message: string): CheckOutput {
  return { status, loadedAt: null, foundCount: 0, found: [], missing: [], invalid: [], message };
}

/**
 * Сверить список ИНН с реестром Минпромторга. Только чтение готового индекса; обновляет его
 * суточная задача.
 */
export const checkSuppliersInRegistry = defineTool<CheckInput, CheckOutput, object>({
  name: CHECK_SUPPLIERS_IN_REGISTRY_TOOL,
  description:
    'Сверить ИНН контрагентов с реестром российской промышленной продукции (реестр Минпромторга, ' +
    'ГИСП, ПП 719). Вызывай, когда сотрудник спрашивает, кто из поставщиков/контрагентов есть в ' +
    'реестре промышленной продукции (или числится ли там конкретная компания). Собери ИНН из ' +
    'сообщения сотрудника или присланного им списка и передай их в inns (10 или 12 цифр, можно с ' +
    'мусором и повторами - инструмент сам почистит). В ответе: found - кто в реестре (с ' +
    'производителем и примерами продукции), missing - кого в реестре нет, invalid - что не ИНН, ' +
    'loadedAt - дата данных реестра. status=not_loaded - реестр ещё не загружен (скажи, что ' +
    'данные реестра пока не поступили); status=not_available - сверка временно недоступна. ' +
    'Реестр - по производителю: посредника или дилера в нём может не быть, даже если товар ' +
    'российский; наличие ИНН = у этой компании есть записи о своей продукции.',
  inputSchema,
  outputSchema,
  async execute(input): Promise<CheckOutput> {
    const state = pragmatikaRuntime()?.state;
    if (state === undefined) {
      return empty('not_available', 'Сверка с реестром сейчас недоступна.');
    }
    const index = await loadRegistryIndex(state);
    if (index === null) {
      return empty(
        'not_loaded',
        'Реестр Минпромторга ещё не загружен: данные для сверки пока не поступили.',
      );
    }
    const match = matchInns(index, input.inns);
    const found = match.found.slice(0, MAX_FOUND_IN_OUTPUT);
    return {
      status: 'ok',
      loadedAt: index.loadedAt,
      foundCount: match.found.length,
      found,
      missing: match.missing,
      invalid: match.invalid,
      message:
        `В реестре найдено ${match.found.length} из ` +
        `${match.found.length + match.missing.length}; данные реестра от ${index.loadedAt}.`,
    };
  },
});

/** Имя инструмента запасной загрузки реестра присланным файлом. */
export const LOAD_MINPROMTORG_REGISTRY_TOOL = 'loadMinpromtorgRegistry';

const LOAD_STATUSES = ['ok', 'not_available', 'not_found', 'invalid'] as const;

const loadInputSchema = z.object({
  /** Путь присланного сотрудником файла реестра (xlsx) из его сообщения. */
  path: z.string().min(1),
});
interface LoadInput {
  path: string;
}

const loadOutputSchema = z.object({
  status: z.enum(LOAD_STATUSES),
  innCount: z.number().int().nonnegative(),
  loadedAt: z.string().nullable(),
  message: z.string(),
});
type LoadOutput = z.infer<typeof loadOutputSchema>;

/** Ответ загрузки без разбора. */
function loadFail(status: LoadOutput['status'], message: string): LoadOutput {
  return { status, innCount: 0, loadedAt: null, message };
}

/**
 * Запасной путь обновления реестра: сотрудник прислал файл реестра (xlsx) - разобрать его в
 * индекс по ИНН и сохранить. Основной путь - суточный серверный забор; это на случай, когда
 * забор недоступен. Файл крупный (~60 МБ): нужен поднятый `B24_ATTACHMENT_MAX_BYTES`.
 */
export const loadMinpromtorgRegistry = defineTool<LoadInput, LoadOutput, PricesDeps>({
  name: LOAD_MINPROMTORG_REGISTRY_TOOL,
  readsFile: true,
  description:
    'Загрузить реестр Минпромторга из присланного сотрудником файла (xlsx) - запасной путь, ' +
    'когда суточный серверный забор недоступен. Вызывай, только когда сотрудник прямо прислал ' +
    'файл реестра российской промышленной продукции и просит его загрузить/обновить. Передай ' +
    'path присланного файла. После загрузки сверять ИНН можно checkSuppliersInRegistry. ' +
    'status=not_found - файла по пути нет; status=invalid - это не книга реестра.',
  inputSchema: loadInputSchema,
  outputSchema: loadOutputSchema,
  async execute(input, deps, context): Promise<LoadOutput> {
    const runtime = pragmatikaRuntime();
    const client = runtime?.minpromtorg?.client;
    if (runtime === undefined || client === undefined) {
      return loadFail('not_available', 'Загрузка реестра сейчас недоступна.');
    }
    let fileName: string;
    let bytes: Uint8Array;
    try {
      const source = await openPriceSource(deps, input.path, context);
      fileName = source.name;
      bytes = await source.read();
    } catch {
      return loadFail('not_found', 'Файл реестра по этому пути не найден.');
    }
    let parsed;
    try {
      parsed = await client.indexFile({ fileName, bytes });
    } catch {
      return loadFail('invalid', 'Файл не распознан как реестр промышленной продукции.');
    }
    const loadedAt = runtime.clock.now().toISOString();
    await saveRegistryIndex(runtime.state, { ...parsed, loadedAt, source: 'upload' });
    return {
      status: 'ok',
      innCount: parsed.innCount,
      loadedAt,
      message: `Реестр загружен: ${parsed.innCount} производителей, данные от ${loadedAt}.`,
    };
  },
});

/** Подсказка агенту про инструмент сверки с реестром (добавляется к промпту prices/documents). */
export const MINPROMTORG_PROMPT =
  '\n\nРеестр российской промышленной продукции (реестр Минпромторга, ГИСП, ПП 719): когда ' +
  'сотрудник спрашивает, кто из контрагентов/поставщиков есть в реестре промышленной продукции, ' +
  'собери их ИНН (из сообщения или присланного списка) и вызови checkSuppliersInRegistry. ' +
  'Назови, кто в реестре (с продукцией) и кого нет. Если реестр ещё не загружен (not_loaded), ' +
  'честно скажи, что данные реестра пока не поступили.';

/** Подсказка про запасную загрузку реестра файлом (добавляется к промпту prices). */
export const MINPROMTORG_LOAD_PROMPT =
  '\nЕсли сотрудник прислал файл реестра промышленной продукции и просит его загрузить/обновить, ' +
  'вызови loadMinpromtorgRegistry с path этого файла (обычно реестр обновляется сам раз в сутки, ' +
  'это запасной путь).';

/**
 * Добавляет инструменты реестра Минпромторга агентам поставщиков и дописывает подсказки. Сверка
 * (`checkSuppliersInRegistry`) - на `prices` и `documents`; запасная загрузка файлом
 * (`loadMinpromtorgRegistry`) - только на `prices` (там есть доступ к присланному файлу).
 * Остальные агенты не трогает; повторное применение инструменты не задваивает.
 */
export function withMinpromtorgTools(declaration: AgentDeclaration): AgentDeclaration {
  const isPrices = declaration.id === PRICES_AGENT_ID;
  if (!isPrices && declaration.id !== DOCUMENTS_AGENT_ID) return declaration;
  const tools = [...declaration.tools];
  let prompt = declaration.prompt;
  if (!tools.some((tool) => tool.name === CHECK_SUPPLIERS_IN_REGISTRY_TOOL)) {
    tools.push(checkSuppliersInRegistry as unknown as AnyToolDefinition);
    prompt = `${prompt}${MINPROMTORG_PROMPT}`;
  }
  if (isPrices && !tools.some((tool) => tool.name === LOAD_MINPROMTORG_REGISTRY_TOOL)) {
    tools.push(loadMinpromtorgRegistry as unknown as AnyToolDefinition);
    prompt = `${prompt}${MINPROMTORG_LOAD_PROMPT}`;
  }
  return { ...declaration, tools, prompt };
}
