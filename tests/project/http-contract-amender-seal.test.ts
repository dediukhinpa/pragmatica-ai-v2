import { describe, expect, test } from 'bun:test';
import { HttpContractAmender } from '../../src/kit/adapters/http/http-contract-amender';
import { SellerSealRefusedError } from '../../src/kit/domain/errors.owned';
import type { FetchFn } from '@business-ai/adapters';

/**
 * Адаптер `/docx/remove-seal` («М.П.» поставщика): ответ читается, отказы сервиса и 404
 * (образ documents старее app) становятся понятной причиной. Сеть не используется.
 */

const BASE = 'http://documents.test';

function fakeFetch(status: number, body: unknown, urls: string[]): FetchFn {
  return (async (url: unknown) => {
    urls.push(String(url));
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as FetchFn;
}

const bytes = new TextEncoder().encode('шаблон');

describe('HttpContractAmender.removeSellerSeal', () => {
  test('успех: новые байты и числа; без отметки поставщика - исходные байты', async () => {
    const urls: string[] = [];
    const amender = new HttpContractAmender({
      baseUrl: BASE,
      fetchFn: fakeFetch(
        200,
        {
          file_name: 'template.docx',
          mime_type: 'x',
          content_base64: Buffer.from('новый').toString('base64'),
          removed: 2,
          customer: 2,
          unchanged: false,
        },
        urls,
      ),
    });
    const out = await amender.removeSellerSeal({ bytes });
    expect(new TextDecoder().decode(out.bytes)).toBe('новый');
    expect([out.removed, out.customer, out.unchanged]).toEqual([2, 2, false]);
    expect(urls).toEqual([`${BASE}/docx/remove-seal`]);
    const same = new HttpContractAmender({
      baseUrl: BASE,
      fetchFn: fakeFetch(
        200,
        { content_base64: '', removed: 0, customer: 1, unchanged: true },
        [],
      ),
    });
    expect((await same.removeSellerSeal({ bytes })).bytes).toBe(bytes);
  });

  test('404 - service_outdated, 422 с кодом - причина сервиса', async () => {
    const cases: Array<[number, unknown, string]> = [
      [404, { detail: 'Not Found' }, 'service_outdated'],
      [422, { detail: { error: 'seal_ambiguous' } }, 'seal_ambiguous'],
      [422, { detail: { error: 'seal_left' } }, 'seal_left'],
    ];
    for (const [status, body, reason] of cases) {
      const fetchFn = fakeFetch(status, body, []);
      const amender = new HttpContractAmender({ baseUrl: BASE, fetchFn });
      const error = await amender.removeSellerSeal({ bytes }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SellerSealRefusedError);
      expect((error as SellerSealRefusedError).reason).toBe(
        reason as SellerSealRefusedError['reason'],
      );
    }
  });
});
