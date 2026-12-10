import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { PgClient } from '@business-ai/adapters';
import { joinCarrier, parseCarrier, CARRIER_KEYS } from './kit/domain/location-carrier';
import {
  MAX_LOCATION_CITY_LENGTH,
  MAX_LOCATION_TEXT_LENGTH,
  MAX_SUPPLIER_LOCATIONS,
  supplierLocationSchema,
  type SupplierLocation,
} from './kit/domain/supplier-card-extra';

/**
 * Перенос прежних полей раздела 7 в «Адреса» (patch-148; решение связного 09.12.2026, владелец:
 * «не знаю как лучше»): `suppliers.address` («Адрес склада и производства») и
 * `suppliers.transport_info` («Для транспортных компаний») -> новое место в `suppliers.locations`.
 * Колонки этих полей сняты с анкеты, шаблона и файла карточек, а данные в базе не теряются.
 *
 * Команда `supplier-addresses-to-locations` (src/background-cli.ts):
 * - по умолчанию сухой прогон: только чтение, в выводе id карточек и длины, без значений (ПДн);
 * - `--apply`: сначала бэкап затрагиваемых строк в JSON (права 600, путь в выводе), затем запись;
 * - повторный запуск ничего не дублирует: место с тем же адресом (сравнение нормализованного
 *   текста) или с теми же сведениями для перевозчика уже есть - карточка пропускается;
 * - существующие места не меняются, только добавляется новое; прежние поля не очищаются.
 *
 * Правила (решения без владельца, приняты координатором 09.12):
 * - вид нового места - склад (`warehouse`): поле называлось «склада и производства»;
 * - сведения для перевозчика разбираются тем же правилом, что колонка «Для перевозчика» анкеты
 *   (подписи «График: …; Въезд: …»), текст без подписей - в примечание;
 * - нет адреса, есть сведения: место по городу производства; нет и города - пропуск «вручную»;
 * - текст длиннее предела поля места не обрезается: пропуск «вручную», данные остаются в базе.
 */

/** Имя команды. */
export const ADDRESS_TRANSFER_COMMAND = 'supplier-addresses-to-locations';
/** Коды выхода: как у остальных разовых команд. */
export const ADDRESS_TRANSFER_EXIT_OK = 0;
export const ADDRESS_TRANSFER_EXIT_ERROR = 1;
/** Запись не прошла у части карточек (их изменили во время прохода): запустить повторно. */
export const ADDRESS_TRANSFER_EXIT_INCOMPLETE = 2;
/** Папка бэкапа по умолчанию (внутри контейнера приложения). */
export const DEFAULT_ADDRESS_BACKUP_DIR = '/tmp/supplier-addresses-to-locations';
/** Вид места для прежнего адреса. */
const TRANSFER_KIND = 'warehouse';
/** Имя контейнера приложения на сервере (как в RUNBOOK). */
const APP_CONTAINER = 'pragmatika-app-1';
/** Права: файл и папку бэкапа читает только тот, кто запустил команду. */
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
/** Метка времени в имени файла бэкапа: `YYYY-MM-DDTHH-MM-SS`. */
const STAMP_LENGTH = 19;

const USAGE =
  `использование: ${ADDRESS_TRANSFER_COMMAND} [--apply] [--out <папка>]; ` +
  'без --apply ничего не пишется';

/** Разобранная командная строка. */
export interface AddressTransferArgs {
  apply: boolean;
  outDir: string;
}

/** Разбор аргументов. */
export function parseAddressTransferArgs(
  argv: readonly string[],
): AddressTransferArgs | { error: string } {
  let apply = false;
  let outDir = DEFAULT_ADDRESS_BACKUP_DIR;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') {
      apply = true;
      continue;
    }
    if (arg === '--out') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return { error: USAGE };
      outDir = value;
      index += 1;
      continue;
    }
    return { error: `неизвестный аргумент. ${USAGE}` };
  }
  return { apply, outDir };
}

/** Строка карточки с прежними полями. `locations` - текст jsonb как в базе (или null). */
export interface AddressRow {
  id: string;
  address: string | null;
  transportInfo: string | null;
  productionCity: string | null;
  locations: string | null;
}

/** Почему карточка пропущена. */
export type AddressSkipReason = 'already' | 'no_place' | 'too_long' | 'full' | 'bad_locations';

/** Решение по одной карточке. */
export type AddressPlan =
  | { kind: 'add'; id: string; location: SupplierLocation; next: unknown[] }
  | { kind: 'skip'; id: string; reason: AddressSkipReason };

