import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AgentRunResult } from '@business-ai/core';
import { buildDeclaration, callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  FILL_REPORT_REPLY_COMPLETED_EVENT,
  configureFillReportGuard,
  withUndelivered,
} from '../../src/assembly/fill-report-guard';
import {
  deliverWithReport,
  fillReportText,
  forgetReplyItems,
  forgetUndelivered,
  missingInReply,
  replyAddendum,
  reportInstruction,
  type DocumentDelivery,
} from '../../src/fill-report';
import { FILL_REPORT_PROMPT, FILL_REPORT_REPLY_PROMPT } from '../../src/documents-forms-prompt';
import { SYSTEM_CONTRACT_DATE_LINE } from '../../src/template-fill-report';
import { createDocumentsAgent } from '../../src/agents/documents/declaration';
import { FlakyChat, encode } from './document-forms-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Режим DOCUMENTS_FILL_REPORT_MODE=reply (patch-147): список «заполнено / осталось» идёт одним
 * сообщением - в ответе модели; код сверяет ответ и дописывает упущенное к тому же ответу.
 */

const THREAD = 'documents/u-reply';
const REVIEWER = 'documents/u-reply-reviewer';
const REPORT = {
  fileName: 'NDA.docx',
  filled: ['наименование поставщика', 'ИНН поставщика'],
  remaining: ['номер основного договора', 'размер штрафа', 'дата договора'],
};
/** Тот же список с датой договора от системы (patch-147, решение связного 09.12). */
const DATED_REPORT = { ...REPORT, systemLines: [SYSTEM_CONTRACT_DATE_LINE] };
const FULL_ANSWER =
  'Готово. Заполнено: наименование поставщика, ИНН поставщика.\n' +
  'Осталось заполнить:\n- **Номер основного договора**\n- Размер штрафа\n- Дата договора';

let chat: FlakyChat;
let events: string[];
const log = (event: string): void => {
  events.push(event);
};

function delivery(overrides: Partial<DocumentDelivery> = {}): DocumentDelivery {
  return {
    chat,
    enabled: true,
    mode: 'reply',
    log,
    employeeThreadId: THREAD,
    fileThreadId: THREAD,
    file: { name: 'NDA.docx', mimeType: 'text/plain', content: encode('x') },
    key: 'ключ-reply',
    report: REPORT,
    retryDelayMs: 0,
    ...overrides,
  };
}

const done = (output: string, overrides: Partial<AgentRunResult> = {}): AgentRunResult => ({
  threadId: THREAD,
  status: 'completed',
  output,
  ...overrides,
});

beforeEach(() => {
  chat = new FlakyChat();
  events = [];
  forgetUndelivered(THREAD);
  forgetReplyItems(THREAD);
  configureFillReportGuard({ enabled: true, mode: 'reply', log });
});
afterAll(() => configureFillReportGuard({ enabled: false }));

