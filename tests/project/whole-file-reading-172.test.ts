import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { MemoryChatChannel, MemoryCrm } from '@business-ai/adapters';
import type { AgentDeclaration, AnyToolDefinition, ProjectAgents } from '@business-ai/core';
import { composeProduction, type ProductionConfig } from '@business-ai/core/compose';
import { loadProductionConfig, removeTempDirs } from '@business-ai/testing';
import { pragmatikaProject, type PragmatikaConfig } from '../../src';
import { PRICES_AGENT_ID } from '../../src/agents/prices/deps';
import { ORDER_CALC_AGENT_ID } from '../../src/agents/order-calc';
import {
  readChatAttachments,
  readChatAttachmentsRecorded,
} from '../../src/agents/order-calc/read-chat-attachments';
import { configureEmptyReplyGuard } from '../../src/assembly/empty-reply-guard';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import {
  PAGED_READER_TOOL,
  pagedReadCache,
  readChatAttachmentsPaged,
} from '../../src/documents-paged-reader';
import {
  CHAT_READER_TOOL,
  WHOLE_FILE_PROMPT,
  continueReadingLine,
  cutFilesOf,
  withWholeFileReading,
} from '../../src/whole-file-reading';
import { MODEL_ALIAS } from '../agents/support';
import { buildPagedRig, type PagedRig } from './support-paged-reader';
import { nullDb, pragmatikaEnv } from './support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * patch-172: файл из чата дочитывается целиком частями у всех агентов с чтением файлов чата.
 * Бой 09:33: прайс прочитан до предела 20 000 знаков, шаблон сайта заполнен до 25-й позиции.
 * Синтетика: вымышленные позиции и артикулы.
 */

/** Предел текста вложений на бою (B24_ATTACHMENT_MAX_CHARS). */
const BATTLE_LIMIT = 20_000;
const PRICE_ROWS = 1_200;
const PARTS_LIMIT = 50;
const SITE_EXPORT_ID = 'site-export';

afterAll(removeTempDirs);
afterAll(() => {
  configureEmptyReplyGuard({ enabled: false });
  configureTurnRuntimeWrap({
    enabled: false,
    stepTextEnabled: false,
    pricesAgentId: PRICES_AGENT_ID,
  });
});
beforeEach(() => pagedReadCache.clear());

/** Синтетический прайс: строка - позиция с номером, артикулом и ценой. */
function syntheticPrice(rows: number, product: string): string {
  const lines = ['№;Наименование;Артикул;Цена, руб'];
  for (let index = 1; index <= rows; index += 1) {
    const number = String(index).padStart(4, '0');
    lines.push(`${index};${product} модель ${number};ART-${number};${100 + index},00`);
  }
  return lines.join('\n');
}

/** Номера позиций, которые есть в тексте. */
function rowNumbersIn(text: string): Set<number> {
  const found = new Set<number>();
  for (const match of text.matchAll(/ART-(\d{4})/gu)) found.add(Number(match[1]));
  return found;
}

function rigWith(name: string, text: string): PagedRig {
  const rig = buildPagedRig({ files: [{ name, text }] });
  rig.deps.attachmentMaxChars = BATTLE_LIMIT;
  return rig;
}

/** Агент с обычным чтением (как у сайта и заявок) после обёртки сборки. */
function wrapped(reader: AnyToolDefinition): AgentDeclaration {
  return withWholeFileReading({
    id: SITE_EXPORT_ID,
    prompt: 'Тест 172',
    tools: [reader],
    validators: [],
    model: MODEL_ALIAS,
  });
}

function toolOf(declaration: AgentDeclaration, name: string): AnyToolDefinition {
  const tool = declaration.tools.find((item) => item.name === name);
  if (tool === undefined) throw new Error(`нет инструмента ${name}`);
  return tool;
}

/** Дочитать файл постранично так, как велит указание: offset=0, затем nextOffset. */
async function readWhole(tool: AnyToolDefinition, rig: PagedRig, fileName: string) {
  const texts: string[] = [];
  let offset = 0;
  for (let step = 0; step < PARTS_LIMIT; step += 1) {
    const result = (await tool.execute({ fileName, offset }, rig.deps, rig.context())) as Awaited<
      ReturnType<typeof readChatAttachmentsPaged.execute>
    >;
    if (result.part === null) throw new Error('части нет');
    texts.push(result.part.text);
    if (result.part.nextOffset === null) return { text: texts.join(''), last: result };
    offset = result.part.nextOffset;
  }
  throw new Error('файл не кончился');
}

