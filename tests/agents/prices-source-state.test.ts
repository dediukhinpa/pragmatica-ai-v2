import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryFileSource, MemoryScheduler } from '@business-ai/adapters';
import {
  readState,
  writeState,
  type FileEntry,
  type FileSource,
  type IdGenerator,
} from '@business-ai/core';
import { z } from 'zod';
import { runPriceDiskSync } from '../../src/agents/prices/price-disk-sync';
import {
  indexDisk,
  isArchivePath,
  judgeSource,
  type JudgeContext,
} from '../../src/agents/prices/price-source-state';
import type { PriceItem, PriceSourceState } from '../../src/kit/domain/models';
import { encode, buildFullPricesDeps, type FullPricesDeps } from './prices-support';

/** Признак «файла прайса нет на диске» (решение владельца 19.12, D9). Данные синтетические. */

let counter = 0;
const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };
const MTIME = 1_000;
const DATE = '2026-10-01T00:00:00.000Z';
const ROOT = 'produkciya';
const ANCHORS = ['один', 'два', 'три'];
const MAIL_FILE = 'mail:60/2026-01-01/price.xlsx';

const shaOf = (text: string): string => createHash('sha256').update(text).digest('hex');
const journalSchema = z.object({
  counts: z.record(z.number()),
  unresolved: z.array(
    z.object({
      file: z.string(),
      supplierId: z.string(),
      reason: z.string(),
      candidate: z.string(),
    }),
  ),
});

