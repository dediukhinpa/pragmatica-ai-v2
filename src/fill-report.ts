import type { ChatChannel, ChatFile } from '@business-ai/core';
import { blocks, bold, labelled } from './chat-layout';

/**
 * Список «заполнено / осталось» после каждого документа (п.11, решение владельца 01.12). Список
 * считает и отправляет код, а не модель: отдельным сообщением сразу после файла. Канал
 * подтверждает отправку; не дошло - текст запоминается, и в конце хода обёртка рантайма
 * (`assembly/fill-report-guard.ts`) отправляет его ещё раз либо дописывает к ответу. То же с
 * файлом: если он не ушёл, ответ модели «всё отправлено» получит поправку от кода.
 *
 * В списке только названия мест, значений документа нет. Решение 03.11 «в чат уходит только
 * файл» этим заменено для списка; чек-лист со значениями в чат по-прежнему не уходит.
 *
 * Режим `reply` (patch-147, жалоба владельца 09.12: отдельное сообщение кода без форматирования
 * дублировало ответ модели): код список НЕ отправляет, а отдаёт модели в выходе инструмента;
 * модель перечисляет его в своём ответе, а обёртка в конце хода сверяет, что каждое место из
 * «осталось» названо, и дописывает упущенное к тому же ответу. `separate` - прежнее поведение.
 */

/** Событие журнала: список не дошёл отдельным сообщением. */
export const FILL_REPORT_FAILED_EVENT = 'fill_report_not_sent';
/** Событие журнала: документ не ушёл сотруднику. */
export const DOCUMENT_SEND_FAILED_EVENT = 'document_not_sent';

/** Сколько раз подряд отправляем список. */
export const REPORT_ATTEMPTS = 3;
/** Пауза между попытками, мс. */
const REPORT_RETRY_DELAY_MS = 500;
/** Сколько тредов с недоставленным помним; сверх этого забывается самый старый. */
const MAX_THREADS = 200;

/** От 9 цифр подряд, в том числе через пробел или дефис: ИНН, счёт, телефон. */
const LONG_NUMBER = /\d(?:[  -]?\d){8,}/gu;
const HIDDEN_NUMBER = '[номер скрыт]';

/** Что код сделал с документом: названия мест, без значений. */
export interface FillReport {
  fileName: string;
  filled: readonly string[];
  remaining: readonly string[];
  /** Почему список «осталось» может быть неполным; нет - код проверил все места. */
  incomplete?: string | undefined;
  /** Что проверить в готовом файле. */
  notes?: readonly string[] | undefined;
  /**
   * Что поставила система, а не сотрудник, - отдельными строками, не в «заполнено» (patch-147,
   * решение связного 09.12: сегодняшняя дата договора поставки). Сотрудник получает их как есть
   * в обоих режимах; в `reply` их сверяет обёртка конца хода.
   */
  systemLines?: readonly string[] | undefined;
}

/** Как список доходит до сотрудника: отдельным сообщением кода или в ответе агента. */
export const FILL_REPORT_MODES = ['separate', 'reply'] as const;
export type FillReportMode = (typeof FILL_REPORT_MODES)[number];

/**
 * Дошёл ли список: `off` - список выключен; `reply` - список отдан модели для её ответа
 * (режим `reply`), отдельного сообщения нет.
 */
export type ReportStatus = 'sent' | 'not_sent' | 'off' | 'reply';

/** Скрыть длинные номера: подпись поля или строка формы может содержать реквизит. */
export function maskLongNumbers(text: string): string {
  return text.replace(LONG_NUMBER, HIDDEN_NUMBER);
}

/** Строки без пустых: номера скрыты, пробелы сжаты. */
function cleanItems(items: readonly string[]): string[] {
  return items
    .map((item) => maskLongNumbers(item).replace(/\s+/gu, ' ').trim())
    .filter((item) => item !== '');
}

