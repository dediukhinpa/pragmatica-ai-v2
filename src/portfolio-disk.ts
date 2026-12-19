import { z } from 'zod';
import type { Bitrix24PortalClient } from '@business-ai/adapters';
import type { DiskFile } from '@business-ai/core';

/**
 * Папки материалов поставщиков на Диске Битрикс24 (перенос из ветки материалов, разбор 18.12)
 * внутри папки больших файлов
 * (`BITRIX24_LARGE_UPLOAD_FOLDER_ID`). Тот же путь, что у отправки больших файлов сотруднику
 * (`disk-upload.ts` платформы): вебхук
 * `BITRIX24_WEBHOOK_URL` со scope `disk`, методы `disk.folder.getChildren` и
 * `disk.folder.uploadFile` (два шага, `generateUniqueName: false`), ссылка - `DETAIL_URL`.
 * Права инструмент не выдаёт и не меняет: в родительской папке лежат файлы сотрудников с правом
 * на каждый отдельно, а чтение на подпапку настраивает владелец. Проверить его через вебхук
 * нельзя: в REST Диска нет метода чтения прав папки (`disk.rights.getTasks` - только список
 * уровней). Удаления, переименования и смены прав здесь нет.
 */

type Client = Bitrix24PortalClient['client'];

export const MATERIALS_SUBFOLDER = 'Портфолио поставщиков';

/** Предел страниц списка папки (по 50 записей). */
const MAX_PAGES = 200;
const UPLOAD_BASE_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_PER_MB_MS = 2_000;
const BYTES_PER_MB = 1024 * 1024;

const entrySchema = z.object({
  ID: z.coerce.number().int().positive().optional().catch(undefined),
  NAME: z.string(),
  TYPE: z.string().optional(),
  SIZE: z.coerce.number().int().min(0).optional().catch(undefined),
  DETAIL_URL: z.string().nullable().optional(),
});
type Entry = z.infer<typeof entrySchema>;

const targetSchema = z.object({
  uploadUrl: z.string().min(1),
  field: z.string().regex(/^[A-Za-z0-9_\-[\]]{1,64}$/u),
});

const uploadedSchema = z.union([
  z.object({ result: entrySchema }).transform((value) => value.result),
  entrySchema,
]);

/** Папка поставщика внутри общей: имя для создания и метка, по которой она находится. */
export interface SupplierFolder {
  name: string;
  tag: string;
}

/** Файл папки: имя, размер и ссылка (`null` - ссылки, годной сотруднику, нет). */
export interface DiskEntry {
  name: string;
  size: number | undefined;
  link: string | null;
}

export interface MaterialsDisk {
  /** Файлы папки поставщика (только чтение); `null` - папки ещё нет. */
  list(folder: SupplierFolder): Promise<DiskEntry[] | null>;
  /** Загрузить файл, создав папки, если их нет; копию с тем же именем портал не создаёт. */
  upload(folder: SupplierFolder, name: string, bytes: Uint8Array): Promise<DiskEntry>;
  /** Ссылка на папку поставщика; `null` - папки или годной ссылки нет. */
  link(folder: SupplierFolder): Promise<string | null>;
}

/** Файл из памяти для потоковой отправки формой: на диск контейнера ничего не пишется. */
export function memoryFile(bytes: Uint8Array): DiskFile {
  return {
    path: '/memory',
    size: bytes.length,
    open: async () => {
      let offset = 0;
      return {
        read: async (buffer) => {
          const chunk = bytes.subarray(offset, offset + buffer.length);
          buffer.set(chunk);
          offset += chunk.length;
          return chunk.length;
        },
        close: async () => undefined,
      };
    },
  };
}

export class BitrixMaterialsDisk implements MaterialsDisk {
  private folderId: number | undefined;
  private supplierFolders: Entry[] | undefined;

  constructor(
    private readonly client: Client,
    private readonly parentId: number,
  ) {}

