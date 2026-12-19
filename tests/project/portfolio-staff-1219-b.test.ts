import { beforeEach, describe, expect, test } from 'bun:test';
import { MemoryFileSource, type FixedClock } from '@business-ai/adapters';
import { MemoryRunLock, type RunLease, type RunLock } from '../../src/adapters/run-lock';
import { buildFullPricesDeps, encode, type FullPricesDeps } from '../agents/prices-support';
import type { DiskEntry, MaterialsDisk, SupplierFolder } from '../../src/portfolio-disk';
import {
  PORTFOLIO_LABEL,
  fieldState,
  isPortfolioFile,
  matchSupplierByFolders,
  runPortfolioSync,
  supplierFolderOf,
} from '../../src/portfolio-disk-sync';
import { runPortfolioFolderFill } from '../../src/portfolio-folder-fill';
import { parsePortfolioArgs, runPortfolioCommand } from '../../src/background-portfolio';
import { portfolioFileVerdict, selectPortfolioFiles } from '../../src/portfolio-select';

/**
 * Поток 78-B (19.12): привязка папка -> карточка по общему правилу, отбор файлов, режим
 * `portfolio-disk-fill --folder --supplier`. Только синтетические названия.
 */

const LINK_HOST = 'https://portal.test/disk/';
const BYTES_PER_MB = 1024 * 1024;

class FakeDisk implements MaterialsDisk {
  readonly folders = new Map<string, Map<string, number>>();
  uploads = 0;
  async list(folder: SupplierFolder): Promise<DiskEntry[] | null> {
    const files = this.folders.get(folder.tag);
    if (files === undefined) return null;
    return [...files].map(([name, size]) => ({ name, size, link: null }));
  }
  async upload(folder: SupplierFolder, name: string, bytes: Uint8Array): Promise<DiskEntry> {
    const files = this.folders.get(folder.tag) ?? new Map<string, number>();
    files.set(name, bytes.length);
    this.folders.set(folder.tag, files);
    this.uploads += 1;
    return { name, size: bytes.length, link: null };
  }
  async link(folder: SupplierFolder): Promise<string | null> {
    return this.folders.has(folder.tag) ? `${LINK_HOST}${folder.tag}` : null;
  }
}

let deps: FullPricesDeps;
let disk: FakeDisk;
let seq = 0;
const put = (path: string): void => {
  seq += 1;
  (deps.files as MemoryFileSource).put(path, encode(`содержимое ${seq}`), 1_000);
};
const syncDeps = () => ({
  files: deps.files,
  suppliers: deps.suppliers,
  disk,
  state: deps.state,
  clock: deps.clock,
});
const sync = (apply: boolean) => runPortfolioSync(syncDeps(), { apply, maxUploads: 50 });
const matchOf = async (path: string): Promise<string | null> => {
  const list = await deps.suppliers.listPage(null, 100);
  const cards = await deps.suppliers.getCards(list.map((item) => item.id));
  const all = cards.map((card) => ({ id: card.id, name: card.name, website: card.website }));
  return matchSupplierByFolders(path, [], all)?.id ?? null;
};
const addCard = async (id: string, name: string, website?: string): Promise<void> => {
  await deps.suppliers.upsert({ id, name });
  if (website === undefined) return;
  const card = await deps.suppliers.getCard(id);
  await deps.suppliers.saveCard({ ...card!, website });
};

beforeEach(async () => {
  deps = await buildFullPricesDeps();
  disk = new FakeDisk();
});

