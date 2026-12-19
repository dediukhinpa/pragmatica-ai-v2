import { z } from 'zod';
import { defineTool, employeeOfThread } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import {
  deliverDiskFile,
  diskFileButtonId,
  issueDiskFileLinks,
  type DiskFileSendDeps,
} from './disk-file-send';

/** Имя инструмента отправки файла с диска К в чат. */
export const SEND_DISK_FILE_TOOL = 'sendDiskFile';

/** Текст над кнопками файлов. */
export const DISK_FILE_BUTTONS_TEXT = 'Нажмите на файл, чтобы получить его в этот чат:';

/** Файл результата поиска: путь «диск/путь» и (после выдачи) идентификатор. */
interface FoundFile {
  path: string;
  fileId?: string | undefined;
}

/**
 * Найденным файлам выдаются идентификаторы (`fileId`): по ним сотрудник нажимает кнопку, а агент
 * по просьбе «пришли этот файл» зовёт `sendDiskFile`. Файлы вне `produkciya`, секретные,
 * временные и пропавшие идентификатора не получают (путь остаётся текстом). Кнопки уходят
 * отдельным сообщением только если они включены (`DISK_FILE_BUTTONS_ENABLED`): платформа 1.3.4
 * сама отбрасывает все кнопки, кроме «Новый диалог» (`allowedButtons`).
 *
 * @param result Результат поиска; путь у файлов - «диск/путь».
 * @param deps Зависимости агента.
 * @param context Контекст вызова: тред и операция.
 */
export async function withDiskFileIds<F extends FoundFile, T extends { files: F[] }>(
  result: T,
  deps: OrderCalcDeps,
  context: Pick<ToolContext, 'threadId' | 'operationId'>,
): Promise<T> {
  const send = deps.diskFileLinks;
  if (send === undefined || result.files.length === 0) return result;
  const prefix = `${send.label}/`;
  const rawOf = (shown: string): string =>
    shown.startsWith(prefix) ? shown.slice(prefix.length) : '';
  const issued = await issueDiskFileLinks(
    send,
    context.threadId,
    employeeOfThread(context.threadId),
    result.files.map((file) => rawOf(file.path)),
  );
  if (issued.length === 0) return result;
  const idByPath = new Map(issued.map((item) => [item.path, item.id]));
  const files = result.files.map((file) => {
    const id = idByPath.get(rawOf(file.path));
    return id === undefined ? file : { ...file, fileId: id };
  });
  if (send.buttonsEnabled === true) {
    await deps.chat
      .reply(
        context.threadId,
        {
          text: DISK_FILE_BUTTONS_TEXT,
          buttons: issued.map((item) => ({ id: diskFileButtonId(item.id), label: item.name })),
        },
        `disk-file-buttons/${context.operationId}`,
      )
      .catch(() => send.log?.('disk_file_buttons_failed', {}));
  }
  return { ...result, files };
}

const inputSchema = z.object({
  fileId: z.string().min(1).max(64).describe('fileId из результата поиска файла на диске.'),
});
const outputSchema = z.object({
  status: z.enum(['sent', 'refused', 'unavailable']),
  /** Что сказать сотруднику (по смыслу дословно; с путём на диске, если файла нет). */
  message: z.string(),
});

/** Отправить файл, найденный на диске, в чат (по просьбе «пришли этот файл»). */
export const sendDiskFile = defineTool<
  z.infer<typeof inputSchema>,
  z.infer<typeof outputSchema>,
  OrderCalcDeps
>({
  name: SEND_DISK_FILE_TOOL,
  description:
    'Отправить в чат файл с диска К, найденный поиском (по fileId из результата ' +
    'findSupplierFiles или searchDiskContent): «пришли этот файл». Файл уходит вложением, ссылки ' +
    'не создаются. Права проверяются заново; отказ и причину перескажи сотруднику.',
  inputSchema,
  outputSchema,
  sideEffect: true,
  async execute(input, deps, context) {
    const send: DiskFileSendDeps | undefined = deps.diskFileLinks;
    const userId = employeeOfThread(context.threadId);
    if (send === undefined || userId === null) {
      return { status: 'unavailable', message: 'Отправка файлов с диска сейчас не подключена.' };
    }
    const outcome = await deliverDiskFile(
      send,
      { linkId: input.fileId, userId, threadId: context.threadId },
      (file) => deps.chat.sendFile(context.threadId, file, `disk-file/${context.operationId}`),
    );
    return { status: outcome.sent ? 'sent' : 'refused', message: outcome.text };
  },
});

/** Абзац промпта: как отправить файл, найденный на диске. */
export const SEND_DISK_FILE_PROMPT = `

Отправка найденного файла:
- В результате поиска у файла может быть fileId. Просьба «пришли этот файл / скинь файл»
  по найденному - вызови ${SEND_DISK_FILE_TOOL} с fileId нужного файла и перескажи message из
  ответа. Ссылок на файл не создавай и не пиши: файл уходит вложением в этот чат.
- У файла нет fileId (другая папка диска) - файл отправить нельзя: назови путь и скажи, что
  отправкой из чата эта папка не поддерживается.`;
