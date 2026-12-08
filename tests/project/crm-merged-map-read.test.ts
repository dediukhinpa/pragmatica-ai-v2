import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeTempDirs, tempDir } from '@business-ai/testing';
import { runSupplierCrmPass, type CrmMergedEntry } from '../../src/agents/suppliers/crm-sync';
import { LEGAL_ENTITIES_FIELD } from '../../src/agents/suppliers/crm-sync-apply';
import {
  EXIT_INCOMPLETE,
  EXIT_OK,
  crmSyncWordPath,
  parseCrmSyncArgs,
  runCrmSyncCommand,
  writeCrmSyncReport,
} from '../../src/background-crm-sync';
import {
  CrmMergedMapError,
  parseCrmMergedMap,
  readCrmMergedMap,
  type CrmMergedMap,
} from '../../src/crm-merged-map-read';
import { buildCrmUnmatchedReport } from '../../src/crm-suppliers-unmatched';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import type { CrmSupplierCompany } from '../../src/kit/ports/crm-suppliers';
import { OPTIONS, allCards, build, company, seed } from '../agents/suppliers-crm-sync-support';
import { INN_ALPHA, INN_BETA, INN_GAMMA } from '../agents/suppliers-support';

/**
 * patch-137: компании Bitrix24 без карточки - юрлица карточек, файл слитых при чистке 26.11
 * (`--merged-map`), новые карточки и Word. Данные синтетические.
 */

afterAll(removeTempDirs);

type World = ReturnType<typeof build>;

/** Оставшаяся после чистки карточка: другой ИНН, тип «прочий» от разметки patch-136. */
async function remainingCard(
  world: World,
  extra: Partial<SupplierCard> = {},
): Promise<SupplierCard> {
  const card = await seed(world, { name: 'Альфа Сувенир', inn: INN_ALPHA, statuses: ['other'] });
  return world.suppliers.saveCard({ ...card, ...extra }, { expectedUpdatedAt: card.updatedAt });
}

/** Компания Bitrix24, которой нет среди карточек (её дубль удалили при чистке). */
function lostCompany(extra: Partial<CrmSupplierCompany> = {}): CrmSupplierCompany {
  return company(7, 1, {
    title: 'Бета Подарки',
    inn: INN_BETA,
    director: 'Тестов Руководитель',
    profile: { supplierType: 'действующий', foundedYear: '2010', productionCity: 'Тестоград' },
    ...extra,
  });
}

function entry(remainingId: string | null, extra: Partial<CrmMergedEntry> = {}): CrmMergedEntry {
  const inns = [INN_GAMMA, INN_BETA];
  return { deletedId: '501', inns, name: 'Бета Подарки', remainingId, ...extra };
}

describe('чтение файла слитых', () => {
  test('пять колонок, несколько ИНН через запятую, пометки', () => {
    const text =
      `501\t${INN_GAMMA},${INN_BETA}\tБета Подарки\t42\t\n` +
      '502\t\tБез ИНН\t43\t\n' +
      `503\t${INN_ALPHA}\tДвойная\t\tambiguous\n` +
      '504\t\tПропавшая\t\tno-remaining\n';
    const map = parseCrmMergedMap(text);
    expect(map.entries).toEqual([
      { deletedId: '501', inns: [INN_GAMMA, INN_BETA], name: 'Бета Подарки', remainingId: '42' },
      { deletedId: '502', inns: [], name: 'Без ИНН', remainingId: '43' },
      {
        deletedId: '503',
        inns: [INN_ALPHA],
        name: 'Двойная',
        remainingId: null,
        mark: 'ambiguous',
      },
      { deletedId: '504', inns: [], name: 'Пропавшая', remainingId: null, mark: 'no-remaining' },
    ]);
    expect(map).toMatchObject({ ambiguous: 1, noRemaining: 1 });
    expect(parseCrmMergedMap('').entries).toEqual([]);
  });

  test.each([
    ['четыре колонки', '501\t\tИмя\t42\n', 1],
    ['нечисловой удалённый id', `501\t\tИмя\t42\t\nабв\t\tИмя\t42\t\n`, 2],
    ['нечисловой оставшийся id', '501\t\tИмя\tx42\t\n', 1],
    ['неизвестная пометка', '501\t\tИмя\t\tmaybe\n', 1],
    ['пометка при оставшемся id', '501\t\tИмя\t42\tambiguous\n', 1],
    ['ИНН с пробелом', `501\t${INN_ALPHA}, ${INN_BETA}\tИмя\t42\t\n`, 1],
    ['пустая строка в середине', '501\t\tИмя\t42\t\n\n502\t\tИмя\t43\t\n', 2],
    ['нет перевода строки в конце', '501\t\tИмя\t42\t', 1],
  ])('кривая строка (%s) - отказ с номером строки, без содержимого', (_case, text, line) => {
    let caught: unknown;
    try {
      parseCrmMergedMap(text);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CrmMergedMapError);
    expect((caught as CrmMergedMapError).line).toBe(line);
    expect((caught as CrmMergedMapError).message).not.toContain('Имя');
  });

  test('файл с правами шире 600 не читается', () => {
    const path = join(tempDir(), 'merged-map.tsv');
    writeFileSync(path, '501\t\tИмя\t42\t\n', { mode: 0o644 });
    chmodSync(path, 0o644);
    expect(() => readCrmMergedMap(path)).toThrow('chmod 600');
    chmodSync(path, 0o600);
    expect(readCrmMergedMap(path).entries).toHaveLength(1);
  });
});

