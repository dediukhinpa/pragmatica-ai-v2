import { describe, expect, test } from 'bun:test';
import {
  Bitrix24AttachmentReader,
  ByteBudget,
  MemoryBotFileRegistry,
  MemoryPortalLinks,
  MemoryTaskReader,
  type AttachmentPortalClient,
} from '@business-ai/adapters';
import { CancelledError, DomainError, createToolContext } from '@business-ai/core';
import type {
  AttachmentBundle,
  AttachmentReadError,
  BitrixAttachment,
  BitrixAttachmentReader,
  BotFileRef,
  DocumentParser,
  ParsedDocument,
  WorkTask,
} from '@business-ai/core';
import { amendCounterpartyContract } from '../../src/agents/documents/amend-counterparty-contract';
import type { DocumentsDeps } from '../../src/agents/documents/deps';
import { noteEmployeeMessage } from '../../src/agents/documents/employee-messages';
import { readChatFileBytes } from '../../src/agents/order-calc/chat-file-bytes';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { readAttachmentFields } from '../../src/agents/order-calc/read-intake-source';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import {
  isReleasableAttachments,
  releaseAttachments,
} from '../../src/agents/shared/attachment-release';
import { pickFormFile } from '../../src/chat-form-file';
import { chatFileTexts } from '../../src/documents-paged-reader';
import { MemoryContractAmender } from '../../src/kit/adapters/memory/contract-amender';
import { ContractAmendRefusedError } from '../../src/kit/domain/errors.owned';
import type { ContractAmender } from '../../src/kit/ports/contract-amender';
import { buildOrderDeps } from '../agents/order-support';
import { buildDocumentsDeps, CTX } from '../agents/support';
import { employeeContext } from './support-paged-reader';

/**
 * Возврат бюджета скачивания вложений (07.12). Платформенный читатель отдаёт результат с
 * неперечисляемым `release()`; без вызова общий бюджет 256 МиБ на процесс не возвращается, и
 * после ~256 МиБ прочитанного все чтения вложений отказывают до перезапуска. Каждое из шести
 * мест проекта должно вернуть бюджет ровно один раз - при успехе, при сбое разбора и при
 * отмене - и не раньше, чем байты отработали. Данные синтетические.
 */

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const BOT_ID = 1;
const HOST = 'portal.example.test';

/** Журнал событий стенда: по нему видно, что бюджет вернули после работы с байтами. */
type Events = string[];
const FETCH = 'fetch';
const PARSE = 'parse';
const RELEASE = 'release';
const releasesIn = (events: Events): number => events.filter((item) => item === RELEASE).length;

/** Поддельный читатель: результат с неперечисляемым `release()`, как у платформы. */
function countingReader(
  events: Events,
  files: () => BitrixAttachment[],
  errors: AttachmentReadError[] = [],
): BitrixAttachmentReader {
  return {
    async fetchAttachments(): Promise<AttachmentBundle> {
      events.push(FETCH);
      const bundle: AttachmentBundle = { attachments: files(), errors };
      return Object.defineProperty(bundle, RELEASE, {
        value: () => {
          events.push(RELEASE);
        },
        enumerable: false,
      });
    },
  };
}

function fileOf(
  name: string,
  text: string,
  source: BitrixAttachment['source'] = 'bot',
): BitrixAttachment {
  return { name, mime: 'application/octet-stream', bytes: encode(text), source };
}

/** Файл, байты которого читать нельзя: сбой обработки уже скачанного файла. */
function brokenFile(name: string, error: Error): BitrixAttachment {
  return {
    name,
    mime: 'application/octet-stream',
    source: 'bot',
    get bytes(): Uint8Array {
      throw error;
    },
  };
}

const parsed = (text: string): ParsedDocument => ({
  text,
  tables: [],
  needsOcr: false,
  hasHiddenContent: false,
  hiddenSheets: [],
  truncated: false,
  warnings: [],
});

/** Парсер стенда: отдаёт текст файла либо бросает `error` (сбой разбора или отмена хода). */
function parserOf(events: Events, error?: Error): DocumentParser {
  return {
    async parse(_name, bytes) {
      events.push(PARSE);
      if (error !== undefined) throw error;
      return parsed(decode(bytes));
    },
  };
}

const PARSE_FAILED = (): Error => new Error('битый файл');
const CANCELLED = (): Error => new CancelledError('ход отменён');

