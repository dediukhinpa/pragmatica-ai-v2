import { DomainError, isDomainError, isEmployeeChatTurn, joinKey } from '@business-ai/core';
import { registrableDomain } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import {
  REGISTRY_PERSON_ROLES,
  type ContactAutosave,
  type ContactAutosaveEvidence,
  type RegistryPersonRole,
} from './agents/order-calc/deps';
import { siteHostOf } from './agents/order-calc/web-page-facts';
import { confirmCardVerdict } from './agents/suppliers/confirm-card-right';
import type { SupplierCardsDeps } from './agents/suppliers/deps';
import { emailDomain } from './agents/suppliers/mail-domains';
import { supplierSearchName } from './kit/domain/price-draft-name';
import {
  AUTO_CONTACT_SOURCE_PREFIX,
  CONTACT_ROLE_LABELS,
  MAX_CONTACTS,
  MAX_CONTACT_SOURCE_LENGTH,
  contactHasRole,
  normalizePhone,
  normalizeSupplierCard,
  validateSupplierCard,
  type SupplierCard,
  type SupplierContact,
} from './kit/domain/supplier-card';
import { isMarketplaceSite } from './kit/domain/marketplace-sites';
import {
  isPortalHost,
  matchRegistry,
  parseRegistryPage,
  registryKindOfUrl,
} from './kit/domain/supplier-registry';
import { MAX_LOCATION_TEXT_LENGTH, type SupplierLocation } from './kit/domain/supplier-card-extra';
import { EGRUL_SOURCE_NAME, type EgrulSource } from './egrul-client';
import { SENTENCE_BREAK, isAboutPerson } from './page-sentences';
import { parseRegistryPeople } from './registry-people';
import { deriveDiscoveredFacts } from './supplier-discovery';

/**
 * Запись контактов в карточку без ответа сотрудника (доработки 01.12.2026, ответ 3):
 * рабочие телефон и почта с сайта поставщика, директор и владельцы из реестров юрлиц. Порт
 * создаётся только при `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED`: до согласования с юристом он
 * выключен, и люди на страницах реестров не разбираются вовсе.
 *
 * Записи никто не подтверждает, поэтому при любом сомнении контакт не пишется:
 * - ход начал сотрудник в чате, и право на карточки у него подтверждено;
 * - поставщик подтверждён: ИНН страницы реестра равен ИНН карточки либо сайт - это сайт
 *   карточки. Одного совпадения названия мало;
 * - пишется только пустое, занятую роль не меняет, ответственного за Прагматику не назначает;
 * - мобильные номера и личная почта не берутся: отличить рабочий номер от личного код не
 *   может.
 *
 * Директор (patch-143, Z2): сначала ЕГРЮЛ ФНС по ИНН карточки (ответ на этот ИНН и есть
 * подтверждение), источник в карточке - название реестра. ЕГРЮЛ на паузе (капча), не ответил
 * или руководителя не дал - директор со страниц запасных реестров, как раньше. Владельцы -
 * только со страниц запасных реестров: в ответе ЕГРЮЛ учредителей нет.
 */

/** Действие в журнале аудита: id карточки и числа, без имён и контактов. */
export const SUPPLIER_AUDIT_CONTACT_AUTOSAVE = 'suppliers.contact_autosave';
/** Сколько раз повторить запись от свежей карточки, если её успели изменить. */
const CONFLICT_RETRIES = 1;
/** ИНН юрлица: у предпринимателя (12 цифр) «руководителя» и «владельцев» нет. */
const LEGAL_INN_LENGTH = 10;
/** Длина даты `YYYY-MM-DD`. */
const ISO_DATE_CHARS = 10;
/** Городской номер или 8-800: номера с кодом 9xx мобильные. */
const WORK_PHONE = /^\+7[348]\d{9}$/u;
/** Предложение о чужих контактах: студия сайта, перевозчик, партнёр, отзыв клиента. */
const FOREIGN_CONTACT = new RegExp(
  '(?:разработ|создани|продвижени|поддержк)\\p{L}*\\s+сайт|' +
    'транспортн|перевозчик|партн[её]р|клиент|отзыв',
  'iu',
);
/** Роли из реестров - общий список обогащения и записи. */
const REGISTRY_ROLES = REGISTRY_PERSON_ROLES;
type RegistryRole = RegistryPersonRole;

