import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AgentRunResult } from '@business-ai/core';
import { buildDeclaration, callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  FILL_REPORT_APPENDED_EVENT,
  configureFillReportGuard,
  withUndelivered,
} from '../../src/assembly/fill-report-guard';
import {
  DOCUMENT_SEND_FAILED_EVENT,
  FILL_REPORT_FAILED_EVENT,
  REPORT_ATTEMPTS,
  deliverWithReport,
  fillReportText,
  forgetUndelivered,
  reportInstruction,
  type DocumentDelivery,
} from '../../src/fill-report';
import { FlakyChat, encode } from './document-forms-support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** Список «заполнено / осталось»: текст и доставка, которую проверяет код, а не модель. */

const THREAD = 'documents/u-report';
const REVIEWER = 'documents/u-reviewer';
const REPORT = { fileName: 'Договор.docx', filled: ['ИНН'], remaining: ['КПП'] };
const CLAIM = 'Всё отправлено.';

let chat: FlakyChat;
let events: string[];
const log = (event: string): void => {
  events.push(event);
};

function delivery(overrides: Partial<DocumentDelivery> = {}): DocumentDelivery {
  return {
    chat,
    enabled: true,
    log,
    employeeThreadId: THREAD,
    fileThreadId: THREAD,
    file: { name: 'Договор.docx', mimeType: 'text/plain', content: encode('x') },
    key: 'ключ',
    report: REPORT,
    retryDelayMs: 0,
    ...overrides,
  };
}

const done = (overrides: Partial<AgentRunResult> = {}): AgentRunResult => ({
  threadId: THREAD,
  status: 'completed',
  output: CLAIM,
  ...overrides,
});

beforeEach(() => {
  chat = new FlakyChat();
  events = [];
  forgetUndelivered(THREAD);
  configureFillReportGuard({ enabled: true, log });
});
afterAll(() => configureFillReportGuard({ enabled: false }));

describe('текст списка', () => {
  test('считает места, одинаковые подписи не теряет и скрывает длинные номера', () => {
    const text = fillReportText({
      fileName: 'Форма.docx',
      filled: ['ИНН', 'ИНН', ' '],
      remaining: ['КПП', 'Телефон', 'Телефон', 'счёт 4070-2810 7701 0012 3800'],
      notes: ['адрес: Тула, 5', 'адрес: Тула, 5'],
    });
    expect(text).toContain('[B]Заполнено (2):[/B]\n- ИНН (мест: 2)\n\n[B]Осталось');
    expect(text).toContain(
      '[B]Осталось заполнить (4):[/B]\n- КПП\n- Телефон (мест: 2)\n- счёт [номер скрыт]\n',
    );
    expect(text.match(/адрес: Тула, 5/gu)).toHaveLength(1);
    expect(text).toContain('[B]Проверьте:[/B]\n- адрес: Тула, 5');
    expect(text).toContain('не подписан');
  });

  test('неполная проверка не выдаётся за «всё заполнено»', () => {
    const full = fillReportText({ fileName: 'a', filled: [], remaining: [] });
    const partial = fillReportText({ fileName: 'a', filled: [], remaining: [], incomplete: 'x.' });
    expect(full).toContain('пустых мест код не нашёл');
    expect(partial).not.toContain('пустых мест код не нашёл');
    expect(partial).toContain('может быть неполным: x.');
  });
});

describe('отправка списка', () => {
  test('выключено: уходит только файл', async () => {
    expect(await deliverWithReport(delivery({ enabled: undefined }))).toBe('off');
    expect(chat.outboxOf(THREAD)).toHaveLength(1);
    expect(reportInstruction('off')).toBe('');
  });

  test('список приходит после файла без участия модели и без дубля при повторе', async () => {
    expect(await deliverWithReport(delivery())).toBe('sent');
    expect(await deliverWithReport(delivery())).toBe('sent');
    expect(chat.files(THREAD)).toHaveLength(1);
    expect(chat.texts(THREAD)).toEqual([fillReportText(REPORT)]);
  });

  test('проверяющий в другом треде: список получают оба', async () => {
    await deliverWithReport(delivery({ fileThreadId: REVIEWER }));
    expect(chat.files(REVIEWER)).toHaveLength(1);
    expect(chat.texts(REVIEWER)).toHaveLength(1);
    expect(chat.texts(THREAD)).toHaveLength(1);
  });

  test('временный сбой закрывают повторы', async () => {
    chat.failReplies = REPORT_ATTEMPTS - 1;
    expect(await deliverWithReport(delivery())).toBe('sent');
    expect(chat.texts(THREAD)).toHaveLength(1);
    expect(events).toEqual([]);
  });
});