describe('привязка по файлу слитых', () => {
  test('ИНН компании - один из ИНН строки: пустые поля, юрлицо и тип в карточке', async () => {
    const world = build();
    const kept = await remainingCard(world);
    world.crm.set(lostCompany());
    const result = await runSupplierCrmPass(world.deps, {
      ...OPTIONS,
      mergedMap: [entry(kept.id)],
    });
    expect(result).toMatchObject({ created: 0, enriched: 1, boundMerged: 1, disputed: 0 });
    const after = await world.suppliers.getCard(kept.id);
    expect(after).toMatchObject({
      name: 'Альфа Сувенир',
      inn: INN_ALPHA,
      statuses: ['active'],
      foundedYear: 2010,
      productionCity: 'Тестоград',
      legalEntities: [{ name: 'Бета Подарки', inn: INN_BETA }],
    });
    // Руководитель из реквизитов другого юрлица в карточку не пишется.
    expect(after?.directorName).toBeUndefined();
    expect(result.items[0]).toMatchObject({ via: 'merged', supplierId: kept.id, inn: INN_BETA });
    expect(result.items[0]?.fields).toContain(LEGAL_ENTITIES_FIELD);
    expect(await allCards(world)).toHaveLength(1);
  });

  test('несколько ИНН в строке: совпал второй, название в файле другое', async () => {
    const world = build();
    const kept = await remainingCard(world);
    world.crm.set(lostCompany());
    const result = await runSupplierCrmPass(world.deps, {
      ...OPTIONS,
      mergedMap: [entry(kept.id, { name: 'Прежнее Название Дубля' })],
    });
    expect(result).toMatchObject({ boundMerged: 1, created: 0 });
  });

  test('ночью без файла: по связи и юрлицу, расхождения ИНН нет', async () => {
    const world = build();
    const kept = await remainingCard(world);
    world.crm.set(lostCompany());
    await runSupplierCrmPass(world.deps, { ...OPTIONS, mergedMap: [entry(kept.id)] });
    const first = await world.suppliers.getCard(kept.id);
    world.clock.advance(60_000);
    const nightly = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(nightly).toMatchObject({ unchanged: 1, linkMismatch: 0, created: 0, enriched: 0 });
    expect(await world.suppliers.getCard(kept.id)).toEqual(first);
  });

  test('без связи, по юрлицу карточки: реквизиты не перезаписаны', async () => {
    const world = build();
    const kept = await remainingCard(world, {
      legalEntities: [{ name: 'Бета Подарки', inn: INN_BETA }],
    });
    world.crm.set(lostCompany());
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(result).toMatchObject({ created: 0, boundLegalEntity: 1, enriched: 1 });
    const after = await world.suppliers.getCard(kept.id);
    expect(after).toMatchObject({ inn: INN_ALPHA, foundedYear: 2010 });
    expect(after?.legalEntities).toHaveLength(1);
  });

  test('по точному названию, если у строки и компании нет общего ИНН', async () => {
    const world = build();
    const kept = await remainingCard(world);
    const { inn: _inn, ...withoutInn } = lostCompany();
    world.crm.set(withoutInn);
    const result = await runSupplierCrmPass(world.deps, {
      ...OPTIONS,
      mergedMap: [entry(kept.id, { inns: [INN_GAMMA], name: '«БЕТА ПОДАРКИ»' })],
    });
    expect(result).toMatchObject({ boundMerged: 1, created: 0 });
    expect((await world.suppliers.getCard(kept.id))?.legalEntities).toEqual([
      { name: 'Бета Подарки' },
    ]);
  });

  test.each([
    ['две строки - разные оставшиеся карточки', 'two', 'merged_ambiguous'],
    ['пометка ambiguous', 'ambiguous', 'merged_ambiguous'],
    ['пометка no-remaining', 'no-remaining', 'merged_no_card'],
    ['оставшейся карточки нет в базе', 'gone', 'merged_no_card'],
  ] as const)('%s - спорные, ничего не записано', async (_case, kind, reason) => {
    const world = build();
    const kept = await remainingCard(world);
    const other = await seed(world, { name: 'Гамма Принт', inn: INN_GAMMA });
    const map: Record<typeof kind, CrmMergedEntry[]> = {
      two: [entry(kept.id), entry(other.id, { deletedId: '502' })],
      ambiguous: [entry(null, { mark: 'ambiguous' })],
      'no-remaining': [entry(null, { mark: 'no-remaining' })],
      gone: [entry('999999')],
    };
    world.crm.set(lostCompany());
    const result = await runSupplierCrmPass(world.deps, { ...OPTIONS, mergedMap: map[kind] });
    expect(result).toMatchObject({ created: 0, enriched: 0, disputed: 1, ambiguous: 1 });
    expect(result.items[0]?.dispute).toBe(reason);
    expect(result.needsReview).toEqual(['7']);
    expect(await world.suppliers.getCard(kept.id)).toEqual(kept);
    expect(await allCards(world)).toHaveLength(2);
  });

  test('нет ни в базе, ни в файле: новая карточка со всеми полями и типом', async () => {
    const world = build();
    world.crm.set(lostCompany());
    const result = await runSupplierCrmPass(world.deps, { ...OPTIONS, mergedMap: [] });
    expect(result.created).toBe(1);
    const [card] = await allCards(world);
    expect(card).toMatchObject({
      name: 'Бета Подарки',
      inn: INN_BETA,
      statuses: ['active'],
      foundedYear: 2010,
      directorName: 'Тестов Руководитель',
    });
  });
});

