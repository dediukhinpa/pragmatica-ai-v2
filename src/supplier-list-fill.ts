import { mapPool, registrableDomain } from '@business-ai/core';
import type { ToolContext, WebPage } from '@business-ai/core';

import {
  EXTERNAL_SUPPLIER_PREFIX,
  type OrderCalcDeps,
  type SupplierListFillPort,
} from './agents/order-calc/deps';
import { offeringRequestOf } from './agents/order-calc/shortlist-profiles';
import { loadCompleteness } from './agents/order-calc/state';
import { siteUrlVariants } from './agents/order-calc/site-check';
import { enrichShownSuppliers } from './agents/order-calc/supplier-enrich';
import { readCandidatePages, siteHostOf } from './agents/order-calc/web-page-facts';
import { supplierSearchName } from './kit/domain/price-draft-name';
import { homeVerdict } from './kit/domain/site-stub-page';
import type { ReportingWebDetails, SearchOutcomes } from './shortlist-web-details';
import type { ShortlistEntry } from './kit/domain/shortlist';
import type { OfferingRequest } from './kit/domain/shortlist-profile';
import {
  writeListFillToCards,
  writeResultLines,
  writeSummaryText,
  type CardFillWriteDeps,
} from './supplier-card-fill-write';
import { deriveDiscoveredFacts, isCorporateRoleMailbox } from './supplier-discovery';
import { pageHtmlOf, parseHtml, parseText, type BlockLine } from './web-contact-blocks';
import {
  contactVerdict,
  isContactsPage,
  otherParty,
  ownOrg,
  plausibleWorkPhone,
  type ContactPage,
} from './web-contact-lines';

/**
 * Дозаполнить список поставщиков из интернета (patch-167, клиент: «не хочу сам искать»).
 * Недостающее у строки - сайт, телефон, почта, срок, описание артикула - код ищет сам через
 * уже имеющиеся поиск и чтение сайтов и отдаёт досье и файлу карточек значения с цитатой,
 * адресом страницы и датой. Всё найденное - «из интернета, не проверено»; платных источников сверх
 * имеющихся модуль не добавляет. Запись в карточки (patch-171, решение владельца 11.12) - отдельный
 * шаг `supplier-card-fill-write.ts` под SUPPLIER_CARD_FILL_WRITE_ENABLED.
 *
 * - Сайт засчитывается, только если на его странице стоит название компании (строка-цитата).
 * - Телефон и почта - только цитатой со страницы того же домена, что и сайт компании; почта -
 *   ролевой ящик на этом домене (личные и бесплатные не берутся, как при пополнении базы).
 * - Срок и описание артикула - цитаты дополнения шорт-листа (`ShortlistWebDetails`).
 * - Один срок на весь список: по его концу найденное остаётся, недошедшие строки - `not_reached`.
 */

/** Пометка каждого найденного значения в досье и в файле карточек. */
export const WEB_UNVERIFIED_NOTE = 'из интернета, не проверено';

/** Что дозаполняется. */
export const LIST_FILL_FIELDS = ['site', 'phone', 'email', 'leadTime', 'description'] as const;
export type ListFillField = (typeof LIST_FILL_FIELDS)[number];

/** Подписи полей в строке показа. */
const FIELD_LABELS: Readonly<Record<ListFillField, string>> = {
  site: 'Сайт',
  phone: 'Телефон',
  email: 'Почта',
  leadTime: 'Срок',
  description: 'Описание',
};

/** Одно дозаполненное значение: дословная цитата, адрес страницы, дата. */
export interface FilledValue {
  field: ListFillField;
  /** Сайт, телефон, почта или (для срока и описания) та же цитата. */
  value: string;
  /** Строка страницы, где значение стоит. */
  quote: string;
  /** Адрес этой страницы. */
  url: string;
  /** Когда страницу прочитали (ISO 8601). */
  checkedAt: string;
  /**
   * Только у сайта: ИНН юрлица со страниц этого сайта (patch-172). По нему запись в карточку
   * проверяет, что сайт - того же поставщика; на странице ИНН нет - сайт не пишется.
   */
  inn?: string | undefined;
  /**
   * Только телефон и почта (patch-172): значение прошло отбор по надёжным местам сайта и
   * подписано как контакт самой компании (`web-contact-lines.ts`). Без признака в карточку не
   * пишется - только показывается.
   */
  writable?: true | undefined;
}

