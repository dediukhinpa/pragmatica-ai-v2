import { z } from 'zod';
import { defineTool } from '@business-ai/core';
import type { AgentDeclaration, AnyToolDefinition } from '@business-ai/core';
import { DOCUMENTS_AGENT_ID } from './agents/documents/deps';
import { PRICES_AGENT_ID } from './agents/prices/deps';
import { loadRegistryIndex, matchInns } from './minpromtorg-registry';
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

/** Подсказка агенту про инструмент сверки с реестром (добавляется к промпту prices/documents). */
export const MINPROMTORG_PROMPT =
  '\n\nРеестр российской промышленной продукции (реестр Минпромторга, ГИСП, ПП 719): когда ' +
  'сотрудник спрашивает, кто из контрагентов/поставщиков есть в реестре промышленной продукции, ' +
  'собери их ИНН (из сообщения или присланного списка) и вызови checkSuppliersInRegistry. ' +
  'Назови, кто в реестре (с продукцией) и кого нет. Если реестр ещё не загружен (not_loaded), ' +
  'честно скажи, что данные реестра пока не поступили.';

/**
 * Добавляет инструмент сверки с реестром Минпромторга агентам поставщиков (`prices`,
 * `documents`) и дописывает подсказку к промпту. Остальные агенты не трогает.
 */
export function withMinpromtorgTools(declaration: AgentDeclaration): AgentDeclaration {
  if (declaration.id !== PRICES_AGENT_ID && declaration.id !== DOCUMENTS_AGENT_ID) {
    return declaration;
  }
  if (declaration.tools.some((tool) => tool.name === CHECK_SUPPLIERS_IN_REGISTRY_TOOL)) {
    return declaration;
  }
  return {
    ...declaration,
    tools: [...declaration.tools, checkSuppliersInRegistry as unknown as AnyToolDefinition],
    prompt: `${declaration.prompt}${MINPROMTORG_PROMPT}`,
  };
}
