import { z } from 'zod';
import { DomainError, defineTool, turnPredecessor } from '@business-ai/core';
import type { DocumentsDeps } from './agents/documents/deps';
import { readAllowedTemplate } from './agents/documents/template-access';
import { buildBlankFile } from './template-blank';

/** Имя инструмента: сотрудник просит «выложи шаблон» - пустой шаблон уходит файлом в чат. */
export const SEND_TEMPLATE_TOOL = 'sendTemplateFile';

const inputSchema = z.object({
  /** Путь шаблона из `findTemplate` (разрешённый список файлов шаблонов). */
  templatePath: z.string().min(1),
});
type SendTemplateInput = z.infer<typeof inputSchema>;

interface SendTemplateOutput {
  delivered: boolean;
  fileName: string;
  sizeBytes: number;
}

/** Ключ отправки шаблона без треда и хода: их добавляют предшественник и ключ канала. */
function templateSendKey(path: string): string {
  return `send-template:${path}`;
}

/**
 * Отправить сотруднику ПУСТОЙ шаблон файлом («выложи шаблон», «пришли шаблон договора», «пустой
 * шаблон NDA»). Шаблон берётся только из разрешённого списка (та же проверка, что у сборки
 * документа): путь модели коду не доверен. Данных сделки нет: patch-147 - сырой файл с метками
 * `{{...}}` больше не уходит, шаблон прогоняется рендером сборки, и на месте каждого поля стоит
 * «[ЗАПОЛНИТЬ]» (`buildBlankFile`); остались `{{`/`}}` - отказ, файл не уходит.
 */
export const sendTemplateFile = defineTool<SendTemplateInput, SendTemplateOutput, DocumentsDeps>({
  name: SEND_TEMPLATE_TOOL,
  description:
    'Отправить сотруднику пустой шаблон файлом, когда он просит «выложи/пришли шаблон», в ' +
    'том числе пустой шаблон договора или NDA. Путь шаблона бери из findTemplate ' +
    '(match.template.path или templates[].path); шаблон не из разрешённого списка не ' +
    'отправляется. Это пустой шаблон, не готовый документ: ничего не заполняй и не собирай, ' +
    'на месте полей в файле будет «[ЗАПОЛНИТЬ]». После отправки скажи одной строкой, какой ' +
    'шаблон ушёл. Только пустую СПЕЦИФИКАЦИЮ (приложение № 1 договора поставки) отправляет ' +
    'sendBlankSpecification (если он есть).',
  sideEffect: true,
  // Повтор того же хода (ретрай, возобновление) не дублирует файл: ключ канала включает путь,
  // тред и номер реплики. Новая реплика или другой тред - новый файл.
  replay: 'safe',
  inputSchema,
  outputSchema: z.object({
    delivered: z.boolean(),
    fileName: z.string(),
    sizeBytes: z.number().int(),
  }),
  idempotencyKey: (input) => templateSendKey(input.templatePath),
  // Ключ «на ход»: без треда и реплики ключ из одного пути жил в общем хранилище весь срок
  // хранения, и шаблон уходил один раз за жизнь системы - дальше кэш молча отвечал «доставлено».
  idempotencyPredecessor: async (_input, _deps, threadId, turnNumber) =>
    turnPredecessor(threadId, turnNumber),
  async execute(input, deps, context) {
    const template = await readAllowedTemplate(deps, input.templatePath);
    if (template.content.length === 0) {
      throw new DomainError('not_found', 'Файл шаблона пуст: отправлять нечего.');
    }
    // Тот же рендер, что у сборки документа; метки - «[ЗАПОЛНИТЬ]», проверка перед отправкой.
    const file = await buildBlankFile(deps.renderer, template, 'template', deps.log);
    await deps.chat.sendFile(
      context.threadId,
      file,
      `${templateSendKey(template.path)}:${turnPredecessor(context.threadId, context.turnNumber)}`,
    );
    return { delivered: true, fileName: file.name, sizeBytes: file.content.length };
  },
});