/**
 * Итог строки: `filled` - что-то найдено; `nothing_found` - сайт прочитан, нужного нет;
 * `nothing_missing` - искать нечего; `no_site` - сайта нет и не нашёлся; `not_read` - сайт не
 * открылся; `not_reached` - общий срок кончился раньше.
 */
export type SupplierFillStatus =
  | 'filled'
  | 'nothing_found'
  | 'nothing_missing'
  | 'no_site'
  | 'not_read'
  | 'not_reached';

/**
 * Искали ли сведение: `searched` - да, и «не нашла» про него - правда; остальное - почему нет
 * (`site_search` - не искали сам сайт, `off` - поиск сроков и описаний не собран).
 */
export type FieldSearch =
  | SearchOutcomes['leadTime']
  | 'not_confirmed'
  | 'not_reached'
  | 'site_search'
  | 'off';

export interface SupplierFill {
  supplierId: string;
  status: SupplierFillStatus;
  values: FilledValue[];
  /** Только при заданных `fields`: по каждому названному сведению. */
  search?: Partial<Record<ListFillField, FieldSearch>> | undefined;
}

export interface ListFill {
  /** В порядке строк. */
  suppliers: SupplierFill[];
  /** false - общий срок кончился, часть строк `not_reached` или проверена не до конца. */
  complete: boolean;
}

export interface ListFillOptions {
  /** Заявка: по ней ищутся срок и описание артикула. */
  wanted: OfferingRequest;
  /** Срок на весь список, мс; по умолчанию {@link LIST_FILL_BUDGET_MS}. */
  budgetMs?: number | undefined;
  /**
   * Искать эти сведения у каждой строки, даже если они в списке уже есть (просьба «найди ещё
   * телефон» по показанному списку). Не задано - только недостающее. Задано - по каждому
   * сведению строки возвращается, искали ли его (`SupplierFill.search`).
   */
  fields?: ReadonlySet<ListFillField> | undefined;
}

/**
 * Срок на весь список по умолчанию: десять строк по пять одновременно - два круга чтений
 * сайта (до 30 с у дополнения шорт-листа) и поиск сайта у строк без него.
 */
export const LIST_FILL_BUDGET_MS = 90_000;
/** Сайтов, читаемых одновременно: как у дополнения шорт-листа. */
const LIST_FILL_CONCURRENCY = 5;
/** Знаков цитаты: длиннее - это не строка контактов, а склеенный абзац. */
const QUOTE_MAX_CHARS = 300;
/** Цифры одного российского номера: 10 или 11 с 7/8 в начале. */
const WHOLE_PHONE = /^(?:[78]\d{10}|\d{10})$/u;
/** Значимых цифр российского номера без кода страны. */
const PHONE_TAIL_DIGITS = 10;
/** Слово названия короче не проверяется: «и», «по» есть в любой строке. */
const NAME_WORD_MIN_CHARS = 3;
/** Причина обрыва чтений по общему сроку. */
const BUDGET_DONE = 'supplier_list_fill_budget';

/** Строка для досье и файла карточек: «Телефон: … - из интернета, не проверено (адрес, дата)». */
export function filledValueLine(value: FilledValue): string {
  const day = value.checkedAt.slice(0, 10);
  const source = `(${value.url}, ${day})`;
  return `${FIELD_LABELS[value.field]}: ${value.value} - ${WEB_UNVERIFIED_NOTE} ${source}`;
}

/** Последние десять цифр номера: «8 (495)…» и «+7 495…» - один номер. */
function phoneTail(text: string): string {
  return text.replace(/\D/gu, '').slice(-PHONE_TAIL_DIGITS);
}

function lowered(text: string): string {
  return text.toLowerCase().replace(/ё/gu, 'е');
}

/** Чего не хватает строке (из того, что модуль умеет искать сам). */
function missingOf(entry: ShortlistEntry): Set<ListFillField> {
  const missing = new Set<ListFillField>();
  if ((entry.website ?? '').trim() === '') missing.add('site');
  const contacts = entry.contacts ?? '';
  if (phoneTail(contacts).length < PHONE_TAIL_DIGITS) missing.add('phone');
  if ((entry.email ?? '') === '' && !contacts.includes('@')) missing.add('email');
  if (entry.leadTime === undefined) missing.add('leadTime');
  const articles = entry.articles ?? [];
  if (articles.some((article) => article.description === undefined)) missing.add('description');
  return missing;
}

