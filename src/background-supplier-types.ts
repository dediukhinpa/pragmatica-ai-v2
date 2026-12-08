import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Clock } from '@business-ai/core';
import { buildDocxReport } from './adapters/docx-report';
import type { CrmSuppliers } from './kit/ports/crm-suppliers';
import type { SupplierRepository } from './kit/ports/repositories.owned';
import {
  applySupplierTypes,
  buildTypesReport,
  countPlan,
  inspectFieldValues,
  parseValueMapping,
  planSupplierTypes,
  readAllCards,
  readAllCrmCompanies,
  shownValueCounts,
  statusesOfValues,
  unreadValueIds,
  type BitrixCompany,
  type CompanyTypeReader,
  type TypesRunCounts,
  type ValueMapping,
} from './supplier-types-bitrix';

/**
 * Разовая команда `supplier-types-bitrix`: типы поставщиков из Bitrix24 в карточки, остальные -
 * «прочий», список «прочих» - файлом Word. Логика и правила записи - `supplier-types-bitrix.ts`,
 * запуск - `background-cli.ts`.
 *
 * Шаги владельца: `--inspect` (какие поля компаний похожи на разбивку и сколько компаний на
 * каждое значение) -> пробный прогон с `--field` и `--map` -> тот же прогон с `--apply`.
 * Без `--apply` ничего не пишется. В вывод - только числа, коды и подписи полей портала;
 * названия и ИНН - только в файл Word с правами 600.
 */

/** Коды выхода: как у прохода по CRM. */
export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_INCOMPLETE = 2;
/** Папка файла Word по умолчанию (внутри контейнера приложения). */
export const DEFAULT_OUT_DIR = '/tmp/supplier-types-bitrix';
/** Имя контейнера приложения на сервере (как в RUNBOOK). */
const APP_CONTAINER = 'pragmatika-app-1';
/** Подстановка хоста в подсказке scp. */
const HOST_PLACEHOLDER = '<хост>';
/** Права: файл и папку читает только тот, кто запустил команду. */
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
/** Дата в имени файла: `YYYY-MM-DD`. */
const DATE_LENGTH = 10;

/** Разобранная командная строка. */
export type SupplierTypesArgs =
  | { mode: 'inspect' }
  | {
      mode: 'run';
      apply: boolean;
      field: string;
      mapping: ValueMapping;
      outDir: string;
      host: string;
    };

const USAGE =
  'использование: supplier-types-bitrix --inspect | --field <код поля> ' +
  '--map <значение>=<тип> [--map ...] [--out <папка>] [--host <хост>] [--apply]; ' +
  'без --apply ничего не пишется';

const FLAGS_WITH_VALUE = ['--field', '--map', '--out', '--host'];

/** Разбор аргументов. Ошибка - текст без данных компаний. */
export function parseSupplierTypesArgs(
  argv: readonly string[],
): SupplierTypesArgs | { error: string } {
  let inspect = false;
  let apply = false;
  let field: string | undefined;
  let outDir = DEFAULT_OUT_DIR;
  let host = HOST_PLACEHOLDER;
  const pairs: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--inspect' || arg === '--apply') {
      if (arg === '--inspect') inspect = true;
      else apply = true;
      continue;
    }
    if (!FLAGS_WITH_VALUE.includes(arg)) return { error: `неизвестный аргумент: ${arg}. ${USAGE}` };
    const value = argv[index + 1];
    if (value === undefined || value.trim() === '' || value.startsWith('--')) {
      return { error: `${arg} требует значение. ${USAGE}` };
    }
    index += 1;
    if (arg === '--field') field = value.trim();
    else if (arg === '--map') pairs.push(value);
    else if (arg === '--out') outDir = value;
    else host = value.trim();
  }
  if (inspect) {
    // Осмотр только читает: запись или сопоставление рядом с ним - скорее опечатка.
    if (apply || field !== undefined || pairs.length > 0) {
      return { error: `--inspect не сочетается с --apply, --field и --map. ${USAGE}` };
    }
    return { mode: 'inspect' };
  }
  if (field === undefined) return { error: `не указан --field (сначала --inspect). ${USAGE}` };
  const mapping = parseValueMapping(pairs);
  if ('error' in mapping) return { error: `${mapping.error}. ${USAGE}` };
  return { mode: 'run', apply, field, mapping, outDir, host };
}

/** Что нужно команде. */
export interface SupplierTypesDeps {
  crm: CrmSuppliers;
  types: CompanyTypeReader;
  suppliers: SupplierRepository;
  clock: Clock;
  /** Запись файла; по умолчанию - на диск с правами 600. */
  writeFile?: ((path: string, bytes: Uint8Array) => void) | undefined;
}

function writeReportFile(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE });
  // Сначала во временный файл, затем переименование: недописанный отчёт не выглядит готовым.
  const temporary = `${path}.part`;
  writeFileSync(temporary, bytes, { mode: FILE_MODE });
  chmodSync(temporary, FILE_MODE);
  renameSync(temporary, path);
}

