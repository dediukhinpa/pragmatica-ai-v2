import { CancelledError } from '@business-ai/core';
import type { AttachmentBundle, BotFileRef } from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import { assertEmployeeChatTurn } from '@business-ai/core';
import { resolveChatFileName } from '../../chat-file-name';
import { attachmentInMemory, attachmentTooLargeText } from '../../attachment-files';
import { attachmentsSignal, safeAttachmentName } from './attachment-context';
import { releaseAttachments } from '../shared/attachment-release';
import type { ChatAttachmentsHost } from './read-chat-attachments';

/**
 * Сырые байты файла, присланного сотруднику в личный чат (этап 158: агенту нужен сам xlsx,
 * чтобы дополнить его, а не только текст). Ссылки берутся из `botFiles`, скачивает тот же
 * `BitrixAttachmentReader`, что у readChatAttachments, - лимиты B24_ATTACHMENT_*, проверка хоста
 * и таймаут общие; своего скачивания здесь нет.
 */

/** Файл чата в списке для агента: только имя, без байтов. */
export interface ChatFileInfo {
  /** Номер в списке свежих файлов треда (с 1). */
  index: number;
  name: string;
}

/** Результат запроса байтов файла чата. */
export type ChatFileBytes =
  | { status: 'ok'; name: string; mime: string; bytes: Uint8Array; sameNameFiles?: number }
  /** Чтение файлов чата не подключено (нет скачивания или реестра). */
  | { status: 'not_configured' }
  /** В чате нет подходящего файла (нет файлов вообще либо имя не совпало). */
  | { status: 'not_found'; available: string[] }
  /** Имени недостаточно: подходит несколько файлов. */
  | { status: 'ambiguous'; candidates: string[] }
  /** Файл найден, но не скачан (лимит размера, портал не отдал): `message` для сотрудника. */
  | { status: 'failed'; name: string; message: string };

/** Что нужно от зависимостей: те же поля, что у readChatAttachments. */
export type ChatFileBytesHost = Pick<
  ChatAttachmentsHost,
  'attachments' | 'botFiles' | 'attachmentMaxFileBytes'
>;

/** Имя файла для показа и сравнения: без управляющих символов, запасное - по id. */
function labelOf(file: BotFileRef): string {
  const name = file.name === undefined ? '' : safeAttachmentName(file.name).trim();
  return name === '' ? `файл ${file.fileId}` : name;
}

/** Свежие файлы чата (имена; байты не скачиваются). Пусто, если реестра нет. */
export function listChatFiles(deps: ChatFileBytesHost, threadId: string): ChatFileInfo[] {
  const files = deps.botFiles?.recent(threadId) ?? [];
  return files.map((file, position) => ({ index: position + 1, name: labelOf(file) }));
}

/** Запрос байтов: имя файла (без учёта регистра) или номер из {@link listChatFiles}. */
export interface ChatFileSelector {
  /** Имя файла, как в списке. Не задано и нет номера - берётся единственный подходящий файл. */
  name?: string | undefined;
  index?: number | undefined;
  /** Расширение для выбора без имени (например, `.xlsx`): прочие файлы чата не считаются. */
  extension?: string | undefined;
  /**
   * Несколько файлов с одним и тем же именем - берётся новейший (последний присланный), а не
   * «неоднозначно»: для прайса, который сотрудник прислал повторно. Разные имена по-прежнему
   * неоднозначны.
   */
  newestOfSameName?: boolean | undefined;
}

/**
 * Скачать байты одного файла из чата сотрудника. Ход должен вести сотрудник (как у
 * readChatAttachments), тред берётся из контекста хода, а не из аргументов модели. Сбой скачивания
 * не бросается: он возвращается как `failed` с пометкой для сотрудника; отмена хода пробрасывается.
 */
export async function readChatFileBytes(
  deps: ChatFileBytesHost,
  context: Pick<ToolContext, 'threadId' | 'initiator' | 'depth' | 'mode' | 'signal'>,
  selector: ChatFileSelector = {},
): Promise<ChatFileBytes> {
  assertEmployeeChatTurn(context);
  if (deps.attachments === undefined || deps.botFiles === undefined) {
    return { status: 'not_configured' };
  }
  const files = deps.botFiles.recent(context.threadId);
  const all = files.map((file) => labelOf(file));
  // Имя, которого нет среди файлов, исправляет код (единственный файл вида или лучший по словам).
  const named = selector.name?.trim();
  const fixedName =
    named === undefined || named === '' ? undefined : resolveChatFileName(all, named);
  const wanted = (fixedName ?? named)?.toLowerCase();
  const extension = selector.extension?.toLowerCase();
  const matches = files.filter((file, position) => {
    if (selector.index !== undefined) return position + 1 === selector.index;
    const label = labelOf(file).toLowerCase();
    if (wanted !== undefined && wanted !== '') return label === wanted;
    return extension === undefined || label.endsWith(extension);
  });
  if (matches.length === 0) return { status: 'not_found', available: all };
  // Без имени и номера берём только единственный подходящий файл: угадывать между двумя нельзя.
  const sameName =
    selector.newestOfSameName === true &&
    new Set(matches.map((item) => labelOf(item).toLowerCase())).size === 1;
  const file = sameName ? matches[matches.length - 1] : matches[0];
  if (file === undefined) return { status: 'not_found', available: all };
  if (matches.length > 1 && !sameName) {
    return { status: 'ambiguous', candidates: matches.map(labelOf) };
  }
  let bundle: AttachmentBundle | undefined;
  try {
    bundle = await deps.attachments.fetchAttachments({
      botFiles: [file],
      signal: attachmentsSignal(context.signal, deps.attachmentMaxFileBytes),
    });
    const first = bundle.attachments[0];
    // Таблица больше общего предела приходит файлом на диске (платформа 1.3.3), а вызывающему
    // нужны байты: читаем его, пока жив файл спула (до `release()` ниже), и только если он не
    // больше прежнего потолка вложения в памяти. Больше - отказ с пределом.
    const loaded = first === undefined ? undefined : await attachmentInMemory(first);
    if (loaded !== undefined && !loaded.ok) {
      const name = labelOf(file);
      return { status: 'failed', name, message: attachmentTooLargeText(name, loaded.limitBytes) };
    }
    const downloaded = loaded?.attachment;
    if (downloaded !== undefined) {
      return {
        status: 'ok',
        name: downloaded.name,
        mime: downloaded.mime,
        bytes: downloaded.bytes,
        ...(sameName ? { sameNameFiles: matches.length } : {}),
      };
    }
    const message =
      bundle.errors[0]?.message ?? 'не удалось прочитать вложение (портал не отдал файл)';
    return { status: 'failed', name: labelOf(file), message };
  } catch (error) {
    if (error instanceof CancelledError) throw error;
    return {
      status: 'failed',
      name: labelOf(file),
      message: `не удалось прочитать вложение ${labelOf(file)} (сбой чтения файлов)`,
    };
  } finally {
    // Байты уходят вызывающему, но бюджет возвращается здесь, при выходе. Бюджет ограничивает
    // одновременные скачивания, а память байтов освобождает сборщик мусора, когда на них нет
    // ссылок. Вызывающий (openChatTemplate) кладёт байты в хранилище книги на срок её жизни:
    // держать резерв до конца работы с книгой значило бы занимать бюджет простаивающими
    // книгами, а протащить `release()` через результат - вернуть забытый вызов в каждое место
    // использования. Вне учёта остаётся один файл не больше предела B24_ATTACHMENT_MAX_BYTES.
    releaseAttachments(bundle);
  }
}
