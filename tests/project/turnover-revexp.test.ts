import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { zipTextParts } from '../../src/adapters/zip-parts';
import { describeCardForModel, maskDigitSeries } from '../../src/agents/suppliers/card-view';
import { isValidInn } from '../../src/kit/domain/requisites';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  MAX_TURNOVER_YEARS,
  type SupplierTurnoverYear,
} from '../../src/kit/domain/supplier-card-full';
import {
  TURNOVER_ENTITIES_NOTE_PREFIX,
  parseTurnoverByEntity,
} from '../../src/kit/domain/turnover-entities';
import { readRevexpFile, type RevexpYear } from '../../src/revexp-zip';
import {
  REVEXP_NOTE_PREFIX,
  REVEXP_SOURCE_LABEL,
  TURNOVER_REVEXP_ACTOR,
  newestPerYear,
  ownRevexpYears,
  parseTurnoverRevexpArgs,
  restoreTurnoverRevexp,
  runTurnoverRevexp,
  turnoverRevexpReportLines,
  type TurnoverRevexpArgs,
  type TurnoverRevexpDeps,
} from '../../src/turnover-revexp';
import { buildDiscoveryWorld } from './supplier-discovery-support';

/*
 * Автозаполнение «Оборот по годам» из набора ФНС revexp (patch-149). Карточки, названия и ИНН
 * вымышлены: код региона «00» (такого нет), контрольные цифры верные (алгоритм ФНС).
 */

/** Весовые коэффициенты контрольных цифр ИНН (алгоритм ФНС). */
const LEGAL_WEIGHTS = [2, 4, 10, 3, 5, 9, 4, 6, 8];
const PERSON_WEIGHTS_FIRST = [7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
const PERSON_WEIGHTS_SECOND = [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
const INN_MODULUS = 11;
const DECIMAL = 10;

function checkDigit(digits: string, weights: readonly number[]): string {
  const sum = weights.reduce((acc, weight, index) => acc + weight * Number(digits[index]), 0);
  return String((sum % INN_MODULUS) % DECIMAL);
}

/** ИНН юрлица (10 цифр) из девяти цифр основы. */
function legalInn(base: string): string {
  return `${base}${checkDigit(base, LEGAL_WEIGHTS)}`;
}

/** ИНН ИП (12 цифр) из десяти цифр основы. */
function personInn(base: string): string {
  const eleven = `${base}${checkDigit(base, PERSON_WEIGHTS_FIRST)}`;
  return `${eleven}${checkDigit(eleven, PERSON_WEIGHTS_SECOND)}`;
}

const INN_A = legalInn('001000001');
const INN_B = legalInn('001000002');
const INN_C = legalInn('001000003');
const INN_PERSON = personInn('0010000004');

const YEAR = 2025;
const PREV_YEAR = 2024;
const RELEASE_A = '25.11.2026';
const RELEASE_B = '01.12.2026';
const RELEASE_C = '05.12.2026';
const RELEASE_OLD = '30.06.2026';
const INCOME_A = 708_000;
const INCOME_B = 300_000;
const INCOME_NEW = 900_000;
const INCOME_HUMAN = 500_000;
const INCOME_HUMAN_FIX = 950_000;
const INCOME_LATER = 1_000_000;
const HUMAN = 'u-employee';
/** Первый год из пяти, уже внесённых людьми (2020..2024). */
const FIRST_FULL_YEAR = 2020;
const ZIP_NAME = 'data-20261125-structure-20180110.zip';
const PRIVATE_MODE = 0o600;
const MODE_BITS = 0o777;
/** Начало тикающих часов прохода: каждая метка на секунду позже прошлой. */
const CLOCK_START = Date.UTC(2026, 11, 10, 9, 0, 0);
const SECOND_MS = 1000;
/** Серия из 10+ цифр: так выглядел бы ИНН без маски. */
const LONG_DIGIT_RUN = /\d{10,}/;

const DIRS: string[] = [];

afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'turnover-revexp-'));
  DIRS.push(dir);
  return dir;
}

/** Карточка-заготовка поставщика. */
function card(id: string, patch: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name: `ООО «Вымысел-${id}»`,
    status: 'new',
    contacts: [],
    supplies: { categories: [], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...patch,
  };
}

/** Выпуск набора за год: ИНН -> доход. */
function release(year: number, releaseDate: string, incomes: Record<string, number>): RevexpYear {
  return { year, releaseDate, incomes: new Map(Object.entries(incomes)) };
}

