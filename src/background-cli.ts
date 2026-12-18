import { runCrmLinkCommand } from './crm-suppliers-link-command';
import {
  MemoryChatChannel,
  MemoryCrm,
  applyIdentifierSettings,
  createPgClient,
  registerEventSeverity,
} from '@business-ai/adapters';
import { setPiiAllowedWords } from '@business-ai/core';
import {
  composeProduction,
  createBitrix24Integrations,
  loadProductionConfig,
} from '@business-ai/core/compose';
import {
  EXIT_ERROR as BACKFILL_EXIT_ERROR,
  parseBackfillArgs,
  runBackfillCommand,
} from './background-mail-backfill';
import {
  EXIT_ERROR as CRM_EXIT_ERROR,
  parseCrmMarkArgs,
  parseCrmSyncArgs,
  runCrmMarkCommand,
  runCrmSyncCommand,
} from './background-crm-sync';
import {
  EXIT_ERROR as SURVEY_EXIT_ERROR,
  parseSurveyArgs,
  runSurveyCommand,
} from './background-mail-survey';
import {
  EXIT_ERROR as TYPES_EXIT_ERROR,
  parseSupplierTypesArgs,
  runSupplierTypesCommand,
  type SupplierTypesDeps,
} from './background-supplier-types';
import type { BackgroundCommands } from './background-wiring';
import { crmSupplierPortsOf } from './adapters/crm-supplier-ports';
import {
  MERGED_MAP_EXIT_ERROR,
  PostgresMergedMapStore,
  linesOf,
  runMergedMapCommand,
  type MergedMapDeps,
} from './crm-merged-map';
import { pragmatikaPortsOf } from './ports';
import {
  ADDRESS_TRANSFER_COMMAND,
  ADDRESS_TRANSFER_EXIT_ERROR,
  PostgresAddressTransferStore,
  parseAddressTransferArgs,
  runAddressTransfer,
  type AddressTransferDeps,
} from './supplier-address-transfer';
import {
  DIGEST_SWITCH_COMMAND,
  DIGEST_SWITCH_EXIT_ERROR,
  parseDigestSwitchArgs,
  runDigestSwitch,
} from './background-digest-switch';
import { DIGEST_RECIPIENTS_COMMAND, runDigestRecipients } from './background-digest-recipients';
import { pragmatikaRuntime } from './runtime';
import { PORTFOLIO_COMMAND, runPortfolioCommand } from './background-portfolio';
import {
  CATALOG_PROBE_COMMAND,
  CATALOG_PROBE_EXIT_ERROR,
  parseCatalogProbeArgs,
  runCatalogProbe,
} from './catalog-photos-probe';

/**
 * Разовые команды владельца: `bun run src/background-cli.ts <команда> [аргументы]`.
 *
 * - `mail-info-backfill` - проход по общему ящику (`--report`, `--apply`, `--recheck`);
 * - `mail-trust-survey` - обследование доверия к отправителям почты (только чтение);
 * - `crm-suppliers-sync` - проход по компаниям CRM: без `--apply` пробный, без единой записи;
 * - `supplier-types-bitrix` - разовая разметка типов поставщиков по Bitrix24 и список «прочих»
 *   в Word (`--inspect`, затем `--field`/`--map`, запись - только `--apply`);
 * - `crm-merged-map` - файл соответствия карточек, слитых при чистке 26.11: вывод `pg_restore`
 *   дампа до чистки на stdin, текущая база только читается (patch-137);
 * - `crm-suppliers-mark-reported` - отметить текущие расхождения с CRM показанными перед
 *   включением ночного прохода: пробный проход, без `--apply` только числа (patch-139);
 * - `crm-suppliers-link` - только привязка поставщиков к компаниям Битрикс24 по ИНН (задача 201):
 *   портал читается, пишется один столбец `bitrix_company_id`, только с `--apply`;
 * - `catalog-photos-probe` - только чтение: сколько позиций прайса получат фото из PDF-каталога
 *   (найдено/нет, по артикулу и по названию); ничего не пишет и не отправляет, моделей не зовёт
 *   (задача 214);
 * - `orders-digest-switch` - выставить или снять признак «сводка выключена» для треда
 *   (одна запись workflow_state; без `--apply` пробный, с `--apply` копия, запись, проверка и
 *   откат `--rollback=`);
 * - `orders-digest-recipients` - только чтение: кому уйдёт утренняя сводка (тред, число заявок,
 *   выключена ли); ничего не отправляет и не пишет (проверка до утра);
 * - `portfolio-disk-fill` - презентации и каталоги диска К в портфолио карточек (Диск Битрикс24):
 *   без `--apply` сухой прогон со списком, запись - с `--apply`;
 * - `supplier-addresses-to-locations` - перенос прежних адреса и сведений для транспортных
 *   компаний в «Адреса»: без `--apply` сухой прогон, запись - после бэкапа (patch-148).
 *
 * В прежней сборке это три отдельные точки входа без расписания и флага включения. Проход по CRM
 * теперь умеет запускать и служба (ночью, по флагу): одновременные запуски с записью разводит
 * блокировка. Платформенная точка запуска такие команды не знает, поэтому они живут в проекте
 * и собирают приложение на заглушках чата и CRM (письмо сотруднику написать нечем, фоновые
 * задачи службы не стартуют). Коды выхода: 0 - сделано, 1 - ошибка, 2 - остановка до конца
 * (повторить запуск).
 */

