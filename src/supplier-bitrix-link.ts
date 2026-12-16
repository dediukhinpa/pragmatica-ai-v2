import { failureName, type FailureLog } from '@business-ai/core';
import type { SupplierCrmSyncResult } from './agents/suppliers/crm-sync';
import { isValidInn } from './kit/domain/requisites';
import type {
  CrmSupplierCompany,
  CrmSuppliers,
  CrmSuppliersPage,
  CrmSuppliersQuery,
} from './kit/ports/crm-suppliers';

/**
 * Привязка поставщиков к компаниям Битрикс24 (задача 201, решение владельца): по ИНН ставится
 * `suppliers.bitrix_company_id`. Шаг идёт ВНУТРИ суточного прохода `suppliers.crm-sync` и
 * использует уже прочитанные им компании и реквизиты: к порталу он не добавляет ни одного
 * запроса (`TapCrmSuppliers` лишь запоминает то, что проход получил от порта). Пишет он
 * единственный столбец; остальные поля карточки и правила прохода не затрагиваются.
 *
 * Правила сопоставления (намеренно узкие):
 * - только ИНН с верной контрольной суммой; у компании их несколько (все реквизиты и поле
 *   «Все юридические лица»), совпадение по любому;
 *   без ИНН у поставщика или у компании - не привязываем;
 * - у ИНН в портале несколько компаний или у ИНН в базе несколько поставщиков - неоднозначно,
 *   не привязываем, число таких случаев идёт в событие;
 * - привязка только по полностью прочитанному списку: оборванный проход, нечитаемые строки или
 *   компания без прочитанных реквизитов могли скрыть вторую компанию с тем же ИНН;
 * - уже стоящую связь не снимаем («компании нет» по списку не доказано); сменить её может только
 *   однозначное совпадение с другой компанией.
 */

/** Порция поставщиков за один запрос к базе. */
export const BITRIX_LINK_DB_PAGE = 500;

/** Поставщик для сопоставления: id, ИНН и текущая связь. */
export interface BitrixLinkSupplier {
  id: string;
  inn: string | null;
  bitrixCompanyId: string | null;
}

/** Доступ к базе: чтение страницы и запись ТОЛЬКО столбца связи. */
export interface BitrixLinkStore {
  /** Страница поставщиков с `id` строго больше `afterId` (null - с начала), по возрастанию id. */
  listPage(afterId: string | null, limit: number): Promise<BitrixLinkSupplier[]>;
  /** Записать связь; true - строка изменилась. Других полей запись не касается. */
  setCompanyId(supplierId: string, companyId: string): Promise<boolean>;
}

/** Итог шага: только числа. */
export interface BitrixLinkOutcome {
  status: 'done' | 'skipped' | 'failed';
  /** Причина пропуска (`skipped`): неполное чтение списка. */
  reason?: string;
  companies: number;
  withoutInn: number;
  linked: number;
  unchanged: number;
  ambiguous: number;
}

/** Цифры ИНН; null, если ИНН неверный. */
export function linkInnOf(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '');
  return isValidInn(digits) ? digits : null;
}

/**
 * Порт CRM-«прослойка»: отдаёт проходу всё, что отдал настоящий порт, и запоминает компании
 * (id, ИНН, признак непрочитанных реквизитов) и счётчики неполноты. Запросов не добавляет.
 */
export class TapCrmSuppliers implements CrmSuppliers {
  readonly passes: readonly string[];
  /** Компании по id: повторные выдачи (запас по времени, разные проходы) схлопываются. */
  readonly seen = new Map<string, { inns: string[]; incomplete: boolean }>();
  unreadable = 0;

  constructor(private readonly inner: CrmSuppliers) {
    this.passes = inner.passes;
  }

  async listSupplierCompanies(query: CrmSuppliersQuery): Promise<CrmSuppliersPage> {
    const page = await this.inner.listSupplierCompanies(query);
    this.unreadable += page.unreadable;
    for (const company of page.companies) this.remember(company);
    return page;
  }

