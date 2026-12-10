import { describe, expect, test } from 'bun:test';
import {
  ADDRESS_TRANSFER_EXIT_INCOMPLETE,
  ADDRESS_TRANSFER_EXIT_OK,
  parseAddressTransferArgs,
  planAddressTransfer,
  runAddressTransfer,
  type AddressRow,
  type AddressTransferStore,
} from '../../src/supplier-address-transfer';
import {
  BACKGROUND_COMMAND_NAMES,
  runBackgroundCommand,
} from '../../src/background-cli';
import type { BackgroundCommands } from '../../src/background-wiring';

/**
 * Перенос прежних `address` / `transport_info` в «Адреса» (patch-148): сухой прогон по
 * умолчанию, бэкап перед записью, повтор ничего не дублирует, существующие места не меняются,
 * в выводе нет значений. Данные синтетические.
 */

const ADDRESS = 'г. Казань, ул. Складская, 5';
const TRANSPORT = 'График: 9-18; Въезд: пропуск на КПП';
const OUT = '/tmp/backup-test';

/** Карточки в памяти: запись с той же проверкой прежнего значения, что у PostgreSQL. */
class MemoryStore implements AddressTransferStore {
  writes = 0;
  constructor(readonly rows: AddressRow[]) {}

  readCandidates(): Promise<AddressRow[]> {
    return Promise.resolve(
      this.rows
        .filter((row) => (row.address ?? '').trim() !== '' || (row.transportInfo ?? '') !== '')
        .map((row) => ({ ...row })),
    );
  }

  writeLocations(id: string, expected: string | null, next: readonly unknown[]): Promise<boolean> {
    const row = this.rows.find((item) => item.id === id);
    if (row === undefined || row.locations !== expected) return Promise.resolve(false);
    row.locations = JSON.stringify(next);
    this.writes += 1;
    return Promise.resolve(true);
  }
}

function rows(): AddressRow[] {
  return [
    // Адрес и сведения для перевозчика: новое место.
    { id: 'c1', address: ADDRESS, transportInfo: TRANSPORT, productionCity: null, locations: null },
    // Адрес уже есть в «Адресах» (иначе записан): пропуск, место не меняется.
    {
      id: 'c2',
      address: 'г.Казань,  ул. СКЛАДСКАЯ 5',
      transportInfo: null,
      productionCity: null,
      locations: JSON.stringify([{ kind: 'production', address: ADDRESS, note: 'своё' }]),
    },
    // Только сведения, есть город производства: место по городу.
    {
      id: 'c3',
      address: null,
      transportInfo: 'въезд со двора',
      productionCity: 'Тула',
      locations: '[]',
    },
    // Только сведения, города нет: вручную.
    {
      id: 'c4',
      address: null,
      transportInfo: 'въезд со двора',
      productionCity: null,
      locations: null,
    },
    // Переносить нечего.
    { id: 'c5', address: null, transportInfo: null, productionCity: 'Тула', locations: null },
  ];
}

interface Run {
  code: number;
  lines: string[];
  files: Map<string, string>;
}

async function run(store: MemoryStore, argv: readonly string[]): Promise<Run> {
  const args = parseAddressTransferArgs(argv);
  if ('error' in args) throw new Error(args.error);
  const lines: string[] = [];
  const files = new Map<string, string>();
  const code = await runAddressTransfer(
    args,
    {
      store,
      now: () => new Date('2026-12-10T01:02:03.000Z'),
      writeFile: (path, text) => files.set(path, text),
    },
    (line) => lines.push(line),
  );
  return { code, lines, files };
}

describe('план переноса', () => {
  test('новое место - склад с разобранными сведениями; повторы и пустые - пропуск', () => {
    const [c1, c2, c3, c4, c5] = rows().map(planAddressTransfer);
    expect(c1).toEqual({
      kind: 'add',
      id: 'c1',
      location: { kind: 'warehouse', address: ADDRESS, schedule: '9-18', entry: 'пропуск на КПП' },
      next: [{ kind: 'warehouse', address: ADDRESS, schedule: '9-18', entry: 'пропуск на КПП' }],
    });
    expect(c2).toEqual({ kind: 'skip', id: 'c2', reason: 'already' });
    expect(c3).toMatchObject({
      kind: 'add',
      location: { kind: 'warehouse', city: 'Тула', note: 'въезд со двора' },
    });
    expect(c4).toEqual({ kind: 'skip', id: 'c4', reason: 'no_place' });
    expect(c5).toBeNull();
  });

  test('длинный текст не обрезается: пропуск вручную; испорченные места - пропуск', () => {
    const long = { id: 'x', address: 'а'.repeat(301), transportInfo: null, productionCity: null };
    expect(planAddressTransfer({ ...long, locations: null })).toMatchObject({ reason: 'too_long' });
    expect(planAddressTransfer({ ...long, address: ADDRESS, locations: '{"a":1}' })).toMatchObject({
      reason: 'bad_locations',
    });
  });
});