/** Места с одной подписью - разные места формы: строка одна, но их число видно. */
function placeLines(items: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return [...counts].map(([item, count]) =>
    count === 1 ? `- ${item}` : `- ${item} (мест: ${count})`,
  );
}

/** Текст списка для сотрудника: формулировки задаёт код. */
export function fillReportText(report: FillReport): string {
  const filled = cleanItems(report.filled);
  const remaining = cleanItems(report.remaining);
  const notes = [...new Set(cleanItems(report.notes ?? []))].map((note) => `- ${note}`);
  const systemLines = [...new Set(cleanItems(report.systemLines ?? []))];
  const empty =
    report.incomplete === undefined ? 'пустых мест код не нашёл.' : 'найденных пустых мест нет.';
  return blocks(
    bold(`Файл «${maskLongNumbers(report.fileName)}»: что заполнено и что осталось.`),
    filled.length === 0
      ? 'Заполнено: ничего.'
      : [bold(`Заполнено (${filled.length}):`), ...placeLines(filled)],
    systemLines,
    [
      ...(remaining.length === 0
        ? [`Осталось заполнить: ${empty}`]
        : [bold(`Осталось заполнить (${remaining.length}):`), ...placeLines(remaining)]),
      ...(report.incomplete === undefined
        ? []
        : [`Список «осталось» может быть неполным: ${report.incomplete}`]),
    ],
    notes.length === 0 ? [] : [bold('Проверьте:'), ...notes],
    'Документ не подписан и не согласован.',
  );
}

/** Пункты списка для ответа модели: «а; б; в» или «ничего». */
function inlineItems(items: readonly string[]): string {
  const clean = [...new Set(cleanItems(items))];
  return clean.length === 0 ? 'ничего' : clean.join('; ');
}

/**
 * Список для ответа модели (режим `reply`): те же места, что в отдельном сообщении, но
 * перечисляет их модель одним списком; формулировки мест задаёт код.
 */
export function replyListInstruction(report: FillReport): string {
  const incomplete =
    report.incomplete === undefined
      ? ''
      : ` Список «осталось» может быть неполным: ${maskLongNumbers(report.incomplete)}.`;
  const notes = [...new Set(cleanItems(report.notes ?? []))];
  const systemLines = [...new Set(cleanItems(report.systemLines ?? []))]
    .map((line) => ` Отдельной строкой, не в «заполнено», передай сотруднику дословно: «${line}»`)
    .join('');
  return (
    ' Список «заполнено / осталось» отдельным сообщением НЕ отправлен: перечисли его сам в ' +
    'итоговом ответе, одним списком, в обычном форматировании, без повторов (одно место - один ' +
    `пункт). Файл «${maskLongNumbers(report.fileName)}». Заполнено: ` +
    `${inlineItems(report.filled)}. Осталось заполнить: ${inlineItems(report.remaining)}.` +
    systemLines +
    incomplete +
    (notes.length === 0 ? '' : ` Проверить: ${notes.join('; ')}.`) +
    ' Каждое место из «осталось» назови: код сверит ответ и допишет пропущенное.'
  );
}

/** Указание модели после отправки: что она вправе сказать о списке. */
export function reportInstruction(status: ReportStatus, report?: FillReport): string {
  if (status === 'off') return '';
  if (status === 'reply') return report === undefined ? '' : replyListInstruction(report);
  return status === 'sent'
    ? ' Список «заполнено / осталось» код уже отправил сотруднику отдельным сообщением: не ' +
        'повторяй его и не меняй, скажи остальное.'
    : ' Список «заполнено / осталось» отдельным сообщением НЕ дошёл: не говори, что всё ' +
        'отправлено. Код сам добавит список к твоему ответу.';
}

/** Журнал: только коды и числа, имён файлов и текста ошибок нет. */
export type ReportLog = (event: string, fields?: Record<string, string | number>) => void;

/** Что не дошло; у файла повтора нет: его повторяет только сам инструмент. */
interface Undelivered {
  text: string;
  resend?: (() => Promise<void>) | undefined;
}

