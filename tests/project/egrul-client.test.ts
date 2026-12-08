import { describe, expect, test } from 'bun:test';

import {
  EGRUL_MIN_INTERVAL_MS,
  EGRUL_PAUSE_MS,
  EgrulClient,
  egrulDirectorOf,
} from '../../src/egrul-client';
import {
  REGISTRY_HTTP_FAILURE,
  createRegistryHttp,
  type PinnedRequest,
  type RegistryHttpRequest,
  type RegistryHttpResponse,
} from '../../src/registry-http';
import { directorOfLabelled } from '../../src/registry-people';

/** Клиент ЕГРЮЛ на вымышленных ответах: ИНН, люди и названия выдуманы. */

const INN = '7700000001';
const DIRECTOR = 'Руководов Иван Петрович';
const TOKEN = 'TOKEN1';

const row = (fields: Record<string, string>) => ({
  i: INN,
  k: 'ul',
  n: 'ООО "ВЫМЫСЕЛ"',
  ...fields,
});

interface FakeSite {
  calls: RegistryHttpRequest[];
  http(request: RegistryHttpRequest): Promise<RegistryHttpResponse>;
}

/** Сайт ЕГРЮЛ: ответы по очереди на поиск и результат. */
function fakeSite(
  search: () => RegistryHttpResponse,
  result: () => RegistryHttpResponse,
): FakeSite {
  const calls: RegistryHttpRequest[] = [];
  return {
    calls,
    async http(request) {
      calls.push(request);
      if (request.url.endsWith('/robots.txt')) return { status: 404, headers: {}, body: '' };
      return request.method === 'POST' ? search() : result();
    },
  };
}

const json = (body: unknown, status = 200): RegistryHttpResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const okSearch = () => json({ t: TOKEN, captchaRequired: false });

function client(site: FakeSite, clock = { now: 0 }): EgrulClient {
  return new EgrulClient({
    http: (request) => site.http(request),
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
  });
}

describe('разбор ответа ЕГРЮЛ', () => {
  test('руководитель с подписью из списка ролей, в том числе составной', () => {
    for (const label of ['ГЕНЕРАЛЬНЫЙ ДИРЕКТОР', 'ПРЕЗИДЕНТ, ПРЕДСЕДАТЕЛЬ ПРАВЛЕНИЯ', 'ДИРЕКТОР']) {
      const body = { rows: [row({ g: `${label}: ${DIRECTOR}` })] };
      expect(egrulDirectorOf(body, INN)).toEqual({ status: 'found', directors: [DIRECTOR] });
    }
  });

  test('управляющий, ликвидатор, врио, неполное имя и два лица - не руководитель', () => {
    const heads = [
      `УПРАВЛЯЮЩИЙ: ${DIRECTOR}`,
      `ГЛАВНЫЙ БУХГАЛТЕР: ${DIRECTOR}`,
      `ПРЕДСЕДАТЕЛЬ СОВЕТА ДИРЕКТОРОВ: ${DIRECTOR}`,
      `ЛИКВИДАТОР: ${DIRECTOR}`,
      `ВРЕМЕННО ИСПОЛНЯЮЩИЙ ОБЯЗАННОСТИ ГЕНЕРАЛЬНОГО ДИРЕКТОРА: ${DIRECTOR}`,
      'ГЕНЕРАЛЬНЫЙ ДИРЕКТОР: Руководов И.П.',
      'ГЕНЕРАЛЬНЫЙ ДИРЕКТОР: Руководов Иван',
      `ГЕНЕРАЛЬНЫЙ ДИРЕКТОР: ${DIRECTOR}, ПРЕЗИДЕНТ: Главов Пётр Ильич`,
      'УПРАВЛЯЮЩАЯ ОРГАНИЗАЦИЯ: ООО "УПРАВЛЯЙКА"',
    ];
    for (const g of heads) {
      expect(egrulDirectorOf({ rows: [row({ g })] }, INN)).toEqual({
        status: 'found',
        directors: [],
        reject: 'not_director',
      });
    }
  });

  test('чужой ИНН, предприниматель, прекращённое юрлицо - не найдено', () => {
    const g = `ГЕНЕРАЛЬНЫЙ ДИРЕКТОР: ${DIRECTOR}`;
    expect(egrulDirectorOf({ rows: [row({ g, i: '7700000002' })] }, INN).status).toBe(
      'not_found',
    );
    expect(egrulDirectorOf({ rows: [row({ g, k: 'fl' })] }, INN).status).toBe('not_found');
    expect(egrulDirectorOf({ rows: [row({ g, e: '01.02.2020' })] }, INN).status).toBe(
      'not_found',
    );
    expect(egrulDirectorOf({ rows: [] }, INN).status).toBe('not_found');
  });

  test('две действующие записи с одним ИНН и строка без руководителя', () => {
    const g = `ГЕНЕРАЛЬНЫЙ ДИРЕКТОР: ${DIRECTOR}`;
    expect(egrulDirectorOf({ rows: [row({ g }), row({ g })] }, INN)).toMatchObject({
      directors: [],
      reject: 'ambiguous',
    });
    expect(egrulDirectorOf({ rows: [row({})] }, INN)).toMatchObject({ reject: 'no_head' });
    expect(egrulDirectorOf({ nothing: true }, INN).status).toBe('error');
  });

  test('подпись руководителя - один список: тот же разбор и для пары «подпись: ФИО»', () => {
    expect(directorOfLabelled('Председатель правления', DIRECTOR)).toBe(DIRECTOR);
    expect(directorOfLabelled('Бывший директор', DIRECTOR)).toBeUndefined();
  });
});