/** Команда прохода по CRM: ей нужен портал. */
const CRM_COMMAND = 'crm-suppliers-sync';
/** Разметка типов поставщиков по Bitrix24 (08.12.2026): ей тоже нужен портал. */
const TYPES_COMMAND = 'supplier-types-bitrix';
/** Команды, для которых собирается портал Bitrix24. */
/** Отметка текущих расхождений показанными (patch-139): тот же проход, что у `CRM_COMMAND`. */
const MARK_COMMAND = 'crm-suppliers-mark-reported';
/** Только привязка поставщиков к Битриксу по ИНН (задача 201); без `--apply` пробная. */
const LINK_COMMAND = 'crm-suppliers-link';
const PORTAL_COMMANDS: readonly string[] = [CRM_COMMAND, TYPES_COMMAND, MARK_COMMAND, LINK_COMMAND];
/**
 * Файл соответствия слитых карточек (patch-137): нужна только база, приложение не собирается
 * (команда не пишет ни в базу, ни в чат и не трогает почту).
 */
const MERGED_MAP_COMMAND = 'crm-merged-map';

/** Имена команд. */
export const BACKGROUND_COMMAND_NAMES = [
  'mail-info-backfill',
  'mail-trust-survey',
  CRM_COMMAND,
  TYPES_COMMAND,
  MERGED_MAP_COMMAND,
  MARK_COMMAND,
  LINK_COMMAND,
  ADDRESS_TRANSFER_COMMAND,
  CATALOG_PROBE_COMMAND,
  DIGEST_SWITCH_COMMAND,
  DIGEST_RECIPIENTS_COMMAND,
  PORTFOLIO_COMMAND,
] as const;

/** Имя одной из команд. */
export type BackgroundCommandName = (typeof BACKGROUND_COMMAND_NAMES)[number];

/** Сколько записей исходящего хранит заглушка чата (команда никому не пишет). */
const STUB_CHAT_RECORDS = 10;
/** Код выхода «ошибка»: одинаков у всех команд. */
const EXIT_ERROR = BACKFILL_EXIT_ERROR;

/** Что командам нужно знать о конфигурации помимо зависимостей приложения. */
export interface BackgroundCommandEnv {
  /** Портал Bitrix24 настроен (`BITRIX24_WEBHOOK_URL`). */
  bitrix24Configured: boolean;
  /** Реквизиты наших юрлиц заданы (`OWN_COMPANY_REQUISITES`). */
  ownCompanyRequisitesConfigured: boolean;
}

const USAGE = `использование: background-cli <${BACKGROUND_COMMAND_NAMES.join('|')}> [аргументы]`;

function isCommandName(name: string): name is BackgroundCommandName {
  return (BACKGROUND_COMMAND_NAMES as readonly string[]).includes(name);
}

/** Чего не хватает проходу по CRM; пусто - можно запускать. */
function crmPassMissing(env: BackgroundCommandEnv): string[] {
  const missing: string[] = [];
  if (!env.bitrix24Configured) missing.push('BITRIX24_WEBHOOK_URL');
  if (!env.ownCompanyRequisitesConfigured) missing.push('OWN_COMPANY_REQUISITES');
  return missing;
}

