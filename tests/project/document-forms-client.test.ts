import { describe, expect, test } from 'bun:test';
import {
  DOCUMENT_FORM_REFUSALS,
  DocumentFormRefusedError,
  HttpDocumentFormsClient,
} from '../../src/document-forms-client';

/** Клиент ручек спецификаций и форм: запросы, ответы и каждый отказ. Данные синтетические. */

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const SOURCE = { fileName: 'Договор.docx', bytes: new Uint8Array([1, 2, 3]) };
const FILE = {
  file_name: 'Итог.docx',
  mime_type: DOCX,
  content_base64: Buffer.from('итог').toString('base64'),
};
/** Отказы, которые клиент выводит из статуса, а не из кода сервиса. */
const DERIVED = ['damaged_file', 'file_too_large', 'service_outdated'];
const CODED = DOCUMENT_FORM_REFUSALS.filter((code) => !DERIVED.includes(code));

interface Sent {
  path: string;
  params: Record<string, unknown>;
}

/** Клиент с подменой сети: отвечает заданным телом и запоминает запросы. */
function clientWith(status: number, body: unknown, sent: Sent[] = []): HttpDocumentFormsClient {
  const fetchFn = async (url: unknown, init?: { body?: unknown }): Promise<Response> => {
    const form = init?.body;
    const raw = form instanceof FormData ? form.get('params') : null;
    const text = raw instanceof Blob ? await raw.text() : String(raw ?? '{}');
    sent.push({
      path: new URL(String(url)).pathname,
      params: JSON.parse(text) as Record<string, unknown>,
    });
    return Response.json(body, { status });
  };
  return new HttpDocumentFormsClient({
    baseUrl: 'http://documents.test/',
    fetchFn: fetchFn as never,
  });
}

/** Причина отказа вызова; вызов без отказа - ошибка теста. */
async function refusalOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof DocumentFormRefusedError) return error.reason;
    throw error;
  }
  throw new Error('ожидался отказ');
}

describe('HttpDocumentFormsClient: успех', () => {
  test('extractAppendix отдаёт файл и метки приложения', async () => {
    const sent: Sent[] = [];
    const client = clientWith(200, { ...FILE, appendix_number: 1, placeholders: ['total'] }, sent);
    const result = await client.extractAppendix({ ...SOURCE, number: 1 });
    expect(sent).toEqual([
      { path: '/docx/appendix-extract', params: { file_name: 'Договор.docx', number: 1 } },
    ]);
    expect(result.placeholders).toEqual(['total']);
    expect(new TextDecoder().decode(result.bytes)).toBe('итог');
  });

  test('refillSpecification не шлёт незаданные поля и читает отчёт', async () => {
    const sent: Sent[] = [];
    const client = clientWith(
      200,
      {
        ...FILE,
        appendix_number: null,
        converted_from: 'rtf',
        filled: ['позиции'],
        gaps: ['дата спецификации'],
        not_placed: ['сумма НДС'],
        kept: ['Доставка: склад 5'],
        kept_total: 4,
        old_items_removed: 2,
        old_names_left: 1,
        images_kept: 1,
        images_removed: 2,
        hidden_removed: 3,
        choices_kept: 0,
      },
      sent,
    );
    const result = await client.refillSpecification({
      ...SOURCE,
      lines: [{ name: 'Кружка', quantity: '2', unitPrice: '10,00', lineSum: '20,00' }],
      total: '20,00',
      totalText: '20 (Двадцать) рублей 00 копеек',
      totalWords: 'Двадцать рублей 00 копеек',
      specNumber: '7',
    });
    expect(sent[0]?.path).toBe('/docx/spec-refill');
    expect(sent[0]?.params).toEqual({
      file_name: 'Договор.docx',
      lines: [{ name: 'Кружка', quantity: '2', unit_price: '10,00', line_sum: '20,00' }],
      total: '20,00',
      total_text: '20 (Двадцать) рублей 00 копеек',
      total_words: 'Двадцать рублей 00 копеек',
      spec_number: '7',
    });
    expect(result).toMatchObject({ convertedFrom: 'rtf', keptTotal: 4, imagesRemoved: 2 });
    expect(result.gaps).toEqual(['дата спецификации']);
  });

  test('formFields: пустые current и options не становятся null', async () => {
    const client = clientWith(200, {
      format: 'docx',
      converted_from: null,
      fields: [{ id: 'f1', label: 'ИНН', kind: 'blank', current: null, options: null }],
      occupied: [],
      unsupported: { signature: 1 },
      truncated: true,
    });
    const result = await client.formFields(SOURCE);
    expect(result.fields).toEqual([
      { id: 'f1', label: 'ИНН', kind: 'blank', current: '', options: [] },
    ]);
    expect(result).toMatchObject({ truncated: true, unsupported: { signature: 1 } });
  });

  test('fillForm: замена идёт с прежним значением, без файла в ответе файла нет', async () => {
    const sent: Sent[] = [];
    const answer = {
      file_name: 'Форма.xlsx',
      mime_type: 'application/xlsx',
      format: 'xlsx',
      converted_from: null,
      filled: [],
      skipped: [{ id: 'f1', label: 'ИНН', reason: 'not_empty' }],
      remaining: [{ id: 'f2', label: 'КПП' }],
      unsupported: {},
      truncated: false,
    };
    const result = await clientWith(200, answer, sent).fillForm({
      ...SOURCE,
      values: [{ id: 'f1', label: 'ИНН', value: '2', replaceCurrent: '1' }],
    });
    expect(sent[0]?.params['values']).toEqual([
      { id: 'f1', label: 'ИНН', value: '2', replace_current: '1' },
    ]);
    expect(result.file).toBeUndefined();
    expect(result.remaining).toEqual(['КПП']);
  });
});

