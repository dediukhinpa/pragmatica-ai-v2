import { describe, expect, test } from 'bun:test';
import { DocumentFormRefusedError } from '../../src/document-forms-client';
import { chatFileTexts } from '../../src/documents-paged-reader';
import {
  sendSpecification,
  sendSpecificationFromFile,
} from '../../src/specification-tools';
import { SUPPLIER_ID, buildDocument } from '../agents/support';
import { buildFormsWorld, decode, encode, type FormsWorld } from './document-forms-support';

/** Отдельная спецификация двумя способами (п.11). Данные синтетические. */

const THREAD = 'documents/u-spec';
const TEMPLATE = '2026_МГ_Шаблон_Договора_на_поставку_контрактной_продукции.docx';
const NDA = 'МГ Соглашение NDA.docx';
const APPENDIX = [
  'Спецификация № {{spec_number}} от {{spec_date}} к договору {{contract_number}}',
  '{{items.name}} {{items.quantity}} {{items.sum}}',
  'Итого {{total_sum}}, НДС {{vat_sum}}',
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
const OLD = { name: 'Договор.docx', text: 'Договор № 55. Кружка старая 7 штук по 999' };
const LINES = [{ name: 'Термос', quantity: 10, unitPrice: 500 }];
const SAID = 'Спецификация № 3 от 05.12.2026 к договору № 103/11: термос 10 штук по 500 рублей';

const contract = (fields: Record<string, string> = {}, issuedAt = '2026-11-01') =>
  buildDocument({
    kind: 'contract',
    number: '103/11',
    seller: 'МеталлТорг',
    supplierId: SUPPLIER_ID,
    issuedAt,
    templateFields: fields,
  });
/** Приложение со ставкой и суммой НДС: строка документа 10 шт. по 12 руб., итог 120. */
const VAT_APPENDIX =
  'Спецификация от {{spec_date}}: итого {{total_sum}}, НДС {{vat_rate}}%: {{vat_sum}}';
const VAT_LABELS = ['spec_date', 'total_sum', 'vat_rate', 'vat_sum'];
/** Договор прошлого года: по его дате ставка была бы 20 %. */
const CONTRACT_2025 = '2025-11-01';

async function ownWorld(): Promise<FormsWorld> {
  const world = await buildFormsWorld(THREAD);
  world.deps.files.put(TEMPLATE, encode('полный договор'), 1);
  world.forms.appendix = { text: APPENDIX, placeholders: LABELS };
  return world;
}

const runOwn = (world: FormsWorld, document = contract(), templatePath = TEMPLATE) =>
  sendSpecification.execute({ templatePath, document }, world.deps, world.context());

const runFile = (world: FormsWorld, input: Record<string, unknown> = {}) =>
  sendSpecificationFromFile.execute(
    sendSpecificationFromFile.inputSchema.parse({ lines: LINES, ...input }) as never,
    world.deps,
    world.context(),
  );

async function fileWorld(uploads = [OLD]): Promise<FormsWorld> {
  const world = await buildFormsWorld(THREAD, uploads);
  await world.say(SAID);
  return world;
}

describe('спецификация по нашему шаблону', () => {
  test('уходит только приложение, а не договор, и список считает пропуски', async () => {
    const world = await ownWorld();
    expect((await runOwn(world)).status).toBe('sent');
    expect(world.forms.extracted).toEqual(['полный договор']);
    const [file] = world.chat.files(THREAD);
    expect(file?.name).toStartWith('Спецификация_');
    const text = decode(file?.content ?? new Uint8Array());
    expect(text).not.toContain('полный договор');
    // Номер и дату отдельной спецификации код не угадывает (у нового договора было бы «№ 1»).
    expect(text).toContain('№ [ЗАПОЛНИТЬ: номер спецификации] от [ЗАПОЛНИТЬ: дата спецификации]');
    expect(text).toContain('к договору 103/11');
    const [report] = world.chat.texts(THREAD);
    // Без даты спецификации нет и ставки НДС: сумма НДС тоже остаётся маркером.
    expect(report).toContain('Осталось заполнить (3):');
    expect(report).toContain('- номер спецификации\n- дата спецификации\n- сумма НДС');
    expect(report).toContain('- позиции (1)');
    // Пропуски остального договора к спецификации не относятся.
    expect(report).not.toContain('вариант оплаты');
  });

  test('названные номер и дата попадают в файл и в «заполнено»', async () => {
    const world = await ownWorld();
    await runOwn(world, contract({ spec_number: '3', spec_date: '2026-12-05' }));
    const [file] = world.chat.files(THREAD);
    expect(decode(file?.content ?? new Uint8Array())).toContain('№ 3 от «5» декабря 2026 года');
    expect(world.chat.texts(THREAD)[0]).toContain('Осталось заполнить: пустых мест код не нашёл');
  });

  /** Текст файла и список по приложению со ставкой НДС. */
  async function vatSpecification(document: ReturnType<typeof contract>) {
    const world = await ownWorld();
    world.forms.appendix = { text: VAT_APPENDIX, placeholders: VAT_LABELS };
    expect((await runOwn(world, document)).status).toBe('sent');
    const [file] = world.chat.files(THREAD);
    const [report = ''] = world.chat.texts(THREAD);
    return { text: decode(file?.content ?? new Uint8Array()), report };
  }

  test('НДС по дате спецификации: договор 2025, спецификация 2026 - 22 %', async () => {
    const { text, report } = await vatSpecification(
      contract({ spec_date: '15.01.2026' }, CONTRACT_2025),
    );
    expect(text).toContain('НДС 22%: 21.64');
    expect(text).not.toContain('20%');
    expect(report).toContain('Осталось заполнить: пустых мест код не нашёл');
  });

  test.each([
    ['31.12.2025', 'НДС 20%: 20'],
    ['01.01.2026', 'НДС 22%: 21.64'],
  ])('граница ставок: спецификация %s', async (specDate, expected) => {
    const { text } = await vatSpecification(contract({ spec_date: specDate }, CONTRACT_2025));
    expect(text).toContain(expected);
  });

  test('без даты спецификации на месте НДС пометка: не ставка договора и не прочерк', async () => {
    // Дата словами код не разбирает: это тоже «нет даты», а не повод взять дату договора.
    for (const fields of [{}, { spec_date: '15 января 2026' }]) {
      const { text, report } = await vatSpecification(contract(fields, CONTRACT_2025));
      expect(text).toContain('НДС [ЗАПОЛНИТЬ: ставка НДС]%: [ЗАПОЛНИТЬ: сумма НДС]');
      expect(text).not.toContain('20%');
      expect(text).not.toContain('—');
      expect(report).toContain('- ставка НДС\n- сумма НДС');
    }
  });

  test('повтор хода не шлёт файл и список дважды', async () => {
    const world = await ownWorld();
    await runOwn(world);
    await runOwn(world);
    expect(world.chat.files(THREAD)).toHaveLength(1);
    expect(world.chat.texts(THREAD)).toHaveLength(1);
  });

  test('нет шаблона для типа продукции, NDA и чужой шаблон: файла нет', async () => {
    const world = await ownWorld();
    for (const path of ['Шаблон_услуги.docx', NDA]) {
      const result = await runOwn(world, contract(), path);
      expect(result.status).toBe('no_template');
      expect(result.message).toContain('спецификации нет');
    }
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });

  test('при DOCUMENTS_ENABLED_KINDS=contract работает, без contract - отказ', async () => {
    const world = await ownWorld();
    const only = { ...world, deps: { ...world.deps, enabledKinds: ['contract'] as const } };
    expect((await runOwn(only as FormsWorld)).status).toBe('sent');
    const off = { ...world, deps: { ...world.deps, enabledKinds: ['invoice'] as const } };
    expect((await runOwn(off as FormsWorld)).status).toBe('kind_disabled');
    // Другой вид вместе со спецификацией не включается.
    const invoice = buildDocument({ kind: 'invoice' });
    await expect(runOwn(only as FormsWorld, invoice)).rejects.toThrow('отключён');
    expect(world.chat.files(THREAD)).toHaveLength(1);
  });

  test('старый сервис и сломанный шаблон: понятный ответ, файла нет', async () => {
    const world = await ownWorld();
    world.forms.error = new DocumentFormRefusedError('service_outdated');
    expect((await runOwn(world)).message).toContain('пока недоступны');
    world.forms.error = new DocumentFormRefusedError('appendix_not_found');
    const broken = await runOwn(world);
    expect(broken.status).toBe('refused');
    expect(broken.message).not.toContain('sendSpecification');
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });

  test('плановый запуск и вызов другим агентом не допускаются', async () => {
    const world = await ownWorld();
    const input = { templatePath: TEMPLATE, document: contract() };
    for (const overrides of [
      { initiator: { kind: 'scheduler' } as never },
      { mode: 'call' as const, depth: 1 },
    ]) {
      const call = sendSpecification.execute(input, world.deps, world.context(overrides));
      await expect(call).rejects.toThrow();
    }
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });
});

describe('спецификация по присланному договору', () => {
  test('суммы, НДС и пропись считает код, остатки прежнего договора названы', async () => {
    const world = await fileWorld();
    world.forms.refill = {
      gaps: ['артикул'],
      kept: ['Доставка: склад 5'],
      keptTotal: 3,
      imagesRemoved: 1,
    };
    const result = await runFile(world, {
      specNumber: '3',
      specDate: '05.12.2026',
      contractNumber: '103/11',
      total: 5000,
    });
    expect(result.status).toBe('sent');
    const [sent] = world.forms.refills;
    expect(sent?.total.replace(/\s/gu, ' ')).toBe('5 000,00');
    expect(sent?.totalText.replace(/\s/gu, ' ')).toBe('5 000 (Пять тысяч) рублей 00 копеек');
    expect(sent?.totalWords).toBe('Пять тысяч рублей 00 копеек');
    expect(sent?.vatRate).toBe('22');
    expect(sent?.vatSum).toBe('901,64');
    expect(sent?.contractDate).toBeUndefined();
    const [report] = world.chat.texts(THREAD);
    expect(report).toContain('[B]Осталось заполнить (1):[/B]\n- артикул');
    expect(report).toContain('осталось из присланного файла: «Доставка: склад 5»');
    expect(report).toContain('и ещё таких строк из присланного файла: 2');
    expect(report).toContain('стороны, реквизиты и остальной текст взяты из присланного файла');
  });

  test('пустые места готового файла названы, маркер сервиса дважды не посчитан', async () => {
    const world = await fileWorld();
    const place = { id: 'p', kind: 'marker', current: '', options: [] };
    const fields = ['артикул', 'подпись', 'подпись'].map((label) => ({ ...place, label }));
    world.forms.form = { ...world.forms.form, fields };
    world.forms.refill = { gaps: ['артикул', 'срок'] };
    await runFile(world);
    expect(world.chat.texts(THREAD)[0]).toContain(
      '[B]Осталось заполнить (4):[/B]\n- срок\n- артикул\n- подпись (мест: 2)\n',
    );
  });

  test('позиции прежней сделки из самого договора и его копии не принимаются', async () => {
    const copy = { name: 'Копия.docx', text: OLD.text };
    const world = await fileWorld([OLD, copy]);
    // Текст договора прочитан: позиции отклоняет правило, а не сбой чтения.
    const texts = await chatFileTexts(world.deps, THREAD, undefined);
    expect(texts.map((file) => file.text)).toEqual([OLD.text]);
    const lines = [{ name: 'Кружка старая', quantity: 7, unitPrice: 999 }];
    const result = await runFile(world, { lines, fileName: copy.name });
    expect(result.status).toBe('not_confirmed');
    expect(result.message).toContain('строка 1: наименование; строка 1: количество');
    expect(world.forms.refills).toEqual([]);
  });

  test('позиции из другого файла чата принимаются, номер договора из него - нет', async () => {
    const offer = { name: 'КП.txt', text: 'Договор № 777. Плед 4 штуки по 1 200,50' };
    const world = await fileWorld([OLD, offer]);
    const lines = [{ name: 'Плед', quantity: 4, unitPrice: 1200.5 }];
    expect((await runFile(world, { lines })).status).toBe('sent');
    const foreign = await runFile(world, { lines, contractNumber: '777' });
    expect(foreign.status).toBe('not_confirmed');
    expect(foreign.message).toContain('номер договора');
  });

  test('итог или сумма строки не сошлись с позициями: файла нет', async () => {
    const world = await fileWorld();
    const total = await runFile(world, { total: 5001 });
    expect(total.status).toBe('total_mismatch');
    expect(total.message.replace(/\s/gu, ' ')).toContain('5 000,00, а указано 5 001,00');
    const row = await runFile(world, { lines: [{ ...LINES[0], sum: 1 }] });
    expect(row.status).toBe('total_mismatch');
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });

  test('без даты спецификации ставка НДС не угадывается', async () => {
    const world = await fileWorld();
    await runFile(world);
    expect(world.forms.refills[0]?.vatRate).toBeUndefined();
    expect(world.forms.refills[0]?.vatSum).toBeUndefined();
  });

  test('форма не распознана: отказ с предложением нашего шаблона, без подмены', async () => {
    const world = await fileWorld();
    world.forms.error = new DocumentFormRefusedError('items_table_not_found');
    const result = await runFile(world);
    expect(result).toMatchObject({ status: 'refused', reason: 'items_table_not_found' });
    expect(result.message).toContain('sendSpecification');
    expect(result.message).toContain('не угадывай');
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });

  test.each([
    ['unsupported_format', 'не заполняется'],
    ['macros_not_allowed', 'макросы'],
    ['tracked_changes', 'непринятые правки'],
    ['service_outdated', 'пока недоступны'],
  ] as const)('отказ %s объясняется, файл не уходит', async (reason, text) => {
    const world = await fileWorld();
    world.forms.error = new DocumentFormRefusedError(reason);
    expect((await runFile(world)).message).toContain(text);
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });

  test('повтор хода не шлёт файл дважды, чужой тред файла не видит', async () => {
    const world = await fileWorld();
    await runFile(world);
    await runFile(world);
    expect(world.chat.files(THREAD)).toHaveLength(1);
    const input = sendSpecificationFromFile.inputSchema.parse({ lines: LINES });
    const foreign = await sendSpecificationFromFile.execute(
      input as never,
      world.deps,
      world.context({ threadId: 'documents/u-other' }),
    );
    expect(foreign.status).toBe('no_file');
  });

  test('при выключенных договорах недоступна', async () => {
    const world = await fileWorld();
    const off = { ...world, deps: { ...world.deps, enabledKinds: ['closing'] as const } };
    expect((await runFile(off as FormsWorld)).status).toBe('kind_disabled');
  });
});