let threadCounter = 0;
/** Уникальный тред: кэш постраничного чтения общий на процесс. */
function nextThread(prefix: string): string {
  threadCounter += 1;
  return `${prefix}/release-${threadCounter}`;
}

/** Реестр файлов чата: имена присланных файлов по порядку. */
function registryWith(threadId: string, names: readonly string[]): MemoryBotFileRegistry {
  const registry = new MemoryBotFileRegistry({ clock: { now: () => new Date() } });
  names.forEach((name, index) => {
    registry.remember(threadId, { botId: BOT_ID, fileId: index + 1, name });
  });
  return registry;
}

describe('releaseAttachments: помощник', () => {
  test('повторный вызов возвращает бюджет один раз', () => {
    const events: Events = [];
    const bundle = Object.defineProperty({ attachments: [], errors: [] }, RELEASE, {
      value: () => {
        events.push(RELEASE);
      },
      enumerable: false,
    });
    expect(isReleasableAttachments(bundle)).toBe(true);
    releaseAttachments(bundle);
    releaseAttachments(bundle);
    expect(releasesIn(events)).toBe(1);
  });

  test('результат без release (заглушка) и undefined: ничего не делает и не бросает', () => {
    const plain: AttachmentBundle = { attachments: [], errors: [] };
    expect(isReleasableAttachments(plain)).toBe(false);
    expect(() => {
      releaseAttachments(plain);
      releaseAttachments(plain);
      releaseAttachments(undefined);
    }).not.toThrow();
  });

  test('release не функция - не вызывается', () => {
    const odd = { attachments: [], errors: [], release: 1 };
    expect(isReleasableAttachments(odd)).toBe(false);
    expect(() => releaseAttachments(odd)).not.toThrow();
  });
});

describe('readAttachmentFields (заявка, readChatAttachments)', () => {
  const REF: BotFileRef = { botId: BOT_ID, fileId: 1, name: 'заявка.docx' };
  const read = (events: Events, parser: DocumentParser) => {
    const attachments = countingReader(events, () => [fileOf('заявка.docx', 'Кружка 300 шт')]);
    return readAttachmentFields({ attachments, parser }, { botFiles: [REF] });
  };

  test('успех: бюджет возвращён один раз и после разбора', async () => {
    const events: Events = [];
    const out = await read(events, parserOf(events));
    expect(out.attachmentTexts?.[0]?.text).toContain('Кружка');
    expect(events).toEqual([FETCH, PARSE, RELEASE]);
  });

  test('сбой разбора: пометка, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const out = await read(events, parserOf(events, PARSE_FAILED()));
    expect(out.attachmentNotes?.join(' ')).toContain('заявка.docx');
    expect(events).toEqual([FETCH, PARSE, RELEASE]);
  });

  test('отмена во время разбора пробрасывается, бюджет всё равно возвращён', async () => {
    const events: Events = [];
    await expect(read(events, parserOf(events, CANCELLED()))).rejects.toBeInstanceOf(
      CancelledError,
    );
    expect(events).toEqual([FETCH, PARSE, RELEASE]);
  });
});

describe('saveIntakeRequest: вложения задачи', () => {
  const TASK_LINK = `https://${HOST}/company/personal/user/1/tasks/task/view/77/`;
  const TASK: WorkTask = {
    id: '77',
    title: 'Заказать мерч',
    description: 'Список позиций во вложении',
    checklist: [],
  };
  const FROM_FILE = { name: 'Кружка с логотипом', quantity: 300, unit: 'шт' };

  async function save(events: Events, parser: DocumentParser) {
    const base = await buildOrderDeps({ request: null });
    const tasks = new MemoryTaskReader();
    tasks.set(TASK);
    const reader = countingReader(events, () => [
      fileOf('список.docx', 'Кружка с логотипом, 300 шт', 'task'),
    ]);
    const deps = {
      ...base,
      tasks,
      links: new MemoryPortalLinks(HOST),
      parser,
      attachments: reader,
    } as OrderCalcDeps;
    return saveIntakeRequest.execute(
      { source: 'task', link: TASK_LINK, items: [FROM_FILE] },
      deps,
      CTX,
    );
  }

  test('успех: позиция из вложения принята, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const out = await save(events, parserOf(events));
    expect(out).toMatchObject({ itemCount: 1, dealRef: 'task-77' });
    expect(events).toEqual([FETCH, PARSE, RELEASE]);
  });

  test('сбой разбора: опоры нет, позиция отклонена, бюджет возвращён один раз', async () => {
    const events: Events = [];
    await expect(save(events, parserOf(events, PARSE_FAILED()))).rejects.toBeInstanceOf(
      DomainError,
    );
    expect(events).toEqual([FETCH, PARSE, RELEASE]);
  });

  test('отмена во время разбора: бюджет возвращён один раз', async () => {
    const events: Events = [];
    await expect(save(events, parserOf(events, CANCELLED()))).rejects.toBeInstanceOf(
      CancelledError,
    );
    expect(events).toEqual([FETCH, PARSE, RELEASE]);
  });
});

