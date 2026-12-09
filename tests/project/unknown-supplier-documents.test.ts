import { beforeEach, describe, expect, test } from 'bun:test';
import {
  FixedClock,
  MemoryAccessPolicy,
  MemoryChatChannel,
  MemoryDocumentRenderer,
  MemoryFileSource,
  MemoryWorkflowStateStore,
} from '@business-ai/adapters';
import { createToolContext } from '@business-ai/core';
import type { ChatFile, ToolContext } from '@business-ai/core';
import {
  documentsOfferQuestion,
  lookupSupplierInBaseForDocuments,
} from '../../src/agents/documents/contract-card-offer';
import type { DocumentsDeps } from '../../src/agents/documents/deps';
import { noteEmployeeMessage } from '../../src/agents/documents/employee-messages';
import { handoffForReview } from '../../src/agents/documents/handoff-for-review';
import { prepareSupplierDocument } from '../../src/agents/documents/prepare-supplier-document';
import { DOCUMENTS_PROMPT } from '../../src/agents/documents/prompt';
import { validateDocument } from '../../src/agents/documents/validate-document';
import { gapMarker } from '../../src/agents/documents/template-fields';
import { recordSupplierLookupDecision } from '../../src/agents/suppliers/supplier-lookup-offer';
import { ACTION_CONFIRM_SUPPLIER_CARD } from '../../src/kit/domain/access.owned';
import { MemoryContractNumbering } from '../../src/kit/adapters/memory/contract-numbering';
import { MemoryKnowledgeSearch } from '../../src/kit/adapters/memory/knowledge-search.owned';
import {
  MemorySupplierQuoteRepository,
} from '../../src/kit/adapters/memory/supplier-quote-repository';
import { sendSpecification } from '../../src/specification-tools';
import { buildSupplierWorld } from '../agents/suppliers-support';
import { buildFormsWorld } from './document-forms-support';

/**
 * Документ с поставщиком, которого нет в базе (живой баг 08.12, решение владельца): сначала
 * файл с маркерами «[ЗАПОЛНИТЬ: …]» на месте реквизитов, потом вопрос о карточке; «да» с ИНН -
 * карточка и пересобранный документ без маркера ИНН. Все названия и номера вымышлены.
 */

const USER = 'u-unknown';
const THREAD = `documents/${USER}`;
const OWN_COMPANY = 'ООО Прагматика';
const NDA = 'Шаблон_ПР_Соглашение_NDA.docx';
const READY = 'Шаблон_ПР_Договора_на_поставку_готовой_продукции.docx';
const MG_CONTRACT = '2026_МГ_Шаблон_Договора_на_поставку_контрактной_продукции.docx';
const NEW_SUPPLIER = 'Ромашка-Тест';
/** Синтетический ИНН с верной контрольной суммой. */
const NEW_INN = '5001007329';
const INN_MARKER = gapMarker('ИНН поставщика');
/** Шаблон-заглушка: стороны и ИНН поставщика; остальные метки сюда не нужны. */
const TEMPLATE_TEXT = 'Заказчик: {{buyer}}\nИсполнитель: {{seller}}, ИНН {{seller_inn}}';

interface World {
  deps: DocumentsDeps & { chat: MemoryChatChannel };
  keys: string[];
  files(): ChatFile[];
}

let turn = 0;
function context(): ToolContext {
  turn += 1;
  return createToolContext({
    threadId: THREAD,
    agentId: 'documents',
    operationId: `op-unknown-${turn}`,
    turnNumber: turn,
    initiator: { kind: 'user', userId: USER },
  });
}

/** Право сотрудника заводить карточку в боте документов. */
function cardWriter(): MemoryAccessPolicy {
  const access = new MemoryAccessPolicy();
  access.allow({ userId: USER, botId: 'documents', action: ACTION_CONFIRM_SUPPLIER_CARD });
  return access;
}

