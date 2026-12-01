import { z } from 'zod';
import { DomainError, defineTool, registrableDomain, stableHash } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import { readCandidatePageTexts } from './agents/order-calc/web-page-facts';
import { maskDigitSeries } from './agents/suppliers/card-view';
import type { SupplierCardFields } from './agents/suppliers/card-fields';
import { prepareEditRequest, turnScope, type TurnScope } from './agents/suppliers/supplier-tools';
import { mergeLocations, type SupplierLocation } from './kit/domain/supplier-card-extra';
import { assertMayWriteCards, deriveDiscoveredFacts } from './supplier-discovery';

/**
 * Контакты с сайта для СУЩЕСТВУЮЩИХ карточек (сотрудники просили «зайди на сайты и добавь
 * контакты», а агент умел только искать и отвечал отказом). С 01.12.2026 с сайта берутся и
 * адреса офисов, складов и производств с данными для перевозчиков: только подписанные на
 * странице, заполненное в карточке не меняется. Сайт берётся из карточки, страницы
 * читает и разбирает код теми же правилами, что и пополнение базы: ФИО, должности и личные почты
 * не извлекаются. Модели возвращаются только итоги; контакты видит сотрудник в показе правки,
 * запись - после его ответа (`confirmSupplierRequest`).
 */

/** Карточек за один вызов: чтение сайтов входит в предел чтений за ход. */
export const SITE_CONTACTS_MAX = 5;

const inputSchema = z.object({
  /** id карточек из findSupplierCard. */
  supplierIds: z.array(z.string().min(1)).min(1).max(SITE_CONTACTS_MAX),
});

const STATUSES = ['shown', 'no_site', 'not_read', 'nothing_found', 'no_changes', 'failed'] as const;
const outputSchema = z.object({
  message: z.string(),
  results: z.array(
    z.object({
      supplierId: z.string(),
      name: z.string(),
      status: z.enum(STATUSES),
      /** Токен показа: с ним confirmSupplierRequest записывает ответ сотрудника. */
      requestId: z.string().optional(),
    }),
  ),
});
type Output = z.infer<typeof outputSchema>;
type ItemResult = Output['results'][number];

const MESSAGE =
  'Правки со статусом shown показаны сотруднику, в базе ничего не записано: закончите ход и ' +
  'дождитесь ответа. no_site - в карточке нет сайта; not_read - сайт не открылся; ' +
  'nothing_found - сайт открылся, но контактов и адресов компании на нём не нашлось; ' +
  'no_changes - всё это уже есть в карточке. Скажите об этом сотруднику по каждой карточке.';

/** Цифры телефона: разная запись одного номера не должна давать второй контакт. */
function digitsOf(phone: string): string {
  return phone.replace(/\D/gu, '').replace(/^8(?=\d{10}$)/u, '7');
}

/**
 * Места, которые добавляют сведения к карточке. Правка карточки заменяет поля совпавшего места,
 * поэтому слияние делается заранее: записанное сотрудником важнее найденного на сайте.
 */
function newLocations(
  current: readonly SupplierLocation[],
  found: readonly SupplierLocation[],
): SupplierLocation[] {
  const known = new Set(current.map((item) => stableHash(item)));
  return mergeLocations(current, found, false).filter((item) => !known.has(stableHash(item)));
}

/** Прочитать сайт одной карточки и показать правку; карточка без новых сведений не меняется. */
async function prepareOne(
  deps: OrderCalcDeps,
  scope: TurnScope,
  context: ToolContext,
  supplierId: string,
): Promise<ItemResult> {
  const card = await scope.deps.suppliers.getCard(supplierId);
  if (card === null) return { supplierId, name: '', status: 'failed' };
  const base = { supplierId, name: maskDigitSeries(card.name) };
  if (card.website === undefined || card.website === '') return { ...base, status: 'no_site' };
  const texts = await readCandidatePageTexts(deps, context, card.website);
  if (texts.length === 0) return { ...base, status: 'not_read' };
  const facts = deriveDiscoveredFacts({
    texts,
    candidateName: card.name,
    domain: registrableDomain(card.website),
    query: '',
  });
  if (facts.phones.length === 0 && facts.emails.length === 0 && facts.locations.length === 0) {
    return { ...base, status: 'nothing_found' };
  }
  const knownEmails = new Set(card.contacts.map((item) => item.email?.toLowerCase()));
  const knownPhones = new Set(card.contacts.map((item) => digitsOf(item.phone ?? '')));
  const contacts: NonNullable<SupplierCardFields['contacts']> = [
    ...facts.emails
      .filter((email) => !knownEmails.has(email.toLowerCase()))
      .map((email) => ({ email })),
    ...facts.phones
      .filter((phone) => !knownPhones.has(digitsOf(phone)))
      .map((phone) => ({ phone })),
  ];
  const locations = newLocations(card.locations ?? [], facts.locations);
  if (contacts.length === 0 && locations.length === 0) return { ...base, status: 'no_changes' };
  try {
    const shown = await prepareEditRequest(scope, context.agentId, {
      supplierId,
      changes: {
        ...(contacts.length === 0 ? {} : { contacts }),
        ...(locations.length === 0 ? {} : { locations }),
      },
    });
    return {
      ...base,
      status: shown.status === 'invalid' ? 'failed' : shown.status,
      ...(shown.requestId === undefined ? {} : { requestId: shown.requestId }),
    };
  } catch (error) {
    // Отказ в праве общий для всех карточек; прочий сбой одной не прячет уже показанные.
    if (!(error instanceof DomainError) || error.code === 'access_denied') throw error;
    return { ...base, status: 'failed' };
  }
}

/** Прочитать сайты карточек и показать сотруднику правку с найденными контактами и адресами. */
export const prepareContactsFromSite = defineTool<
  z.infer<typeof inputSchema>,
  Output,
  OrderCalcDeps
>({
  name: 'prepareContactsFromSite',
  description:
    'Дополнить СУЩЕСТВУЮЩИЕ карточки поставщиков контактами и адресами (офисы, склады, ' +
    'производства, данные для перевозчиков) с их сайтов («зайди на сайт и добавь контакты», ' +
    '«найди адреса складов»). supplierIds - id из findSupplierCard, до 5 за вызов. Адрес ' +
    'сайта код берёт из карточки, сам читает страницы и сам показывает сотруднику правку; ничего, кроме ' +
    'id, не передавайте. Запись только по ответу сотрудника: confirmSupplierRequest с ' +
    'requestId каждой карточки.',
  // Показ нескольких правок подряд: повтор оборванного хода задвоил бы показ.
  replay: 'confirm',
  inputSchema,
  outputSchema,
  async execute(input, deps, context) {
    const scope = await turnScope(deps, context);
    await assertMayWriteCards(scope, context.agentId);
    const results: ItemResult[] = [];
    for (const supplierId of new Set(input.supplierIds)) {
      results.push(await prepareOne(deps, scope, context, supplierId));
    }
    deps.log?.('supplier_site_contacts', {
      cards: results.length,
      shown: results.filter((item) => item.status === 'shown').length,
    });
    return { message: MESSAGE, results };
  },
});