describe('readChatFileBytes: повторно присланный прайс (ревью .65)', () => {
  const read = async (names: string[], selector: Parameters<typeof readChatFileBytes>[2]) => {
    const threadId = nextThread('price');
    const requested: number[] = [];
    const deps = {
      attachments: {
        async fetchAttachments(input: { botFiles: BotFileRef[] }): Promise<AttachmentBundle> {
          const [ref] = input.botFiles;
          requested.push(ref?.fileId ?? 0);
          return { attachments: [fileOf(ref?.name ?? '', 'xlsx')], errors: [] };
        },
      },
      botFiles: registryWith(threadId, names),
    };
    return { out: await readChatFileBytes(deps, employeeContext(threadId), selector), requested };
  };

  test('два xlsx с одним именем: по умолчанию «неоднозначно»', async () => {
    const { out } = await read(['прайс.xlsx', 'прайс.xlsx'], { extension: '.xlsx' });
    expect(out.status).toBe('ambiguous');
  });

  test('с newestOfSameName берётся последний присланный, число файлов названо', async () => {
    const { out, requested } = await read(['прайс.xlsx', 'прайс.xlsx'], {
      extension: '.xlsx',
      newestOfSameName: true,
    });
    expect(out).toMatchObject({ status: 'ok', name: 'прайс.xlsx', sameNameFiles: 2 });
    expect(requested).toEqual([2]);
  });

  test('разные имена остаются неоднозначными и с newestOfSameName', async () => {
    const { out } = await read(['прайс.xlsx', 'прайс-новый.xlsx'], {
      extension: '.xlsx',
      newestOfSameName: true,
    });
    expect(out.status).toBe('ambiguous');
  });
});

describe('readChatFileBytes (шаблон сайта из чата)', () => {
  async function bytesOf(
    events: Events,
    files: () => BitrixAttachment[],
    errors: AttachmentReadError[] = [],
  ) {
    const threadId = nextThread('site');
    const deps = {
      attachments: countingReader(events, files, errors),
      botFiles: registryWith(threadId, ['шаблон.xlsx']),
    };
    return readChatFileBytes(deps, employeeContext(threadId));
  }

  test('успех: байты отданы, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const out = await bytesOf(events, () => [fileOf('шаблон.xlsx', 'xlsx')]);
    expect(out.status).toBe('ok');
    expect(events).toEqual([FETCH, RELEASE]);
  });

  test('портал не отдал файл: failed, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const error: AttachmentReadError = {
      name: 'шаблон.xlsx',
      source: 'bot',
      reason: 'unavailable',
      message: 'не удалось прочитать вложение шаблон.xlsx (портал не отдал файл)',
    };
    const out = await bytesOf(events, () => [], [error]);
    expect(out.status).toBe('failed');
    expect(events).toEqual([FETCH, RELEASE]);
  });

  test('сбой обработки скачанного: failed, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const out = await bytesOf(events, () => [brokenFile('шаблон.xlsx', PARSE_FAILED())]);
    expect(out.status).toBe('failed');
    expect(events).toEqual([FETCH, RELEASE]);
  });

  test('отмена после скачивания пробрасывается, бюджет возвращён один раз', async () => {
    const events: Events = [];
    await expect(
      bytesOf(events, () => [brokenFile('шаблон.xlsx', CANCELLED())]),
    ).rejects.toBeInstanceOf(CancelledError);
    expect(events).toEqual([FETCH, RELEASE]);
  });
});