/** Слова названия компании без формы и кавычек («ООО "Альфа Пак"» - «альфа», «пак»). */
export function nameWords(name: string): string[] {
  return (lowered(supplierSearchName(name)).match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (word) => word.length >= NAME_WORD_MIN_CHARS,
  );
}

/**
 * Строка, где названа компания: все слова названия в одной строке по блокам разметки (текст
 * читателя - одна строка на страницу, по нему названия не найти). Строка о третьих лицах
 * («официальный дилер ООО …») - не подтверждение: это сайт дилера, а не компании.
 */
function nameLine(
  pages: readonly ContactPage[],
  name: string,
): { line: string; url: string } | undefined {
  const words = nameWords(name);
  if (words.length === 0) return undefined;
  for (const page of pages) {
    for (const { text } of page.parsed.lines) {
      if (text.length > QUOTE_MAX_CHARS || otherParty(text)) continue;
      if (words.every((word) => lowered(text).includes(word))) return { line: text, url: page.url };
    }
  }
  return undefined;
}

/** Разобрать страницу: разметка от читателя проекта (или `readUrl`), иначе текст. */
function parsedOf(page: Pick<WebPage, 'url' | 'text' | 'html'>): ContactPage {
  const html = pageHtmlOf(page);
  return { url: page.url, parsed: html === undefined ? parseText(page.text) : parseHtml(html) };
}

/** Сколько разных значений одного вида со страниц сайта разбирать: дальше - не контакты. */
const MAX_CANDIDATES = 30;

/** Найденное значение и где его искать в строках. */
interface Candidate {
  value: string;
  key: string;
  url: string;
  fromOrg: boolean;
}

/**
 * Телефоны и почты со страниц сайта компании - только из надёжных мест (шапка, подвал,
 * schema.org фирмы, страница «Контакты»), без признаков третьих лиц в строке и заголовках её
 * блока (`web-contact-lines.ts`). Несколько разных номеров (почт) без подписи своей фирмы -
 * ничего: не угадываем. Страницы чужих доменов не годятся; почта - ролевой ящик домена сайта;
 * телефон - рабочий номер (городской или 8-800), не заглушка и не склейка двух номеров.
 * Разметка разбирается здесь, лениво: только когда контакты нужны.
 */
export function contactValuesFrom(
  pages: readonly Pick<WebPage, 'url' | 'text' | 'html'>[],
  site: string,
  name: string,
  checkedAt: string,
  missing: ReadonlySet<ListFillField>,
): FilledValue[] {
  const domain = registrableDomain(site);
  const wantPhone = missing.has('phone');
  const wantEmail = missing.has('email');
  if (domain === '' || (!wantPhone && !wantEmail)) return [];
  const own = pages.filter((page) => registrableDomain(page.url) === domain).map(parsedOf);
  const phones = new Map<string, Candidate>();
  const emails = new Map<string, Candidate>();
  const addPhone = (phone: string, url: string, fromOrg: boolean): void => {
    const digits = phone.replace(/\D/gu, '');
    const key = phoneTail(phone);
    // Склеенные соседние номера («…40-35 8 (804)…» - 12 цифр) - не номер.
    if (!WHOLE_PHONE.test(digits) || !plausibleWorkPhone(`+7${key}`)) return;
    const known = phones.get(key);
    if (known === undefined && phones.size < MAX_CANDIDATES) {
      phones.set(key, { value: `+7${key}`, key, url, fromOrg });
    } else if (known !== undefined && fromOrg) known.fromOrg = true;
  };
  const addEmail = (email: string, url: string, fromOrg: boolean): void => {
    const address = email.trim().toLowerCase();
    const host = registrableDomain(`https://${address.slice(address.lastIndexOf('@') + 1)}`);
    if (host !== domain || !isCorporateRoleMailbox(address)) return;
    const known = emails.get(address);
    if (known === undefined && emails.size < MAX_CANDIDATES) {
      emails.set(address, { value: address, key: address, url, fromOrg });
    } else if (known !== undefined && fromOrg) known.fromOrg = true;
  };
  for (const page of own) {
    for (const org of page.parsed.orgs) {
      if (!ownOrg(org, (url) => registrableDomain(url), domain, name)) continue;
      for (const phone of org.phones) addPhone(phone, page.url, true);
      for (const email of org.emails) addEmail(email, page.url, true);
    }
    for (const text of sourceTexts(page)) {
      const input = { texts: [text], candidateName: name, domain, query: '' };
      const facts = deriveDiscoveredFacts(input);
      for (const phone of facts.phones) addPhone(phone, page.url, false);
      for (const email of facts.emails) addEmail(email, page.url, false);
    }
  }
  const values: FilledValue[] = [];
  if (wantPhone) values.push(...pickValues('phone', phones, own, name, checkedAt));
  if (wantEmail) values.push(...pickValues('email', emails, own, name, checkedAt));
  return values;
}

