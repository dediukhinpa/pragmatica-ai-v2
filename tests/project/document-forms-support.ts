import { MemoryChatChannel } from '@business-ai/adapters';
import { createToolContext } from '@business-ai/core';
import type { ChatFile, ChatMessage, ToolContext } from '@business-ai/core';
import type { DocumentsDeps } from '../../src/agents/documents/deps';
import { noteEmployeeMessage } from '../../src/agents/documents/employee-messages';
import type {
  DocumentFormsClient,
  FilledForm,
  FormFields,
  FormValue,
  RefillRequest,
  RefilledSpecification,
} from '../../src/document-forms-client';
import { pagedReadCache } from '../../src/documents-paged-reader';
import { buildDocumentsDeps } from '../agents/support';

/** Общая обвязка тестов п.11: канал со сбоями, подставной сервис форм, файлы чата. */

export const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
export const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** Канал в памяти, который отказывает заданное число раз. */
export class FlakyChat extends MemoryChatChannel {
  failReplies = 0;
  failFiles = 0;
  replyCalls = 0;

  override async reply(threadId: string, message: ChatMessage, key: string): Promise<void> {
    this.replyCalls += 1;
    if (this.failReplies > 0) {
      this.failReplies -= 1;
      throw new Error('канал недоступен');
    }
    await super.reply(threadId, message, key);
  }

  override async sendFile(threadId: string, file: ChatFile, key: string): Promise<void> {
    if (this.failFiles > 0) {
      this.failFiles -= 1;
      throw new Error('файл не принят');
    }
    await super.sendFile(threadId, file, key);
  }

  files(threadId: string): ChatFile[] {
    return this.outboxOf(threadId).flatMap((item) => (item.file ? [item.file] : []));
  }

  texts(threadId: string): string[] {
    return this.outboxOf(threadId).flatMap((item) => (item.message ? [item.message.text] : []));
  }
}

/** Подставной сервис форм: отвечает заготовками и запоминает запросы. */
export class FakeForms implements DocumentFormsClient {
  refills: RefillRequest[] = [];
  fills: FormValue[][] = [];
  extracted: string[] = [];
  error: Error | undefined;
  /** Приложение: текст или настоящие байты docx (`bytes` главнее `text`). */
  appendix: { text: string; placeholders: string[]; bytes?: Uint8Array } = {
    text: '',
    placeholders: [],
  };
  form: FormFields = {
    convertedFrom: null,
    fields: [],
    occupied: [],
    unsupported: {},
    truncated: false,
  };
  refill: Partial<RefilledSpecification> = {};
  filled: Partial<FilledForm> = {};

  private check(): void {
    if (this.error !== undefined) throw this.error;
  }

  async extractAppendix(request: { bytes: Uint8Array }) {
    this.check();
    this.extracted.push(decode(request.bytes));
    const { text, placeholders, bytes } = this.appendix;
    const content = bytes ?? encode(text);
    return { fileName: 'Приложение.docx', mimeType: DOCX, bytes: content, placeholders };
  }

  async refillSpecification(request: RefillRequest): Promise<RefilledSpecification> {
    this.check();
    this.refills.push(request);
    return {
      fileName: request.fileName,
      mimeType: DOCX,
      bytes: encode('новая спецификация'),
      convertedFrom: null,
      filled: ['позиции'],
      gaps: [],
      notPlaced: [],
      kept: [],
      keptTotal: 0,
      oldNamesLeft: 0,
      imagesKept: 0,
      imagesRemoved: 0,
      hiddenRemoved: 0,
      choicesKept: 0,
      ...this.refill,
    };
  }

  async formFields(): Promise<FormFields> {
    this.check();
    return this.form;
  }

  async fillForm(request: {
    fileName: string;
    values: readonly FormValue[];
  }): Promise<FilledForm> {
    this.check();
    this.fills.push([...request.values]);
    return {
      file: { fileName: request.fileName, mimeType: DOCX, bytes: encode('форма') },
      convertedFrom: null,
      filled: request.values.map((item) => item.label),
      skipped: [],
      remaining: [],
      unsupported: {},
      truncated: false,
      ...this.filled,
    };
  }
}

/** Файл чата для подстановки. */
export interface ChatUpload {
  name: string;
  text: string;
  /** Настоящие байты файла вместо текста (сквозная проверка). */
  bytes?: Uint8Array;
}

export interface FormsWorld {
  deps: DocumentsDeps & Awaited<ReturnType<typeof buildDocumentsDeps>>;
  chat: FlakyChat;
  forms: FakeForms;
  say(text: string): Promise<void>;
  context(overrides?: Partial<ToolContext>): ToolContext;
}

/** Мир теста: файлы лежат только в треде `threadId`, чужой тред их не видит. */
export async function buildFormsWorld(
  threadId: string,
  uploads: readonly ChatUpload[] = [],
): Promise<FormsWorld> {
  pagedReadCache.clear();
  const chat = new FlakyChat();
  const forms = new FakeForms();
  const base = await buildDocumentsDeps();
  const deps = {
    ...base,
    chat,
    fillReport: true,
    documentForms: forms,
    parser: {
      parse: async (_name: string, content: Uint8Array) => ({
        text: decode(content),
        tables: [],
        needsOcr: false,
        hasHiddenContent: false,
        truncated: false,
        warnings: [],
      }),
    },
    botFiles: {
      recent: (thread: string) =>
        thread === threadId
          ? uploads.map((file, index) => ({ botId: 1, fileId: index + 1, name: file.name }))
          : [],
      remember: () => undefined,
    },
    attachments: {
      fetchAttachments: async () => ({
        attachments: uploads.map((file) => ({
          name: file.name,
          mime: 'text/plain',
          bytes: file.bytes ?? encode(file.text),
          source: 'bot' as const,
        })),
        errors: [],
      }),
    },
  } as unknown as FormsWorld['deps'];
  return {
    deps,
    chat,
    forms,
    say: (text) => noteEmployeeMessage(base.state, threadId, text),
    context: (overrides = {}) =>
      createToolContext({
        threadId,
        agentId: 'documents',
        operationId: 'op-forms',
        turnNumber: 1,
        initiator: { kind: 'user', userId: 'u-forms' },
        ...overrides,
      }),
  };
}