interface Setup {
  deps: TurnoverRevexpDeps;
  getCard: (id: string) => Promise<SupplierCard>;
  saveCard: (next: SupplierCard) => Promise<void>;
  /** Подменить выпуски, которые отдаёт `deps.incomes`. */
  setReleases: (next: readonly RevexpYear[]) => void;
  /** ИНН, запрошенные у набора, по вызовам. */
  asked: string[][];
}

async function setup(cards: readonly SupplierCard[], releases: readonly RevexpYear[] = []) {
  const world = await buildDiscoveryWorld({ hitsBySearch: [] });
  const repo = world.deps.suppliers;
  for (const item of cards) await repo.saveCard(item);
  const ids = cards.map((item) => item.id).sort();
  let current = [...releases];
  let tick = 0;
  const asked: string[][] = [];
  const deps: TurnoverRevexpDeps = {
    candidates: {
      async list(afterId, limit, offset) {
        return ids.filter((id) => afterId === null || id > afterId).slice(offset, offset + limit);
      },
    },
    cards: repo,
    async incomes(inns) {
      asked.push([...inns].sort());
      return current.map((item) => ({
        ...item,
        incomes: new Map([...item.incomes].filter(([inn]) => inns.has(inn))),
      }));
    },
    now: () => new Date(CLOCK_START + SECOND_MS * tick++),
  };
  const result: Setup = {
    deps,
    async getCard(id) {
      const found = await repo.getCard(id);
      if (found === null) throw new Error(`нет карточки ${id}`);
      return found;
    },
    async saveCard(next) {
      await repo.saveCard(next);
    },
    setReleases(next) {
      current = [...next];
    },
    asked,
  };
  return result;
}

const args = (patch: Partial<TurnoverRevexpArgs> = {}): TurnoverRevexpArgs => ({
  apply: false,
  files: ['unused.zip'],
  limit: 100,
  offset: 0,
  ...patch,
});

/** Аргументы записи с бэкапом во временной папке. */
function applyArgs(patch: Partial<TurnoverRevexpArgs> = {}): TurnoverRevexpArgs {
  return args({ apply: true, backupFile: join(tempDir(), 'backup.jsonl'), ...patch });
}

function turnover(item: SupplierCard): SupplierTurnoverYear[] {
  return item.turnoverByYear ?? [];
}

/** Последняя заметка карточки от прохода. */
function ownNote(item: SupplierCard): string {
  return item.notes.filter((note) => note.authorId === TURNOVER_REVEXP_ACTOR).at(-1)?.text ?? '';
}

/** Синтетический выпуск ФНС: один XML, документы по ИНН. */
function revexpZip(entries: Record<string, string>): string {
  const documents = Object.entries(entries).map(
    ([inn, income], index) =>
      `<Документ ИдДок="00000000-0000-4000-8000-${String(index).padStart(12, '0')}" ` +
      `ДатаДок="${RELEASE_A}" ДатаСост="31.12.${YEAR}">` +
      `<СведНП НаимОрг="ОБЩЕСТВО С ОГРАНИЧЕННОЙ ОТВЕТСТВЕННОСТЬЮ &quot;ВЫМЫСЕЛ&quot;" ` +
      `ИННЮЛ="${inn}"/><СведДохРасх СумДоход="${income}" СумРасход="700000.00"/></Документ>`,
  );
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?><Файл ИдФайл="VO_OTKRDAN_5_test" ВерсФорм="4.01" ' +
    `ВерсПрог="1.0" ТипИнф="ОТКРДАННЫЕ5" КолДок="${documents.length}">` +
    `<ИдОтпр><ФИООтв Фамилия="_" Имя="_"/></ИдОтпр>${documents.join('')}</Файл>`;
  const file = join(tempDir(), ZIP_NAME);
  writeFileSync(file, zipTextParts([['VO_OTKRDAN_5_9965_9965_20261125_test.xml', xml]]));
  return file;
}