describe('дочитывание целиком', () => {
  for (const [name, product] of [
    ['прайс.xlsx', 'Плед флисовый'],
    ['price-list.xls', 'Термокружка стальная'],
    ['каталог.csv', 'Ежедневник датированный'],
  ] as const) {
    test(`${name}: обрезанное чтение ведёт к дочитыванию; части дают все строки`, async () => {
      const price = syntheticPrice(PRICE_ROWS, product);
      expect(price.length).toBeGreaterThan(2 * BATTLE_LIMIT);
      const rig = rigWith(name, price);
      const declaration = wrapped(readChatAttachments as unknown as AnyToolDefinition);
      const first = (await toolOf(declaration, CHAT_READER_TOOL).execute(
        {},
        rig.deps,
        rig.context(),
      )) as Record<string, unknown>;
      // Как на бою: обычное чтение видит только начало прайса.
      const shown = JSON.stringify(first.attachmentTexts);
      expect(rowNumbersIn(shown).size).toBeLessThan(PRICE_ROWS);
      expect(first.continueReading).toEqual([continueReadingLine(name)]);
      // Дочитывание по указанию отдаёт ВСЕ строки прайса, без потерь и дублей.
      const { text, last } = await readWhole(toolOf(declaration, PAGED_READER_TOOL), rig, name);
      expect(text).toBe(price);
      expect(rowNumbersIn(text).size).toBe(PRICE_ROWS);
      expect(last.unread).toEqual([]);
      expect(last.part?.isLast).toBe(true);
    });
  }

  test('короткий файл: указания нет, ответ прежний', async () => {
    const rig = rigWith('прайс.xlsx', syntheticPrice(10, 'Зонт'));
    const declaration = wrapped(readChatAttachments as unknown as AnyToolDefinition);
    const output = (await toolOf(declaration, CHAT_READER_TOOL).execute(
      {},
      rig.deps,
      rig.context(),
    )) as Record<string, unknown>;
    expect('continueReading' in output).toBe(false);
    expect(cutFilesOf(output)).toEqual([]);
  });

  test('файл не прочитан из-за исчерпанного предела - тоже дочитать по имени', () => {
    const output = {
      attachmentTexts: [{ name: 'a.xlsx', text: 'x', truncated: true }],
      attachmentNotes: [
        'не удалось прочитать вложение «b.xls» (исчерпан лимит объёма текста вложений)',
        'не удалось прочитать вложение «c.pdf» (формат не поддерживается)',
      ],
    };
    expect(cutFilesOf(output)).toEqual(['a.xlsx', 'b.xls']);
  });

  test('чтение с записью текста оборачивается так же; постраничное не дублируется', () => {
    const declaration = wrapped(readChatAttachmentsRecorded as unknown as AnyToolDefinition);
    expect(declaration.tools.map((tool) => tool.name)).toEqual([
      CHAT_READER_TOOL,
      PAGED_READER_TOOL,
    ]);
    expect(declaration.prompt).toContain(WHOLE_FILE_PROMPT.trim());
    const twice = withWholeFileReading(declaration);
    expect(twice.tools.filter((tool) => tool.name === PAGED_READER_TOOL)).toHaveLength(1);
  });

  test('агент без чтения файлов чата не меняется', () => {
    const declaration: AgentDeclaration = {
      id: 'other',
      prompt: 'Тест',
      tools: [],
      validators: [],
      model: MODEL_ALIAS,
    };
    expect(withWholeFileReading(declaration)).toBe(declaration);
  });
});

/** Собрать приложение на заглушках и вернуть декларации агентов. */
function declarationsOf(): readonly AgentDeclaration[] {
  let captured: ProjectAgents | undefined;
  const project = {
    ...pragmatikaProject,
    agents: (ctx: Parameters<typeof pragmatikaProject.agents>[0]) => {
      captured = pragmatikaProject.agents(ctx);
      return captured;
    },
  };
  const env = pragmatikaEnv({ ORDER_CALC_INTAKE_ENABLED: 'true' });
  const config = loadProductionConfig(env) as unknown as ProductionConfig<PragmatikaConfig>;
  const db = nullDb();
  const extra = pragmatikaProject.ports?.({ config, portal: undefined, db });
  composeProduction(
    config,
    {
      chat: new MemoryChatChannel(),
      crm: new MemoryCrm(new Map()),
      ...(extra ? { extra } : {}),
    },
    project,
    { db },
  );
  if (captured === undefined) throw new Error('агенты не собраны');
  return captured.declarations;
}

describe('сборка', () => {
  test('у всех агентов с обычным чтением файлов чата есть и постраничное', () => {
    const declarations = declarationsOf();
    const readers = declarations.filter((item) =>
      item.tools.some((tool) => tool.name === CHAT_READER_TOOL),
    );
    const ids = readers.map((item) => item.id);
    expect(ids).toContain(SITE_EXPORT_ID);
    expect(ids).toContain(ORDER_CALC_AGENT_ID);
    for (const declaration of readers) {
      expect(declaration.tools.map((tool) => tool.name)).toContain(PAGED_READER_TOOL);
      expect(declaration.prompt).toContain('continueReading');
    }
  });
});
