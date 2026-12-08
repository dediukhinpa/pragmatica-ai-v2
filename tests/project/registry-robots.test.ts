import { describe, expect, test } from 'bun:test';

import type { RegistryHttpRequest, RegistryHttpResponse } from '../../src/registry-http';
import {
  ROBOTS_CACHE_MS,
  ROBOTS_FAILURE_CACHE_MS,
  RegistryRobots,
  parseRobotsTxt,
  robotsAllows,
} from '../../src/registry-robots';

/** robots.txt реестров: вымышленные файлы в духе настоящих (Disallow /search у всех). */

const ROBOTS = [
  'User-agent: SomeOtherBot',
  'Disallow: /',
  '',
  'User-agent: *',
  'Disallow: /search',
  'Disallow: /company/*/founders',
  'Disallow: /*?print=',
  'Allow: /search/help$',
  '',
  'Sitemap: https://registry.example/sitemap.xml',
].join('\n');

describe('правила robots.txt', () => {
  const rules = parseRobotsTxt(ROBOTS, 'agentplatformpagereader');

  test('поиск закрыт, страница компании открыта', () => {
    expect(robotsAllows(rules, '/search?query=7700000001')).toBe(false);
    expect(robotsAllows(rules, '/search')).toBe(false);
    expect(robotsAllows(rules, '/company/1027700000001-vymysel')).toBe(true);
    expect(robotsAllows(rules, '/company/1/founders')).toBe(false);
    expect(robotsAllows(rules, '/company/1?print=1')).toBe(false);
  });

  test('длинное совпадение побеждает, `$` - конец пути', () => {
    expect(robotsAllows(rules, '/search/help')).toBe(true);
    expect(robotsAllows(rules, '/search/help/more')).toBe(false);
  });

  test('своя группа важнее `*`, чужая не действует', () => {
    const text = 'User-agent: *\nDisallow: /\n\nUser-agent: MyBot\nAllow: /';
    const own = parseRobotsTxt(text, 'mybot');
    expect(robotsAllows(own, '/company/1')).toBe(true);
    const foreign = parseRobotsTxt('User-agent: OtherBot\nDisallow: /', 'mybot');
    expect(robotsAllows(foreign, '/company/1')).toBe(true);
  });
});

describe('проверка адресов реестров', () => {
  function site(response: () => RegistryHttpResponse | Promise<RegistryHttpResponse>) {
    const calls: RegistryHttpRequest[] = [];
    const clock = { now: 0 };
    const robots = new RegistryRobots(
      async (request) => {
        calls.push(request);
        return response();
      },
      () => clock.now,
    );
    return { calls, clock, robots };
  }

  test('правила читаются раз в сутки на сайт', async () => {
    const { calls, clock, robots } = site(() => ({ status: 200, headers: {}, body: ROBOTS }));
    expect(await robots.allows('https://registry.example/company/1')).toBe(true);
    expect(await robots.allows('https://registry.example/search?query=1')).toBe(false);
    expect(calls.map((call) => call.url)).toEqual(['https://registry.example/robots.txt']);
    clock.now += ROBOTS_CACHE_MS;
    await robots.allows('https://registry.example/company/1');
    expect(calls.length).toBe(2);
  });

  test('robots недоступен (5xx, сбой сети) - не ходить; повтор через час', async () => {
    for (const fail of [
      () => ({ status: 503, headers: {}, body: '' }),
      () => Promise.reject(new Error('network')),
    ]) {
      const { calls, clock, robots } = site(fail);
      expect(await robots.allows('https://registry.example/company/1')).toBe(false);
      expect(await robots.allows('https://registry.example/company/2')).toBe(false);
      expect(calls.length).toBe(1);
      clock.now += ROBOTS_FAILURE_CACHE_MS;
      await robots.allows('https://registry.example/company/1');
      expect(calls.length).toBe(2);
    }
  });

  test('файла нет (404) - ограничений нет', async () => {
    const { robots } = site(() => ({ status: 404, headers: {}, body: 'not found' }));
    expect(await robots.allows('https://registry.example/search?query=1')).toBe(true);
  });

  test('редирект robots.txt на сайт с www проходится, бесконечный - недоступен', async () => {
    let step = 0;
    const { robots } = site(() => {
      step += 1;
      return step === 1
        ? {
            status: 301,
            headers: { location: 'https://www.registry.example/robots.txt' },
            body: '',
          }
        : { status: 200, headers: {}, body: ROBOTS };
    });
    expect(await robots.allows('https://registry.example/search')).toBe(false);
    expect(await robots.allows('https://registry.example/company/1')).toBe(true);
    const looping = site(() => ({
      status: 302,
      headers: { location: '/robots.txt' },
      body: '',
    }));
    expect(await looping.robots.allows('https://registry.example/company/1')).toBe(false);
  });
});