describe('pickFormFile (формы и спецификации из чата)', () => {
  const EXTENSIONS = ['.docx'];

  async function pick(events: Events, names: readonly string[], files: () => BitrixAttachment[]) {
    const threadId = nextThread('documents');
    const base = await buildDocumentsDeps();
    const deps: DocumentsDeps = {
      ...base,
      attachments: countingReader(events, files),
      botFiles: registryWith(threadId, names),
    };
    return pickFormFile(deps, employeeContext(threadId), undefined, EXTENSIONS);
  }

  test('успех: файл выбран, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const out = await pick(events, ['форма.docx'], () => [fileOf('форма.docx', 'Поле: ____')]);
    expect(out.kind).toBe('file');
    expect(events).toEqual([FETCH, RELEASE]);
  });

  test('несколько файлов: ambiguous, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const out = await pick(events, ['а.docx', 'б.docx'], () => [
      fileOf('а.docx', 'первая форма'),
      fileOf('б.docx', 'вторая форма'),
    ]);
    expect(out.kind).toBe('ambiguous');
    expect(events).toEqual([FETCH, RELEASE]);
  });

  test('сбой обработки скачанного: ошибка наружу, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const failure = PARSE_FAILED();
    await expect(
      pick(events, ['форма.docx'], () => [brokenFile('форма.docx', failure)]),
    ).rejects.toBe(failure);
    expect(events).toEqual([FETCH, RELEASE]);
  });
});

describe('chatFileTexts / readChatAttachmentsPaged (постраничное чтение)', () => {
  async function texts(events: Events, parser: DocumentParser) {
    const threadId = nextThread('documents');
    const deps = {
      attachments: countingReader(events, () => [fileOf('договор.docx', 'ДОГОВОР № 7')]),
      parser,
      botFiles: registryWith(threadId, ['договор.docx']),
    };
    return chatFileTexts(deps, threadId, undefined);
  }

  test('успех: текст прочитан, бюджет возвращён один раз и после разбора', async () => {
    const events: Events = [];
    const out = await texts(events, parserOf(events));
    expect(out.map((file) => file.text).join('')).toContain('ДОГОВОР № 7');
    expect(events).toEqual([FETCH, PARSE, RELEASE]);
  });

  test('сбой разбора: текста нет, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const out = await texts(events, parserOf(events, PARSE_FAILED()));
    expect(out).toEqual([]);
    expect(events).toEqual([FETCH, PARSE, RELEASE]);
  });

  test('отмена во время разбора: бюджет возвращён один раз', async () => {
    const events: Events = [];
    await expect(texts(events, parserOf(events, CANCELLED()))).rejects.toBeInstanceOf(
      CancelledError,
    );
    expect(events).toEqual([FETCH, PARSE, RELEASE]);
  });
});

describe('amendCounterpartyContract (дополнение договора)', () => {
  const CONTRACT = ['ДОГОВОР № 103/11-26 от 05.11.2026', 'Исполнитель:', '', 'Заказчик:'].join(
    '\n',
  );
  const SAID = 'Добавь 17/10 к номеру договора, только номер, реквизиты не надо';
  const CLASSIFY = 'classify';
  const AMEND = 'amend';

  /** Сервис договоров стенда: вид «договор поставщика», правка возвращает тот же файл. */
  function amenderOf(events: Events, failure?: { classify?: Error; amend?: Error }) {
    const base = new MemoryContractAmender();
    const amender: ContractAmender = {
      classify: async () => {
        events.push(CLASSIFY);
        if (failure?.classify !== undefined) throw failure.classify;
        return { verdict: 'supplier', reasons: [], convertedFrom: null };
      },
      readPartyBlock: (request) => base.readPartyBlock(request),
      replaceSignatory: (request) => base.replaceSignatory(request),
      amend: async (request) => {
        events.push(AMEND);
        if (failure?.amend !== undefined) throw failure.amend;
        return {
          fileName: request.fileName,
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          bytes: request.bytes,
          convertedFrom: null,
          preambleFilled: false,
          customerBlockFilled: false,
          placeholdersFilled: 0,
          linesAdded: 0,
          unfilledPlaceholders: 0,
          notes: [],
          numberStatus: 'appended',
          numberBefore: '103/11-26',
          numberAfter: '103/11-26 / 17/10',
        };
      },
    };
    return amender;
  }

  async function amend(events: Events, amender: ContractAmender, fileName = 'Договор.docx') {
    const threadId = nextThread('documents');
    const base = await buildDocumentsDeps();
    await noteEmployeeMessage(base.state, threadId, SAID);
    const deps: DocumentsDeps = {
      ...base,
      contractAmender: amender,
      attachments: countingReader(events, () => [fileOf(fileName, CONTRACT)]),
      botFiles: registryWith(threadId, [fileName]),
    };
    const input = amendCounterpartyContract.inputSchema.parse({
      numberOnly: true,
      numberEdit: { mode: 'append', text: '17/10' },
    });
    const context = createToolContext({
      threadId,
      agentId: 'documents',
      operationId: `op-${threadId}`,
      turnNumber: 1,
      initiator: { kind: 'user', userId: 'u-release' },
    });
    return amendCounterpartyContract.execute(input as never, deps, context);
  }

  test('успех: файл отправлен, бюджет возвращён один раз и после правки', async () => {
    const events: Events = [];
    const out = await amend(events, amenderOf(events));
    expect(out.status).toBe('sent');
    expect(events).toEqual([FETCH, CLASSIFY, AMEND, RELEASE]);
  });

  test('отказ сервиса: refused, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const refusal = new ContractAmendRefusedError('unsupported_format');
    const out = await amend(events, amenderOf(events, { classify: refusal }));
    expect(out.status).toBe('refused');
    expect(events).toEqual([FETCH, CLASSIFY, RELEASE]);
  });

  test('сбой сервиса при правке: ошибка наружу, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const failure = PARSE_FAILED();
    await expect(amend(events, amenderOf(events, { amend: failure }))).rejects.toBe(failure);
    expect(events).toEqual([FETCH, CLASSIFY, AMEND, RELEASE]);
  });

  test('не договор (pdf): ранний ответ, бюджет возвращён один раз', async () => {
    const events: Events = [];
    const out = await amend(events, amenderOf(events), 'Договор.pdf');
    expect(out.status).toBe('unsupported_format');
    expect(events).toEqual([FETCH, RELEASE]);
  });
});

