import { closeSync, existsSync, fchmodSync, openSync, readFileSync, writeSync } from 'node:fs';

import { z } from 'zod';

import { DomainError } from '@business-ai/core';

import {
  MAX_TURNOVER_YEARS,
  normalizeTurnoverYears,
  type SupplierTurnoverYear,
} from './kit/domain/supplier-card-full';
import {
  MAX_NOTE_LENGTH,
  validateSupplierCard,
  type SupplierCard,
} from './kit/domain/supplier-card';
import { turnoverEntitiesNote } from './kit/domain/turnover-entities';
import type { RevexpYear } from './revexp-zip';

/*
 * Автозаполнение «Оборот по годам» из открытого набора ФНС `7707329152-revexp` (patch-149,
 * решения владельца 10.12.2026). По карточке берутся ИНН: основной и из «Все юрлица»; год
 * пишется суммой доходов по всем ИНН, только если данные есть по каждому ИНН (иначе сумма
 * занижена). Значения, внесённые людьми, не перезаписываются: заполняются только недостающие
 * годы; своё (записанное этой командой и не тронутое с тех пор) обновляется при новом выпуске.
 * Источник значения - заметка карточки от `TURNOVER_REVEXP_ACTOR`: отдельного поля источника у
 * оборота нет, а заметка без миграции видна и сотруднику, и модели (маскированной).
 * Без `--apply` - пробный проход: только SELECT, на экране только числа и id.
 */

/** Кто изменил карточку и автор заметки-источника: по нему узнаётся «своё». */
export const TURNOVER_REVEXP_ACTOR = 'system:turnover-revexp-149';
/** Название источника в заметке (решение владельца). */
export const REVEXP_SOURCE_LABEL = 'ФНС, открытые данные, доходы';
/** Начало заметки-источника: по нему заметка разбирается обратно. */
export const REVEXP_NOTE_PREFIX = `Оборот по годам заполнен автоматически: ${REVEXP_SOURCE_LABEL}`;
/** Заметка отката (`--restore`): после неё своих значений нет. */
export const REVEXP_RESTORE_NOTE = `Автозаполнение оборота (${REVEXP_SOURCE_LABEL}) отменено`;
/** Поставщиков за запуск по умолчанию: вся база. */
export const DEFAULT_REVEXP_LIMIT = 100_000;
const LEGAL_INN_LENGTH = 10;
const PERSON_INN_LENGTH = 12;
const PRIVATE_FILE_MODE = 0o600;
const CONFLICT_RETRIES = 1;
const THOUSANDS_GROUP = /\B(?=(\d{3})+(?!\d))/g;
const NOT_DIGIT = /\D/g;
/** Знаки, которые ломают разбор «Название (ИНН): ...» в заметке по юрлицам. */
const ENTITY_NAME_BREAKERS = /[();\n]+/g;
/** Год и сумма в первой строке своей заметки: «2025 - 150 000 000 руб.». */
const NOTE_YEAR = /((?:19|20)\d{2}) - (\d[\d ]*) руб\./g;

export interface TurnoverRevexpArgs {
  apply: boolean;
  restore?: string | undefined;
  files: string[];
  limit: number;
  offset: number;
  backupFile?: string | undefined;
  cursorFile?: string | undefined;
}

const USAGE =
  'использование: turnover-revexp-cli --file <zip> [--file <zip>] [--apply --backup-file <файл>] ' +
  '[--limit N] [--offset N] [--cursor-file <файл>] | --restore <файл бэкапа>';

