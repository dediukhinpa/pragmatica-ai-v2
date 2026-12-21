import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { defineTool, employeeOfThread } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import type { OrderCalcDeps } from './agents/order-calc/deps';
import type { ShortlistProposal } from './kit/domain/shortlist';
import {
  deliverDiskFile,
  diskFileButtonId,
  diskFileName,
  isDeliverablePath,
  issueDiskFileLinks,
  orderForButtons,
  type DiskFileSendDeps,
} from './disk-file-send';

/** Имя инструмента отправки файла с диска К в чат. */
export const SEND_DISK_FILE_TOOL = 'sendDiskFile';

/** Файл пакета платформы, где `allowedButtons` решает, какие кнопки доходят до чата. */
const OUTBOUND_FILE = './bitrix24/outbound.ts';
/** Признак патча проекта в тексте `allowedButtons`: пропускается кнопка вида `dfile:<16 hex>`. */
const PATCH_MARK = 'dfile:';

/**
 * В пакете платформы есть патч проекта, пропускающий кнопку файла (`apply-adapters-patch.ts` в
 * образе, `bun patch` в разработке). Нет патча - платформа отбросит клавиатуру, и сотрудник
 * увидел бы «нажмите на файл» без кнопок. Не удалось прочитать пакет - считаем, что патча нет.
 */
export function diskFileButtonsPatched(): boolean {
  try {
    const index = fileURLToPath(import.meta.resolve('@business-ai/adapters'));
    const outbound = new URL(OUTBOUND_FILE, `file://${index}`);
    return readFileSync(fileURLToPath(outbound), 'utf8').includes(PATCH_MARK);
  } catch {
    return false;
  }
}

/**
 * Старт приложения: `DISK_FILE_BUTTONS_ENABLED=true` без патча в образе - ошибка с понятным
 * текстом, а не молчаливое сообщение без кнопок.
 *
 * @param enabled Значение флага.
 * @param patched Есть ли патч в пакете (по умолчанию проверяется пакет).
 */
export function assertDiskFileButtonsSupported(
  enabled: boolean,
  patched: boolean = diskFileButtonsPatched(),
): void {
  if (!enabled || patched) return;
  throw new Error(
    'DISK_FILE_BUTTONS_ENABLED=true, но в пакете @business-ai/adapters нет патча кнопки файла ' +
      '(deploy/docker/apply-adapters-patch.ts): соберите образ с патчем или выключите флаг.',
  );
}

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
  // Кнопки - по одному файлу из каждой папки (новейший), затем остальные (R20, S10).
  const deliverable = result.files.map((file) => rawOf(file.path)).filter(isDeliverablePath);
  const mtimes = new Map<string, number>();
  for (const path of deliverable) {
    mtimes.set(path, (await send.files.stat(path).catch(() => null))?.mtimeMs ?? 0);
  }
  const issued = await issueDiskFileLinks(
    send,
    context.threadId,
    employeeOfThread(context.threadId),
    orderForButtons(deliverable, (path) => mtimes.get(path) ?? 0),
  );
  if (issued.length === 0) return result;
  const idByPath = new Map(issued.map((item) => [item.path, item.id]));
  const files = result.files.map((file) => {
    const id = idByPath.get(rawOf(file.path));
    return id === undefined ? file : { ...file, fileId: id };
  });
  if (send.buttonsEnabled === true) {
    // Файлов больше, чем кнопок: та же подсказка, что у кнопок шорт-листа.
    const shown = new Set(issued.map((item) => item.path));
    const rest = deliverable.filter((path) => !shown.has(path));
    const more = rest.length > 0;
    await deps.chat
      .reply(
        context.threadId,
        {
          text: more
            ? `${DISK_FILE_BUTTONS_TEXT}\n${DISK_FILE_MORE_HINT}\n${restLine(rest)}`
            : DISK_FILE_BUTTONS_TEXT,
          buttons: issued.map((item) => ({ id: diskFileButtonId(item.id), label: item.name })),
        },
        `disk-file-buttons/${context.operationId}`,
      )
      .catch(() => send.log?.('disk_file_buttons_failed', {}));
  }
  return { ...result, files };
}

/** Сколько названий файлов без кнопок перечисляется в подсказке. */
const REST_NAMES_MAX = 8;

/** «Ещё N файлов: имена» - файлы найденного, которым не хватило кнопок. */
function restLine(rest: readonly string[]): string {
  const names = rest.slice(0, REST_NAMES_MAX).map(diskFileName).join('; ');
  const tail = rest.length > REST_NAMES_MAX ? '; ...' : '';
  return `Ещё ${rest.length} файлов: ${names}${tail}`;
}

/** Что добавить под кнопками, когда файлов больше, чем кнопок (имена файлов видны в строках). */
export const DISK_FILE_MORE_HINT =
  'Остальные файлы из списка можно получить так: напишите «пришли файл» и его название.';

/**
 * R18 (.82): кнопки файлов, из которых взяты строки шорт-листа (`fileOrigin.file`). В строке
 * только имя файла, полный путь не показывается (в путях бывают фамилии сотрудников). Кнопки -
 * первые файлы по порядку списка, не больше пяти; права проверяются при
 * нажатии. Остальные файлы получают подсказку «пришли файл ...». Кнопки выключены, файлов нет
 * или сбой - ничего не шлётся: шорт-лист уже показан.
 *
 * @returns Сколько кнопок отправлено.
 */
export async function offerFileOriginButtons(
  proposal: Pick<ShortlistProposal, 'entries'>,
  deps: OrderCalcDeps,
  context: Pick<ToolContext, 'threadId' | 'operationId'>,
  key: string,
): Promise<number> {
  const send = deps.diskFileLinks;
  if (send === undefined || send.buttonsEnabled !== true) return 0;
  const prefix = `${send.label}/`;
  const files = [
    ...new Set(
      proposal.entries.flatMap((entry) =>
        entry.fileOrigin === undefined
          ? []
          : [
              entry.fileOrigin.file.startsWith(prefix)
                ? entry.fileOrigin.file.slice(prefix.length)
                : entry.fileOrigin.file,
            ],
      ),
    ),
  ];
  if (files.length === 0) return 0;
  const issued = await issueDiskFileLinks(
    send,
    context.threadId,
    employeeOfThread(context.threadId),
    files,
  );
  if (issued.length === 0) return 0;
  const more = files.filter(isDeliverablePath).length > issued.length;
  await deps.chat
    .reply(
      context.threadId,
      {
        text: more ? `${DISK_FILE_BUTTONS_TEXT}\n${DISK_FILE_MORE_HINT}` : DISK_FILE_BUTTONS_TEXT,
        buttons: issued.map((item) => ({ id: diskFileButtonId(item.id), label: item.name })),
      },
      key,
    )
    .catch(() => send.log?.('disk_file_buttons_failed', {}));
  return issued.length;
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