function buildWorld(): World {
  const cards = buildSupplierWorld();
  const files = new MemoryFileSource();
  for (const path of [NDA, READY]) files.put(path, new TextEncoder().encode(TEMPLATE_TEXT), 1);
  const chat = new MemoryChatChannel();
  const keys: string[] = [];
  const send = chat.sendFile.bind(chat);
  // Ключ канала - то, что bitrix24 хранит как `bitrix24/file/<ключ>`: след отправки файла.
  chat.sendFile = async (threadId: string, file: ChatFile, key: string) => {
    keys.push(key);
    await send(threadId, file, key);
  };
  const deps = {
    files,
    knowledge: new MemoryKnowledgeSearch(new Map()),
    renderer: new MemoryDocumentRenderer(),
    // Карточку заводит тот же репозиторий, из которого документ берёт реквизиты.
    suppliers: cards.suppliers,
    // Сотрудник с правом заводить карточки: «да» создаёт карточку, а не no_permission.
    supplierCards: { ...cards.deps, access: cardWriter() },
    chat,
    ownCompanyNames: [OWN_COMPANY],
    quotes: new MemorySupplierQuoteRepository(),
    state: new MemoryWorkflowStateStore(),
    clock: new FixedClock(),
    contractNumbering: new MemoryContractNumbering(),
  } as unknown as World['deps'];
  const sent = (): ChatFile[] =>
    chat.outboxOf(THREAD).flatMap((item) => (item.file === undefined ? [] : [item.file]));
  return { deps, keys, files: sent };
}

const textOf = (file: ChatFile | undefined): string =>
  new TextDecoder().decode(file?.content ?? new Uint8Array());

/** Ход сотрудника: текст запоминает обработчик чата, как на бою. */
async function say(world: World, text: string): Promise<void> {
  await noteEmployeeMessage(world.deps.state, THREAD, text);
}

/** Собрать и выдать документ по шаблону: то, что делает агент после поиска поставщика. */
async function issue(world: World, templatePath: string, supplierId: string) {
  const prepared = await prepareSupplierDocument.execute(
    { kind: 'contract', supplierId, supplierName: NEW_SUPPLIER, templatePath },
    world.deps,
    context(),
  );
  expect(prepared.ready).toBe(true);
  const document = prepared.document;
  if (document === undefined) throw new Error('документ не собран');
  // Проверка перед выдачей: отсутствие карточки - предупреждение, а не ошибка выдачи.
  const checked = await validateDocument.execute({ document, templatePath }, world.deps, context());
  expect(checked.ok).toBe(true);
  expect(checked.issues.filter((issue) => issue.severity === 'error')).toEqual([]);
  const out = await handoffForReview.execute({ templatePath, document }, world.deps, context());
  return { prepared, out };
}

let world: World;
beforeEach(() => {
  turn = 0;
  world = buildWorld();
});

describe.each([
  ['NDA', NDA],
  ['договор на готовую продукцию', READY],
])('%s с поставщиком не из базы', (_title, templatePath) => {
  test('сначала файл с маркерами, потом вопрос; «да» с ИНН - пересборка без маркера', async () => {
    await say(world, `заполни договор Прагматики с поставщиком ${NEW_SUPPLIER}`);
    const lookup = await lookupSupplierInBaseForDocuments.execute(
      { name: NEW_SUPPLIER, documentKind: 'contract' },
      world.deps,
      context(),
    );
    expect(lookup.status).toBe('none');
    // Вопрос о карточке не стоит перед документом: модели сказано сначала выдать файл.
    expect(lookup.question).toBe(documentsOfferQuestion(NEW_SUPPLIER));
    expect(lookup.message).toContain('Сначала собери и выдай документ');

    const first = await issue(world, templatePath, NEW_SUPPLIER);
    expect(first.prepared.supplierInBase).toBe(false);
    expect(first.prepared.document?.seller).toBe(NEW_SUPPLIER);
    expect(first.out.status).toBe('awaiting_review');
    const [file] = world.files();
    expect(textOf(file)).toContain(`Исполнитель: ${NEW_SUPPLIER}, ИНН ${INN_MARKER}`);
    expect(world.keys).toHaveLength(1);

    await say(world, `да, добавь, ИНН ${NEW_INN}`);
    const decision = await recordSupplierLookupDecision.execute(
      { decision: 'create', name: NEW_SUPPLIER, inn: NEW_INN },
      world.deps,
      context(),
    );
    expect(decision.status).toBe('created');
    const cardId = decision.card?.id;
    if (cardId === undefined) throw new Error('карточка не создана');

    const second = await issue(world, templatePath, cardId);
    expect(second.prepared.supplierInBase).toBeUndefined();
    const rebuilt = world.files()[1];
    expect(textOf(rebuilt)).toContain(`ИНН ${NEW_INN}`);
    expect(textOf(rebuilt)).not.toContain(INN_MARKER);
    expect(world.keys).toHaveLength(2);
  });
});