/** Отметка расхождений показанными: проход пробный, пишется только память ночного отчёта. */
async function runCrmMark(
  argv: readonly string[],
  commands: BackgroundCommands,
  env: BackgroundCommandEnv,
  print: (line: string) => void,
): Promise<number> {
  const args = parseCrmMarkArgs(argv);
  if ('error' in args) {
    print(args.error);
    return CRM_EXIT_ERROR;
  }
  const missing = crmPassMissing(env);
  if (missing.length > 0) {
    print(`не заданы переменные: ${missing.join(', ')}`);
    return CRM_EXIT_ERROR;
  }
  const { crmPass: runner, crmState: state } = commands;
  if (runner === undefined || state === undefined) {
    print('портал CRM-поставщиков не собран');
    return CRM_EXIT_ERROR;
  }
  return runCrmMarkCommand(args, { runner, state, clock: { now: () => new Date() } }, print);
}

async function runCrmLink(
  argv: readonly string[],
  commands: BackgroundCommands,
  env: BackgroundCommandEnv,
  print: (line: string) => void,
): Promise<number> {
  if (!env.bitrix24Configured) {
    print('не заданы переменные: BITRIX24_WEBHOOK_URL');
    return CRM_EXIT_ERROR;
  }
  if (commands.crmPass === undefined) {
    print('портал CRM-поставщиков не собран');
    return CRM_EXIT_ERROR;
  }
  return runCrmLinkCommand(argv, commands.crmPass, print);
}

async function runCrmSync(
  argv: readonly string[],
  commands: BackgroundCommands,
  env: BackgroundCommandEnv,
  print: (line: string) => void,
): Promise<number> {
  const args = parseCrmSyncArgs(argv);
  if ('error' in args) {
    print(args.error);
    return CRM_EXIT_ERROR;
  }
  const missing = crmPassMissing(env);
  if (missing.length > 0) {
    // Без портала читать нечего, без реквизитов нашу фирму из CRM нечем отсеять.
    print(`не заданы переменные: ${missing.join(', ')}`);
    return CRM_EXIT_ERROR;
  }
  const pass = commands.crmPass;
  if (pass === undefined) {
    print('портал CRM-поставщиков не собран');
    return CRM_EXIT_ERROR;
  }
  return runCrmSyncCommand(args, { runner: pass }, print);
}

async function runSupplierTypes(
  argv: readonly string[],
  env: BackgroundCommandEnv,
  deps: SupplierTypesDeps | undefined,
  print: (line: string) => void,
): Promise<number> {
  const args = parseSupplierTypesArgs(argv);
  if ('error' in args) {
    print(args.error);
    return TYPES_EXIT_ERROR;
  }
  if (!env.bitrix24Configured) {
    print('не заданы переменные: BITRIX24_WEBHOOK_URL');
    return TYPES_EXIT_ERROR;
  }
  if (deps === undefined) {
    print('портал CRM-поставщиков или база карточек не собраны');
    return TYPES_EXIT_ERROR;
  }
  return runSupplierTypesCommand(args, deps, print);
}

/** Зависимости команд, которые собираются не в `BackgroundCommands`. */
export interface ExtraCommandDeps {
  supplierTypes?: SupplierTypesDeps | undefined;
  mergedMap?: MergedMapDeps | undefined;
  addressTransfer?: AddressTransferDeps | undefined;
  /** Чтение файла с диска для пробы фото каталога; по умолчанию файловая система. */
  readFile?: ((path: string) => Promise<Uint8Array>) | undefined;
  /** Запись образцов пробы (`--samples=`); по умолчанию файловая система. */
  writeFile?: ((path: string, bytes: Uint8Array) => Promise<void>) | undefined;
}

/**
 * Выполнить команду по имени. Зависимости команды берутся из `commands` только когда она
 * выбрана (обследование не открывает каталог ящиков, пока его не просили).
 * @returns код выхода; вывод - построчно в `print`
 */
