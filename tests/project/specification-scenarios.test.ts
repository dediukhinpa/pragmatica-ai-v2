import { describe, expect, test } from 'bun:test';
import { MemoryIdempotencyStore } from '@business-ai/adapters';
import type { ModelRequest } from '@business-ai/core';
import { callTool, say, scriptedRuntime, type Step } from '@business-ai/testing';
import { createDocumentsAgent } from '../../src/agents/documents/declaration';
import { SEND_BLANK_SPECIFICATION_TOOL } from '../../src/blank-specification';
import { UNFILLED_FIELD_MARKER } from '../../src/unfilled-field-marker';
import { SUPPLIER_ID, buildDocument } from '../agents/support';
import { buildFormsWorld, decode, encode, type FormsWorld } from './document-forms-support';

/**
 * Сценарии patch-141 для живой проверки (EXEC-141 п.5: 1, 2, 4, 5) на синтетике: настоящий
 * агент «Подготовка документов» и рантайм с хранилищем идемпотентности, модель - сценарий.
 * Выбор инструмента моделью тестом не проверить; проверяется цепочка «вызов инструмента ->
 * файл в чате -> ключ операции и канала» по ходам одного треда.
 */

const THREAD = 'documents/u-scenarios';
const EMPLOYEE = 'u-scenarios';
const MODEL = 'documents-model';
const PR_CONTRACT = 'Шаблон_ПР_Договора_на_поставку_контрактной_продукции.docx';
const MG_CONTRACT = '2026_МГ_Шаблон_Договора_на_поставку_контрактной_продукции.docx';
const CONTRACT_BODY = 'полный договор: штраф 999';
const APPENDIX = [
  'Спецификация № {{spec_number}} от {{spec_date}} к договору {{contract_number}}',
  '{{items.name}} {{items.quantity}} {{items.sum}}',
  'Итого {{total_sum}}, НДС {{vat_sum}}',
].join('\n');
const M = UNFILLED_FIELD_MARKER;
/** Приложение пустым бланком: каждое поле - маркер, синтаксиса меток нет. */
const BLANK_APPENDIX = [
  `Спецификация № ${M} от ${M} к договору ${M}`,
  `${M} ${M} ${M}`,
  `Итого ${M}, НДС ${M}`,
].join('\n');
const LABELS = [
  'spec_number',
  'spec_date',
  'contract_number',
  'items.name',
  'items.quantity',
  'items.sum',
  'total_sum',
  'vat_sum',
];
/** Просьба владельца из живого бага дословно. */
const OWNER_REQUEST = 'выдай мне шаблон спецификации к договору контрактной продукции';
const OWNER_ANSWER = 'Прагматика';
const FILLED_REQUEST = 'сделай спецификацию к договору 103/11 МГ: термос 10 штук по 500';
const BLANK_PREFIX = 'Пустая_спецификация_к_';

/** Шаги модели на реплику: шаг выбирается по числу ответов инструментов после реплики. */
type Plan = ReadonlyArray<Step | ((request: ModelRequest) => Step)>;

