import { z } from 'zod';
import {
  failureName,
  joinKey,
  localDateKey,
  stableHash,
  writeState,
  type ChatChannel,
  type Clock,
  type FailureLog,
  type WorkflowStateStore,
} from '@business-ai/core';
import type { SupplierCrmSyncResult } from './agents/suppliers/crm-sync';
import {
  CRM_FINDING_SECTIONS,
  CRM_FINDING_TITLES,
  crmFindingsOf,
  isCrmFindingResolved,
  type CrmFinding,
  type CrmFindingSection,
} from './crm-suppliers-findings';
import { bold } from './chat-layout';

/**
 * Отчёт руководителю закупок по ночному проходу: только новое и изменившееся. О чём уже
 * сообщали, помнится по отпечатку. Пункт считается отправленным после того, как его сообщение
 * доставлено: сбой отправки оставляет пункт на следующую ночь. Получатель один и задаётся
 * настройкой; не задан - никому не пишем (подстановка другого человека раскрыла бы ему данные).
 */

/**
 * О чём уже сообщали: ключ пункта -> отпечаток. Не входит в `WORKFLOW_STATE_STALE_SCOPE`:
 * записи снимает сам отчёт, когда пункт исчезает, а чистка по сроку вернула бы старые
 * расхождения в отчёт как новые.
 */
export const CRM_REPORTED_NAMESPACE = 'suppliers:crm-reported.v1';
/** Сколько записей читается за один запрос. */
const REPORTED_PAGE_SIZE = 500;
/** Длина одного сообщения: столько читается в чате без сворачивания. */
export const CRM_REPORT_MAX_CHARS = 3_500;
/** Сообщений за одну ночь; остальное придёт в следующие. */
export const CRM_REPORT_MAX_PARTS = 4;

const reportedSchema = z.object({ fingerprint: z.string(), at: z.string() });

/** Зависимости отчёта. */
export interface CrmReportDeps {
  state: WorkflowStateStore;
  clock: Pick<Clock, 'now'>;
  timezone: string;
  /** Канал чата; нет - отправить нечем. */
  chat: Pick<ChatChannel, 'reply'> | undefined;
  /** Тред руководителя закупок (`CRM_SUPPLIERS_REPORT_THREAD_ID`). */
  threadId: string | undefined;
  log?: FailureLog | undefined;
}

/** Итог отчёта: `pending` - пункты, которые остались на следующую ночь. */
export interface CrmReportOutcome {
  status: 'nothing_new' | 'sent' | 'no_recipient' | 'failed';
  sent: number;
  pending: number;
}

/** Прочитать отпечатки уже сообщённых пунктов. */
async function readReported(state: WorkflowStateStore): Promise<Map<string, string>> {
  const reported = new Map<string, string>();
  let after: string | null = null;
  for (;;) {
    const page = await state.list(CRM_REPORTED_NAMESPACE, after, REPORTED_PAGE_SIZE);
    for (const entry of page) {
      const parsed = reportedSchema.safeParse(entry.value);
      // Повреждённая запись - как неизвестный отпечаток: о пункте сообщат ещё раз.
      reported.set(entry.key, parsed.success ? parsed.data.fingerprint : '');
    }
    const last = page.at(-1);
    if (last === undefined) return reported;
    after = last.key;
  }
}

/** Часть отчёта: пункты, которые уместились в одно сообщение. */
interface ReportPart {
  findings: CrmFinding[];
  body: string;
}

/** Разложить пункты по сообщениям; заголовок раздела повторяется в каждом. */
function partsOf(findings: readonly CrmFinding[]): ReportPart[] {
  const parts: ReportPart[] = [];
  let part: ReportPart = { findings: [], body: '' };
  let section: CrmFindingSection | null = null;
  const ordered = CRM_FINDING_SECTIONS.flatMap((name) =>
    findings.filter((finding) => finding.section === name),
  );
  for (const finding of ordered) {
    const line = `\n• ${finding.text}`;
    const heading = `\n\n${bold(CRM_FINDING_TITLES[finding.section])}`;
    const added = section === finding.section ? line : `${heading}${line}`;
    if (part.findings.length > 0 && part.body.length + added.length > CRM_REPORT_MAX_CHARS) {
      parts.push(part);
      part = { findings: [finding], body: `${heading}${line}` };
    } else {
      part.findings.push(finding);
      part.body += added;
    }
    section = finding.section;
  }
  return part.findings.length === 0 ? parts : [...parts, part];
}

/** Шапка сообщения: дата, итоги прохода и сколько всего пунктов. */
function headerOf(
  result: SupplierCrmSyncResult,
  dateKey: string,
  position: { part: number; parts: number; total: number; deferred: number },
): string {
  const { part, parts, total, deferred } = position;
  const lines = [
    bold(
      `Обновление поставщиков из Битрикс24, ${dateKey}` +
        (parts > 1 ? ` (${part} из ${parts})` : ''),
    ),
    '',
    `Прочитано компаний: ${result.scanned}, новых карточек: ${result.created}, ` +
      `дополнено: ${result.enriched}. Новых пунктов для проверки: ${total}.`,
  ];
  if (result.stoppedBy !== 'none') {
    lines.push('Список прочитан не целиком. Следующей ночью он читается заново, с начала.');
  }
  if (deferred > 0) lines.push(`Ещё ${deferred} пришлю следующей ночью.`);
  return lines.join('\n');
}

