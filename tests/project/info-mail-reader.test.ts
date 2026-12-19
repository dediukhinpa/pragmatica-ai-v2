import { describe, expect, test } from 'bun:test';
import {
  FixedClock,
  ImapSmtpMailboxDirectory,
  mailServerConfigSchema,
  mailboxesFileSchema,
  type MailStateStore,
} from '@business-ai/adapters';
import {
  HistoryReadableMailState,
  INFO_READER_ID,
  createInfoMailReader,
} from '../../src/info-mail-reader';

/**
 * Читатель общего ящика info@ (разбор 18.12). Без сети: проверяется то, на что он опирается в
 * публичном API платформы; при смене платформы эти тесты падают раньше, чем сломается почта.
 */

const INFO = 'info@company.test';
const SERVER = mailServerConfigSchema.parse({ imapHost: 'imap.test', smtpHost: 'smtp.test' });
const FILE = mailboxesFileSchema.parse({
  version: 1,
  mailboxes: [
    {
      employeeId: 'source-info',
      kind: 'source',
      address: INFO,
      mode: 'shared_folder',
      read: {
        login: 'login',
        secret: 'secret',
        inboxFolder: 'shared/info/INBOX',
        sentFolder: 'shared/info/INBOX',
      },
    },
  ],
});
const clock = new FixedClock(new Date('2026-12-18T05:00:00.000Z'));
const logger = (): void => {};

describe('читатель info@', () => {
  test('ящик есть в настройках: читатель отдаёт адрес, fetchNew и getMessage', () => {
    const reader = createInfoMailReader({
      server: SERVER,
      mailboxes: FILE.mailboxes,
      address: INFO.toUpperCase(),
      clock,
      logger,
    });
    expect(reader?.address).toBe(INFO);
    expect(typeof reader?.fetchNew).toBe('function');
    expect(typeof reader?.getMessage).toBe('function');
  });

  test('ящика нет в настройках: читателя нет', () => {
    const reader = createInfoMailReader({
      server: SERVER,
      mailboxes: FILE.mailboxes,
      address: 'other@company.test',
      clock,
      logger,
    });
    expect(reader).toBeUndefined();
  });

  test('страж платформы: ящик с видом employee даёт getMessage, а источник - нет', async () => {
    const [config] = FILE.mailboxes;
    if (config === undefined) throw new Error('нет ящика');
    const directory = new ImapSmtpMailboxDirectory({
      server: SERVER,
      mailboxes: [
        config,
        { ...config, kind: 'employee', employeeId: INFO_READER_ID, send: undefined },
      ],
      state: new HistoryReadableMailState(),
      clock,
    });
    // Источник: по-прежнему без getMessage (иначе читатель стал бы лишним).
    const [source] = directory.sourceMailboxes();
    expect(source).toBeDefined();
    expect('getMessage' in (source as object)).toBe(false);
    // Ящик сотрудника: есть всё, что нужно проходу, и в список источников он не попадает.
    const mailbox = await directory.forEmployee(INFO_READER_ID);
    expect(typeof mailbox.getMessage).toBe('function');
    expect(typeof mailbox.fetchNew).toBe('function');
    expect(directory.sourceMailboxes()).toHaveLength(1);
  });

  test('состояние: базовая точка всегда в начале ящика, UIDVALIDITY сохраняется', async () => {
    const state = new HistoryReadableMailState();
    const value: Parameters<MailStateStore['putBaseline']>[1] = { validity: 7, uid: 5000, at: 1 };
    await state.putBaseline('tag', value);
    expect(await state.getBaseline('tag')).toEqual({ validity: 7, uid: 0, at: 1 });
    expect(await state.getBaseline('other')).toBeNull();
  });
});
