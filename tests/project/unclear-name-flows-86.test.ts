import { beforeEach, describe, expect, test } from 'bun:test';
import {
  MemoryAccessPolicy,
  MemoryBotFileRegistry,
  MemoryFileSource,
  MemoryIntakeStore,
  MemoryScheduler,
  MemoryTableExporter,
  createPgClient,
} from '@business-ai/adapters';
import type {
  ExportedFile,
  IdGenerator,
  TableFormat,
  TableSheet,
} from '@business-ai/core';

import { runPriceDiskSync } from '../../src/agents/prices/price-disk-sync';
import { answerPriceFileSupplier } from '../../src/agents/prices/answer-price-file-supplier';
import { exactNameMatches } from '../../src/agents/prices/disk-sync-file-name';
import { buildSupplierNameIndex } from '../../src/agents/shared/supplier-name-index';
import { createAutoSupplierCard } from '../../src/agents/suppliers/draft-card';
import { createSupplierFromAttachment } from '../../src/agents/suppliers/attachment-create';
import { exportSuppliers } from '../../src/agents/suppliers/export-suppliers';
import { issueSupplierUpdateForm } from '../../src/agents/suppliers/update-form-tool';
import { importSuppliersFile } from '../../src/agents/suppliers/import-suppliers-file';
import { prepareSupplierCardEdit } from '../../src/agents/suppliers/supplier-tools';
import { createSupplierCardService } from '../../src/agents/suppliers/card-approval';
import { runSupplierCrmPass } from '../../src/agents/suppliers/crm-sync';
import { matchSupplierHeaders } from '../../src/agents/suppliers/supplier-template';
import {
  FORM_CARDS_SHEET,
  normalizeFormText,
} from '../../src/agents/suppliers/update-form-layout';
import type { FormSheet } from '../../src/agents/suppliers/update-form-workbook';
import {
  buildPortfolioCardIndex,
  matchPortfolioSupplier,
} from '../../src/portfolio-match';
import { diskMaterialsOf } from '../../src/supplier-disk-materials';
import {
  ACTION_CONFIRM_SUPPLIER_CARD,
  ACTION_EXPORT_SUPPLIERS,
} from '../../src/kit/domain/access.owned';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { PostgresSupplierRepository } from '../../src/kit/adapters/postgres/supplier-repository';
import { hasUnclearName, type SupplierCard } from '../../src/kit/domain/supplier-card';
import type { SupplierRepository } from '../../src/kit/ports/repositories.owned';

import {
  RESPONSIBLE_THREAD,
  buildFullPricesDeps,
  encode,
  type FullPricesDeps,
} from '../agents/prices-support';
import { CTX } from '../agents/support';
import {
  INN_ALPHA,
  THREAD_A,
  USER_A,
  SwitchableAccess,
  buildSupplierWorld,
  lastShown,
  pressOf,
  turnContext,
  type SupplierWorld,
} from '../agents/suppliers-support';
import { OPTIONS, build, company, type World } from '../agents/suppliers-crm-sync-support';

/** Пакет 86, R2-R6: пометка «название надо уточнить» в файлах, правках, CRM и диске. */

const OLD = 'Бакалея 2026г';
const NEW = 'ООО Тейсти Стори';
const MARK_TEXT = 'название надо уточнить';

function card(id: string, name: string, extra: Partial<SupplierCard> = {}): SupplierCard {
  return {
    id,
    name,
    status: 'active',
    contacts: [],
    supplies: { categories: ['пледы'], brands: [], regions: [] },
    terms: {},
    notes: [],
    ...extra,
  };
}

/** Помеченная карточка из файла, переименованная сотрудником: старое имя - псевдоним. */
async function renamed(repo: SupplierRepository, id = 'sup-b'): Promise<SupplierCard> {
  const made = await repo.saveCard(card(id, OLD, { unclearName: OLD, source: 'file' }));
  return repo.saveCard({ ...made, name: NEW });
}

async function marked(repo: SupplierRepository, id = 'sup-b'): Promise<SupplierCard> {
  return repo.saveCard(
    card(id, OLD, { unclearName: OLD, source: 'file', inn: INN_ALPHA }),
  );
}