/** В тексте есть номер (7+ цифр подряд с разделителями). */
const OTHER_NUMBER = /(?:\d[\s()+-]{0,3}){7,}/u;

/** Кусок текста для разбора фактов: меньше предела, с которого разбор усекает страницу. */
const FACTS_CHUNK_CHARS = 7000;
/** Кусков с одной страницы: дальше - не контакты, а каталог. */
const MAX_FACTS_CHUNKS = 10;
/** В строке есть телефон или почта: 7+ цифр с разделителями или `@`. */
const CONTACT_LIKE = /@|(?:\d[\s()+.-]{0,3}){7,}/u;

/**
 * Тексты для разбора фактов: только строки, откуда значение вообще может быть взято (шапка,
 * подвал, блок фирмы; на странице «Контакты» - все), и только с цифрами номера или `@`, плюс
 * ссылки tel:/mailto: отдельными строками. Прочие строки значения не дадут (`contactVerdict`
 * берёт цитату только из этих мест), а склеенные целиком они вытесняли подвал длинной страницы
 * за предел разбора (8000 знаков). Строки режутся на куски меньше предела, кусков не больше
 * `MAX_FACTS_CHUNKS`.
 */
function sourceTexts(page: ContactPage): string[] {
  const all = isContactsPage(page);
  const parts = page.parsed.lines
    .filter((line) => all || line.regions.length > 0)
    .flatMap((line) => [...(CONTACT_LIKE.test(line.text) ? [line.text] : []), ...line.links]);
  const chunks: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const part of parts) {
    if (size + part.length + 1 > FACTS_CHUNK_CHARS && current.length > 0) {
      chunks.push(current.join('\n'));
      if (chunks.length >= MAX_FACTS_CHUNKS) return chunks;
      current = [];
      size = 0;
    }
    current.push(part);
    size += part.length + 1;
  }
  if (current.length > 0) chunks.push(current.join('\n'));
  return chunks;
}

/** Есть ли значение в строке: по цифрам номера или адресу, в тексте или ссылке. */
function lineHas(kind: 'phone' | 'email', key: string): (line: BlockLine) => boolean {
  if (kind === 'phone') {
    // Номер только в ссылке tel: - если видимый текст строки не показывает другой номер
    // (ссылка и текст расходятся - сомнение, не берём).
    return (line) =>
      line.text.replace(/\D/gu, '').includes(key) ||
      (!OTHER_NUMBER.test(line.text) &&
        line.links.some((link) => link.replace(/\D/gu, '').endsWith(key)));
  }
  // Почта только в ссылке mailto: при другой видимой почте - расхождение, не берём.
  return (line) =>
    line.text.toLowerCase().includes(key) ||
    (!line.text.includes('@') && line.links.some((link) => link.toLowerCase().includes(key)));
}

/**
 * Значения одного вида после проверки мест. Одно годное значение берётся и без подписи;
 * несколько - только подписанные (подпись, ссылка, schema.org): разные номера без подписи
 * своей фирмы не угадываются.
 */
function pickValues(
  kind: 'phone' | 'email',
  candidates: ReadonlyMap<string, Candidate>,
  pages: readonly ContactPage[],
  name: string,
  checkedAt: string,
): FilledValue[] {
  const passed: Array<{ candidate: Candidate; signed: boolean; quote: string }> = [];
  for (const candidate of candidates.values()) {
    const has = lineHas(kind, candidate.key);
    const verdict = contactVerdict(pages, has, kind, name, candidate.fromOrg);
    if (!verdict.ok) continue;
    // Только из schema.org (в тексте страницы значения нет) - цитата говорит об этом.
    const quote = verdict.quote ?? `${candidate.value} (сведения о компании в разметке сайта)`;
    passed.push({ candidate, signed: verdict.signed, quote });
  }
  const chosen = passed.length === 1 ? passed : passed.filter((item) => item.signed);
  // В карточку (patch-172) - только подписанное: подпись, ссылка tel:/mailto:, schema.org.
  return chosen.map(({ candidate, quote, signed }) => ({
    field: kind,
    value: candidate.value,
    quote,
    url: candidate.url,
    checkedAt,
    ...(signed ? { writable: true as const } : {}),
  }));
}

