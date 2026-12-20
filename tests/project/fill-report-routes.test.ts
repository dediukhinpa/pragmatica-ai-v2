import { afterAll, describe, expect, test } from 'bun:test';
import { amendCounterpartyContract } from '../../src/agents/documents/amend-counterparty-contract';
import { handoffForReview } from '../../src/agents/documents/handoff-for-review';
import { saveDocument } from '../../src/agents/documents/save-document';
import { withUndelivered, configureFillReportGuard } from '../../src/assembly/fill-report-guard';
import { DocumentFormRefusedError } from '../../src/document-forms-client';
import { fillForm } from '../../src/form-tools';
import { sendSpecification, sendSpecificationFromFile } from '../../src/specification-tools';
import type { AmendedContract, ContractAmender } from '../../src/kit/ports/contract-amender';
import { SUPPLIER_ID, buildDocument } from '../agents/support';
import { DOCX, buildFormsWorld, encode, type FormsWorld } from './document-forms-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Список «заполнено / осталось» на всех маршрутах (п.11): доходит без участия модели, а при
 * сбое канала код дописывает его к ответу. Данные синтетические.
 */

const THREAD = 'documents/u-routes';
const TEMPLATE = '2026_МГ_Шаблон_Договора_на_поставку_контрактной_продукции.docx';
const OFFER = 'Шаблон_КП.docx';
const UPLOAD = { name: 'Договор.docx', text: 'Договор поставщика' };
const CLAIM = 'Всё отправлено.';

const contract = () =>
  buildDocument({
    kind: 'contract',
    number: '103/11',
    seller: 'МеталлТорг',
    supplierId: SUPPLIER_ID,
    issuedAt: '2026-11-01',
  });

/** Сервис правки договора: отвечает заданным итогом. */
function amenderWith(reply: Partial<AmendedContract>): ContractAmender {
  return {
    classify: async () => ({ verdict: 'supplier', reasons: [], convertedFrom: null }),
    amend: async (request) => ({
      fileName: request.fileName,
      mimeType: DOCX,
      bytes: request.bytes,
      convertedFrom: null,
      preambleFilled: false,
      customerBlockFilled: true,
      placeholdersFilled: 0,
      linesAdded: 1,
      unfilledPlaceholders: 0,
      notes: [],
      ...reply,
    }),
    readPartyBlock: async () => ({ name: '', lines: [] }),
    replaceSignatory: async ({ bytes }) => ({ bytes, found: 0, replaced: 0, unchanged: true }),
  };
}

async function routesWorld(reply: Partial<AmendedContract> = {}): Promise<FormsWorld> {
  const world = await buildFormsWorld(THREAD, [UPLOAD]);
  world.deps.files.put(
    TEMPLATE,
    encode('Договор {{number}} от {{issuedAt}}, НДС {{vat_rate}} {{vat_sum}}, {{spec_number}}'),
    1,
  );
  world.deps.files.put(OFFER, encode('КП {{number}} на {{total}}, {{unknown_label}}'), 1);
  world.deps.contractAmender = amenderWith(reply);
  world.forms.appendix = { text: '{{spec_number}}', placeholders: ['spec_number'] };
  const inn = { id: 'f1', label: 'ИНН', kind: 'blank', current: '', options: [] };
  world.forms.form = { ...world.forms.form, fields: [inn] };
  await world.say('ООО Ромашка ИНН 7701001238, термос 10 штук по 500, добавь 17/10 к номеру');
  return world;
}

const amend = (world: FormsWorld, input: Record<string, unknown> = {}) =>
  amendCounterpartyContract.execute(
    amendCounterpartyContract.inputSchema.parse({
      requisites: { name: 'ООО Ромашка', lines: ['ИНН 7701001238'] },
      ...input,
    }) as never,
    world.deps,
    world.context(),
  );

const ROUTES: Record<string, (world: FormsWorld) => Promise<unknown>> = {
  'наш договор': (world) =>
    handoffForReview.execute(
      { templatePath: TEMPLATE, document: contract() },
      world.deps,
      world.context(),
    ),
  'документ клиенту': (world) =>
    saveDocument.execute(
      { templatePath: OFFER, document: buildDocument() },
      world.deps,
      world.context(),
    ),
  'присланный договор': (world) => amend(world),
  'спецификация по нашему шаблону': (world) =>
    sendSpecification.execute(
      { templatePath: TEMPLATE, document: contract() },
      world.deps,
      world.context(),
    ),
  'спецификация по присланному договору': (world) =>
    sendSpecificationFromFile.execute(
      sendSpecificationFromFile.inputSchema.parse({
        lines: [{ name: 'термос', quantity: 10, unitPrice: 500 }],
      }) as never,
      world.deps,
      world.context(),
    ),
  'форма из чата': (world) =>
    fillForm.execute(
      { values: [{ id: 'f1', label: 'ИНН', value: '7701001238' }] },
      world.deps,
      world.context(),
    ),
};