/** Разбор флагов; неверный - текст использования. */
export function parseTurnoverRevexpArgs(
  argv: readonly string[],
): TurnoverRevexpArgs | { error: string } {
  const args: TurnoverRevexpArgs = {
    apply: false,
    files: [],
    limit: DEFAULT_REVEXP_LIMIT,
    offset: 0,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? '';
    if (flag === '--apply') {
      args.apply = true;
      continue;
    }
    const value = argv[index + 1];
    index += 1;
    if (value === undefined || value.startsWith('--')) return { error: USAGE };
    if (flag === '--limit' || flag === '--offset') {
      const number = Number(value);
      if (!Number.isInteger(number) || number < 0) return { error: USAGE };
      args[flag === '--limit' ? 'limit' : 'offset'] = number;
    } else if (flag === '--file') args.files.push(value);
    else if (flag === '--backup-file') args.backupFile = value;
    else if (flag === '--cursor-file') args.cursorFile = value;
    else if (flag === '--restore') args.restore = value;
    else return { error: USAGE };
  }
  if (args.restore !== undefined) {
    // Откат сам по себе запись: файлы набора и флаги прохода с ним не сочетаются.
    return args.files.length === 0 && !args.apply ? args : { error: USAGE };
  }
  if (args.files.length === 0) return { error: USAGE };
  // Запись без бэкапа не делается: откат возможен только по нему.
  if (args.apply && args.backupFile === undefined) return { error: USAGE };
  return args;
}

/** Поставщики по порядку id после курсора. */
export interface RevexpCandidates {
  list(afterId: string | null, limit: number, offset: number): Promise<string[]>;
}

/** Карточки: чтение и запись (боевой репозиторий поставщиков). */
export interface RevexpCards {
  getCard(id: string): Promise<SupplierCard | null>;
  saveCard(card: SupplierCard, options?: { expectedUpdatedAt?: string }): Promise<unknown>;
}

export interface TurnoverRevexpDeps {
  candidates: RevexpCandidates;
  cards: RevexpCards;
  /** Доходы по годам из файлов набора только для этих ИНН. */
  incomes(inns: ReadonlySet<string>): Promise<RevexpYear[]>;
  now: () => Date;
}

/** Итог прохода: только числа и id (без сумм и названий). */
export interface TurnoverRevexpReport {
  mode: 'dry' | 'apply';
  checked: number;
  /** Нет ни одного ИНН. */
  noInn: number;
  /** Есть ИНН ИП (12 цифр): в наборе их нет, карточка пропущена. */
  individual: number;
  /** «Все юрлица» без ИНН: взят только основной ИНН. */
  mainInnOnly: number;
  /** Ни по одному ИНН карточки нет данных ни за один год. */
  noData: number;
  /** Годы, где данные есть не по всем ИНН карточки: не записаны. */
  incompleteYears: number;
  /** Годы с суммой доходов 0 или меньше: не записаны. */
  zeroYears: number;
  /** Год в карточке совпадает с набором. */
  sameYears: number;
  /** Год внесён людьми и отличается от набора: не тронут. */
  differs: Array<{ id: string; year: number }>;
  /** Карточка уже хранит предельное число лет: новый год не добавлен. */
  yearsFull: number;
  /** Годы, добавленные или обновлённые (своё); в пробном проходе - сколько было бы. */
  writtenYears: number;
  updatedOwnYears: number;
  /** Карточки, которые записаны (были бы записаны). */
  writtenCards: number;
  invalidCard: number;
  conflicts: number;
}

/** ИНН карточки: основной и из «Все юрлица», без повторов, только цифры. */
export function cardInns(card: SupplierCard): { inns: string[]; mainOnly: boolean } {
  const fromEntities = (card.legalEntities ?? [])
    .map((entity) => (entity.inn ?? '').replace(NOT_DIGIT, ''))
    .filter((inn) => inn !== '');
  const main = (card.inn ?? '').replace(NOT_DIGIT, '');
  const inns = [...new Set([main, ...fromEntities].filter((inn) => inn !== ''))];
  return { inns, mainOnly: fromEntities.length === 0 };
}

/** Сумма в рублях для заметки: «150 000 000». */
function rubText(rub: number): string {
  return String(Math.round(rub)).replace(THOUSANDS_GROUP, ' ');
}

/**
 * Годы, записанные этой командой: из последней своей заметки, если значение в карточке с тех
 * пор не менялось (иначе его поправил человек - это уже не своё).
 */
export function ownRevexpYears(card: SupplierCard): Map<number, number> {
  const own = new Map<number, number>();
  const note = card.notes.filter((item) => item.authorId === TURNOVER_REVEXP_ACTOR).at(-1);
  if (note === undefined || !note.text.startsWith(REVEXP_NOTE_PREFIX)) return own;
  const firstLine = note.text.split('\n')[0] ?? '';
  const current = new Map((card.turnoverByYear ?? []).map((item) => [item.year, item.rub]));
  for (const match of firstLine.matchAll(NOTE_YEAR)) {
    const year = Number(match[1]);
    const rub = Number((match[2] ?? '').replace(/ /g, ''));
    if (current.get(year) === rub) own.set(year, rub);
  }
  return own;
}

