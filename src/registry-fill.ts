import { closeSync, existsSync, fchmodSync, openSync, readFileSync, writeSync } from 'node:fs';

import { z } from 'zod';

import { DomainError } from '@business-ai/core';

import { EGRUL_SOURCE_NAME, type EgrulLookup, type EgrulSource } from './egrul-client';
import {
  contactHasRole,
  validateSupplierCard,
  type SupplierCard,
} from './kit/domain/supplier-card';
import { withRegistryPeople } from './supplier-contact-autosave';

/*
 * Разовое заполнение директора по всей базе (patch-143, Z3): поставщики с ИНН юрлица и без
 * роли директора -> ЕГРЮЛ ФНС по ИНН -> те же правила, что у автосохранения (только пустая
 * роль, только полное ФИО, известному человеку - только роль). Без `--apply` - пробный проход,
 * ничего не пишет. Владельцев проход не заполняет: в ответе ЕГРЮЛ их нет, а адрес страницы
 * запасного реестра даёт только платный поиск (DECISIONS patch-143); их добавит автосохранение
 * при шорт-листах. На экране - только числа; ФИО - только в базу и в `--people-file` (600).
 * Продолжение после обрыва - курсор по id в `--cursor-file`.
 */

/** Кто изменил карточку: служебная отметка разовой команды. */
export const REGISTRY_FILL_ACTOR = 'system:registry-fill-143';
/** Предел запросов к ЕГРЮЛ за запуск по умолчанию (2 запроса на поставщика). */
export const DEFAULT_FILL_MAX_REQUESTS = 2400;
/** Поставщиков за запуск по умолчанию: вся база. */
export const DEFAULT_FILL_LIMIT = 100_000;
/** Длина даты `YYYY-MM-DD`. */
const ISO_DATE_CHARS = 10;
/** Права файлов курсора и людей: только владелец. */
const PRIVATE_FILE_MODE = 0o600;
/** Повтор записи от свежей карточки после конфликта. */
const CONFLICT_RETRIES = 1;

export interface RegistryFillArgs {
  apply: boolean;
  limit: number;
  offset: number;
  maxRequests: number;
  cursorFile?: string | undefined;
  peopleFile?: string | undefined;
}

const USAGE =
  'использование: registry-fill [--apply] [--limit N] [--offset N] [--max-requests N] ' +
  '[--cursor-file <файл>] [--people-file <файл>]';

/** Разбор флагов; неверный - текст использования. */
export function parseRegistryFillArgs(
  argv: readonly string[],
): RegistryFillArgs | { error: string } {
  const args: RegistryFillArgs = {
    apply: false,
    limit: DEFAULT_FILL_LIMIT,
    offset: 0,
    maxRequests: DEFAULT_FILL_MAX_REQUESTS,
  };
  const numbers = { '--limit': 'limit', '--offset': 'offset', '--max-requests': 'maxRequests' };
  const files = { '--cursor-file': 'cursorFile', '--people-file': 'peopleFile' };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? '';
    if (flag === '--apply') {
      args.apply = true;
      continue;
    }
    const value = argv[index + 1];
    index += 1;
    if (value === undefined || value.startsWith('--')) return { error: USAGE };
    if (flag in numbers) {
      const number = Number(value);
      if (!Number.isInteger(number) || number < 0) return { error: USAGE };
      args[numbers[flag as keyof typeof numbers] as 'limit' | 'offset' | 'maxRequests'] = number;
    } else if (flag in files) {
      args[files[flag as keyof typeof files] as 'cursorFile' | 'peopleFile'] = value;
    } else {
      return { error: USAGE };
    }
  }
  return args;
}

/** Поставщики по порядку id после курсора. */
export interface FillCandidates {
  list(afterId: string | null, limit: number, offset: number): Promise<string[]>;
}

/** Карточки: чтение и запись (боевой репозиторий поставщиков). */
export interface FillCards {
  getCard(id: string): Promise<SupplierCard | null>;
  saveCard(card: SupplierCard, options?: { expectedUpdatedAt?: string }): Promise<unknown>;
}

/** Итог прохода: только числа. */
export interface RegistryFillReport {
  mode: 'dry' | 'apply';
  checked: number;
  hasDirector: number;
  notLegal: number;
  egrul: Record<EgrulLookup['status'], number>;
  rejected: number;
  directorFound: number;
  /** Пробный проход: сколько записал бы; запись: сколько записано. */
  written: number;
  /** Найден, но правила записи не дали (тёзка с неполным именем, предел контактов). */
  unchanged: number;
  invalidCard: number;
  conflicts: number;
  /** Почему проход остановился раньше конца списка. */
  stopped: 'done' | 'paused' | 'blocked' | 'robots' | 'budget';
}

const cursorSchema = z.object({ mode: z.enum(['dry', 'apply']), lastId: z.string().min(1) });

/** Курсор: последний полностью пройденный id; другой режим - ошибка (не перепутать файлы). */
export function readCursor(file: string | undefined, mode: 'dry' | 'apply'): string | null {
  if (file === undefined || !existsSync(file)) return null;
  const cursor = cursorSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  if (cursor.mode !== mode) throw new Error('курсор другого режима: укажите другой --cursor-file');
  return cursor.lastId;
}