describe('привязка папки к карточке', () => {
  test('транслит, слитно и раздельно, пометки и даты в названии папки', async () => {
    await addCard('s-kol', 'Kolmar Group');
    await addCard('s-zen', 'Zenit Real');
    await addCard('s-sv', 'Компания Свет Лайн');
    await addCard('s-lot', 'Студия «Лото-Лото»');
    await addCard('s-wil', 'Merlinbird');
    const kolmar = 'produkciya/5 Еда/Колмар Групп_уточнять цены_17.07/Каталог.pdf';
    expect(await matchOf(kolmar)).toBe('s-kol');
    // Одно слово («Зенит» - «Zenit Real») само не привязывает: только сверка или «спорно» (п.6).
    expect(await matchOf('produkciya/Вязаные/Зенит_Вязаные изделия/Презентация.pdf')).toBeNull();
    expect(await matchOf('produkciya/Вязаные/Zenit Real/Презентация.pdf')).toBe('s-zen');
    expect(await matchOf('produkciya/Свет/СветЛайн/Презентация.pdf')).toBe('s-sv');
    expect(await matchOf('produkciya/Керамика_Лото-лото/Каталог.pdf')).toBe('s-lot');
    expect(await matchOf('produkciya/Блокноты/Мерлин берд/Каталог.pdf')).toBe('s-wil');
  });

  test('домен сайта карточки называет папку, имя файла - карточку без папки', async () => {
    await addCard('s-dom', 'ООО Северные Промыслы', 'https://www.kruzhok.ru/');
    await addCard('s-fil', 'Новая Мануфактура');
    expect(await matchOf('produkciya/Посуда/Кружок/Презентация.pdf')).toBe('s-dom');
    expect(await matchOf('produkciya/Разное/Каталог_Новая мануфактура_2026.pdf')).toBe('s-fil');
  });

  test('одного общего слова мало: групп, категория, часть названия того же алфавита', async () => {
    await addCard('s-kol', 'Kolmar Group');
    await addCard('s-ak', 'Академия металла');
    await addCard('s-bog', 'Посуда-Богемия');
    expect(await matchOf('produkciya/Групп/Каталог.pdf')).toBeNull();
    expect(await matchOf('produkciya/Академия/Каталог.pdf')).toBeNull();
    expect(await matchOf('produkciya/Посуда_Иванова/Каталог.pdf')).toBeNull();
  });

  test('две подходящие карточки - привязки нет; имя файла выбирает из двух', async () => {
    await addCard('s-a', 'Колмар Опт');
    await addCard('s-b', 'Колмар Север');
    expect(await matchOf('produkciya/Колмар/Каталог.pdf')).toBeNull();
    await addCard('s-lat', 'Stan');
    await addCard('s-cyr', 'СТАН');
    expect(await matchOf('produkciya/Стан/Каталог.pdf')).toBeNull();
    // Имя файла называет вторую карточку точнее.
    expect(await matchOf('produkciya/Колмар/Презентация_Колмар Север.pdf')).toBe('s-b');
  });

  test('папка и имя файла называют разные карточки - спорно', async () => {
    await addCard('s-a', 'Альтаир');
    await addCard('s-b', 'Борей');
    expect(await matchOf('produkciya/Альтаир/Презентация_Борей.pdf')).toBeNull();
    expect(await matchOf('produkciya/Альтаир/Презентация_Альтаир_2026.pdf')).toBe('s-a');
  });

  test('обратный случай: различные названия не склеиваются', async () => {
    await addCard('s-a', 'Альтаир');
    await addCard('s-lav', 'Лаванда');
    expect(await matchOf('produkciya/Альтор/Каталог.pdf')).toBeNull();
    expect(await matchOf('produkciya/Лавина/Каталог.pdf')).toBeNull();
  });
});