const SKIP_TEXTS: Readonly<Record<AddressSkipReason, string>> = {
  already: 'уже есть в «Адресах»',
  no_place: 'нет адреса и города производства (вручную)',
  too_long: 'текст длиннее предела поля места (вручную)',
  full: `мест уже ${MAX_SUPPLIER_LOCATIONS} (вручную)`,
  bad_locations: '«Адреса» в базе не разобраны (вручную)',
};

/** Текст для сравнения: регистр, «ё», пробелы и знаки препинания не важны. */
export function normalizePlaceText(text: string): string {
  return text
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

const clean = (value: string | null): string | undefined => {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? undefined : trimmed;
};

const storedLocations = z.array(z.unknown());

/** Прочитать места из базы: сырые элементы (пишутся обратно как есть) и разобранные. */
function readLocations(raw: string | null): { raw: unknown[]; parsed: SupplierLocation[] } | null {
  if (raw === null) return { raw: [], parsed: [] };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const items = storedLocations.safeParse(json);
  if (!items.success) return null;
  const parsed = z.array(supplierLocationSchema).safeParse(items.data);
  return parsed.success ? { raw: items.data, parsed: parsed.data } : null;
}

/** Такие же сведения для перевозчика уже записаны у одного из мест. */
function hasCarrier(places: readonly SupplierLocation[], carrier: string): boolean {
  const wanted = normalizePlaceText(carrier);
  return places.some((place) => normalizePlaceText(joinCarrier(place)) === wanted);
}

/** Решение по карточке; null - переносить нечего (оба прежних поля пусты). */
export function planAddressTransfer(row: AddressRow): AddressPlan | null {
  const address = clean(row.address);
  const info = clean(row.transportInfo);
  if (address === undefined && info === undefined) return null;
  const skip = (reason: AddressSkipReason): AddressPlan => ({ kind: 'skip', id: row.id, reason });
  const places = readLocations(row.locations);
  if (places === null) return skip('bad_locations');
  const parts = info === undefined ? {} : parseCarrier(info);
  const carrier = joinCarrier(parts);
  if (address !== undefined) {
    const wanted = normalizePlaceText(address);
    if (places.parsed.some((place) => normalizePlaceText(place.address ?? '') === wanted)) {
      return skip('already');
    }
  } else if (hasCarrier(places.parsed, carrier)) {
    return skip('already');
  }
  const city = address === undefined ? clean(row.productionCity) : undefined;
  if (address === undefined && city === undefined) return skip('no_place');
  const texts = [address, ...CARRIER_KEYS.map((key) => parts[key])];
  const tooLong =
    texts.some((text) => (text?.length ?? 0) > MAX_LOCATION_TEXT_LENGTH) ||
    (city?.length ?? 0) > MAX_LOCATION_CITY_LENGTH;
  if (tooLong) return skip('too_long');
  if (places.parsed.length >= MAX_SUPPLIER_LOCATIONS) return skip('full');
  const location: SupplierLocation = { kind: TRANSFER_KIND };
  if (city !== undefined) location.city = city;
  if (address !== undefined) location.address = address;
  for (const key of CARRIER_KEYS) {
    const value = parts[key];
    if (value !== undefined) location[key] = value;
  }
  return { kind: 'add', id: row.id, location, next: [...places.raw, location] };
}

/** Чтение и запись карточек для переноса. */
export interface AddressTransferStore {
  /** Карточки, у которых заполнено хоть одно прежнее поле. */
  readCandidates(): Promise<AddressRow[]>;
  /**
   * Записать места, если они не менялись после чтения (`expected` - прежний текст jsonb).
   * false - карточку изменили во время прохода, запись не сделана.
   */
  writeLocations(id: string, expected: string | null, next: readonly unknown[]): Promise<boolean>;
}

/** Что нужно команде. */
export interface AddressTransferDeps {
  store: AddressTransferStore;
  now: () => Date;
  /** Запись файла бэкапа; по умолчанию - на диск с правами 600. */
  writeFile?: ((path: string, text: string) => void) | undefined;
}

function writeBackupFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE });
  // Сначала во временный файл, затем переименование: недописанный бэкап не выглядит готовым.
  const temporary = `${path}.part`;
  writeFileSync(temporary, text, { mode: FILE_MODE });
  chmodSync(temporary, FILE_MODE);
  renameSync(temporary, path);
}

/** Длина текста для вывода: значений в выводе нет, только длины. */
const lengthOf = (text: string | undefined): number => text?.length ?? 0;

/**
 * Выполнить перенос. Сухой прогон только читает. С `apply` - бэкап затрагиваемых строк целиком
 * (прежние поля и места), затем запись по одной карточке с проверкой, что места не менялись.
 * @returns код выхода; вывод - построчно в `print`, без значений полей
 */