describe('признак источника прайса', () => {
  let deps: FullPricesDeps;
  let files: MemoryFileSource;
  let scheduler: MemoryScheduler;
  /** Номер карточки: у каждого файла своя, чтобы импорты не заменяли друг друга. */
  let supplier = 0;

  const put = (path: string, text: string): void => files.put(path, encode(text), MTIME);
  /** Положить файл на диск и записать его строки с ключом импорта по sha256. */
  async function seed(
    path: string,
    text: string,
    options: { hashKey?: boolean; product?: string; card?: string } = {},
  ): Promise<string> {
    put(path, text);
    return seedRows(path, text, options);
  }
  /** Только строки в базе (файла на диске нет или он уже другой). */
  async function seedRows(
    path: string,
    text: string,
    options: { hashKey?: boolean; product?: string; card?: string } = {},
  ): Promise<string> {
    supplier += 1;
    const supplierId = options.card ?? `s-${supplier}`;
    const item: PriceItem = {
      supplierId,
      productName: options.product ?? `Товар ${supplier}`,
      price: 10,
      currency: 'RUB',
      date: DATE,
      sourceFile: path,
    };
    const key =
      options.hashKey === false
        ? `owner-manual:${supplier}`
        : `price-import:${supplierId}:${shaOf(text)}`;
    await deps.prices.saveImport(supplierId, [item], key, { sourceFile: path });
    return supplierId;
  }
  const stateOf = async (supplierId: string): Promise<PriceSourceState | undefined> =>
    (await deps.prices.listBySupplier(supplierId))[0]?.sourceState;
  const pathOf = async (supplierId: string): Promise<string | undefined> =>
    (await deps.prices.listBySupplier(supplierId))[0]?.sourceFile;
  /** Один проход: «удалён» здесь может быть только кандидатом (нужны два прохода подряд). */
  const syncOnce = (): Promise<unknown> => runPriceDiskSync(deps, scheduler);
  /** Два прохода подряд: кандидат подтверждается. */
  const sync = async (): Promise<unknown> => {
    await syncOnce();
    return syncOnce();
  };

  beforeEach(async () => {
    deps = await buildFullPricesDeps();
    files = deps.files as MemoryFileSource;
    scheduler = new MemoryScheduler(ids);
    supplier = 0;
    // Якорные файлы: корень остаётся читаемым, пока тест убирает «свои» файлы.
    for (const name of ANCHORS) put(`${ROOT}/Якорь/${name}.csv`, `якорь,${name}`);
  });

  /** Контрольный источник: файл удалён без следа. Без пометки у него тест не доказывает ничего. */
  async function seedGone(): Promise<string> {
    const card = await seed(`${ROOT}/Контроль/Прайс контрольный 01.csv`, 'контроль,1');
    return card;
  }
  const dropGone = (): void => files.remove(`${ROOT}/Контроль/Прайс контрольный 01.csv`);

  test('удалён: файла нет ни по пути, ни по хэшу, ни под другим именем', async () => {
    const gone = await seed(`${ROOT}/Альфа/Прайс альфа.csv`, 'альфа,1');
    const stay = await seed(`${ROOT}/Бета/Прайс бета.csv`, 'бета,1');
    await sync();
    files.remove(`${ROOT}/Альфа/Прайс альфа.csv`);
    await sync();
    expect(await stateOf(gone)).toBe('deleted');
    // Файл на месте - пометки нет; цена и путь не тронуты.
    expect(await stateOf(stay)).toBeUndefined();
    expect((await deps.prices.listBySupplier(gone))[0]).toMatchObject({
      price: 10,
      sourceFile: `${ROOT}/Альфа/Прайс альфа.csv`,
    });
  });

  test('переименован в той же папке: путь обновлён, «удалён» не ставится', async () => {
    const control = await seedGone();
    const renamed = await seed(`${ROOT}/Гамма/Прайс гамма 2025.csv`, 'гамма,1');
    await sync();
    files.remove(`${ROOT}/Гамма/Прайс гамма 2025.csv`);
    put(`${ROOT}/Гамма/Новое имя.csv`, 'гамма,1');
    dropGone();
    await sync();
    expect(await stateOf(control)).toBe('deleted');
    expect(await stateOf(renamed)).toBeUndefined();
    expect(await pathOf(renamed)).toBe(`${ROOT}/Гамма/Новое имя.csv`);
  });

  test('перенесён в другую папку: путь обновлён, «удалён» не ставится', async () => {
    const control = await seedGone();
    const moved = await seed(`${ROOT}/Дельта/Прайс дельта.csv`, 'дельта,1');
    await sync();
    files.remove(`${ROOT}/Дельта/Прайс дельта.csv`);
    put(`${ROOT}/Эпсилон/Прайс дельта.csv`, 'дельта,1');
    dropGone();
    await sync();
    expect(await stateOf(control)).toBe('deleted');
    expect(await stateOf(moved)).toBeUndefined();
    expect(await pathOf(moved)).toBe(`${ROOT}/Эпсилон/Прайс дельта.csv`);
  });

  test('вернулся: файл снова на месте - пометка снимается', async () => {
    const card = await seed(`${ROOT}/Дзета/Прайс дзета.csv`, 'дзета,1');
    await sync();
    files.remove(`${ROOT}/Дзета/Прайс дзета.csv`);
    await sync();
    expect(await stateOf(card)).toBe('deleted');
    put(`${ROOT}/Дзета/Прайс дзета.csv`, 'дзета,1');
    await sync();
    expect(await stateOf(card)).toBeUndefined();
  });

  test('в архиве: тот же файл в папке «Архив» - пометка «в архиве», не «удалён»', async () => {
    const archived = await seed(`${ROOT}/Эта/Прайс эта.csv`, 'эта,1');
    const control = await seedGone();
    await sync();
    files.remove(`${ROOT}/Эта/Прайс эта.csv`);
    put(`${ROOT}/Эта/Архив/Прайс эта.csv`, 'эта,1');
    dropGone();
    await sync();
    expect(await stateOf(control)).toBe('deleted');
    expect(await stateOf(archived)).toBe('archived');
  });

  test('в архиве по имени: содержимое другое, имя то же - «в архиве»', async () => {
    const archived = await seed(`${ROOT}/Тета/Прайс тета.csv`, 'тета,1');
    await sync();
    files.remove(`${ROOT}/Тета/Прайс тета.csv`);
    put(`${ROOT}/Тета/Архив 2025/Прайс тета.csv`, 'тета,2');
    await sync();
    expect(await stateOf(archived)).toBe('archived');
  });

  test('диск недоступен: проход падает, признаки прежние', async () => {
    const card = await seed(`${ROOT}/Йота/Прайс йота.csv`, 'йота,1');
    await sync();
    files.remove(`${ROOT}/Йота/Прайс йота.csv`);
    await sync();
    expect(await stateOf(card)).toBe('deleted');
    // Диск вернулся, но тут же пропал: ни снять, ни поставить ничего нельзя.
    put(`${ROOT}/Йота/Прайс йота.csv`, 'йота,1');
    const down = async (): Promise<never> => {
      throw new Error('share unavailable');
    };
    deps.files = { ...files, list: down, changesSince: down } as unknown as FileSource;
    await expect(sync()).rejects.toThrow();
    expect(await stateOf(card)).toBe('deleted');
  });

  test('пустой список файлов: ничего не меняется (ни «удалён», ни снятие)', async () => {
    const card = await seed(`${ROOT}/Каппа/Прайс каппа.csv`, 'каппа,1');
    const other = await seed(`${ROOT}/Лямбда/Прайс лямбда.csv`, 'лямбда,1');
    await sync();
    files.remove(`${ROOT}/Каппа/Прайс каппа.csv`);
    await sync();
    expect(await stateOf(card)).toBe('deleted');
    // Сетевая папка отдала пустой список: «все файлы пропали» - это сбой, а не удаление.
    files.remove(`${ROOT}/Лямбда/Прайс лямбда.csv`);
    for (const name of ANCHORS) files.remove(`${ROOT}/Якорь/${name}.csv`);
    await sync();
    expect(await stateOf(card)).toBe('deleted');
    expect(await stateOf(other)).toBeUndefined();
  });

  test('пропал один из корней: его источники не трогаются, остальные считаются', async () => {
    const lost = await seed('sait/Мю/Прайс мю.csv', 'мю,1');
    await seed('sait/Мю/Другой.csv', 'мю,2');
    const gone = await seed(`${ROOT}/Ню/Прайс ню.csv`, 'ню,1');
    await seed(`${ROOT}/Ню/Остаётся.csv`, 'ню,3');
    await sync();
    files.remove('sait/Мю/Прайс мю.csv');
    files.remove('sait/Мю/Другой.csv');
    files.remove(`${ROOT}/Ню/Прайс ню.csv`);
    await sync();
    expect(await stateOf(gone)).toBe('deleted');
    expect(await stateOf(lost)).toBeUndefined();
  });

  test('корень обмелел: потеряно больше половины файлов - это сбой диска', async () => {
    const cards: string[] = [];
    for (let i = 0; i < 4; i += 1) cards.push(await seed(`zakupki/Кси/Прайс ${i}.csv`, `кси,${i}`));
    const gone = await seed(`${ROOT}/Омикрон/Прайс омикрон.csv`, 'омикрон,1');
    await seed(`${ROOT}/Омикрон/Остаётся.csv`, 'омикрон,2');
    await sync();
    files.remove('zakupki/Кси/Прайс 0.csv');
    files.remove('zakupki/Кси/Прайс 1.csv');
    files.remove('zakupki/Кси/Прайс 2.csv');
    files.remove(`${ROOT}/Омикрон/Прайс омикрон.csv`);
    await sync();
    expect(await stateOf(gone)).toBe('deleted');
    expect(await stateOf(cards[0] ?? '')).toBeUndefined();
  });

  test('источник из почты: нет на диске, но это не файл диска - пометки нет', async () => {
    const control = await seedGone();
    const mail = await seedRows(MAIL_FILE, 'письмо,1');
    await sync();
    dropGone();
    await sync();
    expect(await stateOf(control)).toBe('deleted');
    expect(await stateOf(mail)).toBeUndefined();
  });

  test('строка из чата и ручная запись без файла: пометки нет', async () => {
    const control = await seedGone();
    await deps.prices.saveImport(
      'chat-card',
      [{ supplierId: 'chat-card', productName: 'Из чата', price: 5, currency: 'RUB', date: DATE }],
      'chat-import',
    );
    await sync();
    dropGone();
    await sync();
    expect(await stateOf(control)).toBe('deleted');
    expect(await stateOf('chat-card')).toBeUndefined();
  });

  test('похожий файл под другим именем, сверки не было: не «удалён», пара в журнале', async () => {
    const control = await seedGone();
    const similar = await seed(`${ROOT}/Пи/Прайс Радуга 03.2026.csv`, 'пи,1');
    await sync();
    files.remove(`${ROOT}/Пи/Прайс Радуга 03.2026.csv`);
    put(`${ROOT}/Пи/Прайс Лист Радуга 14.12.2026.csv`, 'пи,9');
    dropGone();
    await sync();
    expect(await stateOf(control)).toBe('deleted');
    expect(await stateOf(similar)).toBeUndefined();
    const journal = await readState(deps.state, 'prices:disk-sync', 'source-state', journalSchema);
    expect(journal?.unresolved).toEqual([
      {
        file: `${ROOT}/Пи/Прайс Радуга 03.2026.csv`,
        supplierId: similar,
        reason: 'similar_name',
        candidate: `${ROOT}/Пи/Прайс Лист Радуга 14.12.2026.csv`,
      },
    ]);
  });

  test('в той же папке лежит чужой прайс без общих слов: прежний файл «удалён»', async () => {
    const gone = await seed(`${ROOT}/Ро/Каталог Радуга 2025.csv`, 'ро,1');
    await seed(`${ROOT}/Ро/Совсем другое.csv`, 'ро,2');
    await sync();
    files.remove(`${ROOT}/Ро/Каталог Радуга 2025.csv`);
    await sync();
    expect(await stateOf(gone)).toBe('deleted');
  });

  test('общие позиции с другим файлом той же карточки: не «удалён»', async () => {
    const card = 's-shared';
    const control = await seedGone();
    await seed(`${ROOT}/Сигма/Старый.csv`, 'сигма,1', { card, product: 'Болт М8' });
    await seedRows(`${ROOT}/Сигма/Свежий.csv`, 'сигма,2', { card: 's-other', product: 'Болт М8' });
    put(`${ROOT}/Сигма/Свежий.csv`, 'сигма,2');
    await sync();
    files.remove(`${ROOT}/Сигма/Старый.csv`);
    dropGone();
    // Тот же товар у соседнего файла той же папки, имена без общих слов.
    await sync();
    expect(await stateOf(control)).toBe('deleted');
    expect(await stateOf(card)).toBeUndefined();
  });

  test('хэш без ключа импорта найден в происхождении импортов: не «удалён»', async () => {
    const control = await seedGone();
    const card = await seed(`${ROOT}/Тау/Прайс тау.csv`, 'тау,1', { hashKey: false });
    await writeState(deps.state, 'prices:import-meta', `${card}:${shaOf('тау,1')}`, {
      source: 'disk',
      fileName: `${ROOT}/Тау/Прайс тау.csv`,
      notes: [],
    });
    await sync();
    files.remove(`${ROOT}/Тау/Прайс тау.csv`);
    put(`${ROOT}/Тау/Совсем иное имя.csv`, 'тау,1');
    dropGone();
    await sync();
    expect(await stateOf(control)).toBe('deleted');
    expect(await stateOf(card)).toBeUndefined();
  });

  test('строки без хэша и без следов файла: «удалён»', async () => {
    const card = await seed(`${ROOT}/Ипсилон/Прайс ипсилон.csv`, 'ипсилон,1', { hashKey: false });
    await seed(`${ROOT}/Ипсилон/Совсем другое.csv`, 'ипсилон,2');
    await sync();
    files.remove(`${ROOT}/Ипсилон/Прайс ипсилон.csv`);
    await sync();
    expect(await stateOf(card)).toBe('deleted');
  });

  test('удалён только на втором проходе подряд; возврат файла снимает пометку сразу', async () => {
    const gone = await seed(`${ROOT}/Омега/Прайс омега.csv`, 'омега,1');
    await syncOnce();
    files.remove(`${ROOT}/Омега/Прайс омега.csv`);
    // Первый проход без файла - кандидат: строки не помечаются.
    await syncOnce();
    expect(await stateOf(gone)).toBeUndefined();
    await syncOnce();
    expect(await stateOf(gone)).toBe('deleted');
    // Файл вернулся: пометка снимается в том же проходе.
    put(`${ROOT}/Омега/Прайс омега.csv`, 'омега,1');
    await syncOnce();
    expect(await stateOf(gone)).toBeUndefined();
  });

  test('кандидат сбрасывается, если между проходами файл вернулся', async () => {
    const card = await seed(`${ROOT}/Сигма/Прайс сигма.csv`, 'сигма,1');
    await syncOnce();
    files.remove(`${ROOT}/Сигма/Прайс сигма.csv`);
    await syncOnce();
    put(`${ROOT}/Сигма/Прайс сигма.csv`, 'сигма,1');
    await syncOnce();
    files.remove(`${ROOT}/Сигма/Прайс сигма.csv`);
    // Снова первый проход без файла: подряд двух не было.
    await syncOnce();
    expect(await stateOf(card)).toBeUndefined();
  });

  test('один путь у двух поставщиков: решение по паре, а не по пути', async () => {
    const path = `${ROOT}/Общая/Прайс общий.csv`;
    put(path, 'общий,1');
    const first = await seedRows(path, 'общий,1', { card: 'pair-a', product: 'Товар А' });
    const second = await seedRows(path, 'другое,2', { card: 'pair-b', product: 'Товар Б' });
    await deps.prices.setSourceStates([{ supplierId: first, sourceFile: path, state: 'deleted' }]);
    expect(await stateOf(first)).toBe('deleted');
    expect(await stateOf(second)).toBeUndefined();
    await deps.prices.setSourceStates([{ supplierId: second, sourceFile: path, state: 'archived' }]);
    expect(await stateOf(first)).toBe('deleted');
    expect(await stateOf(second)).toBe('archived');
  });

  test('повторный проход без изменений не пишет в базу', async () => {
    await seedGone();
    await sync();
    dropGone();
    await sync();
    const before = JSON.stringify(await deps.prices.listPriceSources());
    await sync();
    expect(JSON.stringify(await deps.prices.listPriceSources())).toBe(before);
  });

  test('импорт файла заново: новые строки без пометки', async () => {
    const card = await seed(`${ROOT}/Фи/Прайс фи.csv`, 'фи,1');
    await sync();
    files.remove(`${ROOT}/Фи/Прайс фи.csv`);
    await sync();
    expect(await stateOf(card)).toBe('deleted');
    await deps.prices.saveImport(
      card,
      [{ supplierId: card, productName: 'Новый', price: 11, currency: 'RUB', date: DATE }],
      'reimport',
      { sourceFile: `${ROOT}/Фи/Прайс фи.csv` },
    );
    expect(await stateOf(card)).toBeUndefined();
  });
});