/** Сайт строки: из карточки, иначе найденный обогащением; пусто - сайта нет. */
function siteOf(entry: ShortlistEntry): { url: string; found: boolean } | undefined {
  const own = siteUrlVariants(entry.website ?? '')[0];
  if (own !== undefined && siteHostOf(own) !== '') return { url: own, found: false };
  const web = siteUrlVariants(entry.webEnrichment?.site ?? '')[0];
  if (web !== undefined && siteHostOf(web) !== '') return { url: web, found: true };
  return undefined;
}

/** Контекст с общим сроком: по его концу чтения и поиски обрываются. */
function boundedContext(
  context: ToolContext,
  budgetMs: number,
): { bounded: ToolContext; done: () => void; expired: () => boolean } {
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(new Error(BUDGET_DONE)), budgetMs);
  const signal =
    context.signal === undefined ? timer.signal : AbortSignal.any([context.signal, timer.signal]);
  return {
    bounded: { ...context, signal },
    done: () => clearTimeout(timeout),
    expired: () => timer.signal.aborted,
  };
}

/** Срок истёк: дальнейшая работа не нужна, недоделанное остаётся `not_reached`. */
function untilAborted<T>(
  signal: AbortSignal | undefined,
  work: Promise<T>,
): Promise<T | undefined> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.resolve(undefined);
  work.catch(() => undefined);
  return Promise.race([
    work,
    new Promise<undefined>((resolve) => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true });
    }),
  ]);
}

/** Сайт, контакты строки; срок и описание добавляются отдельно. */
async function fillOne(
  deps: OrderCalcDeps,
  context: ToolContext,
  entry: ShortlistEntry,
  missing: ReadonlySet<ListFillField>,
): Promise<{
  status: SupplierFillStatus;
  values: FilledValue[];
  /** Искали ли телефон и почту на сайте. */
  contacts: FieldSearch;
  site?: string | undefined;
}> {
  const site = siteOf(entry);
  if (site === undefined) return { status: 'no_site', values: [], contacts: 'no_site' };
  const wantsContacts = missing.has('phone') || missing.has('email');
  if (!site.found && !wantsContacts) {
    return { status: 'nothing_found', values: [], contacts: 'not_reached', site: site.url };
  }
  const pages = await readCandidatePages(deps, context, site.url);
  if (context.signal?.aborted === true) {
    return { status: 'not_reached', values: [], contacts: 'not_reached' };
  }
  if (pages.length === 0) return { status: 'not_read', values: [], contacts: 'not_read' };
  // Контакты берутся только со страниц домена сайта; заглушка и оболочка - не чтение.
  const domain = registrableDomain(site.url);
  const readable = pages.some(
    (page) =>
      registrableDomain(page.url) === domain &&
      homeVerdict(page.text, page.title ?? '') === 'site',
  );
  const checkedAt = deps.clock.now().toISOString();
  const values: FilledValue[] = [];
  if (site.found) {
    // Найденный сайт - только с названием компании на его странице: иначе это чужой сайт.
    const named = nameLine(pages.map(parsedOf), entry.name);
    if (named === undefined) {
      const contacts = readable ? 'not_confirmed' : 'not_read';
      return { status: 'nothing_found', values: [], contacts };
    }
    const { inn } = deriveDiscoveredFacts({
      texts: pages.map((page) => page.text),
      candidateName: entry.name,
      domain: registrableDomain(site.url),
      query: '',
    });
    values.push({
      field: 'site',
      value: site.url,
      quote: named.line,
      url: named.url,
      checkedAt,
      ...(inn === undefined ? {} : { inn }),
    });
  }
  const found = contactValuesFrom(pages, site.url, entry.name, checkedAt, missing);
  values.push(...found);
  const status = values.length > 0 ? 'filled' : 'nothing_found';
  // Найденный контакт сам доказывает, что текст сайта прочитан, даже короткий.
  const contacts = readable || found.length > 0 ? 'searched' : 'not_read';
  return { status, values, contacts, site: site.url };
}

/**
 * Строка для явной просьбы: названное ищется заново, даже если в списке оно уже есть. Убираются
 * срок и описания из прайса (иначе дополнение их не ищет) и итоги прошлой проверки сайта.
 */