describe('проверка в конце хода', () => {
  test('список не дошёл: код дописывает его к «всё отправлено»', async () => {
    chat.failReplies = REPORT_ATTEMPTS + 1;
    expect(await deliverWithReport(delivery())).toBe('not_sent');
    expect(reportInstruction('not_sent')).toContain('не говори, что всё отправлено');
    const result = await withUndelivered(done(), THREAD, undefined);
    expect(result.output).toStartWith(`${CLAIM}\n\n`);
    expect(result.output).toContain('не удалось отправить отдельным сообщением');
    expect(result.output).toContain(fillReportText(REPORT));
    expect(events).toEqual([FILL_REPORT_FAILED_EVENT, FILL_REPORT_APPENDED_EVENT]);
    // Следующий ответ список не повторяет.
    expect(await withUndelivered(done(), THREAD, undefined)).toEqual(done());
  });

  test('канал ожил к концу хода: список уходит сообщением, ответ не меняется', async () => {
    chat.failReplies = REPORT_ATTEMPTS;
    await deliverWithReport(delivery());
    expect(await withUndelivered(done(), THREAD, undefined)).toEqual(done());
    expect(chat.texts(THREAD)).toEqual([fillReportText(REPORT)]);
  });

  test('файл не ушёл: в ответе поправка; удачный повтор её снимает', async () => {
    chat.failFiles = 1;
    await expect(deliverWithReport(delivery())).rejects.toThrow('файл не принят');
    expect(events).toEqual([DOCUMENT_SEND_FAILED_EVENT]);
    expect(chat.texts(THREAD)).toEqual([]);
    const failed = await withUndelivered(done(), THREAD, undefined);
    expect(failed.output).toContain('Файл «Договор.docx» не отправлен');

    chat.failFiles = 1;
    await expect(deliverWithReport(delivery())).rejects.toThrow('файл не принят');
    await deliverWithReport(delivery());
    expect(await withUndelivered(done(), THREAD, undefined)).toEqual(done());
  });

  test('ход без ответа сотруднику список не теряет', async () => {
    chat.failReplies = Number.MAX_SAFE_INTEGER;
    await deliverWithReport(delivery());
    const silent = [
      done({ status: 'suspended' }),
      done({ turnEndedByTool: true }),
    ] as AgentRunResult[];
    for (const result of silent) {
      expect(await withUndelivered(result, THREAD, undefined)).toEqual(result);
    }
    const nested = await withUndelivered(done(), THREAD, { context: { mode: 'call' } });
    expect(nested).toEqual(done());
    expect((await withUndelivered(done(), THREAD, undefined)).output).toContain('- КПП');
  });

  test('настоящий рантайм: run и stream дописывают список, чужой тред не трогают', async () => {
    const turn = () =>
      scriptedRuntime(buildDeclaration(), { sent: [] }, [
        callTool('1', 'lookup', { query: 'a' }),
        say(CLAIM),
      ]);
    chat.failReplies = Number.MAX_SAFE_INTEGER;
    await deliverWithReport(delivery());
    const other = turn();
    expect((await other.runtime.run(other.spec, 'чужой', 'сделай')).output).toBe(CLAIM);
    const first = turn();
    const result = await first.runtime.run(first.spec, THREAD, 'сделай');
    expect(result.output).toContain(fillReportText(REPORT));

    await deliverWithReport(delivery({ key: 'второй' }));
    const second = turn();
    let output = '';
    for await (const event of second.runtime.stream(second.spec, THREAD, 'сделай')) {
      if (event.type === 'done') output = event.result.output;
    }
    expect(output).toContain(fillReportText(REPORT));
  });
});