describe('с поставщиком не из базы: «нет» ничего не меняет', () => {
  test('отказ карточку не заводит, файл уже у сотрудника', async () => {
    await say(world, `NDA Прагматики с ${NEW_SUPPLIER}`);
    await lookupSupplierInBaseForDocuments.execute(
      { name: NEW_SUPPLIER, documentKind: 'contract' },
      world.deps,
      context(),
    );
    await issue(world, NDA, NEW_SUPPLIER);
    await say(world, 'нет, не надо');
    const decision = await recordSupplierLookupDecision.execute(
      { decision: 'decline', name: NEW_SUPPLIER },
      world.deps,
      context(),
    );
    expect(decision.status).toBe('declined');
    expect(world.files()).toHaveLength(1);
    expect(await world.deps.suppliers.listPage(null, 10)).toEqual([]);
  });
});

describe('спецификация отдельно с поставщиком не из базы', () => {
  test('документ собран без карточки, спецификация уходит файлом', async () => {
    const forms = await buildFormsWorld(THREAD);
    forms.deps.files.put(MG_CONTRACT, new TextEncoder().encode('полный договор'), 1);
    forms.forms.appendix = { text: 'Спецификация с {{seller}}', placeholders: ['seller'] };
    const prepared = await prepareSupplierDocument.execute(
      { kind: 'contract', supplierId: NEW_SUPPLIER, templatePath: MG_CONTRACT },
      forms.deps,
      forms.context(),
    );
    expect(prepared.ready).toBe(true);
    const document = prepared.document;
    if (document === undefined) throw new Error('документ не собран');
    const sent = await sendSpecification.execute(
      { templatePath: MG_CONTRACT, document },
      forms.deps,
      forms.context(),
    );
    expect(sent.status).toBe('sent');
    expect(forms.chat.files(THREAD)).toHaveLength(1);
  });
});

describe('правило промпта: нет карточки - не причина не выдавать', () => {
  /** Промпт одной строкой: правила переносятся по ширине, фразы сверяем без переносов. */
  const prompt = DOCUMENTS_PROMPT.replace(/\s+/g, ' ');

  test('контрагента спрашивают, только если его не назвали вовсе', () => {
    expect(prompt).toContain('3) контрагент (название) - только если его не назвали вовсе.');
    expect(prompt).not.toContain('если его карточки нет в базе и сотрудник не приложил файл');
    expect(prompt).toContain('Нет карточки в базе - не повод спрашивать и не причина не выдавать');
  });

  test('нет в базе: сначала файл с supplierName, вопрос и пересборка - потом', () => {
    expect(prompt).toContain('Нет в базе (none): документ всё равно собери и выдай файл');
    expect(prompt).toContain('prepareSupplierDocument с supplierName');
    expect(prompt).toContain('затем пересобери документ с новой карточкой и выдай заново');
  });
});
