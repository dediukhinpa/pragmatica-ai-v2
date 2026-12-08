import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from 'bun:test';
import { MemoryBotFileRegistry, MemoryPortalLinks, MemoryTaskReader } from '@business-ai/adapters';
import { createToolContext } from '@business-ai/core';
import type {
  AttachmentBundle,
  BitrixAttachment,
  BitrixAttachmentReader,
  DocumentParser,
} from '@business-ai/core';
import { amendCounterpartyContract } from '../../src/agents/documents/amend-counterparty-contract';
import type { DocumentsDeps } from '../../src/agents/documents/deps';
import { noteEmployeeMessage } from '../../src/agents/documents/employee-messages';
import {
  ATTACHMENTS_READ_TIMEOUT_MS,
  attachmentsReadTimeoutMs,
  attachmentsSignal,
} from '../../src/agents/order-calc/attachment-context';
import { readChatFileBytes } from '../../src/agents/order-calc/chat-file-bytes';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { readAttachmentFields } from '../../src/agents/order-calc/read-intake-source';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import { pickFormFile } from '../../src/chat-form-file';
import { MemoryContractAmender } from '../../src/kit/adapters/memory/contract-amender';
import { chatFileTexts } from '../../src/documents-paged-reader';
import { buildOrderDeps } from '../agents/order-support';
import { buildDocumentsDeps, CTX } from '../agents/support';
import { employeeContext } from './support-paged-reader';

/**
 * Срок чтения вложений по пределу файла (п.11 от 08.12). Размер файла до скачивания неизвестен,
 * поэтому срок считается по пределу одного вложения у читателя (`attachmentMaxFileBytes`): до
 * 100 МиБ - прежние 60 с, больше - с надбавкой за объём. Все шесть мест чтения передают предел.
 * Срок виден по вызову `AbortSignal.timeout` прямо перед скачиванием. Данные синтетические.
 */

const MIB = 1024 * 1024;
/** Предел больше порога: срок растёт на 100 с. */
const LARGE_LIMIT = 150 * MIB;
const SIZED_MS = ATTACHMENTS_READ_TIMEOUT_MS + 100_000;
const BOT_ID = 1;
const HOST = 'portal.example.test';

let timeouts: Mock<typeof AbortSignal.timeout>;
beforeEach(() => {
  timeouts = spyOn(AbortSignal, 'timeout');
});
afterEach(() => {
  timeouts.mockRestore();
});

/** Последний срок, заведённый до скачивания: его ставит `attachmentsSignal` в аргументах. */
function recordingReader(seen: number[], files: BitrixAttachment[] = []): BitrixAttachmentReader {
  return {
    async fetchAttachments(): Promise<AttachmentBundle> {
      const last = timeouts.mock.calls.at(-1)?.[0];
      if (last !== undefined) seen.push(last);
      return { attachments: files, errors: [] };
    },
  };
}

const parser: DocumentParser = {
  async parse(_name, bytes) {
    return {
      text: new TextDecoder().decode(bytes),
      tables: [],
      needsOcr: false,
      hasHiddenContent: false,
      hiddenSheets: [],
      truncated: false,
      warnings: [],
    };
  },
};

const fileOf = (name: string, text: string): BitrixAttachment => ({
  name,
  mime: 'application/octet-stream',
  bytes: new TextEncoder().encode(text),
  source: 'bot',
});

let threadCounter = 0;
function nextThread(prefix: string): string {
  threadCounter += 1;
  return `${prefix}/timeout-${threadCounter}`;
}

function registryWith(threadId: string, name: string): MemoryBotFileRegistry {
  const registry = new MemoryBotFileRegistry({ clock: { now: () => new Date() } });
  registry.remember(threadId, { botId: BOT_ID, fileId: 1, name });
  return registry;
}

const limitOf = (limit: number | undefined): { attachmentMaxFileBytes?: number } =>
  limit === undefined ? {} : { attachmentMaxFileBytes: limit };

/** Место чтения вложений: запускается с читателем и пределом файла (или без него). */
type Site = (reader: BitrixAttachmentReader, limit: number | undefined) => Promise<unknown>;