describe('reply: код не шлёт список отдельным сообщением', () => {
  test('уходит только файл, список - модели в выходе инструмента', async () => {
    expect(await deliverWithReport(delivery())).toBe('reply');
    expect(chat.files(THREAD)).toHaveLength(1);
    expect(chat.texts(THREAD)).toEqual([]);
    const instruction = reportInstruction('reply', REPORT);
    expect(instruction).toContain('Заполнено: наименование поставщика; ИНН поставщика.');
    expect(instruction).toContain(
      'Осталось заполнить: номер основного договора; размер штрафа; дата договора.',
    );
    expect(instruction).toContain('одним списком');
  });

  test('проверяющий в другом треде получает список, сотрудник - нет', async () => {
    await deliverWithReport(delivery({ fileThreadId: REVIEWER }));
    expect(chat.texts(REVIEWER)).toEqual([fillReportText(REPORT)]);
    expect(chat.texts(THREAD)).toEqual([]);
  });

  test('ответ назвал все места: ответ не меняется', async () => {
    await deliverWithReport(delivery());
    const result = done(FULL_ANSWER);
    expect(await withUndelivered(result, THREAD, undefined)).toBe(result);
    expect(events).toEqual([]);
  });

  test('упущенные места дописываются к тому же ответу коротким блоком', async () => {
    await deliverWithReport(delivery());
    const answer = 'Готово. Осталось: номер основного договора.';
    const result = await withUndelivered(done(answer), THREAD, undefined);
    expect(result.output).toBe(`${answer}\n\nЕщё не заполнено:\n• размер штрафа\n• дата договора`);
    expect(chat.texts(THREAD)).toEqual([]);
    expect(events).toEqual([FILL_REPORT_REPLY_COMPLETED_EVENT]);
    // Сверено один раз: следующий ответ не трогается.
    const next = done('Ещё что-нибудь?');
    expect(await withUndelivered(next, THREAD, undefined)).toBe(next);
  });

  test('файл не ушёл: поправка, как раньше, и места не сверяются', async () => {
    chat.failFiles = 1;
    await expect(deliverWithReport(delivery())).rejects.toThrow('файл не принят');
    const result = await withUndelivered(done('Отправил.'), THREAD, undefined);
    expect(result.output).toContain('Файл «NDA.docx» не отправлен');
    expect(result.output).not.toContain('Ещё не заполнено');
  });

  test('ход без ответа сотруднику сверку не теряет', async () => {
    await deliverWithReport(delivery());
    const silent = done('', { turnEndedByTool: true });
    expect(await withUndelivered(silent, THREAD, undefined)).toBe(silent);
    const later = await withUndelivered(done('Готово.'), THREAD, undefined);
    expect(later.output).toContain('Ещё не заполнено:\n• номер основного договора');
  });

  test('строка о дате системы: в указании модели, упущенная - дописывается как есть', async () => {
    const report = DATED_REPORT;
    await deliverWithReport(delivery({ report }));
    expect(chat.texts(THREAD)).toEqual([]);
    expect(reportInstruction('reply', report)).toContain(
      `дословно: «${SYSTEM_CONTRACT_DATE_LINE}»`,
    );
    const result = await withUndelivered(done(FULL_ANSWER), THREAD, undefined);
    expect(result.output).toBe(`${FULL_ANSWER}\n\n${SYSTEM_CONTRACT_DATE_LINE}`);
    expect(events).toEqual([FILL_REPORT_REPLY_COMPLETED_EVENT]);
  });

  test('строку передала модель (другой регистр, кавычки, ё): ответ не меняется', async () => {
    await deliverWithReport(delivery({ report: DATED_REPORT }));
    const answer =
      `${FULL_ANSWER}\n_дата договора - СЕГОДНЯШНЯЯ, поставлена системой для расчета НДС и ` +
      'сроков; если договор датируется другим днем, назовите «дату»_';
    const result = done(answer);
    expect(await withUndelivered(result, THREAD, undefined)).toBe(result);
    expect(events).toEqual([]);
  });

  test('упущены и места, и строка: блок «Ещё не заполнено», затем строка', async () => {
    await deliverWithReport(delivery({ report: DATED_REPORT }));
    const answer = 'Готово. Осталось: номер основного договора, дата договора.';
    const result = await withUndelivered(done(answer), THREAD, undefined);
    expect(result.output).toBe(
      `${answer}\n\n${replyAddendum(['размер штрафа'], [SYSTEM_CONTRACT_DATE_LINE])}`,
    );
    expect(result.output).toContain(
      `Ещё не заполнено: размер штрафа\n${SYSTEM_CONTRACT_DATE_LINE}`,
    );
  });

  test('сравнение без регистра, «ё», кавычек и разметки; часть слова не считается', () => {
    expect(missingInReply('**Размер ШТРАФА** — нет', ['размер штрафа'])).toEqual([]);
    expect(missingInReply('счёт поставщика', ['счет поставщика'])).toEqual([]);
    expect(missingInReply('датаs договора', ['дата договора'])).toEqual(['дата договора']);
  });

  test('настоящий рантайм: на ход с документом одно исходящее сообщение', async () => {
    const turn = scriptedRuntime(buildDeclaration(), { sent: [] }, [
      callTool('1', 'lookup', { query: 'a' }),
      say('Готово, файл выше. Осталось: номер основного договора, размер штрафа.'),
    ]);
    await deliverWithReport(delivery());
    const result = await turn.runtime.run(turn.spec, THREAD, 'заполни NDA');
    // Текст в чат уходит один - ответ хода; код отдельного сообщения не слал.
    expect(chat.texts(THREAD)).toEqual([]);
    expect(result.output).toContain('Ещё не заполнено: дата договора');
    expect(result.output.match(/Ещё не заполнено/gu)).toHaveLength(1);
  });
});

describe('separate по умолчанию: прежнее поведение', () => {
  test('separate: строка о дате системы - в сообщении кода, отдельной строкой', async () => {
    configureFillReportGuard({ enabled: true, log });
    const report = DATED_REPORT;
    expect(await deliverWithReport(delivery({ mode: undefined, report }))).toBe('sent');
    const [text] = chat.texts(THREAD);
    expect(text?.split('\n')).toContain(SYSTEM_CONTRACT_DATE_LINE);
    const result = done('Готово.');
    expect(await withUndelivered(result, THREAD, undefined)).toBe(result);
  });

  test('режим не задан - список отдельным сообщением, ответ не сверяется', async () => {
    configureFillReportGuard({ enabled: true, log });
    expect(await deliverWithReport(delivery({ mode: undefined }))).toBe('sent');
    expect(chat.texts(THREAD)).toEqual([fillReportText(REPORT)]);
    const result = done('Готово.');
    expect(await withUndelivered(result, THREAD, undefined)).toBe(result);
  });

  test('промпт по режиму: reply - свой абзац вместо «код отправил список»', () => {
    const prompt = (fillReportMode?: 'separate' | 'reply') =>
      createDocumentsAgent({
        model: 'm',
        fillReport: true,
        ...(fillReportMode === undefined ? {} : { fillReportMode }),
      }).prompt;
    expect(prompt()).toContain(FILL_REPORT_PROMPT);
    expect(prompt('separate')).toContain(FILL_REPORT_PROMPT);
    expect(prompt('reply')).toContain(FILL_REPORT_REPLY_PROMPT);
    expect(prompt('reply')).not.toContain(FILL_REPORT_PROMPT);
    expect(FILL_REPORT_REPLY_PROMPT).toContain('одним списком; не дублируй');
  });
});
