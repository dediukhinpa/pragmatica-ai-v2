import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DocumentFormRefusedError,
  HttpDocumentFormsClient,
} from '../../src/document-forms-client';
import { fillForm, showFormFields } from '../../src/form-tools';
import { findEmptyPlaces } from '../../src/form-scan';
import { sendSpecificationFromFile } from '../../src/specification-tools';
import { buildFormsWorld, encode, type FormsWorld } from './document-forms-support';

/**
 * Сквозная проверка п.11 с настоящим сервисом документов: настоящий клиент и инструменты,
 * подставные только чат и модель. Запускает `tools/test-documents-contract.sh`; без его
 * окружения набор пропускается. Файлы синтетические.
 */

const baseUrl = process.env['DOCUMENTS_CONTRACT_URL'] ?? '';
const fixturesDir = process.env['DOCUMENTS_CONTRACT_FIXTURES'] ?? '';
const expectMissing = process.env['DOCUMENTS_CONTRACT_EXPECT'] === 'missing';
const enabled = baseUrl !== '' && fixturesDir !== '';
const THREAD = 'documents/u-e2e';
const TIMEOUT_MS = 60_000;
const OLD_DEAL = 'Договор 55.docx';
/** Сколько байтов оставить от docx, чтобы архив оборвался. */
const TRUNCATED_BYTES = 2000;

const client = (): HttpDocumentFormsClient =>
  new HttpDocumentFormsClient({ baseUrl, timeoutMs: TIMEOUT_MS });
const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(fixturesDir, name)));

/** Мир теста с настоящим клиентом; файл чата - байты фикстуры. */
async function realWorld(name: string, source: string, said: string): Promise<FormsWorld> {
  const world = await buildFormsWorld(THREAD, [{ name, text: '', bytes: fixture(source) }]);
  world.deps.documentForms = client();
  await world.say(said);
  return world;
}

/** Строки раздела «Осталось заполнить». */
function remainingOf(report: string): string[] {
  const start = report.indexOf('Осталось заполнить');
  const lines = report.slice(start).split('\n').slice(1);
  const end = lines.findIndex((line) => !line.startsWith('- '));
  return lines.slice(0, end);
}

describe.skipIf(!enabled || expectMissing)('спецификации и формы с сервисом документов', () => {
  test('из шаблона вырезается одно приложение № 1, ТЗ и договор не попадают', async () => {
    for (const variant of ['ready', 'contract'] as const) {
      const bytes = fixture(`spec-template-${variant}.docx`);
      const appendix = await client().extractAppendix({ fileName: 'a.docx', bytes, number: 1 });
      expect(appendix.placeholders).toContain('spec_number');
      expect(appendix.placeholders).toContain('items.name');
      expect(appendix.placeholders).not.toContain('tz_number');
      const own = variant === 'ready' ? 'delivery_days' : 'production_days';
      expect(appendix.placeholders).toContain(own);
      // Вариант передачи товара - управляющая метка: без него его пропуск потерялся бы.
      expect(appendix.placeholders.includes('delivery_variant')).toBe(variant === 'ready');
    }
  });

  test('форма прежнего договора: остатки названы, место названо один раз', async () => {
    const world = await realWorld(OLD_DEAL, 'old-deal.docx', 'термос 10 штук по 500');
    const input = sendSpecificationFromFile.inputSchema.parse({
      lines: [{ name: 'термос', quantity: 10, unitPrice: 500 }],
    });
    const result = await sendSpecificationFromFile.execute(
      input as never,
      world.deps,
      world.context(),
    );
    expect(result.status).toBe('sent');
    expect(world.chat.files(THREAD)).toHaveLength(1);
    const [report = ''] = world.chat.texts(THREAD);
    const remaining = remainingOf(report);
    expect(report).not.toContain('может быть неполным');
    expect(report).toContain('прежних наименований в тексте условий: 1');
    expect(report).toContain('осталось из присланного файла: «Доверенность № 12 от 01.01.2025»');
    // Число в заголовке равно числу пустых мест в готовом файле: повторов и пропусков нет.
    const [file] = world.chat.files(THREAD);
    const places = await findEmptyPlaces(
      client(),
      {
        fileName: file?.name ?? '',
        mimeType: file?.mimeType ?? '',
        bytes: file?.content ?? new Uint8Array(),
      },
      undefined,
    );
    expect(places.labels.length).toBeGreaterThan(0);
    expect(report).toContain(`Осталось заполнить (${places.labels.length}):`);
    expect(remaining).toHaveLength(new Set(places.labels).size);
    // Прежние номер, дата и ставка стали пустыми местами, а не остались в файле.
    for (const label of ['номер договора', 'дата спецификации', 'ставка НДС']) {
      expect(places.labels).toContain(label);
    }
  });

  test.each([
    ['form.docx', 'Наименование'],
    ['form.xlsx', 'Заказчик'],
  ])('форма %s: поля видны, значение записано, список точный', async (name, label) => {
    const world = await realWorld(`Анкета.${name.split('.').pop()}`, name, 'впиши Ромашка');
    const shown = await showFormFields.execute({}, world.deps, world.context());
    expect(shown.status).toBe('ok');
    expect(JSON.stringify(shown)).not.toContain('Россия');
    const field = shown.fields?.find((item) => item.label.startsWith(label));
    expect(field).toBeDefined();
    const values = [{ id: field?.id ?? '', label: field?.label ?? '', value: 'Ромашка' }];
    const result = await fillForm.execute({ values }, world.deps, world.context());
    expect(result.status).toBe('sent');
    const [report = ''] = world.chat.texts(THREAD);
    expect(report).toContain('Заполнено (1):');
    expect(remainingOf(report)).not.toContain(`- ${field?.label}`);
    // Независимая проверка готового файла: места в нём стало ровно на одно меньше.
    const [file] = world.chat.files(THREAD);
    const after = await client().formFields({
      fileName: file?.name ?? '',
      bytes: file?.content ?? new Uint8Array(),
    });
    expect(after.fields).toHaveLength((shown.fields?.length ?? 0) - 1);
    expect(after.fields.some((item) => item.label === field?.label)).toBe(false);
  });

  test('PDF, неизвестный формат и оборванный файл: отказ, а не сбой', async () => {
    const cases = [
      ['Анкета.pdf', encode('%PDF-1.7'), 'pdf_not_fillable'],
      ['Анкета.txt', encode('просто текст'), 'unsupported_format'],
      // Оборванный архив по содержимому уже не docx: об этом говорит текст отказа.
      ['Анкета.docx', fixture('form.docx').slice(0, TRUNCATED_BYTES), 'unsupported_format'],
    ] as const;
    for (const [fileName, bytes, reason] of cases) {
      const call = client().formFields({ fileName, bytes });
      const error = await call.then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(DocumentFormRefusedError);
      expect((error as DocumentFormRefusedError).reason).toBe(reason);
    }
  });
});

describe.skipIf(!enabled || !expectMissing)('старый сервис документов без новых ручек', () => {
  test('отказ service_outdated, а не сбой', async () => {
    const call = client().formFields({ fileName: 'a.docx', bytes: fixture('form.docx') });
    await expect(call).rejects.toMatchObject({ reason: 'service_outdated' });
  });
});