describe('отбор файлов', () => {
  test('PDF берётся по признаку портфолио, презентация - по расширению', () => {
    expect(isPortfolioFile('produkciya/Лотос/Аксессуары Brand Pro 2025.pdf')).toBe(true);
    expect(isPortfolioFile('produkciya/Лотос/Коллекция осень 2026.pdf')).toBe(true);
    expect(isPortfolioFile('produkciya/Лотос/Презентауия_Лотос.pdf')).toBe(false);
    expect(isPortfolioFile('produkciya/Лотос/Презентация_Лотос.pdf')).toBe(true);
    expect(isPortfolioFile('produkciya/Лотос/deck.pptx')).toBe(true);
    // Признак в имени папки файла тоже считается.
    expect(isPortfolioFile('produkciya/Лотос/Каталог/Осень 2026.pdf')).toBe(true);
  });

  test('PDF без признаков - «спорно», не загрузка; документы учёта - никогда', () => {
    const unclear = portfolioFileVerdict('produkciya/Лотос/Набор спецзаказов SET 2026.pdf');
    expect(unclear).toMatchObject({ take: false, doubtful: true });
    const never = [
      'Паспорт', 'СНИЛС', 'ИНН', 'Реквизиты', 'Счёт 15', 'Акт сверки', 'УПД', 'Выписка ЕГРЮЛ',
      'Устав', 'Доверенность', 'Лицензия', 'Свидетельство', 'Декларация', 'Контракт', 'Оферта',
      'Согласие', 'Резюме', 'Спецификация',
    ];
    for (const word of never) {
      for (const ext of ['pdf', 'pptx']) {
        const verdict = portfolioFileVerdict(`produkciya/Лотос/Каталог ${word}.${ext}`);
        expect(verdict).toMatchObject({ take: false });
        expect(verdict).not.toHaveProperty('doubtful');
      }
    }
    // Обратный случай: слова, содержащие корни документов, но не они сами.
    expect(isPortfolioFile('produkciya/Лотос/Каталог Практика актива.pdf')).toBe(true);
  });

  test('служебные документы, временные файлы и архивные папки не берутся', () => {
    const no = [
      'produkciya/Лотос/Сертификат дилера 2026.pdf',
      'produkciya/Лотос/Договор поставки.pdf',
      'produkciya/Лотос/Соглашение.pdf',
      'produkciya/Лотос/Прайс_2026.pdf',
      'produkciya/Лотос/Требования к макету.pdf',
      'produkciya/Лотос/Цвета.pdf',
      'produkciya/Лотос/Отчёт по выставке.pptx',
      'produkciya/Лотос/~$Презентация.pptx',
      'produkciya/Лотос/Архив/Презентация.pdf',
      'produkciya/Сертификаты 2026/Лотос/Презентация.pptx',
      'produkciya/Отчеты по Выставкам/Лотос/Презентация.pptx',
      'produkciya/Лотос/Презентация.docx',
    ];
    for (const path of no) expect(isPortfolioFile(path)).toBe(false);
  });

  test('корни zakupki и sait не берутся вовсе, даже презентации', () => {
    expect(isPortfolioFile('zakupki/Лотос/Презентация.pptx')).toBe(false);
    expect(isPortfolioFile('sait/Лотос/Каталог.pdf')).toBe(false);
    expect(isPortfolioFile('Zakupki/Лотос/Каталог.pdf')).toBe(false);
  });

  test('копия и старые годы отбрасываются, если есть оригинал и новая версия', () => {
    const dir = 'produkciya/Лотос';
    const verdicts = selectPortfolioFiles([
      `${dir}/Каталог 2025.pdf`,
      `${dir}/Каталог 2026.pdf`,
      `${dir}/Каталог 2026 - копия.pdf`,
      `${dir}/Презентация_01.02.24.pdf`,
      `${dir}/Презентация_11.03.2025.pdf`,
      `${dir}/Каталог одинокая копия - копия.pdf`,
      'produkciya/Другой/Каталог 2025.pdf',
    ]);
    const taken = (name: string) => verdicts.get(name)?.take;
    expect(taken(`${dir}/Каталог 2026.pdf`)).toBe(true);
    expect(taken(`${dir}/Каталог 2025.pdf`)).toBe(false);
    expect(taken(`${dir}/Каталог 2026 - копия.pdf`)).toBe(false);
    expect(taken(`${dir}/Презентация_11.03.2025.pdf`)).toBe(true);
    expect(taken(`${dir}/Презентация_01.02.24.pdf`)).toBe(false);
    // Копия без оригинала остаётся; та же страница в другой папке - отдельный файл.
    expect(taken(`${dir}/Каталог одинокая копия - копия.pdf`)).toBe(true);
    expect(taken('produkciya/Другой/Каталог 2025.pdf')).toBe(true);
  });
});

describe('сухой прогон: таблица по всем кандидатам', () => {
  test('взят, нет карточки, спорно и отказ - со своей причиной', async () => {
    await addCard('s-lot', 'ООО «Лотос»');
    await addCard('s-a', 'Колмар Опт');
    await addCard('s-b', 'Колмар Север');
    put('produkciya/Лотос/Каталог Аксессуары 2025.pdf');
    put('produkciya/Лотос/Аксессуары 2026.pdf');
    put('produkciya/Лотос/Сертификат.pdf');
    put('produkciya/Незнакомец/Каталог.pdf');
    put('produkciya/Колмар/Каталог.pdf');
    put('zakupki/Лотос/Презентация.pptx');
    const lines: string[] = [];
    const code = await runPortfolioCommand([], syncDeps(), (line) => lines.push(line));
    expect(code).toBe(0);
    const table = lines.join('\n');
    expect(table).toContain('взят\tООО «Лотос»');
    expect(table).toContain('спорно: PDF без признаков');
    expect(table).toContain('сертификат');
    expect(table).toContain('нет карточки');
    expect(table).toContain('спорно');
    expect(table).toContain('корень zakupki');
    expect(disk.uploads).toBe(0);
  });

  test('слабое совпадение: без модели «спорно», модель выбирает только из кандидатов', async () => {
    await addCard('s-ak', 'Академия металла');
    put('produkciya/Академия/Каталог.pdf');
    expect((await sync(false)).lines[0]).toMatchObject({ action: 'ambiguous' });
    const answers = ['1', '7', 'не знаю'];
    const judge = { choose: async () => answers.shift() ?? '0' };
    const picked = await runPortfolioSync(
      { ...syncDeps(), judge },
      { apply: false, maxUploads: 5 },
    );
    expect(picked.lines[0]).toMatchObject({ action: 'upload', supplier: 'Академия металла' });
    // Номер вне списка и текст - не привязка.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const bad = await runPortfolioSync({ ...syncDeps(), judge }, { apply: false, maxUploads: 5 });
      expect(bad.lines[0]).toMatchObject({ action: 'ambiguous' });
    }
  });
});

