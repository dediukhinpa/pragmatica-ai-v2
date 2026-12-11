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
import type { ShortlistEntry } from './kit/domain/shortlist';
import type { OfferingRequest } from './kit/domain/shortlist-profile';
import { deriveDiscoveredFacts, isCorporateRoleMailbox } from './supplier-discovery';
import { pageBlockLines, textBlockLines, type BlockLine } from './web-contact-blocks';
import { contactVerdict, plausibleWorkPhone } from './web-contact-lines';

/**
 * Дозаполнить список поставщиков из интернета (patch-167, клиент: «не хочу сам искать»).
 * Недостающее у строки - сайт, телефон, почта, срок, описание артикула - код ищет сам через
 * уже имеющиеся поиск и чтение сайтов и отдаёт досье и файлу карточек значения с цитатой,
 * адресом страницы и датой. Всё найденное - «из интернета, не проверено»: в карточки базы модуль
 * ничего не пишет (это решение владельца), платных источников сверх имеющихся не добавляет.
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

export interface SupplierFill {
  supplierId: string;
  status: SupplierFillStatus;
  values: FilledValue[];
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
function nameWords(name: string): string[] {
  return (lowered(supplierSearchName(name)).match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (word) => word.length >= NAME_WORD_MIN_CHARS,
  );
}

/**
 * Строки страницы, годные в цитату. Не `quotableLines`: та нарочно отбрасывает строки с
 * контактами, а здесь контакты и нужны.
 */
function linesOf(page: Pick<WebPage, 'text'>): string[] {
  return page.text
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter((line) => line !== '' && line.length <= QUOTE_MAX_CHARS);
}

/** Строка, где названа компания: все слова названия в одной строке. */
function nameLine(
  pages: readonly Pick<WebPage, 'url' | 'text'>[],
  name: string,
): { line: string; url: string } | undefined {
  const words = nameWords(name);
  if (words.length === 0) return undefined;
  for (const page of pages) {
    const line = linesOf(page).find((item) => words.every((word) => lowered(item).includes(word)));
    if (line !== undefined) return { line, url: page.url };
  }
  return undefined;
}

/** Строки страницы по блокам: от читателя проекта (по разметке), иначе из текста. */
function blockLinesOf(page: Pick<WebPage, 'url' | 'text'>): BlockLine[] {
  return pageBlockLines(page) ?? textBlockLines(page.text);
}

/**
 * Телефоны и почты со страниц сайта компании. Берётся только значение, подписанное как
 * контакт самой компании и без признаков чужого в строке и заголовках её блоков
 * (`web-contact-lines.ts`, «сомневаешься - не брать»); цитата - подписанная строка. Страницы
 * чужих доменов (каталоги, соцсети) не годятся; почта - ролевой ящик домена сайта; телефон -
 * рабочий номер (городской или 8-800), не заглушка.
 */