export async function runBackgroundCommand(
  name: string,
  argv: readonly string[],
  commands: BackgroundCommands,
  env: BackgroundCommandEnv,
  print: (line: string) => void,
  extraDeps: ExtraCommandDeps = {},
): Promise<number> {
  if (!isCommandName(name)) {
    print(USAGE);
    return EXIT_ERROR;
  }
  if (name === CRM_COMMAND) return runCrmSync(argv, commands, env, print);
  if (name === MARK_COMMAND) return runCrmMark(argv, commands, env, print);
  if (name === LINK_COMMAND) return runCrmLink(argv, commands, env, print);
  if (name === TYPES_COMMAND) return runSupplierTypes(argv, env, extraDeps.supplierTypes, print);
  if (name === MERGED_MAP_COMMAND) {
    if (extraDeps.mergedMap === undefined) {
      print('база карточек для файла соответствия не собрана');
      return MERGED_MAP_EXIT_ERROR;
    }
    return runMergedMapCommand(argv, extraDeps.mergedMap, print);
  }
  if (name === ADDRESS_TRANSFER_COMMAND) return runAddressCommand(argv, extraDeps, print);
  if (name === PORTFOLIO_COMMAND) {
    return runPortfolioCommand(argv, pragmatikaRuntime()?.portfolio?.build(), print);
  }
  if (name === DIGEST_SWITCH_COMMAND) {
    const args = parseDigestSwitchArgs(argv);
    if ('error' in args) {
      print(args.error);
      return DIGEST_SWITCH_EXIT_ERROR;
    }
    if (commands.crmState === undefined) {
      print('хранилище состояния не собрано');
      return DIGEST_SWITCH_EXIT_ERROR;
    }
    return runDigestSwitch(args, { state: commands.crmState, now: () => new Date() }, print);
  }
  if (name === DIGEST_RECIPIENTS_COMMAND) {
    if (commands.crmState === undefined) {
      print('хранилище состояния не собрано');
      return DIGEST_SWITCH_EXIT_ERROR;
    }
    return runDigestRecipients(commands.crmState, print);
  }
  if (name === CATALOG_PROBE_COMMAND) {
    return runCatalogProbeCommand(argv, commands, extraDeps, print);
  }
  if (name === 'mail-trust-survey') {
    const args = parseSurveyArgs(argv);
    if ('error' in args) {
      print(args.error);
      return SURVEY_EXIT_ERROR;
    }
    return runSurveyCommand(args, commands.mailSurvey(), print);
  }
  const { mailBackfill } = commands;
  const args = parseBackfillArgs(argv, mailBackfill.maxModelCalls, mailBackfill.windowDays);
  if ('error' in args) {
    print(args.error);
    return BACKFILL_EXIT_ERROR;
  }
  return runBackfillCommand(
    args,
    {
      scanDeps: mailBackfill.scanDeps,
      applyDeps: mailBackfill.applyDeps,
      defaultAddress: mailBackfill.defaultAddress,
      ownCompanyRequisites: mailBackfill.ownCompanyRequisites,
    },
    print,
  );
}

/** Проба фото каталога (задача 214): только чтение файлов и сервис документов. */
async function runCatalogProbeCommand(
  argv: readonly string[],
  commands: BackgroundCommands,
  extraDeps: ExtraCommandDeps,
  print: (line: string) => void,
): Promise<number> {
  const args = parseCatalogProbeArgs(argv);
  if ('error' in args) {
    print(args.error);
    return CATALOG_PROBE_EXIT_ERROR;
  }
  const probe = commands.catalogProbe;
  if (probe === undefined) {
    print('сервис документов не собран: картинки каталога прочитать нечем');
    return CATALOG_PROBE_EXIT_ERROR;
  }
  const readFile =
    extraDeps.readFile ??
    (async (path: string) => new Uint8Array(await Bun.file(path).arrayBuffer()));
  const writeFile =
    extraDeps.writeFile ??
    (async (path: string, bytes: Uint8Array) => {
      await Bun.write(path, bytes);
    });
  return runCatalogProbe(
    args,
    { reader: probe.reader, parser: probe.parser, readFile, writeFile },
    print,
  );
}

/** Перенос адресов в «Адреса» (patch-148): нужна только база. */
async function runAddressCommand(
  argv: readonly string[],
  extraDeps: ExtraCommandDeps,
  print: (line: string) => void,
): Promise<number> {
  const args = parseAddressTransferArgs(argv);
  if ('error' in args) {
    print(args.error);
    return ADDRESS_TRANSFER_EXIT_ERROR;
  }
  if (extraDeps.addressTransfer === undefined) {
    print('база карточек для переноса адресов не собрана');
    return ADDRESS_TRANSFER_EXIT_ERROR;
  }
  return runAddressTransfer(args, extraDeps.addressTransfer, print);
}