/** Строка юрлица для заметки: название без скобок и «;» (их понимает разбор по юрлицам). */
function entityName(card: SupplierCard, inn: string): string {
  const entity = (card.legalEntities ?? []).find(
    (item) => (item.inn ?? '').replace(NOT_DIGIT, '') === inn,
  );
  const name = entity?.name ?? card.name;
  return name.replace(ENTITY_NAME_BREAKERS, ' ').trim() || 'Юрлицо';
}

/**
 * Заметка-источник: первая строка - источник, выпуск и все свои годы; при нескольких ИНН -
 * разбивка в формате `turnoverEntitiesNote` (её понимает `parseTurnoverByEntity`). Не влезла в
 * предел заметки - разбивка опускается, источник остаётся.
 */
export function revexpNote(
  card: SupplierCard,
  own: ReadonlyMap<number, number>,
  releases: readonly string[],
  perInn: ReadonlyMap<number, ReadonlyMap<string, number>>,
  inns: readonly string[],
): string {
  const years = [...own.entries()].sort((a, b) => b[0] - a[0]);
  const head =
    `${REVEXP_NOTE_PREFIX} (выпуск ${[...new Set(releases)].join(', ')}): ` +
    years.map(([year, rub]) => `${year} - ${rubText(rub)} руб.`).join('; ');
  if (inns.length < 2) return head;
  const parts = inns.map((inn) => {
    const sums = years
      .map(([year]) => [year, perInn.get(year)?.get(inn)] as const)
      .filter((pair): pair is readonly [number, number] => pair[1] !== undefined)
      .map(([year, rub]) => `${year} - ${rubText(rub)} руб.`);
    return `${entityName(card, inn)} (${inn}): ${sums.join(', ')}`;
  });
  const text = `${head}\n${turnoverEntitiesNote(parts.join('; '))}`;
  return text.length <= MAX_NOTE_LENGTH ? text : head;
}

/** Новый вид карточки по данным набора; null - менять нечего. */
interface CardPlan {
  next: SupplierCard;
  written: number;
  updatedOwn: number;
}

/** Решение по одной карточке (счётчики годов идут в отчёт). */
function planCard(
  card: SupplierCard,
  years: readonly RevexpYear[],
  report: TurnoverRevexpReport,
  nowIso: string,
): CardPlan | null {
  const { inns } = cardInns(card);
  const current = new Map((card.turnoverByYear ?? []).map((item) => [item.year, item.rub]));
  const own = ownRevexpYears(card);
  const changes = new Map<number, number>();
  const perInn = new Map<number, Map<string, number>>();
  const releases: string[] = [];
  // Свои годы, подтверждённые текущими выпусками (сумма не изменилась).
  const confirmedOwn = new Map<number, number>();
  let updatedOwn = 0;
  let anyData = false;
  for (const release of [...years].sort((a, b) => b.year - a.year)) {
    const sums = inns.map((inn) => release.incomes.get(inn));
    if (sums.some((sum) => sum !== undefined)) anyData = true;
    if (sums.some((sum) => sum === undefined)) {
      if (sums.some((sum) => sum !== undefined)) report.incompleteYears += 1;
      continue;
    }
    // Целые рубли: суммы набора кратны 1000, а сравнение с карточкой и заметкой должно быть
    // точным (сложение дробных давало бы 0,30000000000000004).
    const total = Math.round(sums.reduce<number>((acc, sum) => acc + (sum ?? 0), 0));
    perInn.set(release.year, new Map(inns.map((inn) => [inn, release.incomes.get(inn) ?? 0])));
    if (total <= 0) {
      report.zeroYears += 1;
      continue;
    }
    const existing = current.get(release.year);
    if (existing === total) {
      report.sameYears += 1;
      if (own.has(release.year)) {
        confirmedOwn.set(release.year, total);
        releases.push(release.releaseDate);
      }
      continue;
    }
    if (existing !== undefined && !own.has(release.year)) {
      report.differs.push({ id: card.id, year: release.year });
      continue;
    }
    if (existing === undefined && current.size + changes.size >= MAX_TURNOVER_YEARS) {
      report.yearsFull += 1;
      continue;
    }
    if (existing !== undefined) updatedOwn += 1;
    changes.set(release.year, total);
    releases.push(release.releaseDate);
  }
  if (!anyData) report.noData += 1;
  if (changes.size === 0) return null;
  const turnoverByYear: SupplierTurnoverYear[] =
    normalizeTurnoverYears([
      ...(card.turnoverByYear ?? []),
      ...[...changes.entries()].map(([year, rub]) => ({ year, rub })),
    ]) ?? [];
  // В заметку - только годы текущих выпусков: для прежних своих лет нет ни даты выпуска, ни
  // разбивки по юрлицам, и заметка разошлась бы с оборотом. Такие годы перестают быть своими:
  // дальше их не перезаписываем (безопасная сторона, как у внесённых людьми).
  const nextOwn = new Map([...confirmedOwn, ...changes]);
  const note = {
    text: revexpNote(card, nextOwn, releases, perInn, inns),
    authorId: TURNOVER_REVEXP_ACTOR,
    createdAt: nowIso,
  };
  return {
    next: { ...card, turnoverByYear, notes: [...card.notes, note] },
    written: changes.size,
    updatedOwn,
  };
}