describe('HttpDocumentFormsClient: отказы', () => {
  test.each([...CODED])('код сервиса %s доходит как причина', async (code) => {
    const status = code === 'spool_unavailable' ? 503 : 422;
    const client = clientWith(status, { detail: { error: code } });
    expect(await refusalOf(client.formFields(SOURCE))).toBe(code);
  });

  test('404 старого образа - service_outdated у всех четырёх ручек', async () => {
    const client = clientWith(404, { detail: 'Not Found' });
    const calls = [
      client.extractAppendix({ ...SOURCE, number: 1 }),
      client.refillSpecification({
        ...SOURCE,
        lines: [{ name: 'Кружка', quantity: '1', unitPrice: '1,00', lineSum: '1,00' }],
        total: '1,00',
        totalText: '1 (Один) рубль 00 копеек',
        totalWords: 'Один рубль 00 копеек',
      }),
      client.formFields(SOURCE),
      client.fillForm({ ...SOURCE, values: [{ id: 'f1', label: 'ИНН', value: '1' }] }),
    ];
    for (const call of calls) expect(await refusalOf(call)).toBe('service_outdated');
  });

  test('413, повреждённый файл и ошибка схемы различаются', async () => {
    const reason = (status: number, body: unknown): Promise<string> =>
      refusalOf(clientWith(status, body).formFields(SOURCE));
    expect(await reason(413, { detail: 'слишком большой' })).toBe('file_too_large');
    expect(await reason(422, { detail: 'файл повреждён' })).toBe('damaged_file');
    expect(await reason(422, { detail: [{ loc: ['body'], msg: 'x' }] })).toBe('bad_request');
  });

  test('503 без кода и неполный ответ - обычный сбой, а не отказ', async () => {
    for (const [status, body] of [[503, { detail: 'перезапуск' }], [200, { fields: 1 }]] as const) {
      const failed = await clientWith(status, body)
        .formFields(SOURCE)
        .catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(Error);
      expect(failed).not.toBeInstanceOf(DocumentFormRefusedError);
    }
  });
});
