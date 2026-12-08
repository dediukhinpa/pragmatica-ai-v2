import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  HostResolver,
  HttpTransport,
  PgClient,
  PgRow,
  TransportResponse,
} from '@business-ai/adapters';

import {
  BLOCKS_TO_STOP,
  HOST_MIN_INTERVAL_MS,
  loadSuppliers,
  openPeopleFile,
  parseCheckArgs,
  renderSummary,
  runCheck,
  type PeopleRecord,
  type SupplierRow,
} from './check';
import {
  CHALLENGE_HTML,
  INN_A,
  INN_B,
  INN_BAD,
  PRIVATE_STRINGS,
  companyPage,
  formerPage,
  listorgSearchPage,
} from './fixtures';
import { CHECKO, LISTORG, listorgCompanyUrl } from './sources';

/** Ответ подставной сети. */
interface FakeAnswer {
  status: number;
  body?: string;
  location?: string;
}

const PUBLIC_ADDRESS = { address: '93.184.215.14', family: 4 as const };
const resolver: HostResolver = async () => [PUBLIC_ADDRESS];
const HTTP_OK = 200;
const HTTP_MOVED = 301;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

const checkoSearch = (inn: string): string => CHECKO.searchUrl(inn);
const listorgSearch = (inn: string): string => LISTORG.searchUrl(inn);
const CHECKO_COMPANY = 'https://checko.ru/company/romashka-test-1027700000000';
const LISTORG_COMPANY = 'https://www.list-org.com/company/222';

/** Подставная сеть: адрес -> ответ; неизвестный адрес - 404. Запоминает запросы. */
function fakeNetwork(answers: Record<string, FakeAnswer>): {
  network: HttpTransport;
  calls: string[];
} {
  const calls: string[] = [];
  const network: HttpTransport = async (request) => {
    calls.push(request.url.href);
    const answer = answers[request.url.href] ?? { status: HTTP_NOT_FOUND, body: '' };
    const body = new TextEncoder().encode(answer.body ?? '');
    const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' };
    if (answer.location !== undefined) headers['location'] = answer.location;
    const response: TransportResponse = {
      status: answer.status,
      headers,
      body: (async function* bodyOf(): AsyncGenerator<Uint8Array> {
        if (body.length > 0) yield body;
      })(),
      close: () => undefined,
    };
    return response;
  };
  return { network, calls };
}

/** Без пауз: часы стоят, ожидание мгновенное. */
const NO_WAIT = { minIntervalMs: 0 };

/** Обе страницы находятся, люди есть. */
function happyAnswers(): Record<string, FakeAnswer> {
  return {
    [checkoSearch(INN_A)]: { status: HTTP_MOVED, location: CHECKO_COMPANY },
    [CHECKO_COMPANY]: { status: HTTP_OK, body: companyPage(INN_A) },
    [listorgSearch(INN_A)]: { status: HTTP_OK, body: listorgSearchPage() },
    [LISTORG_COMPANY]: { status: HTTP_OK, body: companyPage(INN_A) },
  };
}

describe('поиск адреса страницы', () => {
  test('list-org: пункт списка с тем же ИНН, а не первый', () => {
    const url = listorgCompanyUrl(listorgSearchPage(), listorgSearch(INN_A), INN_A);
    expect(url).toBe(LISTORG_COMPANY);
    expect(listorgCompanyUrl(listorgSearchPage(), listorgSearch(INN_A), INN_BAD)).toBeNull();
  });

  test('checko: только редирект поиска на страницу компании', () => {
    expect(CHECKO.companyUrl({ url: CHECKO_COMPANY, html: '' }, INN_A)).toBe(CHECKO_COMPANY);
    expect(CHECKO.companyUrl({ url: checkoSearch(INN_A), html: '' }, INN_A)).toBeNull();
  });
});