function askedAgain(entry: ShortlistEntry, fields: ReadonlySet<ListFillField>): ShortlistEntry {
  const { webDetails, unchecked, siteBlocked, ...row } = entry;
  if (fields.has('leadTime')) delete row.leadTime;
  if (!fields.has('description') || row.articles === undefined) return row;
  return { ...row, articles: row.articles.map(({ description, ...article }) => article) };
}

/** Поставщик базы: только у них есть карточка, которую ищет обогащение. */
function isBaseEntry(entry: ShortlistEntry): boolean {
  return (
    entry.sources.includes('knowledge') && !entry.supplierId.startsWith(EXTERNAL_SUPPLIER_PREFIX)
  );
}

/**
 * Дозаполнить строки списка из интернета в пределах общего срока. Строки и их порядок не
 * меняются; карточки базы не пишутся. Сбой одной строки остальных не останавливает.
 */
export async function fillSupplierList(
  deps: OrderCalcDeps,
  context: ToolContext,
  entries: readonly ShortlistEntry[],
  options: ListFillOptions,
): Promise<ListFill> {
  const { fields } = options;
  const missingIn = (entry: ShortlistEntry): ReadonlySet<ListFillField> =>
    fields ?? missingOf(entry);
  const fills = new Map<string, SupplierFill>(
    entries.map((entry) => [
      entry.supplierId,
      {
        supplierId: entry.supplierId,
        status: missingIn(entry).size === 0 ? 'nothing_missing' : 'not_reached',
        values: [],
      },
    ]),
  );
  // Что искали по каждому названному сведению: пока не доказано обратное - не искали.
  const searches = new Map(
    entries.map((entry): [string, Partial<Record<ListFillField, FieldSearch>>] => [
      entry.supplierId,
      Object.fromEntries([...(fields ?? [])].map((field) => [field, 'not_reached'])),
    ]),
  );
  const noteSearch = (id: string, field: ListFillField, outcome: FieldSearch): void => {
    const search = searches.get(id);
    if (search !== undefined && fields?.has(field) === true) search[field] = outcome;
  };
  const result = (complete: boolean): ListFill => ({
    suppliers: entries.map((entry) => {
      const fill: SupplierFill = fills.get(entry.supplierId) ?? {
        supplierId: entry.supplierId,
        status: 'not_reached',
        values: [],
      };
      const search = searches.get(entry.supplierId);
      return fields === undefined || search === undefined ? fill : { ...fill, search };
    }),
    complete,
  });
  const wanted = entries.filter((entry) => missingIn(entry).size > 0);
  if (wanted.length === 0 || deps.webPageReader === undefined) {
    return result(wanted.length === 0);
  }
  const budgetMs = options.budgetMs ?? LIST_FILL_BUDGET_MS;
  const { bounded, done, expired } = boundedContext(context, budgetMs);
  try {
    // 1. Сайт строк базы без него - уже имеющимся обогащением (поиск и реестры, кэш 30 дней).
    let rows = [...wanted];
    const noSite = rows.filter((entry) => siteOf(entry) === undefined && isBaseEntry(entry));
    if (noSite.length > 0) {
      const enriched = await untilAborted(
        bounded.signal,
        enrichShownSuppliers(deps, bounded, rows).catch(() => rows),
      );
      if (enriched !== undefined) rows = enriched;
    }
    // 2. Сайт и контакты: страницы сайта компании.
    const sites = new Map<string, string>();
    await untilAborted(
      bounded.signal,
      mapPool(rows, LIST_FILL_CONCURRENCY, async (entry) => {
        try {
          const one = await fillOne(deps, bounded, entry, missingIn(entry));
          if (expired() && one.status === 'not_reached') return;
          // Сайт, которого нет: искали его, только если обогащение оставило свой итог.
          const siteSearched = entry.webEnrichment !== undefined;
          noteSearch(entry.supplierId, 'site', siteSearched ? 'searched' : 'site_search');
          noteSearch(entry.supplierId, 'phone', one.contacts);
          noteSearch(entry.supplierId, 'email', one.contacts);
          fills.set(entry.supplierId, {
            supplierId: entry.supplierId,
            status: one.status,
            values: one.values,
          });
          if (one.site !== undefined) sites.set(entry.supplierId, one.site);
        } catch {
          // Сбой строки: остаётся `not_reached`, остальные строки идут дальше.
        }
      }),
    );
    // 3. Срок и описание артикула - цитаты дополнения шорт-листа (сайт - подтверждённый).
    const details = deps.webDetails as ReportingWebDetails | undefined;
    if (details === undefined) {
      for (const { supplierId } of rows) {
        noteSearch(supplierId, 'leadTime', 'off');
        noteSearch(supplierId, 'description', 'off');
      }
    }
    const detailRows = rows
      .filter((entry) => {
        const missing = missingIn(entry);
        return missing.has('leadTime') || missing.has('description');
      })
      .map((entry) => {
        const site = sites.get(entry.supplierId);
        const row =
          site === undefined || entry.website !== undefined ? entry : { ...entry, website: site };
        return fields === undefined ? row : askedAgain(row, fields);
      });
    if (details !== undefined && detailRows.length > 0 && !expired()) {
      const reports = new Map<string, SearchOutcomes>();
      const added = await untilAborted(
        bounded.signal,
        details
          .add(bounded, detailRows, options.wanted, (id, outcomes) => reports.set(id, outcomes))
          .catch(() => undefined),
      );
      // Дополнение сорвалось - найденное им потеряно, и «не нашла» было бы неправдой.
      if (added !== undefined) {
        for (const [id, outcomes] of reports) {
          noteSearch(id, 'leadTime', outcomes.leadTime);
          noteSearch(id, 'description', outcomes.article);
        }
      }
      for (const row of added ?? []) addDetails(fills, row);
    }
    const complete =
      !expired() && [...fills.values()].every((fill) => fill.status !== 'not_reached');
    const values = [...fills.values()].reduce((sum, fill) => sum + fill.values.length, 0);
    // Только числа: без названий, адресов и текстов.
    deps.log?.('supplier_list_fill', {
      rows: entries.length,
      wanted: wanted.length,
      values,
      notReached: [...fills.values()].filter((fill) => fill.status === 'not_reached').length,
      complete,
    });
    return result(complete);
  } finally {
    done();
  }
}