/** Строки осмотра полей: код, подпись, тип и числа по значениям. */
async function runInspect(deps: SupplierTypesDeps, print: (line: string) => void): Promise<number> {
  const { companies, incomplete } = await readAllCrmCompanies(deps.crm);
  const fields = await deps.types.listTypeFields();
  const ids = companies.map((company) => company.id);
  const values = await deps.types.readFieldValues(
    ids,
    fields.map((field) => field.code),
  );
  const unread = new Set(unreadValueIds(ids, values));
  print(`Компаний-поставщиков в CRM: ${companies.length}`);
  if (incomplete || unread.size > 0) {
    print('ВНИМАНИЕ: список компаний прочитан не целиком, числа неточны');
  }
  if (unread.size > 0) print(unreadWarning(unread.size));
  print(`Полей-кандидатов: ${fields.length}`);
  // Непрочитанные не считаются «(пусто)»: их значение неизвестно.
  const read = ids.filter((id) => !unread.has(id));
  for (const { field, counts } of inspectFieldValues(fields, values, read)) {
    print('');
    print(`${field.code} «${field.label}» (${field.type})`);
    for (const [value, count] of counts) print(`  ${value}: ${count}`);
  }
  return incomplete || unread.size > 0 ? EXIT_INCOMPLETE : EXIT_OK;
}

/** Предупреждение о компаниях без значений полей: только число. */
function unreadWarning(count: number): string {
  return (
    `ВНИМАНИЕ: Bitrix24 не вернул значения поля у ${count} компаний ` +
    '(удалены или скрыты во время прогона), их карточки - в разделе «Спорные»'
  );
}

/** Числа итога для вывода: без названий и ИНН. */
export function formatTypesCounts(counts: TypesRunCounts, apply: boolean): string[] {
  const { setFromBitrix, ...rest } = counts;
  return [
    apply ? 'Запись: типы проставлены' : 'Пробный прогон: ничего не записано («было бы»)',
    ...Object.entries(rest).map(([name, value]) => `  ${name}: ${String(value)}`),
    ...Object.entries(setFromBitrix).map(
      ([status, value]) => `  setFromBitrix.${status}: ${String(value)}`,
    ),
  ];
}

/**
 * Выполнить команду.
 * @returns код выхода; вывод - построчно в `print`
 */
export async function runSupplierTypesCommand(
  args: SupplierTypesArgs,
  deps: SupplierTypesDeps,
  print: (line: string) => void,
): Promise<number> {
  if (args.mode === 'inspect') return runInspect(deps, print);
  const fields = await deps.types.listTypeFields();
  const field = fields.find((item) => item.code === args.field);
  if (field === undefined) {
    print(`поле ${args.field} не найдено среди кандидатов: посмотри --inspect`);
    return EXIT_ERROR;
  }
  const crm = await readAllCrmCompanies(deps.crm);
  const values = await deps.types.readFieldValues(
    crm.companies.map((company) => company.id),
    [field.code],
  );
  // Компания пропала из ответа по id - список неполный, как при непрочитанной порции CRM.
  const unread = new Set(
    unreadValueIds(
      crm.companies.map((company) => company.id),
      values,
      field.code,
    ),
  );
  const incomplete = crm.incomplete || unread.size > 0;
  const unmapped = new Map<string, number>();
  const companies: BitrixCompany[] = crm.companies.map((company) => {
    if (unread.has(company.id)) return { ...company, statuses: [], unmapped: false, unread: true };
    const raw = values.get(company.id)?.[field.code] ?? [];
    const mapped = statusesOfValues(raw, field, args.mapping);
    for (const value of raw) {
      if (statusesOfValues([value], field, args.mapping).unmapped) {
        unmapped.set(value, (unmapped.get(value) ?? 0) + 1);
      }
    }
    return { ...company, statuses: mapped.statuses, unmapped: mapped.unmapped };
  });
  if (incomplete) print('ВНИМАНИЕ: список компаний CRM прочитан не целиком');
  if (unread.size > 0) print(unreadWarning(unread.size));
  if (unmapped.size > 0) {
    // Значение поля без сопоставления: молча считать его «нет типа» - значит пометить «прочий»
    // тех, кому владелец, возможно, просто забыл указать тип.
    print('Значения поля без --map (компаний):');
    for (const [label, count] of shownValueCounts(field, unmapped)) print(`  ${label}: ${count}`);
  }
  if (args.apply && (incomplete || unmapped.size > 0)) {
    print('Запись отменена: список CRM неполный или есть значения без --map. Ничего не записано.');
    return incomplete ? EXIT_INCOMPLETE : EXIT_ERROR;
  }
  const before = await readAllCards(deps.suppliers);
  const plan = planSupplierTypes(before, companies);
  const counts = countPlan(plan);
  let after = before;
  if (args.apply) {
    const outcome = await applySupplierTypes(plan, {
      suppliers: deps.suppliers,
      clock: deps.clock,
    });
    counts.written = outcome.written;
    counts.failed = outcome.failed;
    after = await readAllCards(deps.suppliers);
  }
  const dateText = deps.clock.now().toISOString().slice(0, DATE_LENGTH);
  const report = buildTypesReport(plan, { cards: after, applied: args.apply, dateText });
  const name = `supplier-types-${dateText}-${args.apply ? 'apply' : 'dry-run'}.docx`;
  const path = join(args.outDir, name);
  (deps.writeFile ?? writeReportFile)(path, buildDocxReport(report));
  for (const line of formatTypesCounts(counts, args.apply)) print(line);
  print('');
  print(`Файл Word: ${path}`);
  // /tmp контейнера app - tmpfs (compose.project.yml): `docker cp` его не видит, файл читается
  // через `cat`. umask 077 - чтобы и на хосте у файла с названиями и ИНН были права 600.
  print(`Забрать с сервера: (umask 077 && docker exec ${APP_CONTAINER} cat ${path} > ~/${name})`);
  print(`Забрать к себе: scp ${args.host}:${name} .`);
  if (incomplete || counts.failed > 0) return EXIT_INCOMPLETE;
  return EXIT_OK;
}