describe('команда', () => {
  test('по умолчанию сухой прогон: ничего не пишет, в выводе только id и длины', async () => {
    const store = new MemoryStore(rows());
    const before = JSON.stringify(store.rows);
    const result = await run(store, []);
    expect(result.code).toBe(ADDRESS_TRANSFER_EXIT_OK);
    expect(store.writes).toBe(0);
    expect(JSON.stringify(store.rows)).toBe(before);
    expect(result.files.size).toBe(0);
    const text = result.lines.join('\n');
    expect(text).toContain('сухой прогон');
    expect(text).toContain('добавить место 2');
    expect(text).toContain('+ c1: адрес 27 зн.');
    for (const value of ['Казань', 'Складская', 'КПП', 'Тула', 'двора']) {
      expect(text).not.toContain(value);
    }
  });

  test('--apply: бэкап затрагиваемых строк, запись; повтор - 0 изменений', async () => {
    const store = new MemoryStore(rows());
    const first = await run(store, ['--apply', '--out', OUT]);
    expect(first.code).toBe(ADDRESS_TRANSFER_EXIT_OK);
    expect(store.writes).toBe(2);
    const path = `${OUT}/backup-2026-12-10T01-02-03.json`;
    expect(first.lines).toContain(`бэкап 2 строк: ${path}`);
    const backup: unknown = JSON.parse(first.files.get(path) ?? 'null');
    expect(backup).toEqual([
      {
        id: 'c1',
        address: ADDRESS,
        transport_info: TRANSPORT,
        production_city: null,
        locations: null,
      },
      {
        id: 'c3',
        address: null,
        transport_info: 'въезд со двора',
        production_city: 'Тула',
        locations: '[]',
      },
    ]);
    // Прежние поля не очищаются, чужое место не меняется.
    expect(store.rows[0]?.address).toBe(ADDRESS);
    expect(store.rows[1]?.locations).toBe(rows()[1]?.locations ?? '');
    const again = await run(store, ['--apply', '--out', OUT]);
    expect(again.code).toBe(ADDRESS_TRANSFER_EXIT_OK);
    expect(store.writes).toBe(2);
    expect(again.files.size).toBe(0);
    expect(again.lines.join('\n')).toContain('добавить место 0');
  });

  test('карточку изменили во время прохода: не записана, код «повторить»', async () => {
    const store = new MemoryStore(rows());
    const original = store.readCandidates.bind(store);
    store.readCandidates = async () => {
      const read = await original();
      const target = store.rows[0];
      if (target !== undefined) target.locations = '[]';
      return read;
    };
    const result = await run(store, ['--apply']);
    expect(result.code).toBe(ADDRESS_TRANSFER_EXIT_INCOMPLETE);
    expect(result.lines.join('\n')).toContain('не записано');
  });

  test('аргументы: неизвестный и --out без значения - ошибка', () => {
    expect(parseAddressTransferArgs(['--force'])).toHaveProperty('error');
    expect(parseAddressTransferArgs(['--out'])).toHaveProperty('error');
    expect(parseAddressTransferArgs([])).toEqual({
      apply: false,
      outDir: '/tmp/supplier-addresses-to-locations',
    });
  });

  test('команда разовых задач: без базы - отказ, а не запись', async () => {
    expect(BACKGROUND_COMMAND_NAMES).toContain('supplier-addresses-to-locations');
    const lines: string[] = [];
    const code = await runBackgroundCommand(
      'supplier-addresses-to-locations',
      ['--apply'],
      {} as BackgroundCommands,
      { bitrix24Configured: false, ownCompanyRequisitesConfigured: false },
      (line) => lines.push(line),
    );
    expect(code).toBe(1);
    expect(lines).toEqual(['база карточек для переноса адресов не собрана']);
  });
});