  private remember(company: CrmSupplierCompany): void {
    // Реквизиты не прочитаны: ИНН неизвестен, а не «пуст» - список нельзя считать полным.
    const incomplete = company.unread?.includes('requisites') === true;
    // Все ИНН компании: основной, из всех реквизитов и из поля «Все юридические лица».
    const inns = incomplete
      ? []
      : [
          ...new Set(
            [company.inn, ...(company.legalInns ?? [])]
              .map(linkInnOf)
              .filter((inn): inn is string => inn !== null),
          ),
        ];
    this.seen.set(company.id, { inns, incomplete });
  }
}

/** Все поставщики с ИНН: ИНН -> поставщики. */
async function readSuppliers(store: BitrixLinkStore): Promise<Map<string, BitrixLinkSupplier[]>> {
  const byInn = new Map<string, BitrixLinkSupplier[]>();
  let after: string | null = null;
  for (;;) {
    const page = await store.listPage(after, BITRIX_LINK_DB_PAGE);
    for (const supplier of page) {
      const inn = linkInnOf(supplier.inn);
      if (inn === null) continue;
      const list = byInn.get(inn) ?? [];
      list.push(supplier);
      byInn.set(inn, list);
    }
    const last = page.at(-1);
    if (last === undefined || page.length < BITRIX_LINK_DB_PAGE) return byInn;
    after = last.id;
  }
}

/**
 * Привязать поставщиков по запомненным компаниям. Вызывается после прохода; ошибки не
 * пробрасываются (событие `supplier_bitrix_link_failed`): сбой привязки не должен портить итог
 * прохода и отчёт.
 */
export async function linkSuppliersToBitrix(
  tap: TapCrmSuppliers,
  result: Pick<SupplierCrmSyncResult, 'dryRun' | 'stoppedBy'>,
  store: BitrixLinkStore,
  log?: FailureLog,
): Promise<BitrixLinkOutcome> {
  const tally: BitrixLinkOutcome = {
    status: 'done',
    companies: tap.seen.size,
    withoutInn: 0,
    linked: 0,
    unchanged: 0,
    ambiguous: 0,
  };
  try {
    const incomplete = [...tap.seen.values()].some((company) => company.incomplete);
    const reason =
      result.dryRun
        ? 'dry_run'
        : result.stoppedBy !== 'none'
          ? `stopped_${result.stoppedBy}`
          : tap.unreadable > 0
            ? 'unreadable_rows'
            : incomplete
              ? 'requisites_unread'
              : tap.seen.size === 0
                ? 'no_companies'
                : undefined;
    if (reason !== undefined) {
      // Пробный проход ничего не пишет - и событие о нём не нужно.
      if (reason !== 'dry_run') log?.('supplier_bitrix_link_skipped', { reason });
      return { ...tally, status: 'skipped', reason };
    }
    const companiesByInn = new Map<string, Set<string>>();
    for (const [id, company] of tap.seen) {
      if (company.inns.length === 0) {
        tally.withoutInn += 1;
        continue;
      }
      for (const inn of company.inns) {
        const ids = companiesByInn.get(inn) ?? new Set<string>();
        ids.add(id);
        companiesByInn.set(inn, ids);
      }
    }
    for (const [inn, owners] of await readSuppliers(store)) {
      const ids = companiesByInn.get(inn);
      if (ids === undefined) continue;
      // Неоднозначно с любой стороны: не привязываем.
      if (ids.size !== 1 || owners.length !== 1) {
        tally.ambiguous += 1;
        continue;
      }
      const owner = owners[0];
      const companyId = [...ids][0];
      if (owner === undefined || companyId === undefined) continue;
      if (owner.bitrixCompanyId === companyId) {
        tally.unchanged += 1;
      } else if (await store.setCompanyId(owner.id, companyId)) {
        tally.linked += 1;
      }
    }
    const { status: _status, reason: _reason, ...counters } = tally;
    log?.('supplier_bitrix_link', counters);
    if (tally.ambiguous > 0) log?.('supplier_bitrix_link_ambiguous', { count: tally.ambiguous });
    return tally;
  } catch (error) {
    log?.('supplier_bitrix_link_failed', { code: failureName(error) });
    return { ...tally, status: 'failed' };
  }
}
