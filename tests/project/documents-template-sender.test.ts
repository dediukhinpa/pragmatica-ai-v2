import { beforeEach, describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import type { JsonValue } from '@business-ai/core';
import {
  MemoryChatChannel,
  MemoryFileSource,
  MemoryIdempotencyStore,
  executeTool,
} from '@business-ai/adapters';
import { SEND_TEMPLATE_TOOL, sendTemplateFile } from '../../src/documents-template-sender';
import { type DocumentsDeps } from '../../src/agents/documents/deps';
import { buildDocumentsDeps } from '../agents/support';
import { countTemplateBraces } from '../../src/template-blank-tags';
import { UNFILLED_FIELD_MARKER } from '../../src/unfilled-field-marker';
import {
  DocxRenderContract,
  para,
  paragraphTexts,
  partXml,
  syntheticDocx,
} from './template-blank-support';

/** «Выложи шаблон» (этап 8y): пустой шаблон из разрешённого списка уходит файлом в чат. */

const THREAD = 'documents/u-template';
const TEMPLATE = 'Шаблоны/Шаблон_ПР_Договора_на_поставку_готовой_продукции.docx';
/** Синтетический шаблон с меткой: уходит пустым шаблоном (patch-147), а не как есть. */
const CONTENT = syntheticDocx({ body: para('Договор № {{contract_number}}') });
const ctx = () =>
  createToolContext({
    threadId: THREAD,
    agentId: 'documents',
    operationId: 'op-template',
    initiator: { kind: 'user', userId: 'u-template' },
  });

let deps: DocumentsDeps & { chat: MemoryChatChannel; files: MemoryFileSource };

beforeEach(async () => {
  const base = await buildDocumentsDeps();
  (base.files as unknown as { put(p: string, c: Uint8Array, m: number): void }).put(
    TEMPLATE,
    CONTENT,
    1,
  );
  deps = { ...base, renderer: new DocxRenderContract(), templateAllowlist: [TEMPLATE] };
});

describe('sendTemplateFile', () => {
  test('шаблон из разрешённого списка уходит пустым шаблоном: метки - «[ЗАПОЛНИТЬ]»', async () => {
    const result = await sendTemplateFile.execute({ templatePath: TEMPLATE }, deps, ctx());
    const [sent] = deps.chat.outboxOf(THREAD);
    const content = sent?.file?.content ?? new Uint8Array();
    expect(result).toEqual({
      delivered: true,
      fileName: 'Шаблон_ПР_Договора_на_поставку_готовой_продукции.docx',
      sizeBytes: content.length,
    });
    expect(sent?.file?.mimeType).toContain('wordprocessingml.document');
    expect(countTemplateBraces(content)).toBe(0);
    expect(paragraphTexts(partXml(content, 'word/document.xml'))).toEqual([
      `Договор № ${UNFILLED_FIELD_MARKER}`,
    ]);
  });

  test('повтор в том же треде не дублирует файл', async () => {
    await sendTemplateFile.execute({ templatePath: TEMPLATE }, deps, ctx());
    await sendTemplateFile.execute({ templatePath: TEMPLATE }, deps, ctx());
    expect(deps.chat.outboxOf(THREAD)).toHaveLength(1);
  });

  test('шаблон вне разрешённого списка и путь с .. отклоняются, файл не уходит', async () => {
    await expect(
      sendTemplateFile.execute({ templatePath: 'Шаблоны/Чужой.docx' }, deps, ctx()),
    ).rejects.toMatchObject({ code: 'access_denied' });
    await expect(
      sendTemplateFile.execute({ templatePath: '../Секрет.docx' }, deps, ctx()),
    ).rejects.toMatchObject({ code: 'access_denied' });
    expect(deps.chat.outboxOf(THREAD)).toHaveLength(0);
  });

  test('имя инструмента и побочный эффект объявлены', () => {
    expect(sendTemplateFile.name).toBe(SEND_TEMPLATE_TOOL);
    expect(sendTemplateFile.sideEffect).toBe(true);
  });
});

/**
 * Живой баг patch-141: ключ операции был только путём шаблона, и запись «доставлено» в общем
 * хранилище отвечала из кэша всем следующим просьбам - файл не уходил никому. Проверяем через
 * рантайм (хранилище ключей + ключ канала), а не прямым вызовом execute.
 */
describe('sendTemplateFile: ключ «на ход» через рантайм', () => {
  const OTHER_THREAD = 'documents/u-other';
  const SECOND_TURN = 2;
  let store: MemoryIdempotencyStore;

  /** Ход сотрудника для рантайма: идентификатор операции строит сам рантайм. */
  function turnOf(threadId: string, turnNumber: number) {
    const { operationId: _unused, ...turn } = createToolContext({
      threadId,
      agentId: 'documents',
      operationId: 'unused',
      initiator: { kind: 'user', userId: 'u-template' },
      turnNumber,
    });
    return turn;
  }

  const run = (threadId: string, turnNumber: number): Promise<JsonValue> =>
    executeTool(
      { agentId: 'documents', deps, validators: [], idempotency: store, inFlight: new Map() },
      sendTemplateFile,
      { templatePath: TEMPLATE },
      { turn: turnOf(threadId, turnNumber) },
    );

  const filesIn = (threadId: string) =>
    deps.chat.outboxOf(threadId).filter((record) => record.file !== undefined);

  beforeEach(() => {
    store = new MemoryIdempotencyStore();
  });

  test('две реплики подряд в одном треде - два файла', async () => {
    await run(THREAD, 1);
    await run(THREAD, SECOND_TURN);
    expect(filesIn(THREAD)).toHaveLength(2);
  });

  test('два треда - по файлу в каждом', async () => {
    await run(THREAD, 1);
    await run(OTHER_THREAD, 1);
    expect(filesIn(THREAD)).toHaveLength(1);
    expect(filesIn(OTHER_THREAD)).toHaveLength(1);
  });

  test('повтор в том же ходе (ретрай, возобновление) - один файл', async () => {
    const first = await run(THREAD, 1);
    const again = await run(THREAD, 1);
    expect(filesIn(THREAD)).toHaveLength(1);
    expect(again).toMatchObject({ delivered: true });
    expect(first).toMatchObject({ delivered: true });
  });

  test('результат операции потерян: канал не задваивает файл в том же ходе', async () => {
    await run(THREAD, 1);
    // Хранилище результатов пусто (запись не сохранилась), повтор идёт до канала.
    store = new MemoryIdempotencyStore();
    await run(THREAD, 1);
    expect(filesIn(THREAD)).toHaveLength(1);
    await run(THREAD, SECOND_TURN);
    expect(filesIn(THREAD)).toHaveLength(2);
  });
});
