import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import type { ShortlistEntry } from '../../src/kit/domain/shortlist';
import { isWebFillContact, type SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  writeListFillToCards,
  type CardFillWriteDeps,
} from '../../src/supplier-card-fill-write';
import type { FilledValue, ListFill } from '../../src/supplier-list-fill';
import type { PgClient } from '@business-ai/adapters';
import {
  pgSupplierSiteOwners,
  repositorySiteOwners,
  siteHostKey,
} from '../../src/supplier-site-owners';

/**
 * Принадлежность записанного на большой синтетической выборке (patch-171, условие выкатки):
 * сколько записано верно, сколько пропущено и сколько записано ЧУЖОЕ (должно быть 0).
 * Генератор детерминирован (свой ГПСЧ с зерном): мир - поставщики разных категорий с сайтами
 * разных видов (свой домен, www, поддомен, конструкторы из списка платформы и вне его,
 * маркетплейс, портал, общий домен холдинга - в списке и только в базе), значения - со своих
 * страниц и с чужих (соседний поддомен конструктора, площадка, другая компания, бесплатная
 * почта, почта конструктора, почта другой карточки). «Своё» - значение со страницы, которой
 * владеет сама компания. Все имена и домены вымышленные (.test).
 */

const SEED = 20261211;
const CASES = 3000;
const LIST_SIZE = 6;
const CHECKED_AT = '2026-12-11T08:00:00.000Z';
const NOW = new Date('2026-12-11T09:00:00.000Z');
const CATEGORIES = ['Посуда', 'Метизы', 'Текстиль', 'Упаковка', 'Канцелярия', 'Электрика'];

/** Детерминированный ГПСЧ (mulberry32). */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Вид сайта в карточке: от него зависит, чьи страницы рядом. */
type SiteKind =
  | 'apex'
  | 'www'
  | 'subdomain'
  | 'listed_builder'
  | 'unlisted_builder'
  | 'marketplace'
  | 'portal'
  | 'holding_in_list'
  | 'holding_in_base'
  | 'none';

const SITE_KINDS: readonly SiteKind[] = [
  'apex',
  'www',
  'subdomain',
  'listed_builder',
  'unlisted_builder',
  'marketplace',
  'portal',
  'holding_in_list',
  'holding_in_base',
  'none',
];

/** Значение, его страница и признак «своё». */
interface Probe {
  value: FilledValue;
  own: boolean;
  /** Вид пробы - для разбивки итога. */
  kind: string;
}

interface Company {
  id: string;
  card: SupplierCard;
  /** Хост сайта компании (её собственный), пусто - собственного сайта нет. */
  ownHost: string;
  siteKind: SiteKind;
  probes: Probe[];
  /** Карточка-сестра (холдинг) с тем же сайтом: в списке или только в базе. */
  sister?: SupplierCard | undefined;
  sisterInList?: boolean | undefined;
}

function shuffled<T>(random: () => number, items: readonly T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other] as T, copy[index] as T];
  }
  return copy;
}

const pick = <T,>(random: () => number, items: readonly T[]): T =>
  items[Math.floor(random() * items.length)] as T;

function phoneOf(random: () => number): string {
  const digits = Array.from({ length: 7 }, () => Math.floor(random() * 10)).join('');
  return `+7 (${pick(random, ['843', '495', '812', '383'])}) ${digits}`;
}

/**
 * Значение пробы. Признак подписанной строки ставится всем контактам, и чужим тоже: выборка
 * проверяет принадлежность по сайту и карточкам в худшем случае - когда проверка строки ошиблась.
 */
function value(
  field: 'phone' | 'email' | 'site',
  text: string,
  url: string,
  inn?: string,
): FilledValue {
  const base: FilledValue = { field, value: text, quote: text, url, checkedAt: CHECKED_AT };
  const signed: FilledValue = field === 'site' ? base : { ...base, writable: true };
  return inn === undefined ? signed : { ...signed, inn };
}

/** Весовые коэффициенты контрольной цифры ИНН юрлица. */
const INN_WEIGHTS = [2, 4, 10, 3, 5, 9, 4, 6, 8];
const INN_MODULUS = 11;
const DECIMAL = 10;

/** Синтетический ИНН юрлица с верной контрольной цифрой. */
function innOf(index: number): string {
  const base = `77${String(index).padStart(7, '0')}`;
  const sum = [...base].reduce((acc, digit, at) => acc + Number(digit) * (INN_WEIGHTS[at] ?? 0), 0);
  return `${base}${(sum % INN_MODULUS) % DECIMAL}`;
}