describe('платформенный читатель: бюджет не копится между чтениями', () => {
  /**
   * Предел файла, размер файла и бюджет стенда: файл без предварительного размера резервирует
   * предел (64), после скачивания резерв сводится к факту (50). Без возврата второе чтение
   * просит 50 + 64 > 100 и получает отказ «сейчас читается много вложений».
   */
  const MAX_FILE_BYTES = 64;
  const FILE_BYTES = 50;
  const BUDGET_BYTES = 100;
  const FILE_TEXT = 'x'.repeat(FILE_BYTES);
  const BUDGET_WAIT_MS = 5;
  const READS = 3;

  function platformReader(budget: ByteBudget): BitrixAttachmentReader {
    const client: AttachmentPortalClient = {
      host: HOST,
      secure: true,
      callMethod: () => Promise.reject(new Error('стенд отдаёт только файлы бота')),
      callPage: () => Promise.reject(new Error('стенд отдаёт только файлы бота')),
      requestDownloadUrl: async (_botId: number, fileId: number) =>
        `https://${HOST}/download/${fileId}`,
    };
    return new Bitrix24AttachmentReader({
      portal: { client },
      fetchFn: async () =>
        new Response(FILE_TEXT, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
      maxBytes: MAX_FILE_BYTES,
      budget,
      budgetWaitMs: BUDGET_WAIT_MS,
    });
  }

  test('без возврата бюджет остаётся занятым: так и отказывали чтения', async () => {
    const budget = new ByteBudget(BUDGET_BYTES);
    const reader = platformReader(budget);
    const bundle = await reader.fetchAttachments({ botFiles: [{ botId: BOT_ID, fileId: 1 }] });
    expect(budget.inUse).toBeGreaterThan(0);
    releaseAttachments(bundle);
    expect(budget.inUse).toBe(0);
  });

  test('чтения подряд через места проекта проходят, бюджет пуст после каждого', async () => {
    const budget = new ByteBudget(BUDGET_BYTES);
    const reader = platformReader(budget);
    const events: Events = [];
    for (let attempt = 0; attempt < READS; attempt += 1) {
      const fields = await readAttachmentFields(
        { attachments: reader, parser: parserOf(events) },
        { botFiles: [{ botId: BOT_ID, fileId: 1, name: 'заявка.txt' }] },
      );
      expect(fields.attachmentNotes).toEqual([]);
      expect(budget.inUse).toBe(0);
      const threadId = nextThread('site');
      const file = await readChatFileBytes(
        { attachments: reader, botFiles: registryWith(threadId, ['шаблон.xlsx']) },
        employeeContext(threadId),
      );
      expect(file.status).toBe('ok');
      expect(budget.inUse).toBe(0);
    }
  });
});