async function stored(repo: SupplierRepository, id = 'sup-b'): Promise<SupplierCard> {
  const found = await repo.getCard(id);
  if (found === null) throw new Error('карточки нет');
  return found;
}

describe('R5: псевдоним в поиске дублей и по имени', () => {
  async function contract(repo: SupplierRepository, prefix: string): Promise<void> {
    const alias = await renamed(repo, `${prefix}-a`);
    const found = await repo.findDuplicates({ name: OLD });
    expect(found.map((item) => [item.supplierId, item.reason])).toEqual([[alias.id, 'name']]);
    const made = await createAutoSupplierCard(
      repo,
      { name: OLD, nameOrigin: 'folder_or_file' },
      { userId: 'u', nowIso: '2026-12-22T00:00:00.000Z' },
    );
    expect(made).toMatchObject({ created: false, card: { id: alias.id, name: NEW } });
    // Настоящее название другой карточки сильнее псевдонима.
    await repo.saveCard(card(`${prefix}-real`, OLD));
    const both = await repo.findDuplicates({ name: OLD });
    expect(both.map((item) => item.supplierId)).toEqual([`${prefix}-real`]);
  }

  test('в памяти', async () => {
    await contract(new MemorySupplierRepository(), 'mem');
  });

  const url = process.env['TEST_DATABASE_URL'];
  test.skipIf(url === undefined)('на Postgres', async () => {
    const client = createPgClient({ url: url ?? '' });
    try {
      await client.query('DELETE FROM suppliers');
      await contract(new PostgresSupplierRepository(client), 'pg');
    } finally {
      await client.close();
    }
  });

  test('имя из файла без даты и индекс имён находят прежнее название, настоящее сильнее', () => {
    const alias = { id: 'a', name: NEW, unclearName: OLD };
    expect(exactNameMatches('Бакалея', [alias]).map((item) => item.id)).toEqual(['a']);
    const real = { id: 'r', name: 'Бакалея' };
    expect(exactNameMatches('Бакалея', [alias, real]).map((item) => item.id)).toEqual(['r']);
    const index = buildSupplierNameIndex([alias], { pastNames: true });
    expect(index.find(`прайс ${OLD}`).map((item) => item.id)).toEqual(['a']);
    // В свободном тексте (письма, реплики) прежнее название псевдонимом не служит.
    expect(buildSupplierNameIndex([alias]).find(`нужна ${OLD} срочно`)).toEqual([]);
  });

  test('портфолио: папка с прежним названием ведёт к той же карточке', () => {
    const index = buildPortfolioCardIndex([{ id: 'a', name: NEW, unclearName: OLD }]);
    const found = matchPortfolioSupplier(`${OLD}/каталог.pdf`, [], index);
    expect(found).toMatchObject({ kind: 'match', supplier: { id: 'a' } });
    expect(diskMaterialsOf([`${OLD}/каталог.pdf`], { name: NEW, unclearName: OLD })).toHaveLength(
      1,
    );
  });
});

