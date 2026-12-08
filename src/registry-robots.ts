import { WEB_PAGE_USER_AGENT } from '@business-ai/adapters';

import { createRegistryHttp, type RegistryHttp } from './registry-http';

/**
 * robots.txt реестров (patch-143, Z2; решение координатора 22): автоматический код не ходит
 * в пути, закрытые robots.txt. Правила - по RFC 9309: группа своего агента, иначе группа `*`;
 * побеждает самое длинное совпадение, при равенстве - Allow; `*` и `$` в шаблоне.
 *
 * Ответ 4xx (файла нет) - ограничений нет (RFC 9309, 2.3.1.3); так у egrul.nalog.ru (404).
 * Сбой, 5xx, таймаут или лишний редирект - robots недоступен, и в реестр не ходим. Правила
 * хранятся сутки, недоступность - час: повторять запрос к лежащему сайту чаще незачем.
 */

/** Срок правил robots.txt, мс (сутки). */
export const ROBOTS_CACHE_MS = 86_400_000;
/** Срок отметки «robots недоступен», мс (час). */
export const ROBOTS_FAILURE_CACHE_MS = 3_600_000;
/** Предел robots.txt, байт (у list-org около 6 КБ). */
export const ROBOTS_MAX_BYTES = 512 * 1024;
/** Редиректов robots.txt (например, без www -> с www), дальше - недоступен. */
const ROBOTS_REDIRECTS_MAX = 2;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_CLIENT_ERROR_MAX = 499;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Правило robots.txt. */
export interface RobotsRule {
  allow: boolean;
  pattern: string;
}

/** Имя агента для групп robots.txt: первое слово User-Agent читателя платформы. */
export const ROBOTS_AGENT = (WEB_PAGE_USER_AGENT.split('/')[0] ?? '').toLowerCase();

/** Правила для агента: его группы, а если их нет - группы `*`. */
export function parseRobotsTxt(text: string, agent: string = ROBOTS_AGENT): RobotsRule[] {
  const own: RobotsRule[] = [];
  const any: RobotsRule[] = [];
  let agents: string[] = [];
  let inRules = false;
  let ownFound = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, '').trim();
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      // Подряд идущие User-agent - одна группа; после правил начинается новая.
      if (inRules) agents = [];
      inRules = false;
      agents.push(value.toLowerCase());
      if (value.toLowerCase() === agent) ownFound = true;
      continue;
    }
    if (key !== 'allow' && key !== 'disallow') continue;
    inRules = true;
    // Пустой Disallow ничего не запрещает.
    if (value === '') continue;
    const rule = { allow: key === 'allow', pattern: value };
    if (agents.includes(agent)) own.push(rule);
    if (agents.includes('*')) any.push(rule);
  }
  return ownFound ? own : any;
}

/** Совпадение шаблона с путём: `*` - любые знаки, `$` в конце - конец пути. */
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`, 'u').test(path);
}

/** Разрешён ли путь (с запросом) по правилам. */
export function robotsAllows(rules: readonly RobotsRule[], pathWithQuery: string): boolean {
  let best: RobotsRule | undefined;
  for (const rule of rules) {
    if (!matches(rule.pattern, pathWithQuery)) continue;
    const longer = best === undefined || rule.pattern.length > best.pattern.length;
    const sameAllow = best !== undefined && rule.pattern.length === best.pattern.length;
    if (longer || (sameAllow && rule.allow)) best = rule;
  }
  return best?.allow ?? true;
}

/** Проверка адресов реестров по их robots.txt. */
export interface RegistryRobotsPolicy {
  /** Можно ли читать адрес. Сбой проверки - `false`. */
  allows(url: string, signal?: AbortSignal): Promise<boolean>;
}

interface CachedRobots {
  at: number;
  /** `null` - robots недоступен. */
  rules: RobotsRule[] | null;
}

/** robots.txt реестров с кэшем по сайту. */
export class RegistryRobots implements RegistryRobotsPolicy {
  private readonly cache = new Map<string, CachedRobots>();
  private readonly pending = new Map<string, Promise<CachedRobots>>();

  constructor(
    private readonly http: RegistryHttp,
    private readonly now: () => number = Date.now,
  ) {}

  async allows(url: string, signal?: AbortSignal): Promise<boolean> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    const entry = await this.rulesOf(parsed.origin, signal);
    return entry.rules !== null && robotsAllows(entry.rules, `${parsed.pathname}${parsed.search}`);
  }

  private async rulesOf(origin: string, signal?: AbortSignal): Promise<CachedRobots> {
    const cached = this.cache.get(origin);
    if (cached !== undefined) {
      const ttl = cached.rules === null ? ROBOTS_FAILURE_CACHE_MS : ROBOTS_CACHE_MS;
      if (this.now() - cached.at < ttl) return cached;
    }
    // Одновременные проверки одного сайта ждут один запрос robots.txt.
    const running = this.pending.get(origin);
    if (running !== undefined) return running;
    const fetching = this.fetchRules(origin, signal).then((entry) => {
      this.pending.delete(origin);
      // Отмена хода - не недоступность сайта: такой итог не запоминается.
      if (signal?.aborted !== true) this.cache.set(origin, entry);
      return entry;
    });
    this.pending.set(origin, fetching);
    return fetching;
  }

  private async fetchRules(origin: string, signal?: AbortSignal): Promise<CachedRobots> {
    const at = this.now();
    let url = `${origin}/robots.txt`;
    try {
      for (let redirects = 0; redirects <= ROBOTS_REDIRECTS_MAX; redirects += 1) {
        const response = await this.http({ url, method: 'GET', accept: 'text/plain', signal });
        const { status } = response;
        if (status >= HTTP_OK_MIN && status <= HTTP_OK_MAX) {
          return { at, rules: parseRobotsTxt(response.body) };
        }
        if (status >= HTTP_CLIENT_ERROR_MIN && status <= HTTP_CLIENT_ERROR_MAX) {
          return { at, rules: [] };
        }
        const location = response.headers.location;
        if (!REDIRECT_STATUSES.has(status) || location === undefined) break;
        url = new URL(location, url).href;
      }
    } catch {
      // Сеть, таймаут, чужой хост редиректа: robots недоступен.
    }
    return { at, rules: null };
  }
}

/** Таймаут запроса robots.txt, мс: как у чтения страницы платформой. */
export const ROBOTS_TIMEOUT_MS = 10_000;

/** Хосты запасных реестров (страницы из выдачи поиска), чей robots.txt читается. */
export const REGISTRY_ROBOTS_HOSTS: ReadonlySet<string> = new Set(
  ['checko.ru', 'rusprofile.ru', 'list-org.com'].flatMap((host) => [host, `www.${host}`]),
);

/** Проверка robots.txt запасных реестров для обогащения (боевой клиент). */
export function createRegistryRobots(): RegistryRobots {
  return new RegistryRobots(
    createRegistryHttp({
      allowedHosts: REGISTRY_ROBOTS_HOSTS,
      timeoutMs: ROBOTS_TIMEOUT_MS,
      maxBytes: ROBOTS_MAX_BYTES,
    }),
  );
}