describe('оборот по годам из набора revexp: проход', () => {
  test('синтетические ИНН верны', () => {
    for (const inn of [INN_A, INN_B, INN_C, INN_PERSON]) expect(isValidInn(inn)).toBe(true);
  });

  test('пробный проход ничего не пишет, отчёт «Записал бы»', async () => {
    const world = await setup([card('a', { inn: INN_A })], [
      release(YEAR, RELEASE_A, { [INN_A]: INCOME_A }),
    ]);
    const before = await world.getCard('a');
    const report = await runTurnoverRevexp(world.deps, args());
    expect(report).toMatchObject({ mode: 'dry', checked: 1, writtenYears: 1, writtenCards: 1 });
    const after = await world.getCard('a');
    expect(after.turnoverByYear).toBeUndefined();
    expect(after.updatedAt).toBe(before.updatedAt as string);
    expect(after.notes).toEqual(before.notes);
    const lines = turnoverRevexpReportLines(report).join('\n');
    expect(lines).toContain('Записал бы лет: 1');
    expect(lines).toContain('ничего не записано');
  });

  test('--apply из zip: год, заметка-источник, автор, бэкап 0o600', async () => {
    const zip = revexpZip({ [INN_A]: '708000.00', [INN_C]: '5000.00' });
    const world = await setup([card('a', { inn: INN_A })]);
    world.deps.incomes = async (inns) => readRevexpFile(zip, inns).years;
    const backupFile = join(tempDir(), 'backup.jsonl');
    const report = await runTurnoverRevexp(world.deps, args({ apply: true, backupFile }));
    expect(report).toMatchObject({ mode: 'apply', writtenYears: 1, writtenCards: 1 });
    const after = await world.getCard('a');
    expect(turnover(after)).toEqual([{ year: YEAR, rub: INCOME_A }]);
    expect(after.updatedBy).toBe(TURNOVER_REVEXP_ACTOR);
    const note = ownNote(after);
    expect(note).toStartWith(REVEXP_NOTE_PREFIX);
    expect(note).toContain(REVEXP_SOURCE_LABEL);
    expect(note).toContain(RELEASE_A);
    expect(note).toContain(`${YEAR} - 708 000 руб.`);
    expect(statSync(backupFile).mode & MODE_BITS).toBe(PRIVATE_MODE);
    const lines = readFileSync(backupFile, 'utf8').trim().split('\n');
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      { id: 'a', before: [], written: [{ year: YEAR, rub: INCOME_A }] },
    ]);
    expect(turnoverRevexpReportLines(report).join('\n')).toContain('Записано лет: 1');
  });

  test('повторный --apply ничего не меняет', async () => {
    const world = await setup([card('a', { inn: INN_A })], [
      release(YEAR, RELEASE_A, { [INN_A]: INCOME_A }),
    ]);
    const first = await runTurnoverRevexp(world.deps, applyArgs());
    expect(first).toMatchObject({ writtenYears: 1, sameYears: 0 });
    const written = await world.getCard('a');
    const again = await runTurnoverRevexp(world.deps, applyArgs());
    expect(again).toMatchObject({ writtenYears: 0, writtenCards: 0, sameYears: 1 });
    const after = await world.getCard('a');
    expect(after.notes).toHaveLength(written.notes.length);
    expect(after.updatedAt).toBe(written.updatedAt as string);
  });

  test('внесённое людьми не перезаписывается; в отчёте id и год без суммы', async () => {
    const world = await setup(
      [card('a', { inn: INN_A, turnoverByYear: [{ year: YEAR, rub: INCOME_HUMAN }] })],
      [release(YEAR, RELEASE_A, { [INN_A]: INCOME_A })],
    );
    const report = await runTurnoverRevexp(world.deps, applyArgs());
    expect(report.differs).toEqual([{ id: 'a', year: YEAR }]);
    expect(report.writtenYears).toBe(0);
    expect(turnover(await world.getCard('a'))).toEqual([{ year: YEAR, rub: INCOME_HUMAN }]);
    const lines = turnoverRevexpReportLines(report).join('\n');
    expect(lines).toContain(`  a ${YEAR}`);
    for (const secret of ['708', '500 000', '500000']) expect(lines).not.toContain(secret);
  });

  test('своё обновляется новым выпуском; поправленное человеком - уже не своё', async () => {
    const world = await setup([card('a', { inn: INN_A })], [
      release(YEAR, RELEASE_A, { [INN_A]: INCOME_A }),
    ]);
    await runTurnoverRevexp(world.deps, applyArgs());
    expect([...ownRevexpYears(await world.getCard('a'))]).toEqual([[YEAR, INCOME_A]]);
    world.setReleases([release(YEAR, RELEASE_B, { [INN_A]: INCOME_NEW })]);
    const update = await runTurnoverRevexp(world.deps, applyArgs());
    expect(update).toMatchObject({ writtenYears: 1, updatedOwnYears: 1, differs: [] });
    const updated = await world.getCard('a');
    expect(turnover(updated)).toEqual([{ year: YEAR, rub: INCOME_NEW }]);
    expect(ownNote(updated)).toContain(RELEASE_B);
    await world.saveCard({
      ...updated,
      turnoverByYear: [{ year: YEAR, rub: INCOME_HUMAN_FIX }],
      updatedBy: HUMAN,
    });
    expect(ownRevexpYears(await world.getCard('a')).size).toBe(0);
    world.setReleases([release(YEAR, RELEASE_C, { [INN_A]: INCOME_LATER })]);
    const later = await runTurnoverRevexp(world.deps, applyArgs());
    expect(later).toMatchObject({ writtenYears: 0, differs: [{ id: 'a', year: YEAR }] });
    expect(turnover(await world.getCard('a'))).toEqual([{ year: YEAR, rub: INCOME_HUMAN_FIX }]);
  });

  test('несколько юрлиц: сумма за год, разбивка в заметке; неполный год не пишется', async () => {
    const world = await setup(
      [
        card('a', {
          inn: INN_A,
          legalEntities: [
            { name: 'ООО «Вымысел-Север»', inn: INN_A },
            { name: 'ООО «Вымысел (Юг)»', inn: INN_B },
          ],
        }),
      ],
      [
        release(YEAR, RELEASE_A, { [INN_A]: INCOME_A, [INN_B]: INCOME_B }),
        release(PREV_YEAR, RELEASE_A, { [INN_A]: INCOME_A }),
      ],
    );
    const report = await runTurnoverRevexp(world.deps, applyArgs());
    expect(report).toMatchObject({ writtenYears: 1, incompleteYears: 1, mainInnOnly: 0 });
    expect(world.asked).toEqual([[INN_A, INN_B].sort()]);
    const after = await world.getCard('a');
    expect(turnover(after)).toEqual([{ year: YEAR, rub: INCOME_A + INCOME_B }]);
    const note = ownNote(after);
    const breakdown = note.slice(note.indexOf(TURNOVER_ENTITIES_NOTE_PREFIX));
    expect(breakdown).toStartWith(TURNOVER_ENTITIES_NOTE_PREFIX);
    const parsed = parseTurnoverByEntity(breakdown.slice(TURNOVER_ENTITIES_NOTE_PREFIX.length));
    expect(parsed).toEqual({
      ok: true,
      years: [{ year: YEAR, rub: INCOME_A + INCOME_B }],
      entities: 2,
      skippedYears: [],
    });
    // Маска для модели: в заметке с двумя ИНН не остаётся серий из 10 цифр.
    expect(note).toContain(INN_B);
    expect(maskDigitSeries(note)).not.toMatch(LONG_DIGIT_RUN);
  });

  // Частичное обновление: новый выпуск принёс только один из своих годов. Заметка называет
  // лишь годы текущего выпуска (для прежнего года нет ни даты выпуска, ни разбивки), а прежний
  // год перестаёт быть своим и дальше не перезаписывается.
  test('частичное обновление: заметка сходится с выпуском, прежний год больше не свой', async () => {
    const entities = [
      { name: 'ООО «Вымысел-Север»', inn: INN_A },
      { name: 'ООО «Вымысел-Юг»', inn: INN_B },
    ];
    const world = await setup([card('a', { inn: INN_A, legalEntities: entities })], [
      release(YEAR, RELEASE_A, { [INN_A]: INCOME_A, [INN_B]: INCOME_B }),
      release(PREV_YEAR, RELEASE_A, { [INN_A]: INCOME_A, [INN_B]: INCOME_B }),
    ]);
    await runTurnoverRevexp(world.deps, applyArgs());
    world.setReleases([release(YEAR, RELEASE_B, { [INN_A]: INCOME_NEW, [INN_B]: INCOME_B })]);
    const second = await runTurnoverRevexp(world.deps, applyArgs());
    expect(second).toMatchObject({ writtenYears: 1, updatedOwnYears: 1 });
    const after = await world.getCard('a');
    const note = ownNote(after);
    const prefix = TURNOVER_ENTITIES_NOTE_PREFIX;
    const parsed = parseTurnoverByEntity(note.slice(note.indexOf(prefix) + prefix.length));
    expect(parsed.ok && parsed.years).toEqual([{ year: YEAR, rub: INCOME_NEW + INCOME_B }]);
    expect(note).toContain(RELEASE_B);
    expect(note).not.toContain(RELEASE_A);
    expect(turnover(after)).toEqual([
      { year: YEAR, rub: INCOME_NEW + INCOME_B },
      { year: PREV_YEAR, rub: INCOME_A + INCOME_B },
    ]);
    // Прежний год уже не свой: другой выпуск за него не перезаписывает, а считает расхождением.
    world.setReleases([release(PREV_YEAR, RELEASE_B, { [INN_A]: INCOME_NEW, [INN_B]: INCOME_B })]);
    const third = await runTurnoverRevexp(world.deps, applyArgs());
    expect(third.writtenYears).toBe(0);
    expect(third.differs).toEqual([{ id: 'a', year: PREV_YEAR }]);
  });

  test('mainInnOnly: без «Все юрлица» или юрлица без ИНН', async () => {
    const world = await setup([
      card('a', { inn: INN_A }),
      card('b', { inn: INN_B, legalEntities: [{ name: 'ООО «Вымысел-Без-ИНН»' }] }),
      card('c', { inn: INN_C, legalEntities: [{ name: 'ООО «Вымысел-С»', inn: INN_C }] }),
    ]);
    const report = await runTurnoverRevexp(world.deps, args());
    expect(report).toMatchObject({ checked: 3, mainInnOnly: 2, noData: 3 });
  });

  test('ИП (12 цифр) пропускается, карточка без ИНН - noInn', async () => {
    const world = await setup(
      [
        card('i', { inn: INN_PERSON }),
        card('j', {
          inn: INN_A,
          legalEntities: [{ name: 'ИП Вымыслов', inn: INN_PERSON }],
        }),
        card('k'),
      ],
      [release(YEAR, RELEASE_A, { [INN_A]: INCOME_A })],
    );
    const report = await runTurnoverRevexp(world.deps, applyArgs());
    expect(report).toMatchObject({ checked: 3, individual: 2, noInn: 1, writtenYears: 0 });
    expect((await world.getCard('j')).turnoverByYear).toBeUndefined();
  });

  test('доход 0 или отрицательный - год не пишется', async () => {
    const world = await setup([card('a', { inn: INN_A })], [
      release(YEAR, RELEASE_A, { [INN_A]: 0 }),
      release(PREV_YEAR, RELEASE_A, { [INN_A]: -12_345.67 }),
    ]);
    const report = await runTurnoverRevexp(world.deps, applyArgs());
    expect(report).toMatchObject({ zeroYears: 2, writtenYears: 0, noData: 0 });
    expect((await world.getCard('a')).turnoverByYear).toBeUndefined();
  });

  test('предел лет: в карточке уже максимум, новый год не добавлен', async () => {
    const full = Array.from({ length: MAX_TURNOVER_YEARS }, (_, index) => ({
      year: FIRST_FULL_YEAR + index,
      rub: INCOME_HUMAN,
    }));
    const world = await setup([card('a', { inn: INN_A, turnoverByYear: full })], [
      release(YEAR, RELEASE_A, { [INN_A]: INCOME_A }),
    ]);
    const report = await runTurnoverRevexp(world.deps, applyArgs());
    expect(report).toMatchObject({ yearsFull: 1, writtenYears: 0 });
    expect(turnover(await world.getCard('a'))).toHaveLength(MAX_TURNOVER_YEARS);
  });

  test('newestPerYear: по году берётся самый новый выпуск по дате', async () => {
    const older = release(YEAR, RELEASE_OLD, { [INN_A]: INCOME_HUMAN });
    const newer = release(YEAR, RELEASE_B, { [INN_A]: INCOME_NEW });
    const oldest = release(YEAR, RELEASE_A, { [INN_A]: INCOME_A });
    expect(newestPerYear([older, newer, oldest])).toEqual([newer]);
    expect(newestPerYear([newer, older])).toEqual([newer]);
    const world = await setup([card('a', { inn: INN_A })], [older, newer, oldest]);
    await runTurnoverRevexp(world.deps, applyArgs());
    expect(turnover(await world.getCard('a'))).toEqual([{ year: YEAR, rub: INCOME_NEW }]);
  });

  test('--restore: прежнее значение, удаление года, изменённое не трогается', async () => {
    const world = await setup([card('a', { inn: INN_A }), card('c', { inn: INN_C })], [
      release(YEAR, RELEASE_A, { [INN_A]: INCOME_A, [INN_C]: INCOME_A }),
    ]);
    const first = applyArgs();
    await runTurnoverRevexp(world.deps, first);
    world.setReleases([release(YEAR, RELEASE_B, { [INN_A]: INCOME_NEW, [INN_C]: INCOME_NEW })]);
    const second = applyArgs();
    await runTurnoverRevexp(world.deps, second);
    // Человек поправил год у «c» после записи: откат его не трогает.
    const changed = await world.getCard('c');
    await world.saveCard({
      ...changed,
      turnoverByYear: [{ year: YEAR, rub: INCOME_HUMAN_FIX }],
      updatedBy: HUMAN,
    });
    const restoreSecond = await restoreTurnoverRevexp(
      world.deps.cards,
      readFileSync(second.backupFile as string, 'utf8'),
      world.deps.now,
    );
    expect(restoreSecond).toMatchObject({
      lines: 2,
      restoredCards: 1,
      restoredYears: 1,
      changedSince: 1,
    });
    const back = await world.getCard('a');
    expect(turnover(back)).toEqual([{ year: YEAR, rub: INCOME_A }]);
    expect(ownRevexpYears(back).size).toBe(0);
    expect(turnover(await world.getCard('c'))).toEqual([{ year: YEAR, rub: INCOME_HUMAN_FIX }]);
    const restoreFirst = await restoreTurnoverRevexp(
      world.deps.cards,
      readFileSync(first.backupFile as string, 'utf8'),
      world.deps.now,
    );
    expect(restoreFirst).toMatchObject({ restoredYears: 1, changedSince: 1 });
    expect((await world.getCard('a')).turnoverByYear).toBeUndefined();
  });

  test('флаги: --apply требует --backup-file, --file обязателен и повторяем', () => {
    expect(parseTurnoverRevexpArgs(['--file', 'x.zip', '--apply'])).toHaveProperty('error');
    expect(parseTurnoverRevexpArgs([])).toHaveProperty('error');
    expect(parseTurnoverRevexpArgs(['--apply', '--backup-file', 'b.jsonl'])).toHaveProperty(
      'error',
    );
    expect(parseTurnoverRevexpArgs(['--file', 'x.zip', '--file', 'y.zip'])).toMatchObject({
      apply: false,
      files: ['x.zip', 'y.zip'],
    });
    expect(
      parseTurnoverRevexpArgs(['--file', 'x.zip', '--apply', '--backup-file', 'b.jsonl']),
    ).toMatchObject({ apply: true, backupFile: 'b.jsonl' });
    expect(parseTurnoverRevexpArgs(['--restore', 'b.jsonl'])).toMatchObject({
      restore: 'b.jsonl',
    });
    expect(parseTurnoverRevexpArgs(['--restore', 'b.jsonl', '--file', 'x.zip'])).toHaveProperty(
      'error',
    );
    expect(parseTurnoverRevexpArgs(['--restore', 'b.jsonl', '--apply'])).toHaveProperty('error');
    for (const bad of [['--file'], ['--file', 'x.zip', '--limit', '-1'], ['--what', '1']]) {
      expect(parseTurnoverRevexpArgs(bad)).toHaveProperty('error');
    }
  });

  test('модель видит оборот по годам записанной карточки', async () => {
    const world = await setup([card('a', { inn: INN_A })], [
      release(YEAR, RELEASE_A, { [INN_A]: INCOME_A }),
    ]);
    await runTurnoverRevexp(world.deps, applyArgs());
    const view = describeCardForModel(await world.getCard('a'));
    expect(view).toContain(`${YEAR} - 708 000`);
    expect(view).not.toMatch(LONG_DIGIT_RUN);
  });

  test('курсор: файл 0o600, повтор продолжает после последнего id', async () => {
    const world = await setup([card('a', { inn: INN_A }), card('b', { inn: INN_B })], [
      release(YEAR, RELEASE_A, { [INN_A]: INCOME_A, [INN_B]: INCOME_B }),
    ]);
    const cursorFile = join(tempDir(), 'cursor.json');
    const first = await runTurnoverRevexp(world.deps, applyArgs({ cursorFile, limit: 1 }));
    expect(first).toMatchObject({ checked: 1, writtenCards: 1 });
    expect(JSON.parse(readFileSync(cursorFile, 'utf8'))).toEqual({ mode: 'apply', lastId: 'a' });
    expect(statSync(cursorFile).mode & MODE_BITS).toBe(PRIVATE_MODE);
    const second = await runTurnoverRevexp(world.deps, applyArgs({ cursorFile, limit: 1 }));
    expect(second).toMatchObject({ checked: 1, writtenCards: 1 });
    expect(world.asked.at(-1)).toEqual([INN_B]);
    expect(turnover(await world.getCard('b'))).toEqual([{ year: YEAR, rub: INCOME_B }]);
    await expect(runTurnoverRevexp(world.deps, args({ cursorFile }))).rejects.toThrow();
  });
});