/** Найденное значение и где оно есть: адрес страницы или название реестра (ЕГРЮЛ). */
export interface Found {
  value: string;
  url: string;
}

interface Findings {
  phone?: Found | undefined;
  email?: Found | undefined;
  people: Record<RegistryRole, Found[]>;
}

/** Сколько чего записано: для аудита и журнала. */
export interface SavedCounts {
  phones: number;
  emails: number;
  directors: number;
  owners: number;
  /** Из них ролей, добавленных уже известным людям. */
  rolesOfKnown: number;
}

/** Хост сайта без `www.`; портал, маркетплейс или не адрес - пустая строка. */
function siteHost(raw: string | undefined): string {
  if (raw === undefined || raw === '') return '';
  const host = siteHostOf(/^https?:\/\//iu.test(raw) ? raw : `https://${raw}`);
  if (host === '' || isPortalHost(host) || isMarketplaceSite(host)) return '';
  return host.replace(/^www\./u, '');
}

/** Адрес страницы для `source`: без запроса и якоря, в них бывают метки и личные параметры. */
function sourceUrl(raw: string): string {
  const url = new URL(raw);
  return `${url.origin}${url.pathname}`;
}

interface ConfirmedEvidence {
  /** Страницы реестров именно этого поставщика. */
  registryPages: ContactAutosaveEvidence['registryPages'];
  /** Хосты сайтов поставщика: из карточки и со страницы реестра с тем же ИНН. */
  hosts: ReadonlySet<string>;
}

/** Что из прочитанного точно относится к поставщику. Проверяется по свежей карточке. */
function confirmEvidence(
  card: SupplierCard,
  evidence: ContactAutosaveEvidence,
): ConfirmedEvidence {
  const cardHost = siteHost(card.website);
  const hosts = new Set(cardHost === '' ? [] : [cardHost]);
  const registryPages = evidence.registryPages.filter((page) => {
    // Страница могла открыться по другому адресу: нужна именно страница компании в реестре.
    const data = registryKindOfUrl(page.url) === null ? null : parseRegistryPage(page.html);
    if (data === null || data.inn?.length !== LEGAL_INN_LENGTH) return false;
    const match = matchRegistry({ name: supplierSearchName(card.name), inn: card.inn }, data);
    const registryHost = siteHost(data.site);
    if (match === 'inn') {
      if (registryHost !== '') hosts.add(registryHost);
      return true;
    }
    // Тёзок различает только сайт: он должен совпасть с сайтом карточки.
    return match === 'name' && cardHost !== '' && registryHost === cardHost;
  });
  return { registryPages, hosts };
}

/**
 * Текст страницы без людей и чужих контактов. Соседи предложения о человеке тоже убираются:
 * его телефон часто стоит отдельной строкой до или после имени.
 */
function workText(text: string): string {
  const sentences = text.split(SENTENCE_BREAK).filter((sentence) => sentence.trim() !== '');
  const personal = sentences.map(isAboutPerson);
  return sentences
    .filter(
      (sentence, index) =>
        personal[index - 1] !== true &&
        personal[index] !== true &&
        personal[index + 1] !== true &&
        !FOREIGN_CONTACT.test(sentence),
    )
    .join('\n');
}

/** Первые рабочие телефон и почта со страниц подтверждённого сайта. */
function siteFindings(
  card: SupplierCard,
  pages: ContactAutosaveEvidence['sitePages'],
  hosts: ReadonlySet<string>,
): Pick<Findings, 'phone' | 'email'> {
  const found: Pick<Findings, 'phone' | 'email'> = {};
  for (const page of pages) {
    const host = siteHost(page.url);
    if (host === '' || !hosts.has(host)) continue;
    const domain = registrableDomain(host);
    const facts = deriveDiscoveredFacts({
      texts: [workText(page.text)],
      candidateName: card.name,
      domain,
      query: '',
    });
    const url = sourceUrl(page.url);
    const phone = facts.phones.map(normalizePhone).find((value) => WORK_PHONE.test(value));
    // Почта на чужом домене в подвале сайта чаще принадлежит студии, а не поставщику.
    const email = facts.emails.find((value) => registrableDomain(emailDomain(value)) === domain);
    if (phone !== undefined) found.phone ??= { value: phone, url };
    if (email !== undefined) found.email ??= { value: email, url };
  }
  return found;
}

/** Директор и владельцы со страниц реестров; директор из ЕГРЮЛ, если он есть, - первым. */
function peopleFindings(
  pages: ContactAutosaveEvidence['registryPages'],
  egrulDirector?: Found,
): Findings['people'] {
  const parsed = pages.map((page) => ({
    url: sourceUrl(page.url),
    people: parseRegistryPeople(page.html),
  }));
  const directors = parsed.flatMap(({ url, people }) =>
    people.directors.map((value) => ({ value, url })),
  );
  // Разные директора на страницах: кто из них нынешний, код не решает.
  const sameDirector = new Set(directors.map((item) => foldName(item.value))).size === 1;
  // Владельцы - с одной страницы: объединение добавило бы вышедших по старым данным.
  const ownersPage = parsed.find(({ people }) => people.owners.length > 0);
  const pageDirector = sameDirector ? directors.slice(0, 1) : [];
  return {
    director: egrulDirector === undefined ? pageDirector : [egrulDirector],
    owner: (ownersPage?.people.owners ?? []).map((value) => ({
      value,
      url: ownersPage?.url ?? '',
    })),
  };
}

const foldName = (name: string): string =>
  name.trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ');

/** Слов в полном ФИО: меньше - по имени человека точно не определить. */
const FULL_NAME_WORDS = 3;

/**
 * Неполное имя с той же фамилией («Руководов И.П.»): возможно, тот же человек. Одной фамилии
 * мало: нужно совпавшее имя или инициал и ни одного расходящегося, иначе это разные люди.
 */
function mayBeSamePerson(contact: SupplierContact, name: string): boolean {
  const known = foldName(contact.fullName ?? '').split(/[\s.]+/u).filter((word) => word !== '');
  const [surname = '', ...given] = foldName(name).split(/[\s.]+/u).filter((word) => word !== '');
  const full = known.length >= FULL_NAME_WORDS && known.every((word) => word.length > 1);
  if (full || !known.includes(surname)) return false;
  const rest = known.filter((word, index) => word !== surname || index !== known.indexOf(surname));
  // Имя, затем отчество; «Иван Руководов» и «Руководов И.П.» сравниваются по порядку слов.
  const agrees = (word: string, index: number): boolean => {
    const part = given[index];
    if (part === undefined) return false;
    return word.length === 1 ? part.startsWith(word) : part === word;
  };
  return rest.length > 0 && rest.every(agrees);
}

/** Источник не длиннее предела поля: обрезанная ссылка вела бы не туда. */
function fitsSource(source: string): boolean {
  return source.length <= MAX_CONTACT_SOURCE_LENGTH;
}

/** Добавить роль человеку: известному - только роль, нового - отдельным контактом. */
function addRole(
  contacts: SupplierContact[],
  role: RegistryRole,
  person: Found,
  date: string,
): 'known' | 'added' | null {
  const known = contacts.find((item) => foldName(item.fullName ?? '') === foldName(person.value));
  const reference = `${person.url}, ${date}`;
  if (known !== undefined) {
    const auto = known.source?.startsWith(AUTO_CONTACT_SOURCE_PREFIX) === true;
    const mark = `роль «${CONTACT_ROLE_LABELS[role]}» из реестра: ${reference}`;
    // Прежний источник остаётся целиком, источник роли дописывается. У человека, найденного
    // сейчас же на той же странице, источник уже указан.
    const source =
      auto && known.source?.includes(reference) === true
        ? known.source
        : [known.source, mark].filter((part) => part !== undefined).join('; ');
    if (!fitsSource(source)) return null;
    known.roles = [...(known.roles ?? []), role];
    known.source = source;
    return 'known';
  }
  if (contacts.some((item) => mayBeSamePerson(item, person.value))) return null;
  const source = `${AUTO_CONTACT_SOURCE_PREFIX}${reference}`;
  if (contacts.length >= MAX_CONTACTS || !fitsSource(source)) return null;
  contacts.push({ fullName: person.value, roles: [role], source, isPrimary: false });
  return 'added';
}

/** Телефон и почта с сайта: только если такого вида контакта в карточке нет ни у кого. */
function addSiteContacts(
  contacts: SupplierContact[],
  findings: Findings,
  date: string,
  counts: SavedCounts,
): void {
  const phone = contacts.some((item) => item.phone !== undefined) ? undefined : findings.phone;
  const email = contacts.some((item) => item.email !== undefined) ? undefined : findings.email;
  const push = (url: string, fields: Pick<SupplierContact, 'phone' | 'email'>): void => {
    const source = `${AUTO_CONTACT_SOURCE_PREFIX}${url}, ${date}`;
    if (contacts.length >= MAX_CONTACTS || !fitsSource(source)) return;
    contacts.push({ ...fields, source, isPrimary: false });
    if (fields.phone !== undefined) counts.phones += 1;
    if (fields.email !== undefined) counts.emails += 1;
  };
  if (phone !== undefined && email !== undefined && phone.url === email.url) {
    push(phone.url, { phone: phone.value, email: email.value });
    return;
  }
  if (phone !== undefined) push(phone.url, { phone: phone.value });
  if (email !== undefined) push(email.url, { email: email.value });
}

/**
 * Директор и владельцы из реестров для карточки по тем же правилам, что у автосохранения
 * (разовое заполнение базы, Z3): только пустые роли, известному человеку - только роль.
 */
export function withRegistryPeople(
  card: SupplierCard,
  people: Findings['people'],
  date: string,
): { card: SupplierCard; counts: SavedCounts } | null {
  return withFindings(card, { people }, date);
}

/**
 * Директор из ЕГРЮЛ по ИНН свежей карточки: только если роли директора в карточке нет. Пауза,
 * отказ или сбой ЕГРЮЛ - `undefined` (дальше - запасные реестры); итог в журнал без имён.
 */
async function egrulDirectorFor(
  deps: SupplierCardsDeps,
  egrul: EgrulSource | undefined,
  card: SupplierCard,
  signal: AbortSignal | undefined,
): Promise<Found | undefined> {
  const inn = card.inn ?? '';
  if (egrul === undefined || inn.length !== LEGAL_INN_LENGTH) return undefined;
  if (card.contacts.some((contact) => contactHasRole(contact, 'director'))) return undefined;
  const result = await egrul.lookup(inn, signal);
  deps.log?.('contact_autosave_egrul', { status: result.status });
  if (result.status !== 'found' || result.directors.length !== 1) return undefined;
  const [value] = result.directors;
  return value === undefined ? undefined : { value, url: EGRUL_SOURCE_NAME };
}

/**
 * Хосты сайта поставщика, которым можно верить (ночное дообогащение, Z4): сайт карточки и сайт
 * со страницы реестра с тем же ИНН. Только страницы этих хостов дают рабочие контакты и места.
 */
export function confirmedSiteHosts(
  card: SupplierCard,
  registryPages: ContactAutosaveEvidence['registryPages'],
): string[] {
  return [...confirmEvidence(card, { supplierId: card.id, registryPages, sitePages: [] }).hosts];
}

/**
 * Карточка с найденным по правилам автосохранения (ночное дообогащение, Z4): рабочие телефон и
 * почта с подтверждённого сайта, директор (из ЕГРЮЛ, если он дан, иначе со страниц реестров) и
 * владельцы со страниц реестров. `people: false` - людей не пишет вовсе (автосохранение
 * контактов выключено). Только пустое; нечего добавить - `null`.
 */
export function withAutoEvidence(
  card: SupplierCard,
  evidence: ContactAutosaveEvidence,
  options: { egrulDirector?: string | undefined; people: boolean; date: string },
): { card: SupplierCard; counts: SavedCounts } | null {
  const confirmed = confirmEvidence(card, evidence);
  const head =
    options.egrulDirector === undefined
      ? undefined
      : { value: options.egrulDirector, url: EGRUL_SOURCE_NAME };
  const people = options.people
    ? peopleFindings(confirmed.registryPages, head)
    : { director: [], owner: [] };
  return withFindings(
    card,
    { ...siteFindings(card, evidence.sitePages, confirmed.hosts), people },
    options.date,
  );
}

/**
 * Места (офис, склад, производство) с подтверждённого сайта для карточки без мест (Z4): тот же
 * разбор, что у инструмента контактов с сайта (`deriveDiscoveredFacts`: только подписанные
 * места, без людей). Места берутся с одной страницы; источник - в примечании места. Места в
 * карточке есть - пусто.
 */
export function siteLocationsFor(
  card: SupplierCard,
  evidence: ContactAutosaveEvidence,
  date: string,
): SupplierLocation[] {
  if ((card.locations ?? []).length > 0) return [];
  const { hosts } = confirmEvidence(card, evidence);
  for (const page of evidence.sitePages) {
    const host = siteHost(page.url);
    if (host === '' || !hosts.has(host)) continue;
    const found = deriveDiscoveredFacts({
      texts: [page.text],
      candidateName: card.name,
      domain: registrableDomain(host),
      query: '',
    }).locations;
    const note = `${AUTO_CONTACT_SOURCE_PREFIX}${sourceUrl(page.url)}, ${date}`;
    // Обрезанная ссылка источника вела бы не туда: такое место не пишется.
    if (found.length === 0 || note.length > MAX_LOCATION_TEXT_LENGTH) continue;
    return found.map((location) => ({ ...location, note }));
  }
  return [];
}

/** Карточка с найденными контактами; нечего добавить - `null`. */
function withFindings(
  card: SupplierCard,
  findings: Findings,
  date: string,
): { card: SupplierCard; counts: SavedCounts } | null {
  const contacts = card.contacts.map((contact) => ({ ...contact }));
  const counts: SavedCounts = { phones: 0, emails: 0, directors: 0, owners: 0, rolesOfKnown: 0 };
  // Сначала общие контакты: если карточка пустая, основным станет телефон компании, а не человек.
  addSiteContacts(contacts, findings, date, counts);
  for (const role of REGISTRY_ROLES) {
    if (contacts.some((contact) => contactHasRole(contact, role))) continue;
    for (const person of findings.people[role]) {
      const result = addRole(contacts, role, person, date);
      if (result === null) continue;
      if (result === 'known') counts.rolesOfKnown += 1;
      if (role === 'director') counts.directors += 1;
      else counts.owners += 1;
    }
  }
  const changed = counts.phones + counts.emails + counts.directors + counts.owners > 0;
  return changed ? { card: normalizeSupplierCard({ ...card, contacts }), counts } : null;
}

/** Сотрудник и операция хода, из которого идёт запись. */
interface SaveTurn {
  userId: string;
  agentId: string;
  operationId: string;
}

/** Записать найденное; если карточку успели изменить, один раз повторить от свежей. */
async function saveFindings(
  deps: SupplierCardsDeps,
  registries: ContactAutosaveRegistries,
  turn: SaveTurn,
  evidence: ContactAutosaveEvidence,
  signal: AbortSignal | undefined,
): Promise<SavedCounts | null> {
  for (let attempt = 0; ; attempt += 1) {
    const current = await deps.suppliers.getCard(evidence.supplierId);
    if (current === null) return null;
    // Сайт или ИНН могли исправить, пока читались страницы: подтверждение считается заново.
    const confirmed = confirmEvidence(current, evidence);
    // ЕГРЮЛ ищет по ИНН свежей карточки; повтор после конфликта берёт ответ из кэша клиента.
    const head = await egrulDirectorFor(deps, registries.egrul, current, signal);
    const findings: Findings = {
      ...siteFindings(current, evidence.sitePages, confirmed.hosts),
      people: peopleFindings(confirmed.registryPages, head),
    };
    const nowIso = deps.clock.now().toISOString();
    const next = withFindings(current, findings, nowIso.slice(0, ISO_DATE_CHARS));
    if (next === null) return null;
    // Старые ошибки карточки здесь не исправляются: это изменило бы заполненные поля.
    if (validateSupplierCard(next.card).length > 0) {
      deps.log?.('contact_autosave_failed', { code: 'invalid_card' });
      return null;
    }
    try {
      await deps.suppliers.saveCard(
        { ...next.card, updatedBy: turn.userId, updatedAt: nowIso },
        current.updatedAt === undefined ? {} : { expectedUpdatedAt: current.updatedAt },
      );
      return next.counts;
    } catch (error) {
      const conflict = error instanceof DomainError && error.code === 'conflict';
      if (!conflict || attempt >= CONFLICT_RETRIES) throw error;
    }
  }
}

async function auditSaved(
  deps: SupplierCardsDeps,
  turn: SaveTurn,
  supplierId: string,
  counts: SavedCounts,
): Promise<void> {
  try {
    await deps.audit.append(
      {
        at: deps.clock.now().toISOString(),
        actor: `user:${turn.userId}`,
        agent: turn.agentId,
        action: SUPPLIER_AUDIT_CONTACT_AUTOSAVE,
        details:
          `supplier=${supplierId} phones=${counts.phones} emails=${counts.emails} ` +
          `directors=${counts.directors} owners=${counts.owners} ` +
          `rolesOfKnown=${counts.rolesOfKnown}`,
        result: 'ok',
      },
      joinKey(SUPPLIER_AUDIT_CONTACT_AUTOSAVE, turn.operationId, supplierId),
    );
  } catch (error) {
    // Карточка уже записана: сбой журнала не отменяет результат, но виден в логе.
    deps.log?.('contact_autosave_audit_failed', {
      code: isDomainError(error) ? error.code : 'unexpected',
    });
  }
}

/** Кто начал ход, если в нём можно писать в карточки; иначе `null`. */
async function allowedTurn(
  deps: SupplierCardsDeps,
  context: ToolContext,
): Promise<SaveTurn | null> {
  const { initiator, agentId, operationId } = context;
  if (!isEmployeeChatTurn(context) || initiator.kind !== 'user') return null;
  const { userId } = initiator;
  const verdict = await confirmCardVerdict(deps.access, { userId, botId: agentId });
  // Сбой каталога прав равен отказу, но виден в журнале: иначе запись пропала бы молча.
  if (verdict === 'unavailable') {
    deps.log?.('contact_autosave_failed', { code: 'rights_unavailable' });
  }
  return verdict === 'allowed' ? { userId, agentId, operationId } : null;
}

/** Реестры, к которым запись обращается сама (не через страницы обогащения). */
export interface ContactAutosaveRegistries {
  /** ЕГРЮЛ ФНС - основной источник директора. Нет - только страницы запасных реестров. */
  egrul?: EgrulSource | undefined;
}

/**
 * Автосохранение контактов. `deps` - те же зависимости, что у карточек: политика доступа
 * подключается к ним позже, поэтому читается в момент хода.
 */
export function createContactAutosave(
  deps: SupplierCardsDeps,
  registries: ContactAutosaveRegistries = {},
): ContactAutosave {
  return {
    async start(context) {
      const turn = await allowedTurn(deps, context);
      if (turn === null) return null;
      return {
        async save(evidence) {
          context.signal?.throwIfAborted();
          const counts = await saveFindings(deps, registries, turn, evidence, context.signal);
          if (counts === null) return;
          // Только числа: имена, контакты и адреса страниц остаются в карточке.
          deps.log?.('contact_autosave', { ...counts });
          await auditSaved(deps, turn, evidence.supplierId, counts);
        },
        registryRoles(card, pages) {
          // Те же проверки, что у записи: страница чужого юрлица или тёзки ролей не даёт, а
          // разные директора на страницах - это ещё не найденный директор.
          const evidence = { supplierId: card.id, registryPages: pages, sitePages: [] };
          const people = peopleFindings(confirmEvidence(card, evidence).registryPages);
          return REGISTRY_ROLES.filter((role) => people[role].length > 0);
        },
      };
    },
  };
}
