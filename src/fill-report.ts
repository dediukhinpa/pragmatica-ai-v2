import type { ChatChannel, ChatFile } from '@business-ai/core';

/**
 * Список «заполнено / осталось» после каждого документа (п.11, решение владельца 01.12). Список
 * считает и отправляет код, а не модель: отдельным сообщением сразу после файла. Канал
 * подтверждает отправку; не дошло - текст запоминается, и в конце хода обёртка рантайма
 * (`assembly/fill-report-guard.ts`) отправляет его ещё раз либо дописывает к ответу. То же с
 * файлом: если он не ушёл, ответ модели «всё отправлено» получит поправку от кода.
 *
 * В списке только названия мест, значений документа нет. Решение 03.11 «в чат уходит только
 * файл» этим заменено для списка; чек-лист со значениями в чат по-прежнему не уходит.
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
}

/** Дошёл ли список: `off` - список выключен. */
export type ReportStatus = 'sent' | 'not_sent' | 'off';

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
  const empty =
    report.incomplete === undefined ? 'пустых мест код не нашёл.' : 'найденных пустых мест нет.';
  return [
    `Файл «${maskLongNumbers(report.fileName)}»: что заполнено и что осталось.`,
    ...(filled.length === 0
      ? ['Заполнено: ничего.']
      : [`Заполнено (${filled.length}):`, ...placeLines(filled)]),
    ...(remaining.length === 0
      ? [`Осталось заполнить: ${empty}`]
      : [`Осталось заполнить (${remaining.length}):`, ...placeLines(remaining)]),
    ...(report.incomplete === undefined
      ? []
      : [`Список «осталось» может быть неполным: ${report.incomplete}`]),
    ...(notes.length === 0 ? [] : ['Проверьте:', ...notes]),
    'Документ не подписан и не согласован.',
  ].join('\n');
}

/** Указание модели после отправки: что она вправе сказать о списке. */
export function reportInstruction(status: ReportStatus): string {
  if (status === 'off') return '';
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
  let status: ReportStatus = 'sent';
  for (const threadId of new Set([employeeThreadId, fileThreadId])) {
    const replyKey = `${key}:fill-report:${threadId}`;
    if (await replyWithRetry(chat, threadId, body, replyKey, delayMs)) {
      forget(employeeThreadId, replyKey);
      continue;
    }
    status = 'not_sent';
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