describe('сверка по источникам', () => {
  test('найдено в обоих: числа, директор совпал, вывод без ФИО, названий и ИНН', async () => {
    const { network } = fakeNetwork(happyAnswers());
    const people: PeopleRecord[] = [];
    const summary = await runCheck([{ id: 's1', inn: INN_A }], {
      network,
      resolver,
      polite: NO_WAIT,
      onPeople: (record) => people.push(record),
    });
    for (const kind of ['checko', 'listorg']) {
      expect(summary.sources[kind]).toMatchObject({
        attempted: 1,
        pageFound: 1,
        directorFound: 1,
        ownersFoundPages: 1,
        ownersTotal: 2,
        parityMismatches: 0,
      });
      expect(summary.sources[kind]?.rejected.company).toBe(1);
    }
    expect(summary.overall).toMatchObject({ withDirector: 1, directorAgree: 1, withOwners: 1 });
    const printed = `${renderSummary(summary)}${JSON.stringify(summary)}`;
    for (const value of PRIVATE_STRINGS) expect(printed).not.toContain(value);
    expect(printed).not.toMatch(/[А-ЯЁа-яё]/u);
    expect(people.map((record) => record.directors)).toEqual([
      ['Тестов Тест Тестович'],
      ['Тестов Тест Тестович'],
    ]);
  });

  test('не найдено: поиск без редиректа, 404, чужой ИНН на странице', async () => {
    const { network } = fakeNetwork({
      [checkoSearch(INN_A)]: { status: HTTP_OK, body: '<html><body>Ничего</body></html>' },
      [checkoSearch(INN_B)]: { status: HTTP_MOVED, location: CHECKO_COMPANY },
      [CHECKO_COMPANY]: { status: HTTP_OK, body: companyPage(INN_A) },
    });
    const summary = await runCheck(
      [
        { id: 's1', inn: INN_A },
        { id: 's2', inn: INN_B },
      ],
      { network, resolver, polite: NO_WAIT },
    );
    expect(summary.sources['checko']).toMatchObject({ pageNotFound: 1, innMismatch: 1 });
    expect(summary.sources['listorg']).toMatchObject({ pageNotFound: 2, blockedOrCaptcha: 0 });
  });

  test('капча и 403 - блокировка; после 3 подряд источник остановлен', async () => {
    const suppliers: SupplierRow[] = ['a1', 'a2', 'a3', 'a4'].map((id) => ({ id, inn: INN_A }));
    const { network, calls } = fakeNetwork({
      [checkoSearch(INN_A)]: { status: HTTP_FORBIDDEN, body: 'нет' },
      [listorgSearch(INN_A)]: { status: HTTP_OK, body: listorgSearchPage() },
      [LISTORG_COMPANY]: { status: HTTP_OK, body: CHALLENGE_HTML },
    });
    const summary = await runCheck(suppliers, { network, resolver, polite: NO_WAIT });
    for (const kind of ['checko', 'listorg']) {
      expect(summary.sources[kind]).toMatchObject({
        blockedOrCaptcha: BLOCKS_TO_STOP,
        stopped: 1,
        skipped: suppliers.length - BLOCKS_TO_STOP,
        pageFound: 0,
      });
    }
    // Остановленный источник в сеть больше не ходит.
    expect(calls.filter((url) => url.startsWith('https://checko.ru')).length).toBe(BLOCKS_TO_STOP);
  });

  test('найденная страница сбрасывает счёт блокировок подряд', async () => {
    const answers = happyAnswers();
    const { network } = fakeNetwork({
      ...answers,
      [checkoSearch(INN_B)]: { status: HTTP_FORBIDDEN },
    });
    const order = [INN_B, INN_B, INN_A, INN_B, INN_B];
    const suppliers = order.map((inn, index) => ({ id: `s${index}`, inn }));
    const summary = await runCheck(suppliers, {
      network,
      resolver,
      polite: NO_WAIT,
      sources: [CHECKO],
    });
    expect(summary.sources['checko']).toMatchObject({ blockedOrCaptcha: 4, stopped: 0 });
  });

  test('предел запросов: остальное пропущено, источник не ходит сверх предела', async () => {
    const { network, calls } = fakeNetwork(happyAnswers());
    const suppliers = [1, 2, 3].map((n) => ({ id: `s${n}`, inn: INN_A }));
    const maxRequests = 3;
    const summary = await runCheck(suppliers, {
      network,
      resolver,
      polite: NO_WAIT,
      maxRequests,
      sources: [CHECKO],
    });
    expect(calls.length).toBe(maxRequests);
    expect(summary.overall).toMatchObject({ requests: maxRequests, budgetExhausted: 1 });
    expect(summary.sources['checko']).toMatchObject({ pageFound: 1, skipped: 2 });
  });

  test('не чаще 1 запроса в 3 с на хост (часы подставные)', async () => {
    let clock = 0;
    const starts = new Map<string, number[]>();
    const { network: inner } = fakeNetwork(happyAnswers());
    const network: HttpTransport = async (request) => {
      const host = request.url.hostname.replace(/^www\./u, '');
      starts.set(host, [...(starts.get(host) ?? []), clock]);
      return inner(request);
    };
    const suppliers = [1, 2].map((n) => ({ id: `s${n}`, inn: INN_A }));
    await runCheck(suppliers, {
      network,
      resolver,
      polite: {
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    });
    for (const times of starts.values()) {
      expect(times.length).toBeGreaterThan(1);
      for (let i = 1; i < times.length; i += 1) {
        expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(HOST_MIN_INTERVAL_MS);
      }
    }
  });

  test('отказы правил считаются по причинам', async () => {
    const { network } = fakeNetwork({
      [checkoSearch(INN_A)]: { status: HTTP_MOVED, location: CHECKO_COMPANY },
      [CHECKO_COMPANY]: { status: HTTP_OK, body: formerPage(INN_A) },
    });
    const summary = await runCheck([{ id: 's1', inn: INN_A }], {
      network,
      resolver,
      polite: NO_WAIT,
      sources: [CHECKO],
    });
    expect(summary.sources['checko']).toMatchObject({ pageFound: 1, directorFound: 0 });
    expect(summary.sources['checko']?.rejected).toMatchObject({
      former: 1,
      other_role: 1,
      not_full_name: 1,
    });
  });
});

describe('файл людей и база', () => {
  test('файл людей - права 600, даже если файл уже был открыт всем', () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-check-'));
    try {
      const path = join(dir, 'people.jsonl');
      writeFileSync(path, 'old', { mode: 0o644 });
      const sink = openPeopleFile(path);
      sink.write({
        supplierId: 's1',
        inn: INN_A,
        source: 'checko',
        url: CHECKO_COMPANY,
        directors: ['Тестов Тест Тестович'],
        owners: [],
        rejected: [],
      });
      sink.close();
      const OWNER_ONLY = 0o600;
      const PERMISSION_BITS = 0o777;
      expect(statSync(path).mode & PERMISSION_BITS).toBe(OWNER_ONLY);
      expect(readFileSync(path, 'utf8')).toContain('Тестов Тест Тестович');
      expect(readFileSync(path, 'utf8')).not.toContain('old');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SELECT в транзакции только для чтения; ИНН с неверной суммой отброшен', async () => {
    const queries: string[] = [];
    const tx = {
      query: async (text: string): Promise<PgRow[]> => {
        queries.push(text);
        return text.startsWith('SELECT')
          ? [
              { id: 's1', inn: INN_A },
              { id: 's2', inn: INN_BAD },
            ]
          : [];
      },
    };
    const db = {
      ...tx,
      transaction: async <T>(run: (client: PgClient) => Promise<T>): Promise<T> =>
        run(tx as unknown as PgClient),
    } as unknown as PgClient;
    const loaded = await loadSuppliers(db, 2, 0);
    expect(queries[0]).toBe('SET TRANSACTION READ ONLY');
    expect(queries.every((sql) => !/\b(?:insert|update|delete)\b/iu.test(sql))).toBe(true);
    expect(loaded).toEqual({ suppliers: [{ id: 's1', inn: INN_A }], invalidInn: 1 });
  });

  test('ключи: умолчания, ошибки, выбор источников', () => {
    expect(parseCheckArgs([])).toMatchObject({ limit: 20, offset: 0, maxRequests: 150 });
    expect(parseCheckArgs(['--limit', '-1'])).toHaveProperty('error');
    expect(parseCheckArgs(['--sources', 'rusprofile'])).toHaveProperty('error');
    const args = parseCheckArgs(['--sources', 'listorg', '--people-file', '/out/p.jsonl']);
    expect(args).toMatchObject({ peopleFile: '/out/p.jsonl' });
    expect('sources' in args ? args.sources.map((source) => source.kind) : []).toEqual([
      'listorg',
    ]);
  });
});