describe('R5: синхронизация диска после переименования', () => {
  const FILE = 'Прайс_Бакалея__10.03.2026г..xlsx';
  const OTHER_DATE = 'Прайс_Бакалея__22.12.2026г..xlsx';
  let counter = 0;
  const ids: IdGenerator = { next: (prefix = 'id') => `${prefix}-${(counter += 1)}` };
  let deps: FullPricesDeps;
  let scheduler: MemoryScheduler;
  let version = 0;

  const put = (path: string): void => {
    version += 1;
    (deps.files as MemoryFileSource).put(
      path,
      encode(`Наименование,Цена\nБолт,${version}`),
      1_000 + version,
    );
  };
  const count = async (): Promise<number> => (await deps.suppliers.listPage(null, 100)).length;

  async function scenario(repo: SupplierRepository | undefined, folder: string): Promise<void> {
    deps = await buildFullPricesDeps();
    if (repo !== undefined) deps.suppliers = repo;
    scheduler = new MemoryScheduler(ids);
    await runPriceDiskSync(deps, scheduler);
    put(`${folder}/${FILE}`);
    await runPriceDiskSync(deps, scheduler);
    const before = (await deps.suppliers.listPage(null, 100)).find(
      (item) => item.name !== NEW && item.unclearName !== undefined,
    );
    const target =
      before === undefined
        ? await renamed(deps.suppliers)
        : await deps.suppliers.saveCard({
            ...(await stored(deps.suppliers, before.id)),
            name: NEW,
          });
    const total = await count();
    for (const path of [`${folder}/${FILE}`, `${folder}/${OTHER_DATE}`]) {
      put(path);
      const result = await runPriceDiskSync(deps, scheduler);
      expect(result).toMatchObject({ enqueued: 1, suppliersCreated: 0, suppliersAsked: 0 });
      const queued = await scheduler.claimDue(new Date('2100-01-01T00:00:00Z'));
      expect(queued.at(-1)?.payload).toContain(`supplierId=${target.id}`);
    }
    expect(await count()).toBe(total);
    const after = await stored(deps.suppliers, target.id);
    expect(after.name).toBe(NEW);
    expect(hasUnclearName(after)).toBe(false);
  }

  test('папка поставщика с прежним названием', async () => {
    await scenario(undefined, `produkciya/${OLD}`);
  });

  test('раздел каталога: остаётся только имя файла', async () => {
    await scenario(undefined, 'produkciya/2_Продукты');
  });

  const url = process.env['TEST_DATABASE_URL'];
  test.skipIf(url === undefined)('то же на Postgres', async () => {
    const client = createPgClient({ url: url ?? '' });
    try {
      for (const folder of [`produkciya/${OLD}`, 'produkciya/2_Продукты']) {
        await client.query('DELETE FROM suppliers');
        await scenario(new PostgresSupplierRepository(client), folder);
      }
    } finally {
      await client.close();
    }
  });
});

describe('R6: пометка при автосоздании', () => {
  const context = { userId: 'u', nowIso: '2026-12-22T00:00:00.000Z' };
  const make = async (
    extra: Omit<Parameters<typeof createAutoSupplierCard>[1], 'name'>,
    name = 'Бакалея',
  ): Promise<SupplierCard> =>
    (await createAutoSupplierCard(new MemorySupplierRepository(), { name, ...extra }, context))
      .card;

  test('имя из папки или файла без реквизитов помечается', async () => {
    expect((await make({ nameOrigin: 'folder_or_file' })).unclearName).toBe('Бакалея');
    // Неверный ИНН отброшен - следов компании нет.
    const bad = await make({ nameOrigin: 'folder_or_file', inn: '123' });
    expect(bad.unclearName).toBe('Бакалея');
  });

  test('ИНН, сайт, контакт, шапка или сотрудник - без пометки', async () => {
    for (const extra of [
      { nameOrigin: 'folder_or_file' as const, inn: INN_ALPHA },
      { nameOrigin: 'folder_or_file' as const, website: 'bakaleya.example.ru' },
      { nameOrigin: 'folder_or_file' as const, email: 'a@bakaleya.example.ru' },
      { nameOrigin: 'document' as const },
      { nameOrigin: 'employee' as const },
    ]) {
      expect((await make(extra)).unclearName).toBeUndefined();
    }
  });

  test('диск: папка помечается, шапка с юрформой - нет', async () => {
    const deps = await buildFullPricesDeps();
    let n = 0;
    const scheduler = new MemoryScheduler({ next: (prefix = 'id') => `${prefix}-${(n += 1)}` });
    await runPriceDiskSync(deps, scheduler);
    const files = deps.files as MemoryFileSource;
    files.put('produkciya/Лютик/прайс.csv', encode('Наименование,Цена\nБолт,1'), 1_000);
    files.put(
      'produkciya/Василёк/прайс.csv',
      encode('ООО «Незабудка»\nНаименование,Цена\nБолт,2'),
      1_000,
    );
    await runPriceDiskSync(deps, scheduler);
    const all = await deps.suppliers.listPage(null, 100);
    expect(all.find((item) => item.name === 'Лютик')?.unclearName).toBe('Лютик');
    const header = all.find((item) => item.name.includes('Незабудка'));
    expect(header).toBeDefined();
    expect(header?.unclearName).toBeUndefined();
  });

  test('согласие на имя из файла - помечается, своё название - нет', async () => {
    for (const [said, expected] of [
      ['Ежедневники', 'Ежедневники'],
      ['Торговый дом Лютик', undefined],
    ] as const) {
      const deps = await buildFullPricesDeps();
      let n = 0;
      const scheduler = new MemoryScheduler({ next: (prefix = 'id') => `${prefix}-${(n += 1)}` });
      await runPriceDiskSync(deps, scheduler);
      (deps.files as MemoryFileSource).put(
        'produkciya/2_Разное/Ежедневники прайс.csv',
        encode('Наименование,Цена\nБолт,1'),
        1_000,
      );
      await runPriceDiskSync(deps, scheduler);
      const question = deps.chat.outbox.find((item) => item.threadId === RESPONSIBLE_THREAD);
      expect(question?.message?.text).toContain('Ежедневники');
      await answerPriceFileSupplier.execute(
        { file: 'Ежедневники прайс.csv', newSupplierName: said },
        deps,
        { ...CTX, threadId: RESPONSIBLE_THREAD, initiator: { kind: 'user', userId: 'u-boss' } },
      );
      const all = await deps.suppliers.listPage(null, 100);
      expect(all.find((item) => item.name === said)?.unclearName).toBe(expected);
    }
  });
});