export function contactValuesFrom(
  pages: readonly Pick<WebPage, 'url' | 'text'>[],
  site: string,
  name: string,
  checkedAt: string,
  missing: ReadonlySet<ListFillField>,
): FilledValue[] {
  const domain = registrableDomain(site);
  if (domain === '') return [];
  const own = pages.filter((page) => registrableDomain(page.url) === domain);
  const blocks = own.map(blockLinesOf);
  const values: FilledValue[] = [];
  const seen = new Set<string>();
  for (const [at, page] of own.entries()) {
    const lines = blocks[at] ?? [];
    // Факты - по строкам блоков: текст читателя обрезан и склеен, строки разметки полнее.
    const facts = deriveDiscoveredFacts({
      texts: [lines.map((line) => line.text).join('\n')],
      candidateName: name,
      domain,
      query: '',
    });
    if (missing.has('phone')) {
      for (const phone of facts.phones) {
        const tail = phoneTail(phone);
        if (tail.length < PHONE_TAIL_DIGITS || seen.has(tail)) continue;
        // Склеенные соседние номера («…40-35 8 (804)…» - 12 цифр) - не номер.
        if (!WHOLE_PHONE.test(phone.replace(/\D/gu, '')) || !plausibleWorkPhone(`+7${tail}`)) {
          continue;
        }
        const verdict = contactVerdict(
          blocks,
          (line) => line.replace(/\D/gu, '').includes(tail),
          'phone',
          name,
        );
        if (!verdict.ok || verdict.quote === undefined) continue;
        seen.add(tail);
        const quote = verdict.quote;
        values.push({ field: 'phone', value: phone, quote, url: page.url, checkedAt });
      }
    }
    if (missing.has('email')) {
      for (const email of facts.emails) {
        const address = email.toLowerCase();
        const host = registrableDomain(`https://${address.slice(address.lastIndexOf('@') + 1)}`);
        if (host !== domain || !isCorporateRoleMailbox(address) || seen.has(address)) continue;
        const verdict = contactVerdict(
          blocks,
          (line) => line.toLowerCase().includes(address),
          'email',
          name,
        );
        if (!verdict.ok || verdict.quote === undefined) continue;
        seen.add(address);
        const quote = verdict.quote;
        values.push({ field: 'email', value: email, quote, url: page.url, checkedAt });
      }
    }
  }
  return values;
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
): Promise<{ status: SupplierFillStatus; values: FilledValue[]; site?: string | undefined }> {
  const site = siteOf(entry);
  if (site === undefined) return { status: 'no_site', values: [] };
  const wantsContacts = missing.has('phone') || missing.has('email');
  if (!site.found && !wantsContacts) return { status: 'nothing_found', values: [], site: site.url };
  const pages = await readCandidatePages(deps, context, site.url);
  if (context.signal?.aborted === true) return { status: 'not_reached', values: [] };
  if (pages.length === 0) return { status: 'not_read', values: [] };
  const checkedAt = deps.clock.now().toISOString();
  const values: FilledValue[] = [];
  if (site.found) {
    // Найденный сайт - только с названием компании на его странице: иначе это чужой сайт.
    const named = nameLine(pages, entry.name);
    if (named === undefined) return { status: 'nothing_found', values: [] };
    values.push({ field: 'site', value: site.url, quote: named.line, url: named.url, checkedAt });
  }
  values.push(...contactValuesFrom(pages, site.url, entry.name, checkedAt, missing));
  return { status: values.length > 0 ? 'filled' : 'nothing_found', values, site: site.url };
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
  const fills = new Map<string, SupplierFill>(
    entries.map((entry) => [
      entry.supplierId,
      {
        supplierId: entry.supplierId,
        status: missingOf(entry).size === 0 ? 'nothing_missing' : 'not_reached',
        values: [],
      },
    ]),
  );
  const result = (complete: boolean): ListFill => ({
    suppliers: entries.map(
      (entry) =>
        fills.get(entry.supplierId) ?? {
          supplierId: entry.supplierId,
          status: 'not_reached',
          values: [],
        },
    ),
    complete,
  });
  const wanted = entries.filter((entry) => missingOf(entry).size > 0);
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
          const one = await fillOne(deps, bounded, entry, missingOf(entry));
          if (expired() && one.status === 'not_reached') return;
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
    const details = deps.webDetails;
    const detailRows = rows
      .filter((entry) => {
        const missing = missingOf(entry);
        return missing.has('leadTime') || missing.has('description');
      })
      .map((entry) => {
        const site = sites.get(entry.supplierId);
        return site === undefined || entry.website !== undefined
          ? entry
          : { ...entry, website: site };
      });
    if (details !== undefined && detailRows.length > 0 && !expired()) {
      const added = await untilAborted(
        bounded.signal,
        details.add(bounded, detailRows, options.wanted).catch(() => undefined),
      );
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

/** Срок и описания артикулов строки из цитат дополнения шорт-листа. */
function addDetails(fills: Map<string, SupplierFill>, row: ShortlistEntry): void {
  const fill = fills.get(row.supplierId);
  if (fill === undefined) return;
  const found: FilledValue[] = (row.webDetails ?? []).flatMap((detail): FilledValue[] => {
    const field = DETAIL_FIELDS.get(detail.kind);
    if (field === undefined) return [];
    const { quote, url, checkedAt } = detail;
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
 * Порт дозаполнения для досье и файла карточек: заявка - товары и технология из неё, итог по
 * заявке и составу строк переиспользуется {@link LIST_FILL_REUSE_MS}.
 */
export function createSupplierListFill(
  deps: OrderCalcDeps,
  budgetMs: number = LIST_FILL_BUDGET_MS,
): SupplierListFillPort {
  const remembered = new Map<string, { at: number; fill: Promise<ListFill> }>();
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
  return {
    async linesFor(context, requestId, entries) {
      const ids = entries.map((entry) => entry.supplierId).sort();
      const key = `${requestId}\u0000${ids.join('\u0000')}`;
      const now = deps.clock.now().getTime();
      const known = remembered.get(key);
      if (known !== undefined && now - known.at < LIST_FILL_REUSE_MS) {
        return listFillLines(await known.fill);
      }
      const fill = run(context, requestId, entries);
      remembered.set(key, { at: now, fill });
      // Сбой не запоминается: следующий вызов попробует заново.
      fill.catch(() => remembered.delete(key));
      while (remembered.size > LIST_FILL_REMEMBERED) {
        const oldest = remembered.keys().next().value;
        if (oldest === undefined) break;
        remembered.delete(oldest);
      }
      return listFillLines(await fill);
    },
  };
}