/** Забыть пункты, которые сняты: вернутся - о них сообщат снова. */
async function forgetResolved(
  state: WorkflowStateStore,
  reported: ReadonlyMap<string, string>,
  findings: readonly CrmFinding[],
  result: SupplierCrmSyncResult,
): Promise<void> {
  const current = new Set(findings.map((finding) => finding.key));
  const items = new Map(result.items.map((item) => [item.companyId, item]));
  for (const key of reported.keys()) {
    if (current.has(key) || !isCrmFindingResolved(key, result, items)) continue;
    await state.delete(CRM_REPORTED_NAMESPACE, key);
  }
}

/** Итог отметки расхождений показанными. */
export interface CrmMarkOutcome {
  /** Отмечено бы (пробно) или отмечено (`--apply`), по полям расхождения. */
  byField: Map<string, number>;
  marked: number;
  /** Уже отмечены с тем же отпечатком: не трогаются. */
  already: number;
}

/** Поле расхождения из ключа пункта `difference:<компания>:<поле>`. */
function differenceField(key: string): string {
  return key.split(':').slice(2).join(':');
}

/**
 * Отметить текущие расхождения прохода показанными, ничего не отправляя (patch-139): те же
 * ключ и отпечаток, что пишет `sendCrmReport`, поэтому ночной отчёт их не пришлёт, пока они
 * не изменятся. Только раздел «difference»: проблемы, «решить по компаниям», «нет в CRM» и
 * вопросы о типе и виде остаются. Без `apply` ничего не пишет, только считает. Уже отмеченное
 * с тем же отпечатком не перезаписывается: повтор ничего не меняет.
 */
export async function markCrmDifferencesReported(
  deps: Pick<CrmReportDeps, 'state' | 'clock'>,
  result: SupplierCrmSyncResult,
  apply: boolean,
): Promise<CrmMarkOutcome> {
  const differences = crmFindingsOf(result).filter(({ section }) => section === 'difference');
  const reported = await readReported(deps.state);
  const fresh = differences.filter(({ key, fingerprint }) => reported.get(key) !== fingerprint);
  const byField = new Map<string, number>();
  for (const { key } of fresh) {
    const field = differenceField(key);
    byField.set(field, (byField.get(field) ?? 0) + 1);
  }
  if (apply) {
    const at = deps.clock.now().toISOString();
    for (const { key, fingerprint } of fresh) {
      await writeState(deps.state, CRM_REPORTED_NAMESPACE, key, { fingerprint, at });
    }
  }
  return { byField, marked: fresh.length, already: differences.length - fresh.length };
}

/**
 * Отправить руководителю закупок новые и изменившиеся пункты прохода. Пробный проход не
 * сообщается никогда: его пункты пометились бы как сообщённые.
 */
export async function sendCrmReport(
  deps: CrmReportDeps,
  result: SupplierCrmSyncResult,
  signal?: AbortSignal,
): Promise<CrmReportOutcome> {
  if (result.dryRun) return { status: 'nothing_new', sent: 0, pending: 0 };
  const { state, chat, threadId, log } = deps;
  // Функция, а не проверка поля: отмена может случиться между сообщениями.
  const cancelled = (): boolean => signal?.aborted === true;
  const findings = crmFindingsOf(result);
  const reported = await readReported(state);
  const fresh = findings.filter(({ key, fingerprint }) => reported.get(key) !== fingerprint);
  // Срок задачи вышел: платформа может запустить её снова, поэтому здесь уже ничего не пишем.
  if (cancelled()) return { status: 'failed', sent: 0, pending: fresh.length };
  await forgetResolved(state, reported, findings, result);
  if (fresh.length === 0) return { status: 'nothing_new', sent: 0, pending: 0 };
  if (threadId === undefined || chat === undefined) {
    log?.('supplier_crm_report_no_recipient', { pending: fresh.length });
    return { status: 'no_recipient', sent: 0, pending: fresh.length };
  }
  const now = deps.clock.now();
  const dateKey = localDateKey(now, deps.timezone);
  const parts = partsOf(fresh).slice(0, CRM_REPORT_MAX_PARTS);
  const planned = parts.reduce((sum, part) => sum + part.findings.length, 0);
  let sent = 0;
  for (const [index, part] of parts.entries()) {
    if (cancelled()) break;
    const header = headerOf(result, dateKey, {
      part: index + 1,
      parts: parts.length,
      total: fresh.length,
      deferred: fresh.length - planned,
    });
    const content = part.findings.map(({ key, fingerprint }) => [key, fingerprint]);
    try {
      await chat.reply(
        threadId,
        { text: `${header}${part.body}` },
        // Дата в ключе: вернувшееся расхождение канал не примет за повтор старого сообщения.
        joinKey('suppliers-crm-report', dateKey, stableHash(content)),
      );
    } catch (error) {
      log?.('supplier_crm_report_failed', { code: failureName(error) });
      return { status: 'failed', sent, pending: fresh.length - sent };
    }
    for (const { key, fingerprint } of part.findings) {
      await writeState(state, CRM_REPORTED_NAMESPACE, key, { fingerprint, at: now.toISOString() });
    }
    sent += part.findings.length;
  }
  return { status: sent === 0 ? 'failed' : 'sent', sent, pending: fresh.length - sent };
}