class Recorder {
  sheets: TableSheet[] = [];
  async export(sheets: readonly TableSheet[], format: TableFormat, name: string) {
    this.sheets = [...sheets];
    const file: ExportedFile = await new MemoryTableExporter().export(sheets, format, name);
    return file;
  }
}

describe('R2: выгрузка и анкета', () => {
  let world: SupplierWorld;
  let exporter: Recorder;
  let books: FormSheet[][];

  beforeEach(async () => {
    world = buildSupplierWorld();
    world.deps.access = new SwitchableAccess();
    const access = new MemoryAccessPolicy();
    access.allow({ userId: USER_A, botId: 'prices', action: ACTION_EXPORT_SUPPLIERS });
    exporter = new Recorder();
    world.deps.tableExporter = exporter;
    books = [];
    world.deps.formWorkbook = {
      build: (sheets) => {
        books.push([...sheets]);
        return new Uint8Array([books.length]);
      },
    };
    await marked(world.suppliers);
    await world.suppliers.saveCard(card('sup-ok', 'ООО «Альфа»', { website: 'alfa.example.ru' }));
  });

  const load = async (tables: string[][][]): Promise<void> => {
    // Часы идут: иначе показ и правка карточки попадают в одно мгновение.
    world.clock.advance(60_000);
    world.parser.tables = tables;
    await importSuppliersFile(world.deps, {
      agentId: 'prices',
      threadId: THREAD_A,
      userId: USER_A,
      fileName: 'файл.xlsx',
      content: new Uint8Array([1]),
    });
  };
  const confirm = async (action: 'save' | 'update' = 'update'): Promise<void> => {
    const { token } = await lastShown(world.chat, THREAD_A, world.state);
    const outcome = await createSupplierCardService(world.deps).press(
      pressOf(token, USER_A, THREAD_A, action),
    );
    expect(outcome).toMatchObject({ kind: 'batch_done', failed: [] });
  };

  async function exported(): Promise<string[][]> {
    const context = turnContext(USER_A, THREAD_A);
    await exportSuppliers.execute({ fields: ['название', 'инн'] }, world.host, context);
    const [sheet] = exporter.sheets;
    return [
      [...(sheet?.columns ?? [])],
      ...(sheet?.rows ?? []).map((row) => row.map((cell) => String(cell ?? ''))),
    ];
  }

  test('в выгрузке отметка только у помеченной, колонка загрузкой не читается', async () => {
    const table = await exported();
    const [headers = [], ...rows] = table;
    const markAt = headers.indexOf('Пометка');
    expect(markAt).toBeGreaterThan(0);
    const marks = rows.map((row) => [row[headers.indexOf('Название')], row[markAt]]);
    expect(marks).toContainEqual([OLD, MARK_TEXT]);
    expect(marks).toContainEqual(['ООО «Альфа»', '']);
    expect([...(matchSupplierHeaders(headers)?.values() ?? [])]).not.toContain(markAt);
  });

  test('обратная загрузка: то же название пометку не снимает, новое снимает', async () => {
    const table = await exported();
    await load([table]);
    await confirm();
    expect(hasUnclearName(await stored(world.suppliers))).toBe(true);
    const nameAt = table[0]?.indexOf('Название') ?? -1;
    for (const row of table.slice(1)) if (row[nameAt] === OLD) row[nameAt] = NEW;
    await load([table]);
    await confirm();
    const after = await stored(world.suppliers);
    expect(after.name).toBe(NEW);
    expect(hasUnclearName(after)).toBe(false);
  });

  test('старая выгрузка после переименования прежнее название не возвращает', async () => {
    const table = await exported();
    const made = await stored(world.suppliers);
    await world.suppliers.saveCard({ ...made, name: NEW });
    await load([table]);
    await confirm();
    expect((await stored(world.suppliers)).name).toBe(NEW);
  });

  test('анкета: отметка в колонке, загрузка как раньше', async () => {
    const issue = async (): Promise<Map<string, string[][]>> => {
      await issueSupplierUpdateForm.execute(
        { onlyIncomplete: true },
        world.host,
        turnContext(USER_A, THREAD_A),
      );
      return new Map(
        (books.at(-1) ?? []).map((sheet) => [
          sheet.name,
          sheet.rows.map((cells) => cells.map((cell) => normalizeFormText(cell.text))),
        ]),
      );
    };
    const tables = await issue();
    const cards = tables.get(FORM_CARDS_SHEET) ?? [];
    const headers = cards[0] ?? [];
    const row = cards.find((cells) => cells[0] === 'sup-b') ?? [];
    expect(row[headers.indexOf('Пометка')]).toBe(MARK_TEXT);
    const other = cards.find((cells) => cells[0] === 'sup-ok') ?? [];
    expect(other[headers.indexOf('Пометка')]).toBe('');
    row[headers.indexOf('Сайт')] = 'bakaleya.example.ru';
    await load([...tables.values()]);
    await confirm('save');
    expect(hasUnclearName(await stored(world.suppliers))).toBe(true);
    const again = await issue();
    const next = again.get(FORM_CARDS_SHEET) ?? [];
    const target = next.find((cells) => cells[0] === 'sup-b') ?? [];
    target[next[0]?.indexOf('Название') ?? -1] = NEW;
    await load([...again.values()]);
    await confirm('save');
    expect(hasUnclearName(await stored(world.suppliers))).toBe(false);
  });
});