/** Ответ последнего инструмента: модель пересказывает его вопрос, как велит message. */
function lastResult(request: ModelRequest): Record<string, unknown> {
  const message = [...request.messages].reverse().find((item) => item.role === 'tool');
  const parsed: unknown = JSON.parse(message?.content ?? '{}');
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

const relay = (request: ModelRequest): Step => {
  const result = lastResult(request);
  const question = result['question'];
  return say(typeof question === 'string' ? question : 'Отправил файлом.');
};

/** Модель, как в живом баге, угадывает «Прагматику» и зовёт инструмент дважды за ход. */
const blankArgs = { entity: 'pr', variant: 'contract' } as const;
const BLANK_PLAN: Plan = [
  callTool('b1', SEND_BLANK_SPECIFICATION_TOOL, blankArgs),
  // Повтор того же вызова в том же ходе: второго файла быть не должно.
  callTool('b2', SEND_BLANK_SPECIFICATION_TOOL, blankArgs),
  relay,
];

const filledDocument = buildDocument({
  kind: 'contract',
  number: '103/11',
  seller: 'МеталлТорг',
  supplierId: SUPPLIER_ID,
  issuedAt: '2026-11-01',
  lines: [{ name: 'Термос', quantity: 10, unitPrice: 500 }],
  total: 5000,
  templateFields: { spec_number: '3', spec_date: '05.12.2026' },
});
const FILLED_PLAN: Plan = [
  callTool('s1', 'sendSpecification', { templatePath: MG_CONTRACT, document: filledDocument }),
  say('Спецификация отправлена.'),
];

const PLANS: ReadonlyArray<readonly [string, Plan]> = [
  [OWNER_REQUEST, BLANK_PLAN],
  [OWNER_ANSWER, BLANK_PLAN],
  [FILLED_REQUEST, FILLED_PLAN],
];

function step(request: ModelRequest): Step {
  const lastUser = request.messages.map((item) => item.role).lastIndexOf('user');
  const input = request.messages[lastUser]?.content ?? '';
  const plan = PLANS.find(([phrase]) => input.includes(phrase))?.[1] ?? [];
  const done = request.messages.slice(lastUser + 1).filter((item) => item.role === 'tool').length;
  const next = plan[done] ?? say('конец сценария');
  return typeof next === 'function' ? next(request) : next;
}

interface Dialog {
  world: FormsWorld;
  /** Реплика сотрудника: обработчик чата запоминает текст, затем идёт ход агента. */
  turn(text: string): Promise<string>;
}

async function dialog(): Promise<Dialog> {
  const world = await buildFormsWorld(THREAD);
  for (const path of [PR_CONTRACT, MG_CONTRACT]) {
    world.deps.files.put(path, encode(CONTRACT_BODY), 1);
  }
  world.forms.appendix = { text: APPENDIX, placeholders: LABELS };
  const declaration = createDocumentsAgent({ model: MODEL, specsForms: true, fillReport: true });
  const { runtime, spec } = scriptedRuntime(declaration, world.deps, step, {
    runtime: { idempotency: new MemoryIdempotencyStore() },
  });
  return {
    world,
    turn: async (text) => {
      await world.say(text);
      const result = await runtime.run(spec, THREAD, text, {
        context: { initiator: { kind: 'user', userId: EMPLOYEE } },
      });
      return result.output ?? '';
    },
  };
}

const blankFiles = (world: FormsWorld) =>
  world.chat.files(THREAD).filter((file) => file.name.startsWith(BLANK_PREFIX));

describe('сценарии 1 и 2: шаблон спецификации', () => {
  test('1: просьба владельца - вопрос про юрлицо, после ответа - пустая спецификация', async () => {
    const { world, turn } = await dialog();
    const asked = await turn(OWNER_REQUEST);
    // Юрлицо в просьбе не названо: один вопрос вместо догадки и вместо шаблона договора.
    expect(asked).toBe('Спецификацию для какого юрлица: «Прагматика» или «Мастер Гифтс»?');
    expect(world.chat.files(THREAD)).toEqual([]);
    await turn(OWNER_ANSWER);
    const files = blankFiles(world);
    expect(files.map((file) => file.name)).toEqual([`${BLANK_PREFIX}${PR_CONTRACT}`]);
    // Только приложение № 1 без данных сделки: поля - «[ЗАПОЛНИТЬ]» (patch-147), текста
    // договора нет.
    expect(decode(files[0]?.content ?? new Uint8Array())).toBe(BLANK_APPENDIX);
    expect(world.forms.extracted).toEqual([CONTRACT_BODY]);
    // Шаблон договора целиком не уходил.
    expect(world.chat.files(THREAD).map((file) => file.name)).not.toContain(PR_CONTRACT);
  });

  test('2: повтор просьбы в новой реплике - файл снова, повтор в том же ходе - нет', async () => {
    const { world, turn } = await dialog();
    await turn(OWNER_REQUEST);
    await turn(OWNER_ANSWER);
    expect(blankFiles(world)).toHaveLength(1);
    // Те же аргументы, что в прошлом ходе: прежний ключ без хода вернул бы «доставлено» из кэша.
    await turn(OWNER_REQUEST);
    expect(blankFiles(world)).toHaveLength(2);
    await turn(OWNER_REQUEST);
    expect(blankFiles(world)).toHaveLength(3);
  });
});

describe('сценарии 4 и 5: заполненная спецификация', () => {
  const filledFiles = (world: FormsWorld) =>
    world.chat.files(THREAD).filter((file) => file.name.startsWith('Спецификация_'));

  test('4: заполненная уходит, её повтор в новой реплике уходит тоже', async () => {
    const { world, turn } = await dialog();
    await turn(FILLED_REQUEST);
    expect(filledFiles(world)).toHaveLength(1);
    const [file] = filledFiles(world);
    expect(decode(file?.content ?? new Uint8Array())).toContain('Термос');
    // Повтор той же просьбы - новая реплика: по аудиту ключей patch-141 (п.2) ключ
    // sendSpecification «на ход», и файл уходит снова, а не «отправлено» из кэша.
    await turn(FILLED_REQUEST);
    expect(filledFiles(world)).toHaveLength(2);
  });

  test('5: после заполненной - список «заполнено/осталось» отдельным сообщением', async () => {
    const { world, turn } = await dialog();
    await turn(FILLED_REQUEST);
    const reports = world.chat.texts(THREAD).filter((text) => text.includes('Заполнено'));
    expect(reports).toHaveLength(1);
    const [report = ''] = reports;
    expect(report).toContain('Осталось заполнить');
    // Номер и дата названы сотрудником - пропусков спецификации нет.
    expect(report).toContain('Осталось заполнить: пустых мест код не нашёл');
  });
});