describe.each(Object.keys(ROUTES))('маршрут: %s', (name) => {
  const route = ROUTES[name] as (world: FormsWorld) => Promise<unknown>;

  test('список доходит сразу после файла, модель в этом не участвует', async () => {
    const world = await routesWorld();
    const result = JSON.stringify(await route(world));
    const sent = world.chat.outboxOf(THREAD);
    expect(sent.map((item) => (item.file ? 'файл' : 'текст'))).toEqual(['файл', 'текст']);
    expect(world.chat.texts(THREAD)[0]).toContain('что заполнено и что осталось');
    expect(result).toContain('уже отправил');
  });

  test('канал не принял список: модель предупреждена, код дописывает его к ответу', async () => {
    configureFillReportGuard({ enabled: true });
    const world = await routesWorld();
    world.chat.failReplies = Number.MAX_SAFE_INTEGER;
    const result = JSON.stringify(await route(world));
    expect(result).toContain('не говори, что всё отправлено');
    expect(result).not.toContain('уже отправил');
    const reply = await withUndelivered(
      { threadId: THREAD, status: 'completed', output: CLAIM },
      THREAD,
      undefined,
    );
    configureFillReportGuard({ enabled: false });
    expect(reply.output).toContain('не удалось отправить отдельным сообщением');
    expect(reply.output).toContain('что заполнено и что осталось');
  });

  test('список выключен: уходит только файл, как раньше', async () => {
    const world = await routesWorld();
    world.deps.fillReport = false;
    const result = JSON.stringify(await route(world));
    expect(world.chat.outboxOf(THREAD)).toHaveLength(1);
    expect(world.chat.files(THREAD)).toHaveLength(1);
    expect(result).not.toContain('заполнено / осталось');
  });
});

describe('что попадает в список', () => {
  test('наш договор: спутник пропуска (сумма НДС) тоже назван', async () => {
    const world = await routesWorld();
    const document = { ...contract(), issuedAt: 'дата не названа' };
    await handoffForReview.execute(
      { templatePath: TEMPLATE, document },
      world.deps,
      world.context(),
    );
    const report = world.chat.texts(THREAD)[0] ?? '';
    const remaining = report.slice(report.indexOf('Осталось заполнить'));
    expect(remaining).toContain('- ставка НДС');
    expect(remaining).toContain('- сумма НДС');
    expect(report.slice(0, report.indexOf('Осталось'))).toContain('- номер договора');
  });

  test('документ клиенту: незнакомая метка шаблона не теряется', async () => {
    const world = await routesWorld();
    await ROUTES['документ клиенту']?.(world);
    expect(world.chat.texts(THREAD)[0]).toContain(
      '[B]Осталось заполнить (1):[/B]\n- unknown_label',
    );
  });

  test('присланный договор: пустые места берутся из готового файла', async () => {
    const world = await routesWorld({ notFound: ['preamble'], unfilledPlaceholders: 2 });
    await amend(world);
    const [report] = world.chat.texts(THREAD);
    expect(report).toContain('- реквизиты вписаны в сторону заказчика');
    expect(report).toContain('[B]Осталось заполнить (1):[/B]\n- ИНН');
    expect(report).toContain('не найдено в документе: наименование стороны в преамбуле');
    expect(report).toContain('пустых мест в блоке стороны: 2');
  });

  test('присланный договор: неизменённый номер не считается заполненным', async () => {
    const world = await routesWorld({ customerBlockFilled: false, numberStatus: 'not_found' });
    await amend(world, {
      requisites: undefined,
      numberOnly: true,
      numberEdit: { mode: 'append', text: '17/10' },
    });
    const [report] = world.chat.texts(THREAD);
    expect(report).toContain('Заполнено: ничего.');
    expect(report).toContain(
      '[B]Проверьте:[/B]\n- номер договора в документе не найден, не изменён',
    );
  });

  test('присланный договор: старый сервис и сбой проверки не останавливают выдачу', async () => {
    const errors: [Error, string][] = [
      [new DocumentFormRefusedError('service_outdated'), 'ещё не умеет искать пустые места'],
      [new Error('сеть'), 'проверка не выполнена'],
    ];
    for (const [error, text] of errors) {
      const world = await routesWorld();
      world.forms.error = error;
      expect((await amend(world)).status).toBe('sent');
      const [report] = world.chat.texts(THREAD);
      expect(report).toContain(text);
      expect(report).not.toContain('пустых мест код не нашёл');
    }
  });
});
