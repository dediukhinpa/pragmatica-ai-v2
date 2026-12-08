import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpDocumentParser, MemoryBotFileRegistry } from '@business-ai/adapters';
import { base64Of, createToolContext, sha256HexSync } from '@business-ai/core';
import type {
  AttachmentBundle,
  BitrixAttachment,
  BitrixAttachmentReader,
  DiskFile,
  DocumentParser,
  ImageReader,
  ParsedDocument,
} from '@business-ai/core';
import { amendCounterpartyContract } from '../../src/agents/documents/amend-counterparty-contract';
import type { DocumentsDeps } from '../../src/agents/documents/deps';
import { noteEmployeeMessage } from '../../src/agents/documents/employee-messages';
import { readChatFileBytes } from '../../src/agents/order-calc/chat-file-bytes';
import { readAttachmentFields } from '../../src/agents/order-calc/read-intake-source';
import { buildDocumentParsers } from '../../src/assembly/document-parsers';
import {
  ATTACHMENT_MEMORY_MAX_BYTES,
  attachmentDiskFile,
  attachmentInMemory,
  attachmentSha256,
  attachmentSize,
  readTextHead,
} from '../../src/attachment-files';
import { pickFormFile } from '../../src/chat-form-file';
import { chatFileTexts } from '../../src/documents-paged-reader';
import { MemoryContractAmender } from '../../src/kit/adapters/memory/contract-amender';
import { buildDocumentsDeps } from '../agents/support';
import { employeeContext } from './support-paged-reader';

/**
 * Связка с п.5 платформы 1.3.3 (08.12): таблица-вложение больше общего предела приходит файлом
 * спула (`BitrixAttachment.file`, `bytes` пустые), файл живёт до `release()` результата чтения.
 * Места чтения вложений работают с файлом на диске: разбор по пути, хэш и начало csv потоком;
 * байты в память - только где без них никак и только до прежнего потолка (100 МиБ), иначе
 * отказ с пределом. Без `file` - как раньше. Файлы синтетические и маленькие; «большой» файл -
 * это заявленный размер больше 100 МиБ у маленького файла.
 */