describe('команда crm-suppliers-sync: --merged-map, числа и Word', () => {
  async function command(argv: string[], read: (path: string) => CrmMergedMap) {
    const args = parseCrmSyncArgs(argv);
    if ('error' in args) throw new Error(args.error);
    const world = build();
    const kept = await remainingCard(world);
    world.crm.set(lostCompany());
    world.crm.set(company(8, 2, { title: 'Новая Компания', inn: INN_GAMMA }));
    const printed: string[] = [];
    let runs = 0;
    const code = await runCrmSyncCommand(
      args,
      {
        runner: {
          run: async (options) => {
            runs += 1;
            return { status: 'done', result: await runSupplierCrmPass(world.deps, options) };
          },
        },
        write: () => undefined,
        readMergedMap: read,
      },
      (line) => printed.push(line),
    );
    return { code, printed: printed.join('\n'), runs, kept };
  }

  test('кривая строка файла: код 2, номер строки, проход не запускается', async () => {
    const outcome = await command(['--report', 'a.json', '--merged-map', 'm.tsv'], () =>
      parseCrmMergedMap('501\t\tИмя\t42\n'),
    );
    expect(outcome.code).toBe(EXIT_INCOMPLETE);
    expect(outcome.runs).toBe(0);
    expect(outcome.printed).toContain('строка 1');
  });

  test('пробный прогон: только числа по полям, без названий и значений', async () => {
    const outcome = await command(['--report', 'a.json', '--merged-map', 'm.tsv'], () => ({
      entries: [{ deletedId: '501', inns: [INN_BETA], name: 'Бета Подарки', remainingId: '0' }],
      ambiguous: 0,
      noRemaining: 0,
    }));
    expect(outcome.code).toBe(EXIT_OK);
    expect(outcome.printed).toContain('mergedMap.rows: 1');
    expect(outcome.printed).toContain('created: 1');
    expect(outcome.printed).toContain('disputed: 1');
    expect(outcome.printed).toContain('created.name: 1');
    for (const secret of ['Бета', 'Новая Компания', INN_BETA, INN_GAMMA, 'Тестоград']) {
      expect(outcome.printed).not.toContain(secret);
    }
  });

  test('Word: новые, привязанные и спорные; права 600', async () => {
    const world = build();
    const kept = await remainingCard(world);
    world.crm.set(lostCompany());
    world.crm.set(company(8, 2, { title: 'Новая Компания', inn: INN_GAMMA }));
    world.crm.set(company(9, 3, { title: 'Спорная', profile: {} }));
    const result = await runSupplierCrmPass(world.deps, {
      ...OPTIONS,
      dryRun: true,
      mergedMap: [
        entry(kept.id, { inns: [INN_BETA] }),
        { deletedId: '600', inns: [], name: 'Спорная', remainingId: null, mark: 'ambiguous' },
      ],
    });
    const report = buildCrmUnmatchedReport(result);
    const rows = report.sections.map((section) => section.table.rows.map((row) => row[1]));
    expect(rows).toEqual([['Новая Компания'], ['Бета Подарки'], [], ['Спорная']]);
    const path = join(tempDir(), 'crm', 'report.json');
    writeCrmSyncReport(path, result);
    expect(crmSyncWordPath(path)).toBe(path.replace('.json', '.docx'));
    expect(statSync(crmSyncWordPath(path)).mode & 0o777).toBe(0o600);
  });
});