/** Виды цитат дополнения шорт-листа, которые дозаполняют поля списка. */
const DETAIL_FIELDS: ReadonlyMap<string, ListFillField> = new Map([
  ['leadTime', 'leadTime'],
  ['article', 'description'],
]);

/**
 * Срок не самого поставщика, а третьего лица: партнёра, подрядчика, поставщика, чужого завода
 * («отгрузка от завода-партнёра», «по срокам производителя»). Слова языка, а не названия фирм.
 * «От производителя» и «поставщик» без указания «от кого» или «чей срок» не считаются: так
 * производители и поставщики пишут о себе.
 */
const THIRD_PARTY_TERMS: readonly RegExp[] = [
  // «Партнёрское производство», «наши партнёры», «субподряд».
  /(?<!\p{L})(?:партн[её]рск|субподряд|наш\p{L}{0,3}\s+партн[её]р)/iu,
  // «Завод-партнёр», «фабрики-изготовителя».
  /(?<!\p{L})(?:завод|фабрик)\p{L}*-(?:партн|изготовител|производител|поставщик)/iu,
  // «От партнёра», «у поставщика», «на складе подрядчика», «сроки партнёров».
  new RegExp(
    '(?<!\\p{L})(?:от|у|склад\\p{L}*|производств\\p{L}*|срок\\p{L}*)\\s+(?:\\p{L}+\\s+)?' +
      '(?:партн[её]р|подрядчик|смежник|поставщик)',
    'iu',
  ),
  // «Сроки производителя», «срок завода».
  new RegExp(
    '(?<!\\p{L})срок\\p{L}*\\s+(?:\\p{L}+\\s+)?' +
      '(?:завода|фабрики|производителя|изготовителя)(?!\\p{L})',
    'iu',
  ),
];

/** Срок и описания артикулов строки из цитат дополнения шорт-листа. */
function addDetails(fills: Map<string, SupplierFill>, row: ShortlistEntry): void {
  const fill = fills.get(row.supplierId);
  if (fill === undefined) return;
  const found: FilledValue[] = (row.webDetails ?? []).flatMap((detail): FilledValue[] => {
    const field = DETAIL_FIELDS.get(detail.kind);
    if (field === undefined) return [];
    const { quote, url, checkedAt } = detail;
    // Чужой срок поставщику не приписывается - ни в показе, ни в карточке.
    if (field === 'leadTime' && THIRD_PARTY_TERMS.some((term) => term.test(quote))) return [];
    return [{ field, value: quote, quote, url, checkedAt }];
  });
  if (found.length === 0) return;
  const values = [...fill.values, ...found];
  fills.set(row.supplierId, { ...fill, status: 'filled', values });
}

