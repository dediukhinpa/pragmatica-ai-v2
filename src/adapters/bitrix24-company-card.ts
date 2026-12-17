/**
 * Чтение компании Битрикс24 «по требованию» (задача 201): карточка компании и её реквизиты в
 * момент вопроса о юрлицах. Только чтение: два запроса (`crm.item.get` и `crm.requisite.list`),
 * общий клиент портала с ограничителем частоты, приоритет обычного (не фонового) чтения.
 *
 * Почему `crm.item.get`, а не `crm.company.get`: компании воронки «Поставщики» старые методы
 * отдают с пустыми пользовательскими полями (проверка на бою 08.12.2026).
 */

import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { isDomainError } from '@business-ai/core';
import { z } from 'zod';
import { companyFileFields } from './bitrix24-company-files';
import { readFieldInfos } from './bitrix24-item-fields';
import { legalFieldText, parseLegalEntitiesText } from './bitrix24-legal-entities-text';
import type { LegalEntitiesField } from './bitrix24-legal-field';
import { bitrixCompanyUrl } from '../agents/shared/bitrix-link';
import {
  BITRIX_REQUISITES_MAX,
  type BitrixCompanyCard,
  type BitrixCompanyFileField,
  type BitrixCompanyReader,
  type BitrixRequisite,
} from '../agents/suppliers/bitrix-company';

type PortalClient = Bitrix24PortalClient['client'];

/** Тип сущности «компания» в `crm.item.*` и в реквизитах. */
const COMPANY_ENTITY_TYPE_ID = 4;
/** Чтение по просьбе сотрудника идёт с приоритетом обычных запросов, не фоновых. */
const READ_PRIORITY = 'send' as const;
const REQUISITE_SELECT = [
  'ID',
  'ENTITY_ID',
  'RQ_INN',
  'RQ_KPP',
  'RQ_OGRN',
  'RQ_OGRNIP',
  'RQ_DIRECTOR',
  'RQ_COMPANY_FULL_NAME',
];
const text = z.string().nullish();
const itemReply = z.object({ item: z.object({ title: text }).passthrough().nullish() });
const requisiteRow = z
  .object({
    RQ_INN: text,
    RQ_KPP: text,
    RQ_OGRN: text,
    RQ_OGRNIP: text,
    RQ_DIRECTOR: text,
    RQ_COMPANY_FULL_NAME: text,
  })
  .passthrough();
const requisitesReply = z.array(z.unknown());

function clean(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Читатель компаний портала. */
export class Bitrix24CompanyCards implements BitrixCompanyReader {
  constructor(
    private readonly client: PortalClient,
    /** Адрес портала для ссылки; нет - карточка без ссылки. */
    private readonly portalOrigin: string | undefined,
    /** Поле «Все юридические лица»; не задано - читаются только реквизиты. */
    private readonly legalField?: LegalEntitiesField,
  ) {}

  async read(companyId: string, signal?: AbortSignal): Promise<BitrixCompanyCard | null> {
    let item: z.infer<typeof itemReply>['item'];
    const legalKey = (await this.legalField?.key(signal)) ?? null;
    try {
      const reply = await this.client.callMethod(
        'crm.item.get',
        { entityTypeId: COMPANY_ENTITY_TYPE_ID, id: Number(companyId) },
        itemReply,
        { priority: READ_PRIORITY, signal, retryUnknown: true },
      );
      item = reply.item;
    } catch (error) {
      // Компании нет: портал отвечает «не найдено» - это ответ, а не сбой.
      if (isDomainError(error) && error.code === 'not_found') return null;
      throw error;
    }
    if (item === null || item === undefined) return null;
    const rows = await this.client.callMethod(
      'crm.requisite.list',
      {
        filter: { ENTITY_TYPE_ID: COMPANY_ENTITY_TYPE_ID, ENTITY_ID: Number(companyId) },
        order: { ID: 'ASC' },
        select: REQUISITE_SELECT,
      },
      requisitesReply,
      { priority: READ_PRIORITY, signal, retryUnknown: true },
    );
    const requisites: BitrixRequisite[] = [];
    for (const raw of rows.slice(0, BITRIX_REQUISITES_MAX)) {
      const parsed = requisiteRow.safeParse(raw);
      if (!parsed.success) continue;
      const row = parsed.data;
      const entry: BitrixRequisite = {
        fullName: clean(row.RQ_COMPANY_FULL_NAME),
        inn: clean(row.RQ_INN),
        kpp: clean(row.RQ_KPP),
        ogrn: clean(row.RQ_OGRN) ?? clean(row.RQ_OGRNIP),
        director: clean(row.RQ_DIRECTOR),
      };
      requisites.push(entry);
    }
    // Юрлица из поля «Все юридические лица»: ИНН, которого нет в реквизитах, добавляется; ИНН
    // из обоих мест объединяется (название берётся из реквизита, а если там пусто - из текста).
    if (legalKey !== null) {
      const text = legalFieldText((item as Record<string, unknown>)[legalKey]);
      for (const mention of parseLegalEntitiesText(text)) {
        const same = requisites.find((entry) => entry.inn === mention.inn);
        if (same === undefined) {
          requisites.push({
            inn: mention.inn,
            ...(mention.name === '' ? {} : { fullName: mention.name }),
          });
        } else if (same.fullName === undefined && mention.name !== '') {
          same.fullName = mention.name;
        }
      }
    }
    // Файловые поля (Презентация, Портфолио, Прайсы...): по типу «файл» в описании полей. Описание
    // не прочиталось - файлов просто нет в ответе, остальное карточки не страдает.
    const files = await this.filesOf(item as Record<string, unknown>, signal);
    const url = bitrixCompanyUrl(this.portalOrigin, companyId);
    return {
      id: companyId,
      title: clean(item.title) ?? '',
      ...(url === undefined ? {} : { url }),
      requisites,
      legalFieldFound: legalKey !== null,
      ...(files.length === 0 ? {} : { files }),
    };
  }

  private async filesOf(
    item: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<BitrixCompanyFileField[]> {
    try {
      const infos =
        this.legalField === undefined
          ? await readFieldInfos(this.client, 'crm.company.fields', signal)
          : await this.legalField.infos(signal);
      return companyFileFields(item, infos, this.portalOrigin);
    } catch (error) {
      if (isDomainError(error)) return [];
      throw error;
    }
  }
}
