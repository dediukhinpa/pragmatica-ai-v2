import { z } from 'zod';
import type { AgentDeclaration, AnyToolDefinition } from '@business-ai/core';
import { PAGED_READER_TOOL, readChatAttachmentsPaged } from './documents-paged-reader';

/**
 * Файл из чата дочитывается целиком (patch-172). Бой 09:33-09:37, агент сайта: прайс прочитан
 * `readChatAttachments` до предела текста вложений (B24_ATTACHMENT_MAX_CHARS, 20000 знаков) -
 * обрыв на 25-й позиции, шаблон заполнен не весь, сотрудник спросил «почему не все строки?».
 * Постраничное чтение (`readChatAttachmentsPaged`) было только у агента «Документы».
 *
 * Правило общее для всех агентов: у кого есть обычное чтение файлов чата, тот получает и
 * постраничное, а ответ обычного чтения, обрезанный пределом, несёт указание кода дочитать
 * файл частями (по имени файла) до конца, а не просить сотрудника прислать остаток.
 */

/** Обычное чтение файлов чата (одно имя у всех агентов, в том числе с записью текста). */
export const CHAT_READER_TOOL = 'readChatAttachments';

/** Пометка разбора вложений: файл не прочитан, потому что исчерпан общий предел текста. */
const LIMIT_NOTE_MARK = 'исчерпан лимит объёма текста вложений';
/** Имя файла в пометке «не удалось прочитать вложение «X» (...)». */
const NOTE_FILE_NAME = /«([^»]+)»/u;

/** Абзац промпта: как дочитывать длинный файл. Без названий товаров и сценариев. */
export const WHOLE_FILE_PROMPT = `

Длинные файлы (прайс, таблица, договор). Если в ответе readChatAttachments есть
continueReading, файл прочитан не целиком: дочитай его сам инструментом
readChatAttachmentsPaged (fileName из continueReading, offset=0, затем offset=part.nextOffset)
до isLast=true и только потом заполняй, считай или делай выводы. Остаток файла не проси
прислать: файл уже в чате. Если в unread что-то осталось, прямо скажи, что именно не прочитано.
`;

/** Указание дочитать один файл (имя - из ответа чтения, не из реплики). */
export function continueReadingLine(fileName: string): string {
  return (
    `Файл «${fileName}» прочитан не целиком (предел текста вложений). Дочитай его ` +
    `${PAGED_READER_TOOL} с fileName=«${fileName}», offset=0, затем offset=part.nextOffset ` +
    'до isLast=true; остаток у собеседника не проси.'
  );
}

const sectionSchema = z.object({ name: z.string(), truncated: z.boolean() });
const readOutputSchema = z.object({
  attachmentTexts: z.array(sectionSchema).optional(),
  attachmentNotes: z.array(z.string()).optional(),
});

/** Файлы, обрезанные пределом или не прочитанные из-за исчерпанного предела. */
export function cutFilesOf(output: unknown): string[] {
  const parsed = readOutputSchema.safeParse(output);
  if (!parsed.success) return [];
  const names = (parsed.data.attachmentTexts ?? [])
    .filter((section) => section.truncated)
    .map((section) => section.name);
  for (const note of parsed.data.attachmentNotes ?? []) {
    if (!note.includes(LIMIT_NOTE_MARK)) continue;
    const name = NOTE_FILE_NAME.exec(note)?.[1];
    if (name !== undefined) names.push(name);
  }
  return [...new Set(names)];
}

const continueField = {
  /** Файлы, которые нужно дочитать постранично (patch-172); нет поля - прочитано всё. */
  continueReading: z.array(z.string()).optional(),
};

/** Схема вывода с полем `continueReading` (иначе разбор вывода его отбросил бы). */
function withContinueField(
  schema: AnyToolDefinition['outputSchema'],
): AnyToolDefinition['outputSchema'] {
  return schema instanceof z.ZodObject ? schema.extend(continueField) : schema;
}

/** Обычное чтение: обрезанный ответ несёт указание дочитать файл частями. */
function wrapReader(tool: AnyToolDefinition): AnyToolDefinition {
  return {
    ...tool,
    outputSchema: withContinueField(tool.outputSchema),
    execute: async (input, deps, context) => {
      const output: unknown = await tool.execute(input, deps, context);
      const cut = cutFilesOf(output);
      if (cut.length === 0 || typeof output !== 'object' || output === null) return output;
      return { ...output, continueReading: cut.map(continueReadingLine) };
    },
  };
}

/** Подключить дочитывание файлов целиком агенту с обычным чтением файлов чата. */
export function withWholeFileReading(declaration: AgentDeclaration): AgentDeclaration {
  const has = (name: string): boolean => declaration.tools.some((tool) => tool.name === name);
  if (!has(CHAT_READER_TOOL)) return declaration;
  const tools = declaration.tools.map((tool) =>
    tool.name === CHAT_READER_TOOL ? wrapReader(tool) : tool,
  );
  const paged = has(PAGED_READER_TOOL)
    ? []
    : [readChatAttachmentsPaged as unknown as AnyToolDefinition];
  return {
    ...declaration,
    tools: [...tools, ...paged],
    prompt: `${declaration.prompt}${WHOLE_FILE_PROMPT}`,
  };
}