/**
 * Сколько живёт итог дозаполнения заявки: досье и файл карточек одного показа берут один итог
 * и делят общий бюджет, а не ищут дважды. Дольше - список мог измениться, ищем заново.
 */
export const LIST_FILL_REUSE_MS = 10 * 60_000;
/** Сколько итогов помним (старые вытесняются). */
const LIST_FILL_REMEMBERED = 50;

/** Порт для досье и файла карточек (patch-167): тип - в зависимостях агента заказов. */
export type { SupplierListFillPort } from './agents/order-calc/deps';

/** Строки показа по поставщику: только у строк, где что-то найдено. */
export function listFillLines(fill: ListFill): Map<string, string[]> {
  return new Map(
    fill.suppliers
      .filter((item) => item.values.length > 0)
      .map((item) => [item.supplierId, item.values.map(filledValueLine)]),
  );
}

/**
 * Строки показа вместе с итогом записи в карточки: к найденному - «в карточку записано / не
 * записано - почему». Сбой записи показ не ломает: строки остаются как без записи.
 */
/** Итог порта по заявке: строки по поставщикам и строка-сводка записи в карточки. */
interface FillOutcome {
  lines: Map<string, string[]>;
  summary?: string | undefined;
}

async function linesWithWrite(
  writer: CardFillWriteDeps,
  context: ToolContext,
  requestId: string,
  entries: readonly ShortlistEntry[],
  fill: ListFill,
): Promise<FillOutcome> {
  const lines = listFillLines(fill);
  try {
    const report = await writeListFillToCards(writer, context, entries, fill, requestId);
    for (const result of report.suppliers) {
      const extra = writeResultLines(result);
      if (extra.length === 0) continue;
      lines.set(result.supplierId, [...(lines.get(result.supplierId) ?? []), ...extra]);
    }
    return { lines, summary: writeSummaryText(report) };
  } catch {
    // writeListFillToCards сам не бросает; сюда - только неожиданное: показ важнее записи.
    return { lines };
  }
}

/**
 * Порт дозаполнения для досье и файла карточек: заявка - товары и технология из неё, итог по
 * заявке и составу строк переиспользуется {@link LIST_FILL_REUSE_MS}.
 */
export function createSupplierListFill(
  deps: OrderCalcDeps,
  budgetMs: number = LIST_FILL_BUDGET_MS,
  writer?: CardFillWriteDeps | undefined,
): SupplierListFillPort {
  // Итог хранится уже со строками записи: повторный показ в карточки второй раз не пишет.
  const remembered = new Map<string, { at: number; fill: Promise<FillOutcome> }>();
  const run = async (
    context: ToolContext,
    requestId: string,
    entries: readonly ShortlistEntry[],
  ): Promise<ListFill> => {
    const request = await deps.requests.get(requestId);
    const fields = (await loadCompleteness(deps, requestId))?.values;
    const wanted = offeringRequestOf(request, fields);
    return fillSupplierList(deps, context, entries, { wanted, budgetMs });
  };
  const outcome = (
    context: ToolContext,
    requestId: string,
    entries: readonly ShortlistEntry[],
  ): Promise<FillOutcome> => {
    const ids = entries.map((entry) => entry.supplierId).sort();
    const key = `${requestId}\u0000${ids.join('\u0000')}`;
    const now = deps.clock.now().getTime();
    const known = remembered.get(key);
    if (known !== undefined && now - known.at < LIST_FILL_REUSE_MS) return known.fill;
    const fill = run(context, requestId, entries).then((found) =>
      writer === undefined
        ? { lines: listFillLines(found) }
        : linesWithWrite(writer, context, requestId, entries, found),
    );
    remembered.set(key, { at: now, fill });
    // Сбой не запоминается: следующий вызов попробует заново.
    fill.catch(() => remembered.delete(key));
    while (remembered.size > LIST_FILL_REMEMBERED) {
      const oldest = remembered.keys().next().value;
      if (oldest === undefined) break;
      remembered.delete(oldest);
    }
    return fill;
  };
  return {
    async linesFor(context, requestId, entries) {
      return (await outcome(context, requestId, entries)).lines;
    },
    // Тот же итог, что у строк: сводка не запускает дозаполнение и запись второй раз.
    async summaryFor(context, requestId, entries) {
      return (await outcome(context, requestId, entries)).summary;
    },
  };
}
