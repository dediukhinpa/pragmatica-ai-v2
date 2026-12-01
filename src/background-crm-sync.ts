import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  SupplierCrmItem,
  SupplierCrmMissingCheck,
  SupplierCrmStop,
  SupplierCrmSyncResult,
} from './agents/suppliers/crm-sync';
import {
  CRM_FINDING_SECTIONS,
  CRM_FINDING_TITLES,
  crmCompanyLabel,
  crmFieldLabel,
  crmFindingsOf,
} from './crm-suppliers-findings';
import type { CrmSuppliersRunner } from './crm-suppliers-run';

/**
 * Ручная команда прохода по компаниям CRM: разбор аргументов, файл отчёта и вывод; сборка
 * зависимостей - в `src/background-wiring.ts`, запуск - `src/background-cli.ts`.
 *
 * По умолчанию проход ПРОБНЫЙ: ничего не пишет ни в карточки, ни в служебные таблицы. Запись
 * включает только явный `--apply`, поэтому забытый ключ безопасен.
 *
 * Названия компаний и значения полей идут только в файл отчёта с правами 600: вывод команды
 * оседает в истории терминала, в журнале сессии и у сборщика логов, а название ИП - это ФИО. В
 * stdout и журнал идут счётчики и имена полей. В чат команда не пишет никогда: приложение
 * собрано на заглушке чата.
 */

/** Права файла отчёта: читает только тот, кто запустил команду. */
const REPORT_FILE_MODE = 0o600;
/** Коды выхода: 0 - всё сделано, 1 - ошибка, 2 - остановка до конца списка, повторить запуск. */
export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_INCOMPLETE = 2;
const JSON_EXTENSION = '.json';
const TEXT_EXTENSION = '.txt';
const INDENT = 2;
/** Примеров в каждом разделе читаемого отчёта; полный список лежит рядом, в JSON. */
export const CRM_REPORT_EXAMPLES = 20;
const FLAGS_WITH_VALUE = ['--report', '--max-companies', '--page-size', '--pause-ms'];

/** Разобранная командная строка. */
export interface CrmSyncArgs {
  /** Пробный проход; `false` только при явном `--apply`. */
  dryRun: boolean;
  reportPath: string;
  /** Не задан - до конца списка. */
  maxCompanies: number | undefined;
  pageSize: number | undefined;
  pauseMs: number | undefined;
}

const USAGE =
  'использование: crm-suppliers-sync --report <файл.json> [--dry-run | --apply] ' +
  '[--max-companies N] [--page-size N] [--pause-ms N]; без --apply ничего не пишется';

function numberFlag(value: string, name: string, min: number): number | { error: string } {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min) {
    return { error: `${name} требует целое число не меньше ${String(min)}` };
  }
  return number;
}

/** Разбор аргументов. Ошибка - текст для пользователя (без данных). */
export function parseCrmSyncArgs(argv: readonly string[]): CrmSyncArgs | { error: string } {
  let dryRunAsked = false;
  let apply = false;
  let report: string | undefined;
  let maxCompanies: number | undefined;
  let pageSize: number | undefined;
  let pauseMs: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--dry-run' || arg === '--apply') {
      if (arg === '--apply') apply = true;
      else dryRunAsked = true;
      continue;
    }
    if (!FLAGS_WITH_VALUE.includes(arg)) {
      return { error: `неизвестный аргумент: ${arg}. ${USAGE}` };
    }
    const value = argv[index + 1];
    if (value === undefined || value === '' || value.startsWith('--')) {
      return { error: `${arg} требует значение. ${USAGE}` };
    }
    index += 1;
    if (arg === '--report') {
      report = value;
      continue;
    }
    const parsed = numberFlag(value, arg, arg === '--pause-ms' ? 0 : 1);
    if (typeof parsed !== 'number') return parsed;
    if (arg === '--max-companies') maxCompanies = parsed;
    else if (arg === '--page-size') pageSize = parsed;
    else pauseMs = parsed;
  }
  // Противоречие не угадываем: вдруг имелся в виду именно пробный проход.
  if (apply && dryRunAsked) return { error: `--dry-run и --apply несовместимы. ${USAGE}` };
  if (report === undefined) return { error: `не указан --report. ${USAGE}` };
  return { dryRun: !apply, reportPath: report, maxCompanies, pageSize, pauseMs };
}