describe('сверка одного источника (чистая часть)', () => {
  const entry = (path: string, hash = shaOf(path)): FileEntry => ({
    path,
    mtimeMs: MTIME,
    hash,
  });
  const context = (paths: string[], extra: Partial<JudgeContext> = {}): JudgeContext => ({
    disk: indexDisk(paths.map((path) => entry(path))),
    hashesOf: () => [],
    siblingsOf: () => [],
    productsOf: async () => [],
    isRecorded: () => false,
    ...extra,
  });
  const source = { sourceFile: `${ROOT}/А/Прайс.csv`, supplierId: 's', rows: 1 };

  test('архив определяется по папке, не по имени файла', () => {
    expect(isArchivePath(`${ROOT}/Архив/a.csv`)).toBe(true);
    expect(isArchivePath(`${ROOT}/Архив НЕ БРАТЬ/a.csv`)).toBe(true);
    expect(isArchivePath(`${ROOT}/А/Архив прайсов.csv`)).toBe(false);
    expect(isArchivePath(`${ROOT}/А/a.csv`)).toBe(false);
  });

  test('файл вне архива сильнее файла в архиве', async () => {
    const live = `${ROOT}/Б/Прайс.csv`;
    const verdict = await judgeSource(
      source,
      context([live, `${ROOT}/А/Архив/Прайс.csv`]),
    );
    expect(verdict).toEqual({ kind: 'unresolved', reason: 'same_name', candidate: live });
  });

  test('на месте по пути', async () => {
    expect(await judgeSource(source, context([source.sourceFile]))).toEqual({ kind: 'present' });
  });
});