describe('клиент ЕГРЮЛ', () => {
  test('поиск POST формой с ИНН, затем результат по токену; кэш по ИНН', async () => {
    const site = fakeSite(okSearch, () => json({ rows: [row({ g: `ДИРЕКТОР: ${DIRECTOR}` })] }));
    const egrul = client(site);
    expect(await egrul.lookup(INN)).toEqual({ status: 'found', directors: [DIRECTOR] });
    const post = site.calls.find((call) => call.method === 'POST');
    expect(post?.url).toBe('https://egrul.nalog.ru/');
    expect(post?.form?.query).toBe(INN);
    expect(post?.form?.vyp3CaptchaToken).toBe('');
    expect(site.calls.at(-1)?.url).toBe(`https://egrul.nalog.ru/search-result/${TOKEN}`);
    const before = site.calls.length;
    expect(await egrul.lookup(INN)).toEqual({ status: 'found', directors: [DIRECTOR] });
    expect(site.calls.length).toBe(before);
  });

  test('не чаще одного запроса в 3 с', async () => {
    const clock = { now: 0 };
    const starts: number[] = [];
    const site = fakeSite(okSearch, () => json({ rows: [] }));
    const egrul = new EgrulClient({
      http: (request) => {
        if (!request.url.endsWith('/robots.txt')) starts.push(clock.now);
        return site.http(request);
      },
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
      },
    });
    await egrul.lookup(INN);
    await egrul.lookup('7700000003');
    const gaps = starts.slice(1).map((start, index) => start - (starts[index] ?? 0));
    expect(starts.length).toBe(4);
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(EGRUL_MIN_INTERVAL_MS);
  });

  test('капча: пауза источника, капча не заполняется, повтор - без запросов', async () => {
    const clock = { now: 0 };
    const site = fakeSite(
      () => json({ captchaRequired: true }),
      () => json({ rows: [] }),
    );
    const egrul = client(site, clock);
    expect(await egrul.lookup(INN)).toEqual({ status: 'blocked' });
    expect(egrul.paused).toBe(true);
    const before = site.calls.length;
    expect(await egrul.lookup('7700000003')).toEqual({ status: 'paused' });
    expect(site.calls.length).toBe(before);
    clock.now += EGRUL_PAUSE_MS;
    expect(egrul.paused).toBe(false);
  });

  test('403, 429 и страница вместо JSON - блокировка; 500 - сбой без паузы', async () => {
    for (const status of [403, 429]) {
      const egrul = client(fakeSite(() => json({}, status), () => json({ rows: [] })));
      expect(await egrul.lookup(INN)).toEqual({ status: 'blocked' });
    }
    const html = () => ({ status: 200, headers: {}, body: '<html>проверка</html>' });
    expect(await client(fakeSite(okSearch, html)).lookup(INN)).toEqual({ status: 'blocked' });
    const failing = client(fakeSite(() => json({}, 500), () => json({ rows: [] })));
    expect(await failing.lookup(INN)).toEqual({ status: 'error' });
    expect(failing.paused).toBe(false);
  });

  test('ИНН предпринимателя и мусор - без запросов', async () => {
    const site = fakeSite(okSearch, () => json({ rows: [] }));
    const egrul = client(site);
    expect(await egrul.lookup('770000000001')).toEqual({ status: 'skipped' });
    expect(await egrul.lookup('abc')).toEqual({ status: 'skipped' });
    expect(site.calls.length).toBe(0);
  });

  test('robots.txt запрещает или недоступен - в ЕГРЮЛ не ходим', async () => {
    for (const robots of [
      { status: 200, headers: {}, body: 'User-agent: *\nDisallow: /' },
      { status: 503, headers: {}, body: '' },
    ]) {
      const calls: string[] = [];
      const egrul = new EgrulClient({
        http: async (request) => {
          calls.push(request.url);
          return request.url.endsWith('/robots.txt') ? robots : okSearch();
        },
        sleep: async () => undefined,
      });
      expect(await egrul.lookup(INN)).toEqual({ status: 'robots' });
      expect(calls).toEqual(['https://egrul.nalog.ru/robots.txt']);
    }
  });

  test('предел запросов разового заполнения', async () => {
    let left = 1;
    const site = fakeSite(okSearch, () => json({ rows: [] }));
    const egrul = new EgrulClient({
      http: (request) => site.http(request),
      sleep: async () => undefined,
      budget: { take: () => (left -= 1) >= 0 },
    });
    expect(await egrul.lookup(INN)).toEqual({ status: 'budget' });
  });
});