/** Путь читаемого вида рядом с JSON-файлом: `отчёт.json` -> `отчёт.txt`. */
export function crmSyncTextPath(reportPath: string): string {
  return reportPath.endsWith(JSON_EXTENSION)
    ? `${reportPath.slice(0, -JSON_EXTENSION.length)}${TEXT_EXTENSION}`
    : `${reportPath}${TEXT_EXTENSION}`;
}

/** Сколько раз встретилось каждое поле, по убыванию. */
function countFields(fields: readonly string[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const field of fields) counts.set(field, (counts.get(field) ?? 0) + 1);
  return [...counts].sort((left, right) => right[1] - left[1]);
}

function filledFields(result: SupplierCrmSyncResult): Array<[string, number]> {
  return countFields(
    result.items.filter((item) => item.action === 'enriched').flatMap((item) => item.fields),
  );
}

function differentFields(result: SupplierCrmSyncResult): Array<[string, number]> {
  return countFields(
    result.items.flatMap((item) => item.differences.map((difference) => difference.field)),
  );
}

/** Строки итога для stdout: только счётчики, коды и имена полей. */
export function formatCrmSyncResult(result: SupplierCrmSyncResult): string[] {
  const { dryRun, stoppedBy, needsReview, items, missing, filterSuspects, ...counters } = result;
  return [
    dryRun
      ? 'Пробный проход: ничего не записано (created/enriched - «было бы»)'
      : 'Проход с записью: новые карточки заведены, пустые поля дополнены',
    `Остановка: ${stoppedBy}`,
    ...Object.entries(counters).map(([name, value]) => `  ${name}: ${String(value)}`),
    `  missing: ${String(missing.length)}`,
    `  needsReview: ${String(needsReview.length)}`,
    `  filterSuspects: ${String(filterSuspects.length)}`,
    ...filledFields(result).map(([field, count]) => `  enriched.${field}: ${String(count)}`),
    ...differentFields(result).map(([field, count]) => `  differences.${field}: ${String(count)}`),
  ];
}

const STOP_TEXTS: Readonly<Record<SupplierCrmStop, string>> = {
  none: 'список прочитан целиком',
  limit: 'остановка по --max-companies, список прочитан не целиком',
  budget: 'вышло время прохода или чтение не двигалось, список прочитан не целиком',
  timeout: 'Битрикс24 не ответил вовремя, список прочитан не целиком',
  cancelled: 'проход остановлен (потеряна блокировка или отмена), список прочитан не целиком',
  access_denied: 'у вебхука нет прав на CRM, список прочитан не целиком',
  portal_failure: 'Битрикс24 недоступен или ответил ошибкой, список прочитан не целиком',
};

const MISSING_TEXTS: Readonly<Record<SupplierCrmMissingCheck, string>> = {
  done: 'проверка проведена',
  incomplete: 'проверка не проводилась: список неполный или под сомнением фильтр',
  suspicious: 'пропало подозрительно много, вывод о пропаже не сделан',
};

/** «сайт - 3, КПП - 2»; пусто - пустая строка. */
function fieldsText(counts: ReadonlyArray<readonly [string, number]>): string {
  const text = counts.map(([field, count]) => `${crmFieldLabel(field)} - ${count}`).join(', ');
  return text === '' ? '' : ` (${text})`;
}

/** Раздел с примерами: первые строки, остальные - числом. */
function exampleLines(title: string, lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  const rest = lines.length - CRM_REPORT_EXAMPLES;
  return [
    '',
    `${title} (всего ${lines.length})`,
    ...lines.slice(0, CRM_REPORT_EXAMPLES).map((line) => `- ${line}`),
    ...(rest > 0 ? [`- и ещё ${rest}: полный список в файле JSON`] : []),
  ];
}

/** Компания и поля, которые заполняет проход. */
function itemLine(item: SupplierCrmItem): string {
  const fields = item.fields.map(crmFieldLabel).join(', ');
  return `${crmCompanyLabel(item.companyId, item.title)}: ${fields}`;
}

/**
 * Читаемый отчёт для владельца: итоги по-русски, примеры и всё, что требует решения человека.
 * Контактов (ФИО, телефонов, почты) в нём нет: об этом заботятся подписи из
 * `crm-suppliers-findings.ts`.
 */