/** Тред сотрудника -> ключ -> что не дошло. */
const undelivered = new Map<string, Map<string, Undelivered>>();

function remember(threadId: string, key: string, note: Undelivered): void {
  const notes = undelivered.get(threadId) ?? new Map<string, Undelivered>();
  notes.set(key, note);
  undelivered.set(threadId, notes);
  if (undelivered.size <= MAX_THREADS) return;
  const oldest = undelivered.keys().next();
  if (oldest.done !== true) undelivered.delete(oldest.value);
}

function forget(threadId: string, key: string): void {
  const notes = undelivered.get(threadId);
  notes?.delete(key);
  if (notes?.size === 0) undelivered.delete(threadId);
}

/** Документ, который уходит сотруднику вместе со списком. */
export interface DocumentDelivery {
  chat: ChatChannel;
  /** `deps.fillReport`: нет или false - уходит только файл, как раньше. */
  enabled: boolean | undefined;
  /** `deps.fillReportMode`: нет - `separate`, список отдельным сообщением, как раньше. */
  mode?: FillReportMode | undefined;
  log?: ReportLog | undefined;
  /** Тред диалога: сюда всегда приходит список. */
  employeeThreadId: string;
  /** Куда уходит файл: тред проверяющего или тот же диалог. */
  fileThreadId: string;
  file: ChatFile;
  /** Ключ отправки файла, с тредом получателя. */
  key: string;
  report: FillReport;
  /** Пауза между попытками (в тестах 0). */
  retryDelayMs?: number | undefined;
}

/** Отправить текст с повторами; ключ один, поэтому дубля не будет. */
async function replyWithRetry(
  chat: ChatChannel,
  threadId: string,
  text: string,
  key: string,
  delayMs: number,
): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await chat.reply(threadId, { text }, key);
      return true;
    } catch {
      if (attempt >= REPORT_ATTEMPTS) return false;
      await Bun.sleep(delayMs);
    }
  }
}

/**
 * Отправить документ и список к нему. Сбой отправки файла пробрасывается, как раньше. Сбой
 * отправки списка файл не отменяет: он уже ушёл, а повтор инструмента дал бы второй документ.
 */
export async function deliverWithReport(delivery: DocumentDelivery): Promise<ReportStatus> {
  const { chat, employeeThreadId, fileThreadId, file, key } = delivery;
  if (delivery.enabled !== true) {
    await chat.sendFile(fileThreadId, file, key);
    return 'off';
  }
  const fileNote = `file:${fileThreadId}:${file.name}`;
  try {
    await chat.sendFile(fileThreadId, file, key);
  } catch (error) {
    delivery.log?.(DOCUMENT_SEND_FAILED_EVENT, { stage: 'file' });
    const name = maskLongNumbers(file.name);
    remember(employeeThreadId, fileNote, { text: `Файл «${name}» не отправлен: сбой отправки.` });
    throw error;
  }
  forget(employeeThreadId, fileNote);
  const body = fillReportText(delivery.report);
  const delayMs = delivery.retryDelayMs ?? REPORT_RETRY_DELAY_MS;
  const reply = delivery.mode === 'reply';
  // reply: в тред сотрудника список идёт ответом модели, код только запомнит, что сверить.
  // Проверяющий в другом треде ответа модели не видит: ему список уходит, как раньше.
  if (reply) rememberReplyCheck(employeeThreadId, key, delivery.report);
  let status: ReportStatus = reply ? 'reply' : 'sent';
  const recipients = new Set([employeeThreadId, fileThreadId]);
  if (reply) recipients.delete(employeeThreadId);
  for (const threadId of recipients) {
    const replyKey = `${key}:fill-report:${threadId}`;
    if (await replyWithRetry(chat, threadId, body, replyKey, delayMs)) {
      forget(employeeThreadId, replyKey);
      continue;
    }
    // В reply сотрудник получит список ответом модели: статус про его тред не меняется.
    if (!reply) status = 'not_sent';
    delivery.log?.(FILL_REPORT_FAILED_EVENT, { attempts: REPORT_ATTEMPTS });
    const lead =
      threadId === employeeThreadId
        ? 'Список «заполнено / осталось» не удалось отправить отдельным сообщением, он здесь.'
        : 'Проверяющему список «заполнено / осталось» не дошёл, передайте его сами.';
    remember(employeeThreadId, replyKey, {
      text: `${lead}\n${body}`,
      resend: () => chat.reply(threadId, { text: body }, replyKey),
    });
  }
  return status;
}