describe('portfolio-disk-fill --folder --supplier', () => {
  const folder = 'zakupki/Интересное/Модели';
  const fill = (apply: boolean, supplierId = 's-dar', maxUploads = 20, path = folder) =>
    runPortfolioFolderFill(syncDeps(), { folder: path, supplierId, apply, maxUploads });

  beforeEach(async () => {
    await addCard('s-dar', 'Дарра Один');
    await addCard('s-dar2', 'Дарра Два');
  });

  test('аргументы: оба обязательны, предел не больше 20', () => {
    expect(parsePortfolioArgs(['--folder=a/b'])).toHaveProperty('error');
    expect(parsePortfolioArgs(['--supplier=x'])).toHaveProperty('error');
    const tooMany = parsePortfolioArgs(['--folder=a/b', '--supplier=x', '--limit=21']);
    expect(tooMany).toHaveProperty('error');
    expect(parsePortfolioArgs(['--folder=a/b', '--supplier=x'])).toMatchObject({
      folder: { path: 'a/b', supplierId: 'x' },
      limit: 20,
    });
  });

  test('сухой прогон: список без загрузки и записи, привязка по папке а не по имени', async () => {
    put(`${folder}/Любое имя.pptx`);
    put(`${folder}/Прайс.pptx`);
    put(`${folder}/Вложенная/Файл.pptx`);
    put('zakupki/Другая/Файл.pptx');
    const result = await fill(false);
    expect(result).toMatchObject({ inFolder: 2, done: 0, remaining: 2 });
    expect(result.lines.every((line) => line.action === 'upload')).toBe(true);
    expect(disk.uploads).toBe(0);
    expect((await deps.suppliers.getCard('s-dar'))?.pragmatikaPortfolio).toBeUndefined();
  });

  test('не больше 20 за проход, повтор продолжает без дублей, ссылка один раз', async () => {
    for (let index = 0; index < 25; index += 1) put(`${folder}/Модель ${index}.pptx`);
    const first = await fill(true);
    expect(first).toMatchObject({ inFolder: 25, done: 20, doneNow: 20, remaining: 5 });
    expect(disk.uploads).toBe(20);
    const tag = supplierFolderOf({ id: 's-dar', name: 'Дарра Один' }).tag;
    expect((await deps.suppliers.getCard('s-dar'))?.pragmatikaPortfolio).toBe(
      `${PORTFOLIO_LABEL}: ${LINK_HOST}${tag}`,
    );
    const second = await fill(true);
    expect(second).toMatchObject({ inFolder: 25, done: 25, doneNow: 5, remaining: 0 });
    expect(disk.uploads).toBe(25);
    const third = await fill(true);
    expect(third).toMatchObject({ done: 25, doneNow: 0, remaining: 0 });
    expect(disk.uploads).toBe(25);
  });

  test('файл больше 50 МБ пропущен и назван, остальные грузятся', async () => {
    const big = new Uint8Array(51 * BYTES_PER_MB);
    (deps.files as MemoryFileSource).put(`${folder}/Большой.pptx`, big, 1);
    put(`${folder}/Малый.pptx`);
    const result = await fill(true);
    expect(result).toMatchObject({ inFolder: 2, done: 1, tooLarge: 1, remaining: 1 });
    expect(result.lines.find((line) => line.action === 'too_large')?.path).toContain('Большой');
  });

  test('заполненное портфолио не перезаписывается: чужой блокирует, своя остаётся', async () => {
    const card = await deps.suppliers.getCard('s-dar');
    await deps.suppliers.saveCard({ ...card!, pragmatikaPortfolio: 'см. сайт' });
    put(`${folder}/Модель.pptx`);
    const blocked = await fill(true);
    expect(blocked.lines[0]?.action).toBe('foreign_field');
    expect(disk.uploads).toBe(0);
    expect((await deps.suppliers.getCard('s-dar'))?.pragmatikaPortfolio).toBe('см. сайт');
    // Своя запись: файлы грузятся, текст поля прежний.
    const other = await deps.suppliers.getCard('s-dar2');
    const oldLink = `${PORTFOLIO_LABEL}: https://x.test/old`;
    await deps.suppliers.saveCard({ ...other!, pragmatikaPortfolio: oldLink });
    const own = await fill(true, 's-dar2');
    expect(own.doneNow).toBe(1);
    expect((await deps.suppliers.getCard('s-dar2'))?.pragmatikaPortfolio).toBe(
      `${PORTFOLIO_LABEL}: https://x.test/old`,
    );
  });

  test('список исключений: не грузятся и названы; нет в папке - ошибка до загрузки', async () => {
    put(`${folder}/Нужный.pptx`);
    put(`${folder}/Лишний.pptx`);
    const run = (exclude: string[]) =>
      runPortfolioFolderFill(syncDeps(), {
        folder,
        supplierId: 's-dar',
        apply: true,
        maxUploads: 20,
        exclude,
      });
    const wrong = await run(['Лишний.pptx', 'Опечатка.pptx']);
    expect(wrong.error).toContain('Опечатка.pptx');
    expect(disk.uploads).toBe(0);
    const ok = await run(['Лишний.pptx']);
    expect(ok).toMatchObject({ inFolder: 1, done: 1, excluded: 1, remaining: 0 });
    expect(ok.lines.find((line) => line.action === 'excluded')?.path).toContain('Лишний');
    expect(disk.uploads).toBe(1);
    expect(parsePortfolioArgs(['--exclude-file=x.txt'])).toHaveProperty('error');
  });

  test('нет карточки или папки - ошибка, ничего не сделано', async () => {
    put(`${folder}/Модель.pptx`);
    expect((await fill(true, 'нет-такой')).error).toContain('карточка');
    expect((await fill(true, 's-dar', 20, 'zakupki/Пустая')).error).toContain('нет файлов');
    expect((await fill(true, 's-dar', 20, 'zakupki/../x')).error).toContain('недопустим');
    expect(disk.uploads).toBe(0);
  });

  test('итог команды: в папке диска / загружено / осталось', async () => {
    put(`${folder}/Модель.pptx`);
    const lines: string[] = [];
    const code = await runPortfolioCommand(
      [`--folder=${folder}`, '--supplier=s-dar', '--apply'],
      syncDeps(),
      (line) => lines.push(line),
    );
    expect(code).toBe(0);
    expect(lines.at(-1)).toContain('в папке диска 1 / загружено 1 / осталось 0');
  });
});

