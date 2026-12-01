import { z } from 'zod';
import type { JsonValue, WorkflowStateStore } from '@business-ai/core';
import { readState, writeState } from '@business-ai/core';

/**
 * Связи «компания CRM -> карточка поставщика»: ключ - id компании, значение - id карточки.
 * Без них переименование компании в CRM (ИНН в CRM нет) дало бы вторую карточку. Не входят в
 * `WORKFLOW_STATE_STALE_SCOPE`: записей не больше числа компаний-поставщиков в CRM, а потеря
 * связи ведёт к дублю. По ним же видно компании, которых в разделе CRM больше нет.
 */
export const SUPPLIER_CRM_LINK_NAMESPACE = 'suppliers:crm-link.v1';
/** Сколько связей читается за один запрос. */
const LINKS_PAGE_SIZE = 500;

const linkSchema = z.object({
  supplierId: z.string().min(1),
  at: z.string().min(1),
  /**
   * С какого прохода компании нет в CRM. Такие компании уже учтены и не входят в проверку
   * «пропало подозрительно много»: иначе за годы их набралось бы на вечную тревогу.
   */
  missingSince: z.string().min(1).optional(),
});

/** Связь компании CRM с карточкой. */
export type CrmLink = z.infer<typeof linkSchema>;

/** Хранилище связей: настоящее либо пробное (записи только в памяти). */
export interface CrmLinks {
  get(companyId: string): Promise<CrmLink | null>;
  set(companyId: string, link: CrmLink): Promise<void>;
  remove(companyId: string): Promise<void>;
  /** Все связи: id компании и связь. */
  all(): Promise<Map<string, CrmLink>>;
}

function linkJson(link: CrmLink): JsonValue {
  return {
    supplierId: link.supplierId,
    at: link.at,
    ...(link.missingSince === undefined ? {} : { missingSince: link.missingSince }),
  };
}

/** Связи в состоянии сценариев. */
export class StateCrmLinks implements CrmLinks {
  constructor(private readonly state: WorkflowStateStore) {}

  get(companyId: string): Promise<CrmLink | null> {
    return readState(this.state, SUPPLIER_CRM_LINK_NAMESPACE, companyId, linkSchema);
  }

  async set(companyId: string, link: CrmLink): Promise<void> {
    await writeState(this.state, SUPPLIER_CRM_LINK_NAMESPACE, companyId, linkJson(link));
  }

  remove(companyId: string): Promise<void> {
    return this.state.delete(SUPPLIER_CRM_LINK_NAMESPACE, companyId);
  }

  async all(): Promise<Map<string, CrmLink>> {
    const links = new Map<string, CrmLink>();
    let after: string | null = null;
    for (;;) {
      const page = await this.state.list(SUPPLIER_CRM_LINK_NAMESPACE, after, LINKS_PAGE_SIZE);
      for (const entry of page) {
        const parsed = linkSchema.safeParse(entry.value);
        if (parsed.success) links.set(entry.key, parsed.data);
      }
      const last = page.at(-1);
      if (last === undefined) return links;
      after = last.key;
    }
  }
}

/** Связи пробного прохода: чтение из настоящих, изменения только в памяти. */
export class PreviewCrmLinks implements CrmLinks {
  /** Изменённые связи; null - связь снята. */
  private readonly changed = new Map<string, CrmLink | null>();

  constructor(private readonly base: CrmLinks) {}

  async get(companyId: string): Promise<CrmLink | null> {
    const changed = this.changed.get(companyId);
    return changed === undefined ? this.base.get(companyId) : changed;
  }

  async set(companyId: string, link: CrmLink): Promise<void> {
    this.changed.set(companyId, link);
  }

  async remove(companyId: string): Promise<void> {
    this.changed.set(companyId, null);
  }

  async all(): Promise<Map<string, CrmLink>> {
    const links = await this.base.all();
    for (const [companyId, link] of this.changed) {
      if (link === null) links.delete(companyId);
      else links.set(companyId, link);
    }
    return links;
  }
}