export async function runAddressTransfer(
  args: AddressTransferArgs,
  deps: AddressTransferDeps,
  print: (line: string) => void,
): Promise<number> {
  const rows = await deps.store.readCandidates();
  const plans = rows.flatMap((row) => {
    const plan = planAddressTransfer(row);
    return plan === null ? [] : [{ row, plan }];
  });
  const adds = plans.flatMap(({ row, plan }) => (plan.kind === 'add' ? [{ row, plan }] : []));
  const skips = new Map<AddressSkipReason, string[]>();
  for (const { plan } of plans) {
    if (plan.kind === 'skip') skips.set(plan.reason, [...(skips.get(plan.reason) ?? []), plan.id]);
  }
  const mode = args.apply ? 'запись' : 'сухой прогон, ничего не пишется';
  const skipped = plans.length - adds.length;
  print(
    `${mode}: карточек с прежними полями ${plans.length}, добавить место ${adds.length}, ` +
      `пропустить ${skipped}`,
  );
  for (const { plan } of adds) {
    const { location } = plan;
    print(
      `+ ${plan.id}: адрес ${lengthOf(location.address)} зн., город ${lengthOf(location.city)} ` +
        `зн., для перевозчика ${lengthOf(joinCarrier(location))} зн.`,
    );
  }
  for (const [reason, ids] of skips) {
    print(`пропуск (${SKIP_TEXTS[reason]}): ${ids.length} - ${ids.join(', ')}`);
  }
  if (!args.apply || adds.length === 0) {
    if (!args.apply) print('запись: повторите с --apply');
    return ADDRESS_TRANSFER_EXIT_OK;
  }
  const stamp = deps.now().toISOString().slice(0, STAMP_LENGTH).replaceAll(':', '-');
  const path = join(args.outDir, `backup-${stamp}.json`);
  const backup = adds.map(({ row }) => ({
    id: row.id,
    address: row.address,
    transport_info: row.transportInfo,
    production_city: row.productionCity,
    locations: row.locations,
  }));
  (deps.writeFile ?? writeBackupFile)(path, `${JSON.stringify(backup, null, 2)}\n`);
  print(`бэкап ${adds.length} строк: ${path}`);
  print(`забрать с сервера: (umask 077 && docker exec ${APP_CONTAINER} cat ${path} > ~/` +
    `${path.split('/').pop() ?? 'backup.json'})`);
  let written = 0;
  const lost: string[] = [];
  for (const { row, plan } of adds) {
    if (await deps.store.writeLocations(plan.id, row.locations, plan.next)) written += 1;
    else lost.push(plan.id);
  }
  print(`записано мест: ${written}`);
  if (lost.length > 0) {
    print(`не записано (карточку изменили во время прохода, запустите повторно): ` +
      `${lost.length} - ${lost.join(', ')}`);
    return ADDRESS_TRANSFER_EXIT_INCOMPLETE;
  }
  return ADDRESS_TRANSFER_EXIT_OK;
}

const candidateRow = z.object({
  id: z.string(),
  address: z.string().nullable(),
  transport_info: z.string().nullable(),
  production_city: z.string().nullable(),
  locations: z.string().nullable(),
});

/** Карточки в PostgreSQL. */
export class PostgresAddressTransferStore implements AddressTransferStore {
  constructor(private readonly db: Pick<PgClient, 'query'>) {}

  async readCandidates(): Promise<AddressRow[]> {
    const rows = await this.db.query(
      `SELECT id, address, transport_info, production_city, locations::text AS locations
       FROM suppliers
       WHERE NULLIF(btrim(address), '') IS NOT NULL
          OR NULLIF(btrim(transport_info), '') IS NOT NULL
       ORDER BY id`,
    );
    return z
      .array(candidateRow)
      .parse(rows)
      .map((row) => ({
        id: row.id,
        address: row.address,
        transportInfo: row.transport_info,
        productionCity: row.production_city,
        locations: row.locations,
      }));
  }

  async writeLocations(
    id: string,
    expected: string | null,
    next: readonly unknown[],
  ): Promise<boolean> {
    // Сравнение jsonb, а не текста: порядок ключей в тексте база не хранит.
    const rows = await this.db.query(
      `UPDATE suppliers SET locations = $2::text::jsonb, updated_at = now()
       WHERE id = $1 AND locations IS NOT DISTINCT FROM $3::text::jsonb
       RETURNING id`,
      [id, JSON.stringify(next), expected],
    );
    return rows.length === 1;
  }
}
