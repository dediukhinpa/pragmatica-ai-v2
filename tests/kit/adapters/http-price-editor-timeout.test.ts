import { afterAll, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FileSpool, ServiceError, type FetchFn } from '@business-ai/adapters';
import { HttpPriceFileEditor } from '../../../src/kit/adapters/http/http-price-file-editor';
import { removeTempDirs, tempDir } from '@business-ai/testing';

/**
 * Срок правки прайса по размеру файла (п.11 от 08.12): файл до 100 МиБ получает прежний срок
 * (`DOCUMENTS_RENDER_TIMEOUT_MS`), больше - прежний плюс время на объём. Файлов больше 100 МиБ
 * тесты не создают: у файла с диска заявлен размер, у байтов подменена длина, сервис - заглушка,
 * которая тело не читает. Данные синтетические.
 */

afterAll(removeTempDirs);

const MIB = 1024 * 1024;
/** Прежний срок правки в тесте, мс: короче ответа заглушки. */
const BASE_MS = 40;
/** Через сколько отвечает заглушка сервиса, мс: дольше прежнего срока. */
const REPLY_AFTER_MS = 400;
/** Ровно порог: срок прежний. */
const AT_THRESHOLD = 100 * MIB;
/** Больше порога: к сроку добавляется 100 с, заглушка успевает. */
const OVER_THRESHOLD = 150 * MIB;
const EDITS = [{ row: 1, col: 1, value: 11 }];
const RESULT = new TextEncoder().encode('книга после правки');
const REPLY = {
  file_name: 'p.xlsx',
  mime_type: 'application/octet-stream',
  changed: 1,
  skipped: [],
  content_base64: Buffer.from(RESULT).toString('base64'),
};

/** Заглушка сервиса: отвечает через {@link REPLY_AFTER_MS}, если запрос не оборвали раньше. */
const slowService: FetchFn = (_url, init) =>
  new Promise<Response>((resolve, reject) => {
    const signal = init.signal;
    const timer = setTimeout(() => resolve(Response.json(REPLY)), REPLY_AFTER_MS);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

function editor(): HttpPriceFileEditor {
  return new HttpPriceFileEditor({
    baseUrl: 'http://docs.test',
    timeoutMs: BASE_MS,
    spool: new FileSpool({ dir: join(tempDir(), 'spool') }),
    fetchFn: slowService,
  });
}

/** Файл с диска с заявленным размером: сам файл маленький, заглушка тело не читает. */
function diskFile(size: number): { path: string; size: number } {
  const path = join(tempDir(), 'p.xlsx');
  writeFileSync(path, 'xlsx');
  return { path, size };
}

/** Байты с подменённой длиной: в форму уходят настоящие 4 байта, срок считается по `size`. */
function bytesClaiming(size: number): Uint8Array {
  const bytes = new TextEncoder().encode('xlsx');
  Object.defineProperty(bytes, 'byteLength', { get: () => size });
  return bytes;
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('ожидался отказ');
}

describe('правка файла с диска (editPricesFile)', () => {
  test('ровно 100 МиБ: прежний срок, медленный сервис - отказ по сроку', async () => {
    const request = { fileName: 'p.xlsx', file: diskFile(AT_THRESHOLD), edits: EDITS };
    const error = await failureOf(editor().editPricesFile(request));
    expect(error).toBeInstanceOf(ServiceError);
  });

  test('больше 100 МиБ: срок вырос, тот же сервис успевает', async () => {
    const request = { fileName: 'p.xlsx', file: diskFile(OVER_THRESHOLD), edits: EDITS };
    const edited = await editor().editPricesFile(request);
    expect(edited.changed).toBe(1);
    expect(edited.file.size).toBe(RESULT.length);
    await edited.file.dispose();
  });
});

describe('правка байтов (editPrices)', () => {
  test('ровно 100 МиБ: прежний срок, медленный сервис - отказ по сроку', async () => {
    const request = { fileName: 'p.xlsx', bytes: bytesClaiming(AT_THRESHOLD), edits: EDITS };
    const error = await failureOf(editor().editPrices(request));
    expect(error).toBeInstanceOf(ServiceError);
  });

  test('больше 100 МиБ: срок вырос, тот же сервис успевает', async () => {
    const request = { fileName: 'p.xlsx', bytes: bytesClaiming(OVER_THRESHOLD), edits: EDITS };
    const edited = await editor().editPrices(request);
    expect(edited.changed).toBe(1);
    expect(edited.bytes).toEqual(RESULT);
  });
});