const SITES: ReadonlyArray<readonly [string, Site]> = [
  [
    'readAttachmentFields (заявка, файлы чата)',
    (reader, limit) =>
      readAttachmentFields(
        { attachments: reader, parser, ...limitOf(limit) },
        { botFiles: [{ botId: BOT_ID, fileId: 1, name: 'заявка.docx' }] },
      ),
  ],
  [
    'saveIntakeRequest (вложения задачи)',
    async (reader, limit) => {
      const base = await buildOrderDeps({ request: null });
      const tasks = new MemoryTaskReader();
      tasks.set({ id: '77', title: 'Мерч', description: 'Список во вложении', checklist: [] });
      const deps = {
        ...base,
        tasks,
        links: new MemoryPortalLinks(HOST),
        parser,
        attachments: reader,
        ...limitOf(limit),
      } as OrderCalcDeps;
      const link = `https://${HOST}/company/personal/user/1/tasks/task/view/77/`;
      const item = { name: 'Кружка', quantity: 3, unit: 'шт' };
      return saveIntakeRequest.execute({ source: 'task', link, items: [item] }, deps, CTX);
    },
  ],
  [
    'readChatFileBytes (шаблон сайта)',
    (reader, limit) => {
      const threadId = nextThread('site');
      const deps = {
        attachments: reader,
        botFiles: registryWith(threadId, 'шаблон.xlsx'),
        ...limitOf(limit),
      };
      return readChatFileBytes(deps, employeeContext(threadId));
    },
  ],
  [
    'pickFormFile (формы из чата)',
    async (reader, limit) => {
      const threadId = nextThread('documents');
      const deps: DocumentsDeps = {
        ...(await buildDocumentsDeps()),
        attachments: reader,
        botFiles: registryWith(threadId, 'форма.docx'),
        ...limitOf(limit),
      };
      return pickFormFile(deps, employeeContext(threadId), undefined, ['.docx']);
    },
  ],
  [
    'chatFileTexts (постраничное чтение)',
    (reader, limit) => {
      const threadId = nextThread('documents');
      const deps = {
        attachments: reader,
        parser,
        botFiles: registryWith(threadId, 'договор.docx'),
        ...limitOf(limit),
      };
      return chatFileTexts(deps, threadId, undefined);
    },
  ],
  [
    'amendCounterpartyContract (дополнение договора)',
    async (reader, limit) => {
      const threadId = nextThread('documents');
      const base = await buildDocumentsDeps();
      await noteEmployeeMessage(base.state, threadId, 'Добавь 17/10 к номеру договора');
      const deps: DocumentsDeps = {
        ...base,
        contractAmender: new MemoryContractAmender(),
        attachments: reader,
        botFiles: registryWith(threadId, 'Договор.docx'),
        ...limitOf(limit),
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
        initiator: { kind: 'user', userId: 'u-timeout' },
      });
      return amendCounterpartyContract.execute(input as never, deps, context);
    },
  ],
];

/** Сроки, с которыми место скачивало вложения; исход самого инструмента здесь не важен. */
async function deadlinesOf(site: Site, limit: number | undefined): Promise<number[]> {
  const seen: number[] = [];
  try {
    await site(recordingReader(seen, [fileOf('файл.docx', 'текст')]), limit);
  } catch {
    // Отказ инструмента по иной причине не мешает: срок уже записан при скачивании.
  }
  return seen;
}

describe('attachmentsReadTimeoutMs', () => {
  test('без предела и с пределом до 100 МиБ - прежние 60 с', () => {
    expect(attachmentsReadTimeoutMs()).toBe(ATTACHMENTS_READ_TIMEOUT_MS);
    expect(attachmentsReadTimeoutMs(20 * MIB)).toBe(ATTACHMENTS_READ_TIMEOUT_MS);
    expect(attachmentsReadTimeoutMs(100 * MIB)).toBe(ATTACHMENTS_READ_TIMEOUT_MS);
  });

  test('предел больше 100 МиБ: надбавка за объём', () => {
    expect(attachmentsReadTimeoutMs(LARGE_LIMIT)).toBe(SIZED_MS);
    expect(attachmentsReadTimeoutMs(500 * MIB)).toBe(ATTACHMENTS_READ_TIMEOUT_MS + 800_000);
  });
});

describe('attachmentsSignal', () => {
  test('без предела - срок 60 с, с большим пределом - вырос', () => {
    attachmentsSignal();
    expect(timeouts.mock.calls.at(-1)?.[0]).toBe(ATTACHMENTS_READ_TIMEOUT_MS);
    attachmentsSignal(undefined, LARGE_LIMIT);
    expect(timeouts.mock.calls.at(-1)?.[0]).toBe(SIZED_MS);
  });

  test('отмена хода по-прежнему обрывает чтение', () => {
    const turn = new AbortController();
    const signal = attachmentsSignal(turn.signal, LARGE_LIMIT);
    expect(signal.aborted).toBe(false);
    turn.abort();
    expect(signal.aborted).toBe(true);
  });
});

describe('места чтения передают предел файла', () => {
  for (const [name, site] of SITES) {
    test(`${name}: без предела - 60 с`, async () => {
      expect(await deadlinesOf(site, undefined)).toEqual([ATTACHMENTS_READ_TIMEOUT_MS]);
    });

    test(`${name}: предел 150 МиБ - срок вырос`, async () => {
      expect(await deadlinesOf(site, LARGE_LIMIT)).toEqual([SIZED_MS]);
    });
  }
});