const MIB = 1024 * 1024;
const BOT_ID = 1;
const OVER_MEMORY = ATTACHMENT_MEMORY_MAX_BYTES + 1;
const ENCODER = new TextEncoder();
const dir = mkdtempSync(join(tmpdir(), 'attachment-disk-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let fileNumber = 0;
/** Файл на диске с содержимым; `size` можно заявить больше настоящего. */
function diskWith(content: Uint8Array, size = content.length): DiskFile {
  fileNumber += 1;
  const path = join(dir, `f${fileNumber}`);
  writeFileSync(path, content);
  return { path, size };
}

/** Вложение-таблица на диске, как отдаёт читатель 1.3.3: `bytes` пустые. */
function diskAttachment(name: string, file: DiskFile): BitrixAttachment {
  const mime = 'application/octet-stream';
  const attachment = { name, mime, bytes: new Uint8Array(), source: 'bot' };
  return Object.assign(attachment, { file }) as BitrixAttachment;
}

const memoryAttachment = (name: string, text: string): BitrixAttachment => ({
  name,
  mime: 'application/octet-stream',
  bytes: ENCODER.encode(text),
  source: 'bot',
});

/** Читатель с `release()`, как у платформы: считает возвраты. */
function readerOf(files: BitrixAttachment[]): BitrixAttachmentReader & { released: number } {
  const state = {
    released: 0,
    async fetchAttachments(): Promise<AttachmentBundle> {
      const bundle = { attachments: files, errors: [] };
      Object.defineProperty(bundle, 'release', {
        value: () => {
          state.released += 1;
        },
        enumerable: false,
      });
      return bundle;
    },
  };
  return state;
}

const parsedOf = (text: string): ParsedDocument => ({
  text,
  tables: [],
  needsOcr: false,
  hasHiddenContent: false,
  hiddenSheets: [],
  truncated: false,
  warnings: [],
});

interface ParserCalls {
  parse: string[];
  parseFile: string[];
}

/** Разборщик: текст - содержимое файла; `withFile` - умеет разбирать по пути. */
function parserOf(calls: ParserCalls, withFile: boolean): DocumentParser {
  const parser: DocumentParser = {
    async parse(name, content) {
      calls.parse.push(name);
      return parsedOf(`память: ${new TextDecoder().decode(content)}`);
    },
  };
  if (!withFile) return parser;
  return {
    ...parser,
    async parseFile(name, file) {
      calls.parseFile.push(file.path);
      return parsedOf(`диск: ${readFileSync(file.path, 'utf8')}`);
    },
  };
}

const newCalls = (): ParserCalls => ({ parse: [], parseFile: [] });
const BOT_REF = { botId: BOT_ID, fileId: 1, name: 'Прайс.xlsx' };

let threadCounter = 0;
function nextThread(prefix: string): string {
  threadCounter += 1;
  return `${prefix}/disk-${threadCounter}`;
}

function registryWith(threadId: string, name: string): MemoryBotFileRegistry {
  const registry = new MemoryBotFileRegistry({ clock: { now: () => new Date() } });
  registry.remember(threadId, { botId: BOT_ID, fileId: 1, name });
  return registry;
}

describe('attachment-files: файл спула по форме', () => {
  test('без file, с битым file и с настоящим', () => {
    expect(attachmentDiskFile(memoryAttachment('a.xlsx', 'x'))).toBeUndefined();
    for (const file of [null, 'путь', { path: '', size: 1 }, { path: '/x', size: Number.NaN }]) {
      expect(attachmentDiskFile({ file })).toBeUndefined();
    }
    const disk = diskWith(ENCODER.encode('1;2'));
    expect(attachmentDiskFile(diskAttachment('a.csv', disk))).toBe(disk);
    expect(attachmentSize(diskAttachment('a.csv', diskWith(ENCODER.encode('1'), 5 * MIB)))).toBe(
      5 * MIB,
    );
    expect(attachmentSize(memoryAttachment('a.csv', '123'))).toBe(3);
  });

  test('хэш файла на диске - тот же, что у байтов в памяти', async () => {
    const bytes = ENCODER.encode('строка;1\n'.repeat(500));
    const expected = createHash('sha256').update(bytes).digest('hex');
    expect(await attachmentSha256(diskAttachment('a.csv', diskWith(bytes)))).toBe(expected);
    expect(await attachmentSha256({ ...memoryAttachment('a.csv', ''), bytes })).toBe(expected);
  });

  test('начало csv: не больше нужного и без рваного символа', async () => {
    const disk = diskWith(ENCODER.encode('я'.repeat(100)));
    const head = await readTextHead(disk, 3);
    expect(head.truncated).toBe(true);
    // 3 знака x 4 байта = 12 байт: ровно 6 букв «я» по 2 байта, символ не рвётся.
    expect(new TextDecoder('utf-8', { fatal: true }).decode(head.bytes)).toBe('яяяяяя');
    const odd = await readTextHead(diskWith(ENCODER.encode(`a${'я'.repeat(100)}`)), 3);
    expect(new TextDecoder('utf-8', { fatal: true }).decode(odd.bytes)).toBe('aяяяяя');
    const whole = await readTextHead(diskWith(ENCODER.encode('1;2')), 100);
    expect(whole).toEqual({ bytes: ENCODER.encode('1;2'), truncated: false });
  });

  test('в память: до предела - байты, больше заявленного или настоящего - отказ', async () => {
    const book = diskAttachment('a.xlsx', diskWith(ENCODER.encode('книга')));
    const small = await attachmentInMemory(book);
    expect(small.ok && new TextDecoder().decode(small.attachment.bytes)).toBe('книга');
    expect(small.ok && attachmentDiskFile(small.attachment)).toBeUndefined();
    const declared = diskAttachment('a.xlsx', diskWith(ENCODER.encode('x'), OVER_MEMORY));
    expect(await attachmentInMemory(declared)).toEqual({
      ok: false,
      limitBytes: ATTACHMENT_MEMORY_MAX_BYTES,
    });
    const lying = diskAttachment('a.xlsx', diskWith(ENCODER.encode('12345'), 1));
    expect(await attachmentInMemory(lying, 3)).toEqual({ ok: false, limitBytes: 3 });
    const memory = memoryAttachment('a.xlsx', 'x');
    expect(await attachmentInMemory(memory)).toEqual({ ok: true, attachment: memory });
  });
});

describe('заявка: вложения из чата (readAttachmentFields)', () => {
  test('таблица на диске уходит в разбор по пути, бюджет возвращается', async () => {
    const calls = newCalls();
    const disk = diskWith(ENCODER.encode('позиции прайса'), OVER_MEMORY);
    const reader = readerOf([diskAttachment('Прайс.xlsx', disk)]);
    const out = await readAttachmentFields(
      { attachments: reader, parser: parserOf(calls, true) },
      { botFiles: [BOT_REF] },
    );
    expect(calls).toEqual({ parse: [], parseFile: [disk.path] });
    expect(out.attachmentTexts?.[0]?.text).toBe('диск: позиции прайса');
    expect(reader.released).toBe(1);
  });

  test('без parseFile: маленький файл читается, большой - пометка с пределом', async () => {
    const calls = newCalls();
    const small = diskAttachment('Мал.xlsx', diskWith(ENCODER.encode('малый')));
    const large = diskAttachment('Бол.xlsx', diskWith(ENCODER.encode('большой'), OVER_MEMORY));
    const reader = readerOf([small, large]);
    const out = await readAttachmentFields(
      { attachments: reader, parser: parserOf(calls, false) },
      { botFiles: [BOT_REF] },
    );
    expect(calls.parse).toEqual(['Мал.xlsx']);
    expect(out.attachmentTexts?.map((section) => section.text)).toEqual(['память: малый']);
    expect(out.attachmentNotes).toContain(
      'не удалось прочитать вложение Бол.xlsx (файл больше 100 МиБ: здесь он читается ' +
        'целиком, а такие файлы - до 100 МиБ)',
    );
    expect(reader.released).toBe(1);
  });

  test('csv на диске: читается только начало, текст помечен обрезанным', async () => {
    const calls = newCalls();
    const csv = ENCODER.encode(`${'артикул;цена\n'.repeat(2000)}`);
    const reader = readerOf([diskAttachment('Прайс.csv', diskWith(csv))]);
    const out = await readAttachmentFields(
      { attachments: reader, parser: parserOf(calls, true), attachmentMaxChars: 100 },
      { botFiles: [BOT_REF] },
    );
    const [section] = out.attachmentTexts ?? [];
    expect(section?.text.startsWith('артикул;цена')).toBe(true);
    expect(section?.truncated).toBe(true);
    expect(calls).toEqual({ parse: [], parseFile: [] });
    expect(reader.released).toBe(1);
  });

  test('без file - как раньше: байты в parse, даже если разборщик умеет по пути', async () => {
    const calls = newCalls();
    const reader = readerOf([memoryAttachment('Прайс.xlsx', 'в памяти')]);
    const out = await readAttachmentFields(
      { attachments: reader, parser: parserOf(calls, true) },
      { botFiles: [BOT_REF] },
    );
    expect(calls).toEqual({ parse: ['Прайс.xlsx'], parseFile: [] });
    expect(out.attachmentTexts?.[0]?.text).toBe('память: в памяти');
    expect(reader.released).toBe(1);
  });
});

describe('«Документы»: постраничное чтение (формат по содержимому)', () => {
  test('таблица на диске: формат по имени, разбор по пути', async () => {
    const calls = newCalls();
    const threadId = nextThread('documents');
    const disk = diskWith(ENCODER.encode('реестр'), OVER_MEMORY);
    const reader = readerOf([diskAttachment('Реестр.xlsx', disk)]);
    const deps = {
      attachments: reader,
      parser: parserOf(calls, true),
      botFiles: registryWith(threadId, 'Реестр.xlsx'),
      sniffAttachmentFormat: true,
    };
    const files = await chatFileTexts(deps, threadId, undefined);
    expect(files.map((file) => file.text)).toEqual(['диск: реестр']);
    expect(calls.parseFile).toEqual([disk.path]);
    expect(reader.released).toBe(1);
  });
});

describe('шаблон сайта: байты файла чата (readChatFileBytes)', () => {
  test('файл на диске до 100 МиБ - байты; больше - отказ с пределом', async () => {
    const threadId = nextThread('site');
    const small = readerOf([diskAttachment('шаблон.xlsx', diskWith(ENCODER.encode('книга')))]);
    const deps = { attachments: small, botFiles: registryWith(threadId, 'шаблон.xlsx') };
    const ok = await readChatFileBytes(deps, employeeContext(threadId));
    expect(ok.status === 'ok' && new TextDecoder().decode(ok.bytes)).toBe('книга');
    expect(small.released).toBe(1);
    const large = readerOf([
      diskAttachment('шаблон.xlsx', diskWith(ENCODER.encode('x'), OVER_MEMORY)),
    ]);
    const failed = await readChatFileBytes(
      { ...deps, attachments: large },
      employeeContext(threadId),
    );
    expect(failed.status).toBe('failed');
    expect(failed.status === 'failed' && failed.message).toContain('больше 100 МиБ');
    expect(large.released).toBe(1);
  });

  test('без file - прежние байты', async () => {
    const threadId = nextThread('site');
    const reader = readerOf([memoryAttachment('шаблон.xlsx', 'как раньше')]);
    const deps = { attachments: reader, botFiles: registryWith(threadId, 'шаблон.xlsx') };
    const out = await readChatFileBytes(deps, employeeContext(threadId));
    expect(out.status === 'ok' && new TextDecoder().decode(out.bytes)).toBe('как раньше');
    expect(reader.released).toBe(1);
  });
});

describe('формы из чата (pickFormFile)', () => {
  async function pick(reader: BitrixAttachmentReader, name: string) {
    const threadId = nextThread('documents');
    const deps: DocumentsDeps = {
      ...(await buildDocumentsDeps()),
      attachments: reader,
      botFiles: registryWith(threadId, name),
    };
    return pickFormFile(deps, employeeContext(threadId), undefined, ['.xlsx']);
  }

  test('форма на диске до 100 МиБ: байты и прежний ключ копий', async () => {
    const reader = readerOf([diskAttachment('Форма.xlsx', diskWith(ENCODER.encode('форма')))]);
    const picked = await pick(reader, 'Форма.xlsx');
    expect(picked.kind).toBe('file');
    if (picked.kind !== 'file') return;
    expect(new TextDecoder().decode(picked.file.bytes)).toBe('форма');
    expect(attachmentDiskFile(picked.file)).toBeUndefined();
    expect(picked.hash).toBe(sha256HexSync(base64Of(ENCODER.encode('форма'))));
    expect(reader.released).toBe(1);
  });

  test('форма на диске больше 100 МиБ: отказ с пределом', async () => {
    const reader = readerOf([
      diskAttachment('Форма.xlsx', diskWith(ENCODER.encode('x'), OVER_MEMORY)),
    ]);
    const picked = await pick(reader, 'Форма.xlsx');
    expect(picked.kind).toBe('none');
    expect(picked.kind === 'none' && picked.message).toContain('до 100 МиБ');
    expect(reader.released).toBe(1);
  });

  test('без file - как раньше', async () => {
    const reader = readerOf([memoryAttachment('Форма.xlsx', 'память')]);
    const picked = await pick(reader, 'Форма.xlsx');
    expect(picked.kind === 'file' && picked.hash).toBe(
      sha256HexSync(base64Of(ENCODER.encode('память'))),
    );
    expect(reader.released).toBe(1);
  });
});

describe('дополнение договора: таблица на диске не договор', () => {
  test('файл на диске - прежний отказ «не docx», бюджет возвращается', async () => {
    const threadId = nextThread('documents');
    const base = await buildDocumentsDeps();
    await noteEmployeeMessage(base.state, threadId, 'Добавь 17/10 к номеру договора');
    const reader = readerOf([
      diskAttachment('Договор.xlsx', diskWith(ENCODER.encode('x'), OVER_MEMORY)),
    ]);
    const deps: DocumentsDeps = {
      ...base,
      contractAmender: new MemoryContractAmender(),
      attachments: reader,
      botFiles: registryWith(threadId, 'Договор.xlsx'),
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
      initiator: { kind: 'user', userId: 'u-disk' },
    });
    const out = (await amendCounterpartyContract.execute(input as never, deps, context)) as {
      status: string;
    };
    expect(out.status).toBe('unsupported_format');
    expect(reader.released).toBe(1);
  });
});

describe('разборщик «Документов» разбирает таблицу с диска по пути', () => {
  /** Боевой разборщик, у которого разбор по пути только записывается. */
  class RecordingParser extends HttpDocumentParser {
    readonly files: string[] = [];

    override async parseFile(_name: string, file: DiskFile): Promise<ParsedDocument> {
      this.files.push(file.path);
      return parsedOf('с диска');
    }
  }

  test('parseFile текстового разборщика идёт в базовый по пути', async () => {
    const base = new RecordingParser({ baseUrl: 'http://documents.test' });
    const reader: ImageReader = {
      describe: async () => ({ items: [], usage: { inputTokens: 0, outputTokens: 0, images: 0 } }),
    };
    const { text } = buildDocumentParsers(base, reader);
    const disk = diskWith(ENCODER.encode('таблица'), OVER_MEMORY);
    const parsed = await text.parseFile?.('Реестр.xlsx', disk);
    expect(parsed?.text).toBe('с диска');
    expect(base.files).toEqual([disk.path]);
  });
});