export function crmSyncReportText(result: SupplierCrmSyncResult): string {
  const { dryRun, items } = result;
  const created = items.filter((item) => item.action === 'created');
  const enriched = items.filter((item) => item.action === 'enriched');
  const findings = crmFindingsOf(result);
  return [
    dryRun
      ? 'ПРОБНЫЙ проход по поставщикам Битрикс24: ничего не записано.'
      : 'Проход по поставщикам Битрикс24 С ЗАПИСЬЮ в базу.',
    `Признаки «поставщик»: ${result.passes}. Чтение: ${STOP_TEXTS[result.stoppedBy]}.`,
    '',
    `Прочитано компаний: ${result.scanned}`,
    `${dryRun ? 'Было бы создано' : 'Создано'} карточек: ${result.created}`,
    `${dryRun ? 'Было бы дополнено' : 'Дополнено'} карточек: ${result.enriched}` +
      fieldsText(filledFields(result)),
    `Без изменений: ${result.unchanged}`,
    `Решает человек: ${result.needsReview.length}`,
    `Наша компания или без названия, пропущено: ${result.skippedOwn + result.noName}`,
    `Расхождений с карточками (не записаны): ${result.conflicts}` +
      fieldsText(differentFields(result)),
    `Нет в разделе поставщиков: ${result.missing.length}, из них новых ${result.newlyMissing} ` +
      `(${MISSING_TEXTS[result.missingCheck]}); карточки не меняются`,
    ...exampleLines(
      dryRun ? 'Были бы созданы карточки:' : 'Созданы карточки:',
      created.map(itemLine),
    ),
    ...exampleLines(
      dryRun ? 'Были бы дополнены пустые поля:' : 'Дополнены пустые поля:',
      enriched.map(itemLine),
    ),
    ...CRM_FINDING_SECTIONS.flatMap((section) =>
      exampleLines(
        CRM_FINDING_TITLES[section],
        findings.filter((finding) => finding.section === section).map(({ text }) => text),
      ),
    ),
    '',
  ].join('\n');
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, text, { mode: REPORT_FILE_MODE });
  renameSync(temp, path);
}

/** Записать отчёт (JSON и читаемый вид) атомарно, с правами 600. */
export function writeCrmSyncReport(path: string, result: SupplierCrmSyncResult): void {
  writeAtomic(path, `${JSON.stringify(result, null, INDENT)}\n`);
  writeAtomic(crmSyncTextPath(path), crmSyncReportText(result));
}

/** Зависимости команды. */
export interface CrmSyncCommandDeps {
  runner: Pick<CrmSuppliersRunner, 'run'>;
  write?: (path: string, result: SupplierCrmSyncResult) => void;
}

/** Выполнить проход, вывести итог, сохранить отчёт. Возвращает код выхода. */
export async function runCrmSyncCommand(
  args: CrmSyncArgs,
  deps: CrmSyncCommandDeps,
  print: (line: string) => void,
): Promise<number> {
  const outcome = await deps.runner.run({
    dryRun: args.dryRun,
    ...(args.maxCompanies === undefined ? {} : { maxCompanies: args.maxCompanies }),
    ...(args.pageSize === undefined ? {} : { pageSize: args.pageSize }),
    ...(args.pauseMs === undefined ? {} : { pauseMs: args.pauseMs }),
  });
  if (outcome.status !== 'done') {
    print('Уже идёт другой проход (ночной или ручной): ничего не сделано, повторите позже.');
    return EXIT_INCOMPLETE;
  }
  const { result } = outcome;
  // Сначала счётчики: если файл записать не получится, итог прохода всё равно виден.
  for (const line of formatCrmSyncResult(result)) print(line);
  (deps.write ?? writeCrmSyncReport)(args.reportPath, result);
  if (result.stoppedBy === 'none') return EXIT_OK;
  if (result.stoppedBy === 'access_denied') {
    print('Нет прав вебхука на CRM (нужно право crm): проход не закончен');
    return EXIT_ERROR;
  }
  print(
    'Остановка раньше конца списка: повторный запуск безопасен (дублей не будет), ' +
      'он читает список с начала.',
  );
  return EXIT_INCOMPLETE;
}