describe('режим папки: правки по проверке (коммит 1)', () => {
  const folder = 'zakupki/Интересное/Модели';
  const fill = (apply: boolean) =>
    runPortfolioFolderFill(syncDeps(), { folder, supplierId: 's-dar', apply, maxUploads: 20 });

  beforeEach(async () => {
    await addCard('s-dar', 'Дарра Один');
  });

  test('берутся только бланки и портфолио, список расширений печатается', async () => {
    put(`${folder}/Модель.pptx`);
    put(`${folder}/Каталог.PDF`);
    put(`${folder}/Фото.jpg`);
    put(`${folder}/Расчёт.xlsx`);
    put(`${folder}/Договор.docx`);
    put(`${folder}/Архив.zip`);
    const result = await fill(false);
    expect(result.inFolder).toBe(3);
    expect(result.extensions).toContain('pptx');
    const skipped = result.lines.filter((line) => line.action === 'skipped');
    expect(skipped).toHaveLength(3);
    const lines: string[] = [];
    await runPortfolioCommand(
      [`--folder=${folder}`, '--supplier=s-dar'],
      syncDeps(),
      (line) => lines.push(line),
    );
    expect(lines.some((line) => line.includes('расширения') && line.includes('pptx'))).toBe(true);
  });

  test('второй запуск при идущем первом отклоняется, потом блокировка снята', async () => {
    put(`${folder}/Модель.pptx`);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upload = disk.upload.bind(disk);
    disk.upload = async (target, name, bytes) => {
      await gate;
      return upload(target, name, bytes);
    };
    const first = fill(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await fill(true);
    expect(second.error).toContain('уже идёт');
    release();
    expect((await first).doneNow).toBe(1);
    expect(disk.uploads).toBe(1);
    // Блокировка снята: следующий запуск идёт (файл уже сделан).
    expect((await fill(true)).error).toBeUndefined();
  });

  test('сбой на одном файле не роняет проход: остальные загружены, неудачный в итоге', async () => {
    put(`${folder}/А.pptx`);
    put(`${folder}/Б_сбой.pptx`);
    put(`${folder}/В.pptx`);
    const upload = disk.upload.bind(disk);
    disk.upload = async (target, name, bytes) => {
      if (name.includes('сбой')) throw new Error('сеть оборвалась');
      return upload(target, name, bytes);
    };
    const result = await fill(true);
    expect(result.error).toBeUndefined();
    expect(result.doneNow).toBe(2);
    expect(result.failed.map((item) => item.path)).toEqual([`${folder}/Б_сбой.pptx`]);
    expect(result.remaining).toBe(1);
    const lines: string[] = [];
    const code = await runPortfolioCommand(
      [`--folder=${folder}`, '--supplier=s-dar', '--apply'],
      syncDeps(),
      (line) => lines.push(line),
    );
    expect(code).not.toBe(0);
    expect(lines.some((line) => line.includes('Б_сбой.pptx') && line.includes('сеть'))).toBe(true);
  });
});

describe('правки по проверке (коммит 2)', () => {
  const pdf = 'produkciya/Академия/Каталог.pdf';

  test('п.3: «нет» модели запоминается по файлу и кандидатам, повтора вызова нет', async () => {
    await addCard('s-ak', 'Академия металла');
    put(pdf);
    let calls = 0;
    const judge = {
      choose: async () => {
        calls += 1;
        return '0';
      },
    };
    const run = () => runPortfolioSync({ ...syncDeps(), judge }, { apply: true, maxUploads: 5 });
    expect((await run()).lines[0]).toMatchObject({ action: 'ambiguous' });
    expect((await run()).lines[0]).toMatchObject({ action: 'ambiguous' });
    expect(calls).toBe(1);
    // Файл изменился - ответ спрашивается заново.
    put(pdf);
    await run();
    expect(calls).toBe(2);
    await run();
    expect(calls).toBe(2);
  });

  test('п.3: сбой модели не запоминается, сухой прогон не пишет состояние', async () => {
    await addCard('s-ak', 'Академия металла');
    put(pdf);
    let calls = 0;
    const judge = {
      choose: async () => {
        calls += 1;
        throw new Error('сеть');
      },
    };
    for (let tick = 0; tick < 2; tick += 1) {
      await runPortfolioSync({ ...syncDeps(), judge }, { apply: true, maxUploads: 5 });
    }
    expect(calls).toBe(2);
    const none = { choose: async () => '0' };
    await runPortfolioSync({ ...syncDeps(), judge: none }, { apply: false, maxUploads: 5 });
    let after = 0;
    const counting = { choose: async () => String((after += 1) * 0) };
    await runPortfolioSync({ ...syncDeps(), judge: counting }, { apply: true, maxUploads: 5 });
    expect(after).toBe(1);
  });

  test('п.4: ссылка дописывается следующим проходом, если не записалась', async () => {
    await addCard('s-lot', 'Лотос');
    put('produkciya/Лотос/Каталог.pdf');
    await sync(true);
    const written = await deps.suppliers.getCard('s-lot');
    expect(written?.pragmatikaPortfolio).toContain(PORTFOLIO_LABEL);
    // Запись ссылки потеряна: файл уже «сделан», поле пустое.
    await deps.suppliers.saveCard({ ...written!, pragmatikaPortfolio: undefined });
    const again = await sync(true);
    expect(again).toMatchObject({ alreadyDone: 1, uploaded: 0, fieldWritten: 1 });
    expect((await deps.suppliers.getCard('s-lot'))?.pragmatikaPortfolio).toContain('http');
    // Заполненное чужим текстом не перезаписывается.
    const card = await deps.suppliers.getCard('s-lot');
    await deps.suppliers.saveCard({ ...card!, pragmatikaPortfolio: 'вручную' });
    expect(await sync(true)).toMatchObject({ fieldWritten: 0 });
    expect((await deps.suppliers.getCard('s-lot'))?.pragmatikaPortfolio).toBe('вручную');
  });

  test('п.6: одно слово (часть названия, слово из скобок) не привязывает, целиком да', async () => {
    await addCard('s-rene', 'Rene Real');
    await addCard('s-al', 'Компания Вектор (Премьер, Ticle)');
    await addCard('s-kol', 'Колмар');
    expect(await matchOf('produkciya/Вязаные/Рене_Вязаные изделия/Презентация.pdf')).toBeNull();
    expect(await matchOf('produkciya/Разное/Премьер/Каталог.pdf')).toBeNull();
    expect(await matchOf('produkciya/Разное/Rene Real/Каталог.pdf')).toBe('s-rene');
    expect(await matchOf('produkciya/Разное/Колмар/Каталог.pdf')).toBe('s-kol');
    // Не уверенно, но и не потеряно: файл идёт в «спорно» со словами названия.
    const lines = (await sync(false)).lines;
    expect(lines.filter((line) => line.action === 'upload')).toHaveLength(0);
  });

  test('п.8: удалённый на Диске Б24 файл догружается с --recheck', async () => {
    await addCard('s-dar', 'Дарра Один');
    const folder = 'zakupki/Интересное/Модели';
    put(`${folder}/Модель.pptx`);
    const fill = (recheck: boolean) =>
      runPortfolioFolderFill(syncDeps(), {
        folder,
        supplierId: 's-dar',
        apply: true,
        maxUploads: 20,
        recheck,
      });
    expect((await fill(false)).doneNow).toBe(1);
    disk.folders.clear();
    const plain = await fill(false);
    expect(plain.lines[0]).toMatchObject({ action: 'done_before' });
    expect(disk.uploads).toBe(1);
    const checked = await fill(true);
    expect(checked.doneNow).toBe(1);
    expect(disk.uploads).toBe(2);
    // Файл на месте: повтор с --recheck ничего не грузит.
    expect((await fill(true)).lines[0]).toMatchObject({ action: 'present' });
    expect(disk.uploads).toBe(2);
    expect(parsePortfolioArgs(['--folder=a/b', '--supplier=x', '--recheck'])).toMatchObject({
      folder: { recheck: true },
    });
    expect(parsePortfolioArgs(['--recheck'])).toHaveProperty('error');
  });

  test('п.13: имена исключений сравниваются без учёта регистра и формы Юникода', async () => {
    await addCard('s-dar', 'Дарра Один');
    const folder = 'zakupki/Интересное/Модели';
    put(`${folder}/Модель Йод.pptx`);
    put(`${folder}/Другая.pptx`);
    const result = await runPortfolioFolderFill(syncDeps(), {
      folder,
      supplierId: 's-dar',
      apply: false,
      maxUploads: 20,
      exclude: ['модель и\u0306од.PPTX'],
    });
    expect(result.error).toBeUndefined();
    expect(result.excluded).toBe(1);
  });

  test('п.14: «Портфолио: <чужая ссылка>» не считается своим полем', () => {
    const link = 'https://portal.test/disk/abc';
    expect(fieldState(`${PORTFOLIO_LABEL}: ${link}`, link)).toBe('ours');
    expect(fieldState(`${PORTFOLIO_LABEL}: https://other.test/x`, link)).toBe('foreign');
    expect(fieldState(`${PORTFOLIO_LABEL}: https://other.test/x`, null)).toBe('ours');
    expect(fieldState('', link)).toBe('empty');
  });
});

describe('правки по проверке 79 (C1-C4)', () => {
  const pdf = 'produkciya/Академия/Каталог.pdf';
  const DAY_MS = 24 * 60 * 60 * 1000;

  test('C1: пустой, «не знаю», номер вне списка - сбой: повтор, затем пауза', async () => {
    await addCard('s-ak', 'Академия металла');
    put(pdf);
    for (const answer of ['', 'не знаю', '7', 'Ответ: 1 или 2']) {
      let calls = 0;
      const judge = {
        choose: async () => {
          calls += 1;
          return answer;
        },
      };
      const run = () => runPortfolioSync({ ...syncDeps(), judge }, { apply: true, maxUploads: 5 });
      await run();
      await run();
      expect(calls).toBe(2);
      await run();
      // Три неудачи подряд: файл не спрашивается, пока не прошла неделя.
      await run();
      expect(calls).toBe(3);
      (deps.clock as FixedClock).advance(8 * DAY_MS);
      await run();
      expect(calls).toBe(4);
      put(pdf);
    }
  });

  test('C1: явное «0» по-прежнему запоминается', async () => {
    await addCard('s-ak', 'Академия металла');
    put(pdf);
    let calls = 0;
    const judge = {
      choose: async () => {
        calls += 1;
        return '0';
      },
    };
    for (let tick = 0; tick < 3; tick += 1) {
      await runPortfolioSync({ ...syncDeps(), judge }, { apply: true, maxUploads: 5 });
    }
    expect(calls).toBe(1);
  });

  test('C2: тик и режим папки параллельно по одной карточке - одна загрузка', async () => {
    await addCard('s-lot', 'Лотос');
    put('produkciya/Лотос/Каталог.pdf');
    const lock = new MemoryRunLock();
    const upload = disk.upload.bind(disk);
    disk.upload = async (target, name, bytes) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return upload(target, name, bytes);
    };
    const withLock = { ...syncDeps(), lock };
    const [tick, fill] = await Promise.all([
      runPortfolioSync(withLock, { apply: true, maxUploads: 20 }),
      runPortfolioFolderFill(withLock, {
        folder: 'produkciya/Лотос',
        supplierId: 's-lot',
        apply: true,
        maxUploads: 20,
      }),
    ]);
    expect(disk.uploads).toBe(1);
    // Один из двух запусков отказан блокировкой.
    expect(tick.uploaded + fill.doneNow).toBe(1);
    expect(
      tick.lines.some((line) => line.action === 'busy') || fill.error?.includes('уже идёт'),
    ).toBeTruthy();
  });

  /** Блокировка, чьё продление отвергнуто: другой запуск уже мог её занять (N4). */
  const losingLock = (): RunLock => ({
    acquire: async (): Promise<RunLease> => ({
      renew: async () => false,
      release: async () => undefined,
    }),
  });
  const slowUpload = (): void => {
    const upload = disk.upload.bind(disk);
    disk.upload = async (target, name, bytes) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return upload(target, name, bytes);
    };
  };

  test('N4: потерянное продление - тик не грузит следующий файл', async () => {
    await addCard('s-lot', 'Лотос');
    put('produkciya/Лотос/Каталог.pdf');
    put('produkciya/Лотос/Презентация.pdf');
    slowUpload();
    const lost = { ...syncDeps(), lock: losingLock(), lockRenewMs: 5 };
    const result = await runPortfolioSync(lost, { apply: true, maxUploads: 20 });
    expect(disk.uploads).toBe(1);
    expect(result.lines.some((line) => line.reason?.includes('блокировка карточки потеряна')))
      .toBe(true);
  });

  test('N4: потерянное продление - режим папки не грузит следующий файл', async () => {
    await addCard('s-lot', 'Лотос');
    put('produkciya/Лотос/Каталог.pdf');
    put('produkciya/Лотос/Презентация.pdf');
    slowUpload();
    const lost = { ...syncDeps(), lock: losingLock(), lockRenewMs: 5 };
    const result = await runPortfolioFolderFill(lost, {
      folder: 'produkciya/Лотос',
      supplierId: 's-lot',
      apply: true,
      maxUploads: 20,
    });
    expect(disk.uploads).toBe(1);
    expect(result.lines.some((line) => line.reason?.includes('блокировка карточки потеряна')))
      .toBe(true);
  });

  test('N4: продление принято - оба файла загружаются', async () => {
    await addCard('s-lot', 'Лотос');
    put('produkciya/Лотос/Каталог.pdf');
    put('produkciya/Лотос/Презентация.pdf');
    slowUpload();
    const kept = { ...syncDeps(), lock: new MemoryRunLock(), lockRenewMs: 5 };
    await runPortfolioSync(kept, { apply: true, maxUploads: 20 });
    expect(disk.uploads).toBe(2);
  });

  test('C2: блокировка снимается при сбое загрузки', async () => {
    await addCard('s-lot', 'Лотос');
    put('produkciya/Лотос/Каталог.pdf');
    const lock = new MemoryRunLock();
    const upload = disk.upload.bind(disk);
    disk.upload = async () => {
      throw new Error('сеть');
    };
    const withLock = { ...syncDeps(), lock };
    await runPortfolioSync(withLock, { apply: true, maxUploads: 20 }).catch(() => undefined);
    disk.upload = upload;
    const again = await runPortfolioSync(withLock, { apply: true, maxUploads: 20 });
    expect(again.uploaded).toBe(1);
  });

  test('C3: ссылка без http:// в поле - чужая, не затирается', async () => {
    const link = 'https://portal.test/disk/abc';
    for (const text of ['Портфолио: www.site.ru/portfolio', 'Портфолио: drive.google.com/abc']) {
      expect(fieldState(text, link)).toBe('foreign');
      expect(fieldState(text, null)).toBe('foreign');
    }
    expect(fieldState(`${PORTFOLIO_LABEL}: ${link}`, link)).toBe('ours');
    await addCard('s-lot', 'Лотос');
    const card = await deps.suppliers.getCard('s-lot');
    await deps.suppliers.saveCard({ ...card!, pragmatikaPortfolio: 'Портфолио: www.site.ru/p' });
    put('produkciya/Лотос/Каталог.pdf');
    const result = await sync(true);
    expect(result.fieldWritten).toBe(0);
    expect(disk.uploads).toBe(0);
    expect((await deps.suppliers.getCard('s-lot'))?.pragmatikaPortfolio).toContain('www.site.ru');
  });

  test('C4: презентация со служебным именем - «спорно», обычная берётся', () => {
    const names = [
      'Карточка предприятия', 'Сканы документов директора', 'КП Лотос', 'Скрипт продаж',
      'Анкета поставщика', 'Обучение менеджеров',
    ];
    for (const name of names) {
      expect(portfolioFileVerdict(`produkciya/Лотос/${name}.pptx`)).toMatchObject({
        take: false,
        doubtful: true,
      });
    }
    expect(isPortfolioFile('produkciya/Лотос/Презентация Лотос.pptx')).toBe(true);
    expect(isPortfolioFile('produkciya/Лотос/Скандинавия.pptx')).toBe(true);
    expect(isPortfolioFile('produkciya/Лотос/Новая коллекция.pptx')).toBe(true);
  });
});