/**
 * Зависимости разметки типов: карточки и чтение CRM из портов проекта (сборка агентов в
 * `assembly` их не отдаёт); портала нет - `undefined`.
 */
function supplierTypesDepsOf(
  extra: Readonly<Record<string, unknown>> | undefined,
): SupplierTypesDeps | undefined {
  const crmPorts = crmSupplierPortsOf(extra);
  if (crmPorts?.types === undefined) return undefined;
  return {
    crm: crmPorts.crm,
    types: crmPorts.types,
    suppliers: pragmatikaPortsOf(extra).suppliers,
    clock: { now: () => new Date() },
  };
}

/** Собрать приложение на заглушках чата и CRM, выполнить команду, закрыть приложение. */
async function main(argv: readonly string[]): Promise<number> {
  const [name = '', ...rest] = argv;
  const print = (line: string): void => console.log(line);
  if (!isCommandName(name)) {
    print(USAGE);
    return EXIT_ERROR;
  }
  // Манифест подключается здесь, а не при загрузке модуля: тесты диспетчера его не тянут.
  const { pragmatikaProject: project } = await import('./project');
  const config = loadProductionConfig(process.env, project);
  // Постоянные идентификаторы и реестры - до сборки, как в основной точке запуска.
  applyIdentifierSettings(process.env);
  registerEventSeverity(project.eventSeverity, {
    allowOverride: project.eventSeverityOverrides,
  });
  setPiiAllowedWords([...project.piiAllowedWords, ...config.agents.piiAllowedWords]);
  const db = createPgClient({
    url: config.database.url,
    maxConnections: config.database.poolSize,
  });
  if (name === ADDRESS_TRANSFER_COMMAND) {
    // Как у файла соответствия: только база, приложение не собирается.
    try {
      const addressTransfer: AddressTransferDeps = {
        store: new PostgresAddressTransferStore(db),
        now: () => new Date(),
      };
      return await runAddressCommand(rest, { addressTransfer }, print);
    } finally {
      await db.close();
    }
  }
  if (name === MERGED_MAP_COMMAND) {
    try {
      if (process.stdin.isTTY) {
        print('crm-merged-map: на stdin нужен вывод pg_restore (см. RUNBOOK 5е)');
        return EXIT_ERROR;
      }
      const store = new PostgresMergedMapStore(db);
      return await runMergedMapCommand(rest, { lines: linesOf(Bun.stdin.stream()), store }, print);
    } finally {
      await db.close();
    }
  }
  // Портал нужен только командам по CRM, и только на чтение: в чат команды не пишут. Ограничитель
  // частоты здесь свой, не общий со службой, поэтому проход лучше запускать вне рабочих часов.
  const portal =
    PORTAL_COMMANDS.includes(name) && config.bitrix24 !== undefined
      ? createBitrix24Integrations(config.bitrix24)
      : undefined;
  const extra = project.ports?.({ config, portal, db });
  // Прогрева ящиков нет: второй процесс не заходит в IMAP под учётками работающей службы.
  const app = composeProduction(
    config,
    {
      chat: new MemoryChatChannel({ maxRecords: STUB_CHAT_RECORDS }),
      crm: new MemoryCrm(new Map()),
      ...(extra === undefined ? {} : { extra }),
    },
    project,
    { mailWarmUp: false, db },
  );
  try {
    const commands = pragmatikaRuntime()?.background;
    if (commands === undefined) {
      print('приложение не собрано: зависимости команд недоступны');
      return EXIT_ERROR;
    }
    const env: BackgroundCommandEnv = {
      bitrix24Configured: config.bitrix24 !== undefined,
      ownCompanyRequisitesConfigured: commands.mailBackfill.ownCompanyRequisites.length > 0,
    };
    const supplierTypes = name === TYPES_COMMAND ? supplierTypesDepsOf(extra) : undefined;
    return await runBackgroundCommand(name, rest, commands, env, print, { supplierTypes });
  } finally {
    await app.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      // Только имя ошибки: текст мог бы нести фрагмент письма, адрес ящика или запроса к базе.
      console.error(error instanceof Error ? error.name : 'сбой разовой команды');
      process.exit(EXIT_ERROR);
    });
}