/**
 * Последняя попытка в конце хода. Возвращает тексты того, что так и не дошло. Записи остаются,
 * пока обёртка не подтвердит, что добавила их к ответу (`forgetUndelivered`): если ответа нет
 * (ход оборвался или остановлен), они попадут в следующий ответ этого треда.
 */
export async function settleUndelivered(threadId: string): Promise<string[]> {
  for (const [key, note] of [...(undelivered.get(threadId) ?? [])]) {
    if (note.resend === undefined) continue;
    try {
      await note.resend();
      forget(threadId, key);
    } catch {
      // Канал всё ещё недоступен: текст уйдёт вместе с ответом.
    }
  }
  return [...(undelivered.get(threadId)?.values() ?? [])].map((note) => note.text);
}

/** Тексты добавлены к ответу: больше их не повторяем. */
export function forgetUndelivered(threadId: string): void {
  undelivered.delete(threadId);
}

/** Что должен содержать ответ модели по одному документу (режим reply). */
interface ReplyCheck {
  /** Места «осталось»: каждое названо. */
  places: string[];
  /** Строки системы (`FillReport.systemLines`): каждая передана дословно. */
  lines: string[];
}

/** Тред сотрудника -> ключ документа -> что должен содержать ответ. */
const replyChecks = new Map<string, Map<string, ReplyCheck>>();

/** Запомнить, что сверить в ответе модели (режим reply). */
function rememberReplyCheck(threadId: string, key: string, report: FillReport): void {
  const checks = replyChecks.get(threadId) ?? new Map<string, ReplyCheck>();
  checks.set(key, {
    places: cleanItems(report.remaining),
    lines: cleanItems(report.systemLines ?? []),
  });
  replyChecks.set(threadId, checks);
  if (replyChecks.size <= MAX_THREADS) return;
  const oldest = replyChecks.keys().next();
  if (oldest.done !== true) replyChecks.delete(oldest.value);
}

/** Места «осталось» по всем документам хода в треде, без повторов. */
export function pendingReplyItems(threadId: string): string[] {
  const checks = [...(replyChecks.get(threadId)?.values() ?? [])];
  return [...new Set(checks.flatMap((check) => check.places))];
}

/** Строки системы по всем документам хода в треде, без повторов. */
export function pendingReplyLines(threadId: string): string[] {
  const checks = [...(replyChecks.get(threadId)?.values() ?? [])];
  return [...new Set(checks.flatMap((check) => check.lines))];
}

/** Ответ сверен: записи треда больше не нужны. */
export function forgetReplyItems(threadId: string): void {
  replyChecks.delete(threadId);
}

/** Сравнение мест с ответом: без регистра, «ё» = «е», без кавычек, знаков и разметки. */
export function normalizeReplyText(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Места, которых нет в ответе (нормализованно). */
export function missingInReply(output: string, items: readonly string[]): string[] {
  const text = ` ${normalizeReplyText(output)} `;
  return items.filter((item) => {
    const place = normalizeReplyText(item);
    return place !== '' && !text.includes(` ${place} `);
  });
}

/** Дописка к ответу модели: упущенные места коротким блоком, упущенные строки системы как есть. */
export function replyAddendum(missing: readonly string[], lines: readonly string[] = []): string {
  return [...(missing.length === 0 ? [] : labelled('Ещё не заполнено', missing)), ...lines].join(
    '\n',
  );
}