describe('узкий HTTPS-клиент', () => {
  const resolver = async () => [{ address: '93.184.216.34', family: 4 as const }];
  const sent: PinnedRequest[] = [];
  const send = async (request: PinnedRequest) => {
    sent.push(request);
    return { status: 200, headers: {}, body: new TextEncoder().encode('{}') };
  };
  const http = createRegistryHttp({
    allowedHosts: new Set(['egrul.nalog.ru']),
    timeoutMs: 1000,
    maxBytes: 100,
    resolver,
    send,
  });

  test('только https, порт 443 и хосты из списка', async () => {
    for (const url of [
      'http://egrul.nalog.ru/',
      'https://egrul.nalog.ru:8443/',
      'https://user:pw@egrul.nalog.ru/',
      'https://nalog.ru.example.com/',
      'не адрес',
    ]) {
      await expect(http({ url, method: 'GET', accept: '*/*' })).rejects.toThrow(
        REGISTRY_HTTP_FAILURE.notAllowed,
      );
    }
    expect(sent.length).toBe(0);
  });

  test('служебный адрес имени - отказ до соединения', async () => {
    for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254']) {
      const guarded = createRegistryHttp({
        allowedHosts: new Set(['egrul.nalog.ru']),
        timeoutMs: 1000,
        maxBytes: 100,
        resolver: async () => [
          { address: '93.184.216.34', family: 4 },
          { address, family: 4 },
        ],
        send,
      });
      await expect(
        guarded({ url: 'https://egrul.nalog.ru/', method: 'GET', accept: '*/*' }),
      ).rejects.toThrow(REGISTRY_HTTP_FAILURE.notAllowed);
    }
    expect(sent.length).toBe(0);
  });

  test('POST уходит формой на проверенный адрес со своим User-Agent', async () => {
    const response = await http({
      url: 'https://egrul.nalog.ru/',
      method: 'POST',
      form: { query: INN },
      accept: 'application/json',
    });
    expect(response.body).toBe('{}');
    const request = sent.at(-1);
    expect(request?.address.address).toBe('93.184.216.34');
    expect(request?.body).toBe(`query=${INN}`);
    expect(request?.headers['content-type']).toContain('application/x-www-form-urlencoded');
    expect(request?.headers['accept-encoding']).toBe('identity');
    expect(request?.maxBytes).toBe(100);
  });
});

describe('отмена хода', () => {
  test('ход отменён, пока запрос ждал очереди - в ЕГРЮЛ не ходим', async () => {
    const site = fakeSite(okSearch, () => json({ rows: [] }));
    const egrul = client(site);
    const controller = new AbortController();
    controller.abort();
    await expect(egrul.lookup(INN, controller.signal)).rejects.toThrow();
    expect(site.calls.length).toBe(0);
  });
});