/** Записать файл только для владельца (курсор, бэкап). */
function writePrivate(file: string, text: string, append: boolean): void {
  const fd = openSync(file, append ? 'a' : 'w', PRIVATE_FILE_MODE);
  try {
    fchmodSync(fd, PRIVATE_FILE_MODE);
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

const cursorSchema = z.object({ mode: z.enum(['dry', 'apply']), lastId: z.string().min(1) });

/** Курсор: последний полностью пройденный id; другой режим - ошибка (не перепутать файлы). */
function readCursor(file: string | undefined, mode: 'dry' | 'apply'): string | null {
  if (file === undefined || !existsSync(file)) return null;
  const cursor = cursorSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  if (cursor.mode !== mode) throw new Error('курсор другого режима: укажите другой --cursor-file');
  return cursor.lastId;
}

const turnoverSchema = z.array(z.object({ year: z.number().int(), rub: z.number() }));
/** Строка бэкапа: оборот до записи и то, что записано (для отката). */
const backupLineSchema = z.object({
  id: z.string().min(1),
  before: turnoverSchema,
  written: turnoverSchema,
});
export type RevexpBackupLine = z.infer<typeof backupLineSchema>;

/** Записать карточку от свежей версии; конфликт - один повтор с новым решением. */
async function applyCard(
  deps: TurnoverRevexpDeps,
  id: string,
  years: readonly RevexpYear[],
  report: TurnoverRevexpReport,
  backupFile: string | undefined,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const card = await deps.cards.getCard(id);
    if (card === null) return;
    const nowIso = deps.now().toISOString();
    // Счётчики годов считаются один раз: повтор после конфликта идёт на копии.
    const scratch = attempt === 0 ? report : emptyReport(report.mode);
    const plan = planCard(card, years, scratch, nowIso);
    if (plan === null) return;
    // Старые ошибки карточки проход не исправляет: это изменило бы заполненные поля.
    if (validateSupplierCard(plan.next).length > 0) {
      report.invalidCard += 1;
      return;
    }
    if (report.mode === 'dry') {
      report.writtenCards += 1;
      report.writtenYears += plan.written;
      report.updatedOwnYears += plan.updatedOwn;
      return;
    }
    if (backupFile !== undefined) {
      // Бэкап - до записи: обрыв после него оставляет лишнюю строку, а не потерю отката.
      const line: RevexpBackupLine = {
        id,
        before: card.turnoverByYear ?? [],
        written: (plan.next.turnoverByYear ?? []).filter(
          (item) => !(card.turnoverByYear ?? []).some(
            (old) => old.year === item.year && old.rub === item.rub,
          ),
        ),
      };
      writePrivate(backupFile, `${JSON.stringify(line)}\n`, true);
    }
    try {
      await deps.cards.saveCard(
        { ...plan.next, updatedBy: TURNOVER_REVEXP_ACTOR, updatedAt: nowIso },
        card.updatedAt === undefined ? {} : { expectedUpdatedAt: card.updatedAt },
      );
      report.writtenCards += 1;
      report.writtenYears += plan.written;
      report.updatedOwnYears += plan.updatedOwn;
      return;
    } catch (error) {
      const conflict = error instanceof DomainError && error.code === 'conflict';
      if (!conflict) throw error;
      report.conflicts += 1;
      if (attempt >= CONFLICT_RETRIES) return;
    }
  }
}

function emptyReport(mode: 'dry' | 'apply'): TurnoverRevexpReport {
  return {
    mode,
    checked: 0,
    noInn: 0,
    individual: 0,
    mainInnOnly: 0,
    noData: 0,
    incompleteYears: 0,
    zeroYears: 0,
    sameYears: 0,
    differs: [],
    yearsFull: 0,
    writtenYears: 0,
    updatedOwnYears: 0,
    writtenCards: 0,
    invalidCard: 0,
    conflicts: 0,
  };
}

/**
 * Несколько выпусков: по каждому году берётся самый новый выпуск (поздние сдачи и исправления
 * попадают в следующие выпуски того же года).
 */
export function newestPerYear(years: readonly RevexpYear[]): RevexpYear[] {
  const dateKey = (date: string): string => date.split('.').reverse().join('');
  const byYear = new Map<number, RevexpYear>();
  for (const item of years) {
    const known = byYear.get(item.year);
    if (known === undefined || dateKey(item.releaseDate) > dateKey(known.releaseDate)) {
      byYear.set(item.year, item);
    }
  }
  return [...byYear.values()];
}

/** Проход по базе: пробный (только чтение) или запись с бэкапом. */
export async function runTurnoverRevexp(
  deps: TurnoverRevexpDeps,
  args: TurnoverRevexpArgs,
): Promise<TurnoverRevexpReport> {
  const mode = args.apply ? 'apply' : 'dry';
  const report = emptyReport(mode);
  const afterId = readCursor(args.cursorFile, mode);
  const ids = await deps.candidates.list(afterId, args.limit, args.offset);
  // Сначала все ИНН порции: набор читается один раз и только по ним.
  const wanted = new Set<string>();
  const cards = new Map<string, SupplierCard>();
  for (const id of ids) {
    const card = await deps.cards.getCard(id);
    if (card === null) continue;
    cards.set(id, card);
    for (const inn of cardInns(card).inns) if (inn.length === LEGAL_INN_LENGTH) wanted.add(inn);
  }
  const years = wanted.size === 0 ? [] : newestPerYear(await deps.incomes(wanted));
  for (const id of ids) {
    const card = cards.get(id);
    if (card !== undefined) {
      const { inns, mainOnly } = cardInns(card);
      if (inns.length === 0) report.noInn += 1;
      else if (inns.some((inn) => inn.length === PERSON_INN_LENGTH)) report.individual += 1;
      else {
        if (mainOnly) report.mainInnOnly += 1;
        await applyCard(deps, id, years, report, args.backupFile);
      }
    }
    report.checked += 1;
    if (args.cursorFile !== undefined) {
      writePrivate(args.cursorFile, JSON.stringify({ mode, lastId: id }), false);
    }
  }
  return report;
}

/** Итог отката по бэкапу: только числа. */
export interface RevexpRestoreReport {
  lines: number;
  restoredCards: number;
  restoredYears: number;
  /** Год с тех пор изменили люди или новый проход: не тронут. */
  changedSince: number;
  missing: number;
  conflicts: number;
}

/**
 * Откат по бэкапу: год, записанный проходом, возвращается к прежнему значению (или убирается),
 * только если в карточке всё ещё записанное значение. По карточке берётся первая строка бэкапа
 * (самое раннее состояние). Добавляется заметка об отмене: после неё своих значений нет.
 */
export async function restoreTurnoverRevexp(
  cards: RevexpCards,
  backupText: string,
  now: () => Date,
): Promise<RevexpRestoreReport> {
  const report: RevexpRestoreReport = {
    lines: 0,
    restoredCards: 0,
    restoredYears: 0,
    changedSince: 0,
    missing: 0,
    conflicts: 0,
  };
  const firstById = new Map<string, RevexpBackupLine>();
  const writtenById = new Map<string, Map<number, number>>();
  for (const raw of backupText.split('\n')) {
    if (raw.trim() === '') continue;
    const line = backupLineSchema.parse(JSON.parse(raw));
    report.lines += 1;
    if (!firstById.has(line.id)) firstById.set(line.id, line);
    // Последнее записанное значение года - то, что должно стоять в карточке сейчас.
    const written = writtenById.get(line.id) ?? new Map<number, number>();
    for (const item of line.written) written.set(item.year, item.rub);
    writtenById.set(line.id, written);
  }
  for (const [id, first] of firstById) {
    const card = await cards.getCard(id);
    if (card === null) {
      report.missing += 1;
      continue;
    }
    const before = new Map(first.before.map((item) => [item.year, item.rub]));
    const years = new Map((card.turnoverByYear ?? []).map((item) => [item.year, item.rub]));
    let restored = 0;
    for (const [year, rub] of writtenById.get(id) ?? []) {
      if (years.get(year) !== rub) {
        report.changedSince += 1;
        continue;
      }
      const old = before.get(year);
      if (old === undefined) years.delete(year);
      else years.set(year, old);
      restored += 1;
    }
    if (restored === 0) continue;
    const nowIso = now().toISOString();
    const note = { text: REVEXP_RESTORE_NOTE, authorId: TURNOVER_REVEXP_ACTOR, createdAt: nowIso };
    const turnoverByYear = normalizeTurnoverYears(
      [...years.entries()].map(([year, rub]) => ({ year, rub })),
    );
    try {
      await cards.saveCard(
        {
          ...card,
          turnoverByYear: turnoverByYear?.length === 0 ? undefined : turnoverByYear,
          notes: [...card.notes, note],
          updatedBy: TURNOVER_REVEXP_ACTOR,
          updatedAt: nowIso,
        },
        card.updatedAt === undefined ? {} : { expectedUpdatedAt: card.updatedAt },
      );
      report.restoredCards += 1;
      report.restoredYears += restored;
    } catch (error) {
      if (!(error instanceof DomainError && error.code === 'conflict')) throw error;
      report.conflicts += 1;
    }
  }
  return report;
}

/** Строки итога для экрана: числа и id (без сумм и названий). */
export function turnoverRevexpReportLines(report: TurnoverRevexpReport): string[] {
  const apply = report.mode === 'apply';
  return [
    `Режим: ${apply ? 'запись' : 'пробный проход (ничего не записано)'}`,
    `Проверено поставщиков: ${report.checked}`,
    `Нет ИНН: ${report.noInn}`,
    `ИП (12 цифр, в наборе нет): ${report.individual}`,
    `«Все юрлица» пусто, взят только основной ИНН: ${report.mainInnOnly}`,
    `Нет данных в наборе ни по одному ИНН: ${report.noData}`,
    `Годы без данных по всем ИНН (не записаны): ${report.incompleteYears}`,
    `Годы с доходом 0 или меньше (не записаны): ${report.zeroYears}`,
    `Годы уже совпадают: ${report.sameYears}`,
    `Расходится с внесённым (не тронуто): ${report.differs.length}`,
    ...report.differs.map((item) => `  ${item.id} ${item.year}`),
    `Предел лет в карточке (год не добавлен): ${report.yearsFull}`,
    `${apply ? 'Записано' : 'Записал бы'} лет: ${report.writtenYears}, из них обновлено своих: ` +
      `${report.updatedOwnYears}, карточек: ${report.writtenCards}`,
    `Карточка с ошибками (не тронута): ${report.invalidCard}`,
    `Конфликтов записи: ${report.conflicts}`,
  ];
}

/** Строки итога отката. */
export function revexpRestoreReportLines(report: RevexpRestoreReport): string[] {
  return [
    `Строк бэкапа: ${report.lines}`,
    `Откатано карточек: ${report.restoredCards}, лет: ${report.restoredYears}`,
    `Год с тех пор изменён (не тронут): ${report.changedSince}`,
    `Карточка не найдена: ${report.missing}`,
    `Конфликтов записи: ${report.conflicts}`,
  ];
}