/** Записать файл только для владельца (курсор, люди). */
function writePrivate(file: string, text: string, append: boolean): void {
  const fd = openSync(file, append ? 'a' : 'w', PRIVATE_FILE_MODE);
  try {
    fchmodSync(fd, PRIVATE_FILE_MODE);
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

export interface RegistryFillDeps {
  candidates: FillCandidates;
  cards: FillCards;
  egrul: EgrulSource;
  now: () => Date;
}

const STOP_STATUSES = ['paused', 'blocked', 'robots', 'budget'] as const;
type StopStatus = (typeof STOP_STATUSES)[number];
const isStop = (status: string): status is StopStatus =>
  (STOP_STATUSES as readonly string[]).includes(status);

/** Записать директора в свежую карточку; конфликт - один повтор. */
async function saveDirector(
  deps: RegistryFillDeps,
  id: string,
  name: string,
  report: RegistryFillReport,
): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    const card = await deps.cards.getCard(id);
    if (card === null) return false;
    const nowIso = deps.now().toISOString();
    const person = { value: name, url: EGRUL_SOURCE_NAME };
    const next = withRegistryPeople(
      card,
      { director: [person], owner: [] },
      nowIso.slice(0, ISO_DATE_CHARS),
    );
    if (next === null) {
      report.unchanged += 1;
      return false;
    }
    // Старые ошибки карточки проход не исправляет: это изменило бы заполненные поля.
    if (validateSupplierCard(next.card).length > 0) {
      report.invalidCard += 1;
      return false;
    }
    if (report.mode === 'dry') return true;
    try {
      await deps.cards.saveCard(
        { ...next.card, updatedBy: REGISTRY_FILL_ACTOR, updatedAt: nowIso },
        card.updatedAt === undefined ? {} : { expectedUpdatedAt: card.updatedAt },
      );
      return true;
    } catch (error) {
      const conflict = error instanceof DomainError && error.code === 'conflict';
      if (!conflict) throw error;
      report.conflicts += 1;
      if (attempt >= CONFLICT_RETRIES) return false;
    }
  }
}

/** Проход по базе; останавливается на паузе или блокировке ЕГРЮЛ и на пределе запросов. */
export async function runRegistryFill(
  deps: RegistryFillDeps,
  args: RegistryFillArgs,
): Promise<RegistryFillReport> {
  const mode = args.apply ? 'apply' : 'dry';
  const report: RegistryFillReport = {
    mode,
    checked: 0,
    hasDirector: 0,
    notLegal: 0,
    egrul: {
      found: 0,
      not_found: 0,
      skipped: 0,
      paused: 0,
      blocked: 0,
      robots: 0,
      budget: 0,
      error: 0,
    },
    rejected: 0,
    directorFound: 0,
    written: 0,
    unchanged: 0,
    invalidCard: 0,
    conflicts: 0,
    stopped: 'done',
  };
  const afterId = readCursor(args.cursorFile, mode);
  const ids = await deps.candidates.list(afterId, args.limit, args.offset);
  for (const id of ids) {
    const card = await deps.cards.getCard(id);
    if (card !== null && card.contacts.some((contact) => contactHasRole(contact, 'director'))) {
      report.hasDirector += 1;
    } else if (card !== null) {
      const result = await deps.egrul.lookup(card.inn ?? '');
      report.egrul[result.status] += 1;
      if (isStop(result.status)) {
        // Поставщик не пройден: курсор остаётся на предыдущем, повторный запуск начнёт с него.
        report.stopped = result.status;
        break;
      }
      if (result.status === 'skipped') report.notLegal += 1;
      if (result.status === 'found' && result.directors.length === 0) report.rejected += 1;
      const [name] = result.status === 'found' ? result.directors : [];
      if (name !== undefined) {
        report.directorFound += 1;
        if (await saveDirector(deps, id, name, report)) {
          report.written += 1;
          if (args.peopleFile !== undefined) {
            const line = { id, role: 'director', name, source: EGRUL_SOURCE_NAME, mode };
            writePrivate(args.peopleFile, `${JSON.stringify(line)}\n`, true);
          }
        }
      }
    }
    report.checked += 1;
    if (args.cursorFile !== undefined) {
      writePrivate(args.cursorFile, JSON.stringify({ mode, lastId: id }), false);
    }
  }
  return report;
}

/** Строки итога для экрана: только числа. */
export function registryFillReportLines(report: RegistryFillReport): string[] {
  const egrul = Object.entries(report.egrul)
    .map(([status, count]) => `${status}=${count}`)
    .join(' ');
  return [
    `Режим: ${report.mode === 'apply' ? 'запись' : 'пробный проход (ничего не записано)'}`,
    `Проверено поставщиков: ${report.checked}`,
    `Директор уже есть: ${report.hasDirector}`,
    `ИНН не юрлица: ${report.notLegal}`,
    `ЕГРЮЛ: ${egrul}`,
    `Руководитель не взят правилами (должность, неполное ФИО): ${report.rejected}`,
    `Директор найден: ${report.directorFound}`,
    `${report.mode === 'apply' ? 'Записано' : 'Записал бы'}: ${report.written}`,
    `Не записано правилами (тёзка, предел контактов): ${report.unchanged}`,
    `Карточка с ошибками (не тронута): ${report.invalidCard}`,
    `Конфликтов записи: ${report.conflicts}`,
    `Остановка: ${report.stopped}`,
  ];
}