describe('R3: правка в чате', () => {
  let world: SupplierWorld;
  beforeEach(async () => {
    world = buildSupplierWorld();
    await marked(world.suppliers);
  });

  const edit = async (changes: Record<string, unknown>): Promise<string> => {
    const result = await prepareSupplierCardEdit.execute(
      { supplierId: 'sup-b', changes },
      world.host,
      turnContext(USER_A, THREAD_A),
    );
    expect(result.status).toBe('shown');
    const { token, text } = await lastShown(world.chat, THREAD_A);
    await world.service.press(pressOf(token, USER_A, THREAD_A, 'save'));
    return text;
  };

  test('другое поле пометку не снимает', async () => {
    await edit({ website: 'bakaleya.example.ru' });
    expect(hasUnclearName(await stored(world.suppliers))).toBe(true);
  });

  test('переименование снимает пометку, прежнее имя остаётся псевдонимом', async () => {
    await edit({ name: NEW });
    const after = await stored(world.suppliers);
    expect(hasUnclearName(after)).toBe(false);
    expect(after.unclearName).toBe(OLD);
  });

  test('то же название - подтверждение: сотрудник это видит, пометка снята', async () => {
    const text = await edit({ name: OLD });
    expect(text).toContain(MARK_TEXT);
    expect((await stored(world.suppliers)).unclearName).toBeUndefined();
  });
});

