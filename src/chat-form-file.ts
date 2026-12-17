import { base64Of, extensionOf, requirePort, sha256HexSync } from '@business-ai/core';
import { resolveChatFileName } from './chat-file-name';
import type { AttachmentBundle, BitrixAttachment, ToolContext } from '@business-ai/core';
import type { DocumentsDeps } from './agents/documents/deps';
import { attachmentsSignal } from './agents/order-calc/attachment-context';
import { releaseAttachments } from './agents/shared/attachment-release';
import {
  attachmentDiskFile,
  attachmentInMemory,
  attachmentSha256,
} from './attachment-files';
import { BYTES_PER_MIB } from './table-files';

/**
 * Присланный файл, который нужно заполнить или взять за форму (п.11). Файлы берутся только из
 * треда этого диалога: ссылку или id модель не передаёт, поэтому чужой файл недоступен.
 */

/** Сколько имён называем сотруднику, если файлов несколько. */
const MAX_NAMES_LISTED = 10;

/** Выбранный файл или объяснение, почему его нет. */
export type PickedFormFile =
  | {
      kind: 'file';
      file: BitrixAttachment;
      hash: string;
      /** Имена всех копий этого файла: их текст не источник новых значений. */
      sameNames: string[];
    }
  | { kind: 'none' | 'ambiguous'; message: string };

const NO_FILE_MESSAGE =
  'В этом чате нет такого файла. Скажи собеседнику: «Пришлите, пожалуйста, файл сюда».';
const DOWNLOAD_FAILED_MESSAGE =
  'Присланный файл не скачался. Скажи собеседнику: «Пришлите, пожалуйста, файл ещё раз».';

const hashOf = (file: BitrixAttachment): string => sha256HexSync(base64Of(file.bytes));

/**
 * Ключ копий файла. Таблица на диске (платформа 1.3.3) хэшируется потоком, без чтения в
 * память; у выбранного файла ключ потом пересчитывается по байтам, как раньше.
 */
async function copyKeyOf(file: BitrixAttachment): Promise<string> {
  return attachmentDiskFile(file) === undefined
    ? hashOf(file)
    : `disk:${await attachmentSha256(file)}`;
}

/** Отказ: присланный файл больше предела чтения в память (сервису форм нужны байты). */
function tooLargeMessage(name: string, limitBytes: number): string {
  const limit = `${Math.floor(limitBytes / BYTES_PER_MIB)} МиБ`;
  return (
    `Файл «${name}» больше ${limit}: заполнять или брать за форму можно файлы до ${limit}. ` +
    'Скажи собеседнику: «Пришлите, пожалуйста, файл поменьше».'
  );
}

/**
 * Найти присланный файл: по имени либо единственный подходящий. Расширение только помогает
 * выбрать: единственный файл другого вида (PDF, без расширения) уходит сервису, он определит
 * формат по содержимому и ответит точной причиной. Копии одного файла считаются за один.
 */
export async function pickFormFile(
  deps: DocumentsDeps,
  context: ToolContext,
  wanted: string | undefined,
  extensions: readonly string[],
): Promise<PickedFormFile> {
  const reader = requirePort(deps.attachments, 'чтение файлов чата');
  const refs = deps.botFiles?.recent(context.threadId) ?? [];
  if (refs.length === 0) return { kind: 'none', message: NO_FILE_MESSAGE };
  const bundle = await reader.fetchAttachments({
    botFiles: refs,
    signal: attachmentsSignal(context.signal, deps.attachmentMaxFileBytes),
  });
  try {
    const picked = await choose(bundle, wanted, extensions);
    return picked.kind === 'file' ? await inMemory(picked) : picked;
  } finally {
    // Выбранный файл уходит вызывающему, но бюджет возвращается здесь, при выходе. Бюджет
    // ограничивает одновременные скачивания, а память байтов освобождает сборщик мусора:
    // невыбранные файлы чата становятся мусором сразу, а выбранный (не больше предела
    // B24_ATTACHMENT_MAX_BYTES) живёт до ответа сервиса форм. Держать резерв на время работы
    // сервиса значило бы задерживать скачивания других сотрудников, а отдать `release()`
    // вызывающим - вернуть забытый вызов в каждый из трёх инструментов.
    releaseAttachments(bundle);
  }
}

/**
 * Выбранный файл с байтами в памяти: сервису форм нужны байты. Файл на диске (таблица больше
 * общего предела вложения, платформа 1.3.3) читается до `release()` чтения и только если он не
 * больше прежнего потолка вложения в памяти; больше - отказ с пределом.
 */
async function inMemory(
  picked: Extract<PickedFormFile, { kind: 'file' }>,
): Promise<PickedFormFile> {
  if (attachmentDiskFile(picked.file) === undefined) return picked;
  const loaded = await attachmentInMemory(picked.file);
  if (!loaded.ok) {
    return { kind: 'none', message: tooLargeMessage(picked.file.name, loaded.limitBytes) };
  }
  return { ...picked, file: loaded.attachment, hash: hashOf(loaded.attachment) };
}

/** Выбор из скачанного: по имени либо единственный подходящий; копии одного файла - один. */
async function choose(
  bundle: AttachmentBundle,
  wanted: string | undefined,
  extensions: readonly string[],
): Promise<PickedFormFile> {
  const byHash = new Map<string, BitrixAttachment[]>();
  for (const file of bundle.attachments) {
    const hash = await copyKeyOf(file);
    byHash.set(hash, [...(byHash.get(hash) ?? []), file]);
  }
  // Имя, которого нет среди файлов, исправляет код (единственный файл вида или лучший по словам).
  const fixedName =
    wanted === undefined
      ? undefined
      : resolveChatFileName(bundle.attachments.map((item) => item.name), wanted);
  const name = (fixedName ?? wanted)?.toLowerCase();
  const named = [...byHash].flatMap(([hash, copies]) => {
    const file = copies.find((item) => name === undefined || item.name.toLowerCase() === name);
    return file === undefined
      ? []
      : [{ hash, file, sameNames: copies.map((item) => item.name) }];
  });
  if (named.length === 0) {
    const failed = bundle.errors.length > 0;
    return { kind: 'none', message: failed ? DOWNLOAD_FAILED_MESSAGE : NO_FILE_MESSAGE };
  }
  const fitting = named.filter((item) => extensions.includes(extensionOf(item.file.name)));
  const [only] = fitting.length > 0 ? fitting : named;
  if (only !== undefined && (fitting.length === 1 || named.length === 1)) {
    return { kind: 'file', ...only };
  }
  const names = (fitting.length > 0 ? fitting : named)
    .slice(0, MAX_NAMES_LISTED)
    .map((item) => `«${item.file.name}»`);
  return {
    kind: 'ambiguous',
    message:
      `В чате несколько файлов: ${names.join(', ')}. Спроси, какой нужен, и повтори с ` +
      'fileName. Если имена одинаковые, попроси прислать нужный файл под другим именем.',
  };
}