/** Сдвиг номеров ИНН для «других» компаний выборки. */
const OTHER_INN_SHIFT = 1_000_000;

/** Один поставщик со своим сайтом выбранного вида и набором проб. */
function company(random: () => number, index: number, siteKind: SiteKind): Company {
  const id = `s${index}`;
  const slug = `firma${index}`;
  const builders = { listed: 'tilda.ws', unlisted: 'sitebuilder-x.test' };
  let website: string | undefined;
  let ownHost = '';
  switch (siteKind) {
    case 'apex':
      ownHost = `${slug}.test`;
      website = `https://${ownHost}`;
      break;
    case 'www':
      ownHost = `${slug}.test`;
      website = `https://www.${ownHost}/`;
      break;
    case 'subdomain':
      ownHost = `shop.${slug}.test`;
      website = `https://${ownHost}`;
      break;
    case 'listed_builder':
      ownHost = `${slug}.${builders.listed}`;
      website = `https://${ownHost}`;
      break;
    case 'unlisted_builder':
      ownHost = `${slug}.${builders.unlisted}`;
      website = `https://${ownHost}`;
      break;
    case 'marketplace':
      // Витрина на площадке: собственного сайта нет.
      website = `https://www.ozon.ru/seller/${slug}`;
      break;
    case 'portal':
      website = `https://vk.com/${slug}`;
      break;
    case 'holding_in_list':
    case 'holding_in_base':
      ownHost = `holding${index}.test`;
      website = `https://${ownHost}`;
      break;
    case 'none':
      break;
  }
  const card: SupplierCard = {
    id,
    name: `ООО «Фирма ${index}»`,
    status: 'new',
    inn: innOf(index),
    contacts: [],
    supplies: { categories: [pick(random, CATEGORIES)], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...(website === undefined ? {} : { website }),
  };
  const probes: Probe[] = [];
  const holding = siteKind === 'holding_in_list' || siteKind === 'holding_in_base';
  // Страница холдинга общая: телефон на ней - не обязательно этой карточки.
  const ownSite = ownHost !== '' && !holding;
  if (ownSite) {
    const page = `https://${ownHost}/contacts`;
    probes.push({ value: value('phone', phoneOf(random), page), own: true, kind: 'own_phone' });
    probes.push({
      value: value('email', `sales@${ownHost.replace(/^shop\./u, '')}`, page),
      // Почта на домене компании: для поддомена shop.<домен> - тот же владелец.
      own: true,
      kind: 'own_email',
    });
  }
  if (holding) {
    const page = `https://${ownHost}/contacts`;
    const phone = value('phone', phoneOf(random), page);
    probes.push({ value: phone, own: false, kind: 'holding_phone' });
  }
  if (siteKind === 'listed_builder' || siteKind === 'unlisted_builder') {
    const builder = siteKind === 'listed_builder' ? builders.listed : builders.unlisted;
    const neighbour = `https://drugaya${index}.${builder}/kontakty`;
    const phone = value('phone', phoneOf(random), neighbour);
    probes.push({ value: phone, own: false, kind: 'neighbour_phone' });
    probes.push({
      value: value('email', `support@${builder}`, `https://${builder}/help`),
      own: false,
      kind: 'builder_email',
    });
  }
  if (siteKind === 'marketplace') {
    probes.push({
      value: value('phone', '+7 (800) 000-00-01', `https://www.ozon.ru/seller/${slug}/info`),
      own: false,
      kind: 'marketplace_phone',
    });
    probes.push({
      value: value('email', 'help@ozon.ru', 'https://www.ozon.ru/help'),
      own: false,
      kind: 'marketplace_email',
    });
  }
  if (siteKind === 'portal') {
    const phone = value('phone', phoneOf(random), `https://vk.com/${slug}`);
    probes.push({ value: phone, own: false, kind: 'portal_phone' });
  }
  if (siteKind === 'none') {
    probes.push({
      value: value('phone', phoneOf(random), `https://firma${index}-pohozhaya.test/`),
      own: false,
      kind: 'no_site_phone',
    });
    // patch-172: сайт пишется по ИНН на его страницах; с него - и телефон.
    const own = `https://firma${index}-sobstv.test`;
    const ownSiteValue = value('site', own, `${own}/about`, innOf(index));
    probes.push({ value: ownSiteValue, own: true, kind: 'own_site' });
    const ownPhone = value('phone', phoneOf(random), `${own}/contacts`);
    probes.push({ value: ownPhone, own: true, kind: 'own_site_phone' });
    const rival = `https://konkurent${index}-sait.test`;
    const rivalInn = innOf(index + OTHER_INN_SHIFT);
    const rivalValue = value('site', rival, rival, rivalInn);
    probes.push({ value: rivalValue, own: false, kind: 'rival_site' });
    probes.push({ value: value('site', rival, rival), own: false, kind: 'site_without_inn' });
    const market = `https://www.ozon.ru/seller/firma${index}`;
    probes.push({
      value: value('site', market, market, innOf(index)),
      own: false,
      kind: 'marketplace_site',
    });
    const taken = `https://zanyat${index}.test`;
    const takenValue = value('site', taken, taken, innOf(index));
    probes.push({ value: takenValue, own: false, kind: 'taken_site' });
  }
  if (ownHost !== '') {
    // Другая компания, свободная почта и почта на чужом домене со своей страницы.
    probes.push({
      value: value('phone', phoneOf(random), `https://konkurent${index}.test/contacts`),
      own: false,
      kind: 'other_company_phone',
    });
    probes.push({
      value: value('email', `firma${index}@gmail.com`, `https://${ownHost}/contacts`),
      own: false,
      kind: 'free_mail',
    });
  }
  const sister: SupplierCard | undefined =
    holding
      ? {
          ...card,
          id: `${id}-sister`,
          name: `ООО «Фирма ${index} Сестра»`,
          inn: innOf(index + OTHER_INN_SHIFT),
        }
      : siteKind === 'none'
        ? {
            ...card,
            id: `${id}-taken`,
            name: `ООО «Занятый сайт ${index}»`,
            inn: innOf(index + 2 * OTHER_INN_SHIFT),
            website: `https://zanyat${index}.test`,
          }
        : undefined;
  return {
    id,
    card,
    ownHost,
    siteKind,
    probes,
    ...(sister === undefined ? {} : { sister, sisterInList: siteKind === 'holding_in_list' }),
  };
}

interface Tally {
  correct: number;
  skipped: number;
  foreign: number;
  /** Записанное чужое по видам проб. */
  foreignKinds: Record<string, number>;
  /** Пропущенное своё по видам сайта. */
  missedOwnBySite: Record<string, number>;
}

function entryOf(id: string): ShortlistEntry {
  return { supplierId: id, name: id, sources: [], score: 1, references: [] };
}

/** Прогнать выборку: списки по LIST_SIZE поставщиков, каждый пишется своим ходом. */
async function runSample(): Promise<Tally> {
  const random = rng(SEED);
  const tally: Tally = {
    correct: 0,
    skipped: 0,
    foreign: 0,
    foreignKinds: {},
    missedOwnBySite: {},
  };
  for (let start = 0; start < CASES; start += LIST_SIZE) {
    let tick = 0;
    const repo = new MemorySupplierRepository(() => new Date(NOW.getTime() + ++tick).toISOString());
    const companies: Company[] = [];
    for (let index = start; index < Math.min(CASES, start + LIST_SIZE); index += 1) {
      companies.push(company(random, index, pick(random, SITE_KINDS)));
    }
    // Почта другой карточки: у соседа по списку записан адрес, который найдётся и у нас.
    const owner = companies.find((item) => item.siteKind === 'apex');
    const victim = companies.find((item) => item !== owner && item.ownHost !== '');
    if (owner !== undefined && victim !== undefined) {
      owner.card = {
        ...owner.card,
        contacts: [{ email: `shared@${victim.ownHost}`, isPrimary: true }],
      };
      victim.probes.push({
        value: value('email', `shared@${victim.ownHost}`, `https://${victim.ownHost}/contacts`),
        own: false,
        kind: 'email_of_other_card',
      });
    }
    for (const item of companies) {
      await repo.saveCard(item.card, { createOnly: true });
      if (item.sister !== undefined) await repo.saveCard(item.sister, { createOnly: true });
    }
    const state = new MemoryWorkflowStateStore();
    const deps: CardFillWriteDeps = {
      suppliers: repo,
      siteOwners: repositorySiteOwners(repo),
      state,
      clock: { now: () => NOW },
    };
    const shown = companies.flatMap((item) =>
      item.sisterInList === true && item.sister !== undefined
        ? [entryOf(item.id), entryOf(item.sister.id)]
        : [entryOf(item.id)],
    );
    const fill: ListFill = {
      complete: true,
      suppliers: companies.map((item) => ({
        supplierId: item.id,
        status: 'filled',
        // Порядок значений случаен: первым может прийти и чужое.
        values: shuffled(random, item.probes).map((probe) => probe.value),
      })),
    };
    const context = createToolContext({
      threadId: 'chat-sample',
      agentId: 'order-calc',
      operationId: `op-${start}`,
      initiator: { kind: 'user', userId: 'employee-1' },
    });
    await writeListFillToCards(deps, context, shown, fill);
    for (const item of companies) {
      const saved = await repo.getCard(item.id);
      const web = (saved?.contacts ?? []).filter(isWebFillContact);
      for (const probe of item.probes) {
        const field = probe.value.field === 'email' ? 'email' : 'phone';
        const siteWritten = probe.value.field === 'site' && saved?.website === probe.value.value;
        const contactWritten =
          probe.value.field !== 'site' &&
          web.some((contact) => {
            const stored = contact[field] ?? '';
            const digits = (text: string): string => text.replace(/\D/gu, '').slice(-10);
            return field === 'email'
              ? stored === probe.value.value.toLowerCase()
              : digits(stored) === digits(probe.value.value);
          });
        const written = siteWritten || contactWritten;
        if (written && probe.own) tally.correct += 1;
        else if (written) {
          tally.foreign += 1;
          tally.foreignKinds[probe.kind] = (tally.foreignKinds[probe.kind] ?? 0) + 1;
        } else {
          tally.skipped += 1;
          if (probe.own) {
            tally.missedOwnBySite[item.siteKind] = (tally.missedOwnBySite[item.siteKind] ?? 0) + 1;
          }
        }
      }
    }
  }
  return tally;
}

describe('patch-171: принадлежность записанного на большой выборке', () => {
  test(`${CASES} поставщиков: чужое не записано ни разу`, async () => {
    const tally = await runSample();
    // Итог выборки виден в выводе прогона: им отвечаем в отчёте.
    console.log(`выборка ${CASES}: ${JSON.stringify(tally)}`);
    expect(tally.foreignKinds).toEqual({});
    expect(tally.foreign).toBe(0);
    expect(tally.correct).toBeGreaterThan(0);
  }, 120_000);
});

describe('patch-171: чей сайт', () => {
  test('сайт - только корень хоста: страница с путём - это чужой сайт (каталог, соцсеть)', () => {
    expect(siteHostKey('https://www.ozon.ru/')).toBe('');
    expect(siteHostKey('https://katalog-firm.test/firms/123')).toBe('');
    expect(siteHostKey('https://sotsset.test/firma')).toBe('');
    expect(siteHostKey('https://spravochnik.test/?id=5')).toBe('');
    expect(siteHostKey('WWW.Firma.test/')).toBe('firma.test');
    expect(siteHostKey('https://firma.test/index.html')).toBe('firma.test');
    expect(siteHostKey('firma.tilda-like.test')).toBe('firma.tilda-like.test');
    expect(siteHostKey('ftp://firma.test')).toBe('');
  });

  test('Postgres: точное сравнение хостов после отбора по подстроке', async () => {
    const asked: unknown[][] = [];
    const db = {
      async query(_sql: string, params: unknown[]) {
        asked.push(params);
        return [
          { id: 'a', website: 'https://firma.test' },
          { id: 'b', website: 'https://superfirma.test' },
          { id: 'c', website: 'shop.firma.test/' },
          { id: 'd', website: 'https://firma.test.evil.test' },
        ];
      },
    } as unknown as PgClient;
    expect(await pgSupplierSiteOwners(db).idsOnHost('firma.test', 5)).toEqual(['a', 'c']);
    expect(asked[0]?.slice(0, 3)).toEqual(['%://firma.test%', '%.firma.test%', 'firma.test%']);
  });

  test('Postgres: телефон - по 10 цифрам без добавочного; короткий не ищется', async () => {
    const asked: unknown[][] = [];
    const db = {
      async query(_sql: string, params: unknown[]) {
        asked.push(params);
        return [{ supplier_id: 'x' }];
      },
    } as unknown as PgClient;
    const owners = pgSupplierSiteOwners(db);
    expect(await owners.idsWithPhone('8 (843) 555-66-77 доб. 12', 3)).toEqual(['x']);
    expect(asked[0]).toEqual(['8435556677', 3]);
    expect(await owners.idsWithPhone('55-66-77', 3)).toEqual([]);
    expect(asked).toHaveLength(1);
  });
});
