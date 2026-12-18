import {
  ImapSmtpMailboxDirectory,
  MemoryMailStateStore,
  type MailboxConfig,
  type MailLogger,
  type MailServerConfig,
  type MailStateStore,
} from '@business-ai/adapters';
import type { Clock } from '@business-ai/core';
import type { MailReader } from './agents/suppliers/mail-proposal-store';

/**
 * Читатель общего ящика info@ для обзора почты (`mail-proposals`): то же чтение, что у ящиков
 * сотрудников (в том числе `getMessage`), но без обращения к приватному полю ящика-источника.
 * Платформа отдаёт `getMessage` только ящику сотрудника, а тот не читает письма до «базовой
 * точки» (конец ящика на момент первого подключения). Поэтому ящик info@ подключается ВТОРЫМ
 * каталогом как ящик сотрудника с отдельным именем и состоянием в памяти, где базовая точка
 * всегда сдвинута в начало ящика: письма окна (последние дни) читаются, а не только новые.
 * Отправки нет: у ящика-источника нет блока `send`. Состояние в памяти - перезапуск процесса
 * ничего не теряет (базовая точка ставится заново при первом обращении).
 */

/** Служебное имя читателя: не id сотрудника, в обходы ящиков сотрудников не попадает. */
export const INFO_READER_ID = 'info-reader';
/** Нижняя граница чтения: с первого письма ящика. */
const BASELINE_FROM_START_UID = 0;

/** Состояние почты в памяти, где базовая точка всегда в начале ящика. */
export class HistoryReadableMailState implements MailStateStore {
  private readonly inner = new MemoryMailStateStore();
  getBaseline: MailStateStore['getBaseline'] = (tag) => this.inner.getBaseline(tag);
  putBaseline: MailStateStore['putBaseline'] = (tag, value) =>
    this.inner.putBaseline(tag, { ...value, uid: BASELINE_FROM_START_UID });
  reserveSend: MailStateStore['reserveSend'] = (box, key) => this.inner.reserveSend(box, key);
  getSend: MailStateStore['getSend'] = (box, key) => this.inner.getSend(box, key);
  putSend: MailStateStore['putSend'] = (box, key, record) =>
    this.inner.putSend(box, key, record);
  finishSend: MailStateStore['finishSend'] = (box, key, id, copy, at) =>
    this.inner.finishSend(box, key, id, copy, at);
  releaseSend: MailStateStore['releaseSend'] = (box, key) => this.inner.releaseSend(box, key);
  getLoginBlock: MailStateStore['getLoginBlock'] = (box, role) =>
    this.inner.getLoginBlock(box, role);
  putLoginBlock: MailStateStore['putLoginBlock'] = (box, role, value) =>
    this.inner.putLoginBlock(box, role, value);
  clearLoginBlock: MailStateStore['clearLoginBlock'] = (box, role) =>
    this.inner.clearLoginBlock(box, role);
}

/** Параметры читателя. */
export interface InfoMailReaderOptions {
  server: MailServerConfig;
  /** Все ящики из файла настроек; нужный выбирается по адресу. */
  mailboxes: readonly MailboxConfig[];
  /** Адрес info@ (`INFO_MAILBOX_ENRICH_ADDRESS`). */
  address: string;
  clock: Clock;
  logger: MailLogger;
}

/**
 * Читатель info@ или `undefined`, если такого ящика в настройках нет. Учётные данные берутся из
 * файла ящиков (`MAIL_MAILBOXES_FILE`), как у обзора ящика-источника; в журнал они не идут.
 */
export function createInfoMailReader(options: InfoMailReaderOptions): MailReader | undefined {
  const wanted = options.address.trim().toLowerCase();
  const config = options.mailboxes.find((box) => box.address.toLowerCase() === wanted);
  if (config === undefined) return undefined;
  const directory = new ImapSmtpMailboxDirectory({
    server: options.server,
    mailboxes: [{ ...config, kind: 'employee', employeeId: INFO_READER_ID, send: undefined }],
    state: new HistoryReadableMailState(),
    clock: options.clock,
    logger: options.logger,
  });
  let prepared: Promise<void> | undefined;
  /** Базовая точка ставится один раз за процесс, до первого чтения (иначе она встанет на конец). */
  const ready = async (): Promise<void> => {
    prepared ??= directory.prepare(INFO_READER_ID);
    try {
      await prepared;
    } catch (error) {
      prepared = undefined;
      throw error;
    }
  };
  return {
    address: config.address,
    fetchNew: async (cursor, limit, fetchOptions) => {
      await ready();
      const mailbox = await directory.forEmployee(INFO_READER_ID);
      return mailbox.fetchNew(cursor, limit, fetchOptions);
    },
    getMessage: async (id) => {
      await ready();
      const mailbox = await directory.forEmployee(INFO_READER_ID);
      return mailbox.getMessage(id);
    },
  };
}