  private async children(id: number, filter?: Record<string, string>): Promise<Entry[]> {
    const found: Entry[] = [];
    let start = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const listed = await this.client.callPage(
        'disk.folder.getChildren',
        { id, ...(filter === undefined ? {} : { filter }), ...(start > 0 ? { start } : {}) },
        z.array(z.unknown()),
        { priority: 'send', retryUnknown: true },
      );
      for (const raw of listed.result) {
        const item = entrySchema.safeParse(raw);
        if (item.success) found.push(item.data);
      }
      if (listed.next === null) return found;
      start = listed.next;
    }
    // Неполный список дал бы дубли: лучше не загружать ничего.
    throw new Error('disk_folder_too_large');
  }

  private async subfolder(): Promise<number | undefined> {
    if (this.folderId !== undefined) return this.folderId;
    // Фильтр: в родительской папке могут быть тысячи файлов сотрудников.
    const folders = await this.children(this.parentId, { TYPE: 'folder' });
    this.folderId = folders.find(
      (item) => item.TYPE === 'folder' && item.NAME === MATERIALS_SUBFOLDER,
    )?.ID;
    return this.folderId;
  }

  /** Папки поставщиков; список читается один раз за запуск. */
  private async suppliers(): Promise<Entry[]> {
    if (this.supplierFolders !== undefined) return this.supplierFolders;
    const root = await this.subfolder();
    if (root === undefined) return [];
    const found = await this.children(root, { TYPE: 'folder' });
    this.supplierFolders = found.filter((item) => item.TYPE === 'folder');
    return this.supplierFolders;
  }

  /** По метке, а не по имени: название карточки могли поправить. */
  private async supplierFolder(folder: SupplierFolder): Promise<Entry | undefined> {
    return (await this.suppliers()).find((item) => item.NAME.endsWith(`(${folder.tag})`));
  }

  async list(folder: SupplierFolder): Promise<DiskEntry[] | null> {
    const id = (await this.supplierFolder(folder))?.ID;
    if (id === undefined) return null;
    const files = (await this.children(id)).filter((item) => item.TYPE !== 'folder');
    return files.map((item) => this.entryOf(item));
  }

  async link(folder: SupplierFolder): Promise<string | null> {
    let found = await this.supplierFolder(folder);
    // Ответ о создании мог не содержать ссылки: перечитать список.
    if (found !== undefined && !found.DETAIL_URL) {
      this.supplierFolders = undefined;
      found = await this.supplierFolder(folder);
    }
    return found === undefined ? null : this.entryOf(found).link;
  }

  private async addFolder(parent: number, name: string): Promise<Entry & { ID: number }> {
    // Без `rights`: права наследуются; одна попытка - повтор мог бы создать вторую папку.
    const created = await this.client.callMethod(
      'disk.folder.addsubfolder',
      { id: parent, data: { NAME: name } },
      z.object({
        ID: z.coerce.number().int().positive(),
        DETAIL_URL: z.string().nullable().optional(),
      }),
      { priority: 'send' },
    );
    return { ...created, NAME: name, TYPE: 'folder' };
  }

  private async ensureFolder(folder: SupplierFolder): Promise<number> {
    const found = (await this.supplierFolder(folder))?.ID;
    if (found !== undefined) return found;
    let root = await this.subfolder();
    if (root === undefined) {
      root = (await this.addFolder(this.parentId, MATERIALS_SUBFOLDER)).ID;
      this.folderId = root;
    }
    const known = await this.suppliers();
    const created = await this.addFolder(root, folder.name);
    this.supplierFolders = [...known, created];
    return created.ID;
  }

  async upload(folder: SupplierFolder, name: string, bytes: Uint8Array): Promise<DiskEntry> {
    const folderId = await this.ensureFolder(folder);
    const target = await this.client.callMethod(
      'disk.folder.uploadFile',
      { id: folderId, data: { NAME: name }, generateUniqueName: false },
      targetSchema,
      // Шаг 1 только выдаёт адрес и ничего не создаёт: повтор безопасен.
      { priority: 'send', retryUnknown: true },
    );
    const perVolume = Math.ceil((bytes.length / BYTES_PER_MB) * UPLOAD_TIMEOUT_PER_MB_MS);
    // Одна попытка: при обрыве повторный запуск найдёт файл по метке в имени.
    const raw = await this.client.uploadToUrl(
      { url: target.uploadUrl, field: target.field, fileName: name, file: memoryFile(bytes) },
      { timeoutMs: UPLOAD_BASE_TIMEOUT_MS + perVolume },
    );
    return this.entryOf(uploadedSchema.parse(raw));
  }

  /** Ссылка `DETAIL_URL` от портала; с токеном в адресе или не https - нет ссылки. */
  private entryOf(item: Entry): DiskEntry {
    let link: string | null = null;
    const raw = item.DETAIL_URL;
    if (raw !== null && raw !== undefined && raw !== '') {
      const scheme = this.client.secure ? 'https' : 'http';
      try {
        const url = new URL(raw, `${scheme}://${this.client.host}`);
        const protocolOk = url.protocol === 'https:' || url.protocol === `${scheme}:`;
        const tokenFree = !url.searchParams.has('auth') && !url.searchParams.has('token');
        if (protocolOk && tokenFree) link = url.toString();
      } catch {
        link = null;
      }
    }
    return { name: item.NAME, size: item.SIZE, link };
  }
}