describe('R4: CRM', () => {
  let world: World;
  beforeEach(() => {
    world = build();
  });
  const only = async (): Promise<SupplierCard[]> => world.suppliers.searchCards({ limit: 10 });

  async function linked(extra: Partial<SupplierCard>): Promise<void> {
    await world.suppliers.saveCard(card('sup-b', OLD, extra));
    world.crm.set(company(1, 1, { title: OLD }));
    await runSupplierCrmPass(world.deps, OPTIONS);
    world.crm.set(company(1, 2, { title: NEW }));
  }

  test('помеченная связанная карточка получает название из CRM без вопроса', async () => {
    await linked({ unclearName: OLD });
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(result.conflicts).toBe(0);
    const [after, ...rest] = await only();
    expect(rest).toEqual([]);
    expect(after?.name).toBe(NEW);
    expect(after === undefined ? true : hasUnclearName(after)).toBe(false);
  });

  test('без пометки - прежнее поведение: расхождение, карточка не меняется', async () => {
    await linked({});
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(result.conflicts).toBe(1);
    expect((await only())[0]?.name).toBe(OLD);
  });

  test('компания с прежним названием дубль не заводит', async () => {
    await renamed(world.suppliers);
    world.crm.set(company(1, 1, { title: OLD }));
    const result = await runSupplierCrmPass(world.deps, OPTIONS);
    expect(result.created).toBe(0);
    expect((await only()).map((item) => item.name)).toEqual([NEW]);
  });
});

describe('R6: карточка из вложения и название из имени файла', () => {
  const FILE = 'Прайс_Тейсти Стори_каталог 01.12.2026.xlsx';
  const FROM_FILE = 'тейсти стори';

  async function attach(
    input: { name: string; inn?: string; sourceText?: string; messageText?: string },
    via: 'chat' | 'intake' = 'chat',
    file: string = FILE,
  ): Promise<SupplierCard | undefined> {
    const world = buildSupplierWorld();
    const access = new MemoryAccessPolicy();
    const context = turnContext(USER_A, THREAD_A);
    access.allow({ userId: USER_A, botId: context.agentId, action: ACTION_CONFIRM_SUPPLIER_CARD });
    world.deps.access = access;
    const botFiles = new MemoryBotFileRegistry({ clock: world.deps.clock });
    const intake = new MemoryIntakeStore();
    if (via === 'chat') botFiles.remember(THREAD_A, { botId: 1, fileId: 1, name: file });
    else await intake.put(THREAD_A, file, encode('a;b'));
    const host = { ...world.host, botFiles, intake };
    const out = await createSupplierFromAttachment.execute(input, host, context);
    expect(out.status).toBe('created');
    return (await world.suppliers.searchCards({ limit: 10 }))[0];
  }

  const unclear = (saved: SupplierCard | undefined): boolean =>
    saved !== undefined && hasUnclearName(saved);

  const HEADER = `Из вложений: ${FILE}\nПлед - 100 руб.`;

  test('название из имени файла ставит пометку (файл чата и принятый файл)', async () => {
    const input = { name: FROM_FILE, sourceText: HEADER };
    expect(unclear(await attach(input))).toBe(true);
    const csv = FILE.replace('.xlsx', '.csv');
    expect(unclear(await attach(input, 'intake', csv))).toBe(true);
  });

  test('название из текста документа или от сотрудника - без пометки', async () => {
    const inText = { name: FROM_FILE, sourceText: `${HEADER}\nКомпания «Тейсти Стори»` };
    expect(unclear(await attach(inText))).toBe(false);
    const said = { name: FROM_FILE, sourceText: HEADER, messageText: 'это Тейсти Стори' };
    expect(unclear(await attach(said))).toBe(false);
  });

  test('есть ИНН или форма юрлица - без пометки', async () => {
    const withInn = {
      name: FROM_FILE,
      inn: INN_ALPHA,
      sourceText: HEADER,
      messageText: `ИНН ${INN_ALPHA}`,
    };
    expect(unclear(await attach(withInn))).toBe(false);
    const file = 'ООО Тейсти Стори прайс.xlsx';
    const legal = { name: `ООО ${FROM_FILE}`, sourceText: `Из вложений: ${file}` };
    expect(unclear(await attach(legal, 'chat', file))).toBe(false);
  });

  test('название не из имени вложения - без пометки', async () => {
    const other = { name: 'Ромашка', sourceText: 'Из вложений: Ромашка.jpg' };
    expect(unclear(await attach(other))).toBe(false);
  });
});
