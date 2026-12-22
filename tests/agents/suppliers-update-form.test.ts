import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  createSupplierCardService,
  supplierCardOutcomeText,
} from '../../src/agents/suppliers/card-approval';
import { cardFromFields, type SupplierCardFields } from '../../src/agents/suppliers/card-fields';
import { confirmSupplierRequest } from '../../src/agents/suppliers/card-decision';
import { cardFollowUps } from '../../src/agents/suppliers/card-follow-ups';
import {
  batchRequestSchema,
  pendingSupplierRequest,
} from '../../src/agents/suppliers/card-request';
import { SUPPLIER_BATCH_MAX_ROWS, SUPPLIER_BATCH_NAMESPACE } from '../../src/agents/suppliers/deps';
import {
  SupplierImportFailedError,
  importSuppliersFile,
} from '../../src/agents/suppliers/import-suppliers-file';
import {
  FORM_CARDS_SHEET,
  FORM_CODE_HEADER,
  FORM_CONTROL_HEADER,
  FORM_ID_HEADER,
  FORM_REMOVE_HEADER,
  normalizeFormText,
} from '../../src/agents/suppliers/update-form-layout';
import { issueSupplierUpdateForm } from '../../src/agents/suppliers/update-form-tool';
import type {
  FormSheet,
  FormWorkbookBuilder,
} from '../../src/agents/suppliers/update-form-workbook';
import {
  INN_ALPHA,
  INN_BETA,
  INN_BROKEN,
  INN_GAMMA,
  SCHEDULER_CONTEXT,
  SwitchableAccess,
  THREAD_A,
  USER_A,
  USER_B,
  buildSupplierWorld,
  lastShown,
  pressOf,
  turnContext,
  type SupplierWorld,
} from './suppliers-support';

/**
 * Анкета обновления базы поставщиков (доработки 01.12.2026, п.13): выдача файла, загрузка
 * заполненного, показ «было - станет» и запись только после подтверждения.
 */

const CONTEXT = { userId: 'u1', nowIso: '2026-05-01T10:00:00.000Z', source: 'chat' as const };
const PHONE = '+79001112233';
/** Файл крупнее предела вложения: сборщик-заглушка отдаёт его, чтобы проверить деление. */
const TOO_BIG_BYTES = 3 * 1024 * 1024;

/** Сборщик-заглушка: запоминает листы каждого файла. */
class RecordingWorkbook implements FormWorkbookBuilder {
  files: FormSheet[][] = [];
  /** Сколько карточек в одном файле считать слишком большим размером. */
  tooBigFrom = Number.POSITIVE_INFINITY;
  build(sheets: readonly FormSheet[]): Uint8Array {
    const sheet = sheets.find((item) => item.name === FORM_CARDS_SHEET);
    const cards = (sheet?.rows.length ?? 1) - 1;
    if (cards >= this.tooBigFrom) return new Uint8Array(TOO_BIG_BYTES);
    this.files.push([...sheets]);
    return new Uint8Array([this.files.length]);
  }
}

let world: SupplierWorld;
let workbook: RecordingWorkbook;
let right: SwitchableAccess;

beforeEach(async () => {
  world = buildSupplierWorld();
  workbook = new RecordingWorkbook();
  right = new SwitchableAccess();
  world.deps.access = right;
  world.deps.formWorkbook = workbook;
  await save('sup-1', {
    name: 'ООО «Альфа»',
    inn: INN_ALPHA,
    website: 'alfa.example.ru',
    statuses: ['active'],
    supplierKinds: ['branding'],
    categories: ['ручки', 'блокноты'],
    contacts: [
      { fullName: 'Иванов Иван', phone: PHONE, roles: ['director'], isPrimary: true },
      { fullName: 'Петров Пётр', email: 'petrov@alfa.example.ru' },
    ],
    locations: [{ kind: 'warehouse', city: 'Казань', address: 'ул. Складская, 5' }],
    materials: [
      { kind: 'presentation', ref: 'alfa/old.pdf', title: 'Каталог' },
      { kind: 'portfolio', ref: 'alfa/portfolio.pdf' },
    ],
    note: 'старая заметка',
  });
});

async function save(id: string, fields: SupplierCardFields): Promise<SupplierCard> {
  return world.suppliers.saveCard(cardFromFields(fields, CONTEXT, id));
}

async function stored(id = 'sup-1'): Promise<SupplierCard> {
  const card = await world.suppliers.getCard(id);
  if (card === null) throw new Error('карточки нет');
  return card;
}

type FormInput = Parameters<typeof issueSupplierUpdateForm.execute>[0];
const send = (input: FormInput = {}) =>
  issueSupplierUpdateForm.execute(input, world.host, turnContext(USER_A, THREAD_A));

/** Лист последнего (или указанного) файла таблицей строк, как её вернёт разбор документа. */
class Sheets {
  readonly tables = new Map<string, string[][]>();
  constructor(sheets: readonly FormSheet[]) {
    for (const sheet of sheets) {
      this.tables.set(
        sheet.name,
        sheet.rows.map((cells) => cells.map((cell) => normalizeFormText(cell.text))),
      );
    }
  }

  table(name: string): string[][] {
    const found = this.tables.get(name);
    if (found === undefined) throw new Error(`нет листа ${name}`);
    return found;
  }

  column(name: string, header: string): number {
    const index = this.table(name)[0]?.indexOf(header) ?? -1;
    if (index < 0) throw new Error(`нет колонки ${header}`);
    return index;
  }

  /** Строка данных листа (с единицы). */
  row(name: string, at: number): string[] {
    const found = this.table(name)[at];
    if (found === undefined) throw new Error(`нет строки ${at}`);
    return found;
  }

  get(name: string, at: number, header: string): string {
    return this.row(name, at)[this.column(name, header)] ?? '';
  }

  set(name: string, at: number, header: string, text: string): this {
    this.row(name, at)[this.column(name, header)] = text;
    return this;
  }
}

async function form(input: FormInput = {}): Promise<Sheets> {
  await send(input);
  return new Sheets(workbook.files.at(-1) ?? []);
}

async function load(sheets: Sheets, userId = USER_A, threadId = THREAD_A) {
  world.parser.tables = [...sheets.tables.values()];
  return importSuppliersFile(world.deps, {
    agentId: 'prices',
    threadId,
    userId,
    fileName: 'анкета.xlsx',
    content: new Uint8Array([1]),
  });
}

async function press(action: 'save' | 'update' | 'create' | 'edit' = 'save') {
  const { token } = await lastShown(world.chat, THREAD_A, world.state);
  return createSupplierCardService(world.deps).press(pressOf(token, USER_A, THREAD_A, action));
}

const lastText = (): string =>
  [...world.chat.outbox].reverse().find((item) => item.message !== undefined)?.message?.text ?? '';
const sentFiles = (): string[] =>
  world.chat.outbox.flatMap((item) => (item.file === undefined ? [] : [item.file.name]));

describe('выдача анкеты', () => {
  test('в файле id, карточка и записи; пустые поля выделены, служебные скрыты', async () => {
    const out = await send();
    expect(out).toMatchObject({ status: 'sent', suppliers: 1, files: 1 });
    expect(JSON.stringify(out)).not.toContain(PHONE);
    expect(JSON.stringify(out)).not.toContain('Альфа');
    expect(sentFiles()).toEqual(['Анкета поставщиков 2026-05-04.xlsx']);
    // patch-141: «Как заполнить» - первый лист, справочник колонок - последний.
    const [guide, cards, contacts, places, offers, reference] = workbook.files[0] ?? [];
    expect(cards?.columns.at(-1)?.hidden).toBe(true);
    expect(cards?.rows[1]?.[0]).toEqual({ text: 'sup-1', style: 'service' });
    const styles = new Map(
      (cards?.rows[0] ?? []).map((cell, index) => [cell.text, cards?.rows[1]?.[index]?.style]),
    );
    expect(styles.get('Сайт')).toBe('text');
    expect(styles.get('КПП')).toBe('empty');
    expect(styles.get('Новая заметка')).toBe('text');
    // Два контакта и заготовки недостающих ролей: владелец и ответственный.
    expect(contacts?.rows).toHaveLength(5);
    expect(places?.rows).toHaveLength(2);
    // Вид «нанесение» указан, предложений нет: одна заготовка.
    expect(offers?.rows.slice(1).map((row) => row[3]?.text)).toEqual(['нанесение']);
    expect(guide?.name).toBe('Как заполнить');
    expect(reference?.name).toBe('Справочник колонок');
  });

  test('тип по умолчанию, который никто не называл, показан пустым', async () => {
    await save('sup-2', { name: 'ООО «Бета»' });
    const sheets = await form({ query: 'бета' });
    expect(sheets.get(FORM_CARDS_SHEET, 1, 'Тип поставщика')).toBe('');
  });

  test('названные поля и листы сужают анкету, телефон выводит лист контактов', async () => {
    await send({ fields: ['сайт', 'телефон'] });
    const [, cards, ...rest] = workbook.files[0] ?? [];
    expect(cards?.rows[0]?.map((cell) => cell.text)).toEqual([
      FORM_ID_HEADER,
      'Название',
      'ИНН',
      'Сайт',
      FORM_CONTROL_HEADER,
    ]);
    expect(rest.map((sheet) => sheet.name)).toEqual(['Контакты', 'Справочник колонок']);
    await send({ sections: ['locations'] });
    expect(workbook.files[1]?.map((sheet) => sheet.name)).toEqual([
      'Как заполнить',
      FORM_CARDS_SHEET,
      'Адреса',
      'Справочник колонок',
    ]);
  });

  test('условия, только незаполненные и число сотрудника соблюдаются', async () => {
    await save('sup-2', { name: 'ООО «Бета»', supplierKinds: ['stock'] });
    await save('sup-3', { name: 'ООО «Гамма»', website: 'gamma.example.ru', inn: INN_GAMMA });
    expect((await send({ limit: 2 })).suppliers).toBe(2);
    expect((await send({ kind: 'stock' })).suppliers).toBe(1);
    expect((await send({ fields: ['сайт'], onlyIncomplete: true })).suppliers).toBe(1);
    await expect(send({ query: 'нет такого' })).rejects.toMatchObject({ code: 'not_found' });
  });

  test('предела в 50 нет: больше предела загрузки - несколько файлов без потерь', async () => {
    for (let index = 0; index < SUPPLIER_BATCH_MAX_ROWS; index += 1) {
      await save(`x-${index}`, { name: `Поставщик ${index}` });
    }
    const out = await send({ fields: ['сайт'] });
    expect(out).toMatchObject({ suppliers: SUPPLIER_BATCH_MAX_ROWS + 1, files: 2 });
    expect(sentFiles()[1]).toContain('часть 2 из 2');
    const ids = workbook.files.flatMap((file) =>
      (file[1]?.rows.slice(1) ?? []).map((row) => row[0]?.text),
    );
    expect(new Set(ids).size).toBe(SUPPLIER_BATCH_MAX_ROWS + 1);
    const parts = (await world.audit.list()).map((item) => item.details.split(' ')[0]);
    expect(parts).toEqual(['part=1/2', 'part=2/2']);
  });

  test('файл больше вложения чата делится; одна карточка не помещается - отказ', async () => {
    await save('sup-2', { name: 'ООО «Бета»' });
    workbook.tooBigFrom = 2;
    expect((await send()).files).toBe(2);
    workbook.tooBigFrom = 1;
    const sentBefore = sentFiles().length;
    await expect(send()).rejects.toMatchObject({ code: 'invalid_input' });
    expect(sentFiles()).toHaveLength(sentBefore);
  });

  test('без права, при сбое справочника и вне хода сотрудника файла нет', async () => {
    right.mode = 'deny';
    await expect(send()).rejects.toMatchObject({ code: 'access_denied' });
    right.mode = 'down';
    await expect(send()).rejects.toMatchObject({ code: 'access_denied' });
    world.deps.access = undefined;
    await expect(send()).rejects.toMatchObject({ code: 'access_denied' });
    await expect(
      issueSupplierUpdateForm.execute({}, world.host, SCHEDULER_CONTEXT),
    ).rejects.toThrow();
    expect(sentFiles()).toEqual([]);
    const results = (await world.audit.list()).map((item) => item.result);
    expect(results).toContain('denied');
    expect(results).toContain('unavailable');
    expect(results).not.toContain('ok');
  });

  test('в журнале числа, поля и имена условий, без значений; его сбой виден в логе', async () => {
    await send({ query: 'альфа' });
    const [entry] = await world.audit.list();
    expect(entry).toMatchObject({ action: 'suppliers.update_form', result: 'ok' });
    expect(entry?.actor).toBe(`user:${USER_A}`);
    expect(entry?.details).toContain('rows=1');
    expect(entry?.details).toContain('filters=query');
    expect(entry?.details.toLowerCase()).not.toContain('альфа');
    const events: string[] = [];
    world.deps.log = (event) => events.push(event);
    const append = spyOn(world.audit, 'append').mockRejectedValue(new Error('нет связи'));
    expect((await send({ limit: 1 })).status).toBe('sent');
    append.mockRestore();
    expect(events).toEqual(['supplier_update_form_audit_failed']);
  });
});

describe('загрузка анкеты', () => {
  test('нетронутая анкета ничего не меняет, запроса подтверждения нет', async () => {
    const before = await stored();
    expect(await load(await form())).toEqual({ kind: 'form_nothing' });
    expect(await stored()).toEqual(before);
    expect(await pendingSupplierRequest(world.state, THREAD_A)).toBeNull();
  });

  test('показ до записи; после «сохраняй» меняются только исправленные поля', async () => {
    const sheets = await form();
    sheets
      .set(FORM_CARDS_SHEET, 1, 'Сайт', 'new.example.ru')
      .set(FORM_CARDS_SHEET, 1, 'КПП', '770801001')
      .set(FORM_CARDS_SHEET, 1, 'Условия оплаты', 'отсрочка 14 дней');
    const before = await stored();
    expect((await load(sheets)).kind).toBe('form_shown');
    expect(lastText()).toContain('Сайт: было «alfa.example.ru», станет «new.example.ru»');
    expect(lastText()).toContain('КПП: было пусто, станет «770801001»');
    expect(await stored()).toEqual(before);
    expect(await press()).toMatchObject({ kind: 'batch_done', updated: 1, failed: [] });
    const after = await stored();
    expect(after).toMatchObject({ website: 'new.example.ru', kpp: '770801001' });
    expect(after.terms.payment).toBe('отсрочка 14 дней');
    expect(after.updatedBy).toBe(USER_A);
    expect(after.contacts).toEqual(before.contacts);
    expect(after.supplies).toEqual(before.supplies);
    expect(after.notes).toEqual(before.notes);
  });

  test('согласие и отмена словами через confirmSupplierRequest; данные запроса стёрты', async () => {
    const confirm = (decision: 'save' | 'cancel') =>
      confirmSupplierRequest.execute({ decision }, world.host, turnContext(USER_A, THREAD_A));
    const change = async (site: string): Promise<string> => {
      await load((await form()).set(FORM_CARDS_SHEET, 1, 'Сайт', site));
      return (await lastShown(world.chat, THREAD_A, world.state)).token;
    };
    const first = await change('one.example.ru');
    expect((await confirm('cancel')).status).toBe('cancelled');
    expect((await stored()).website).toBe('alfa.example.ru');
    world.clock.advance(1000);
    const second = await change('two.example.ru');
    expect((await confirm('save')).status).toBe('batch_done');
    expect((await stored()).website).toBe('two.example.ru');
    for (const token of [first, second]) {
      const raw = await world.state.get(SUPPLIER_BATCH_NAMESPACE, token);
      expect(JSON.stringify(raw)).not.toContain('example.ru');
    }
  });

  test('«создать» и «изменить» к анкете не подходят и ничего не пишут', async () => {
    await load((await form()).set(FORM_CARDS_SHEET, 1, 'Сайт', 'new.example.ru'));
    expect((await press('create')).kind).toBe('wrong_action');
    expect((await press('edit')).kind).toBe('wrong_action');
    expect((await stored()).website).toBe('alfa.example.ru');
    expect((await press('update')).kind).toBe('batch_done');
    expect((await stored()).website).toBe('new.example.ru');
  });

  test('пустая ячейка не стирает, «удалить» стирает, название и тип стереть нельзя', async () => {
    const sheets = await form();
    sheets
      .set(FORM_CARDS_SHEET, 1, 'ИНН', '')
      .set(FORM_CARDS_SHEET, 1, 'Сайт', ' Удалить ')
      .set(FORM_CARDS_SHEET, 1, 'Название', 'удалить')
      .set(FORM_CARDS_SHEET, 1, 'Тип поставщика', 'удалить');
    await load(sheets);
    expect(lastText()).toContain('Сайт: было «alfa.example.ru», станет пусто');
    expect(lastText()).toContain('название удалить нельзя');
    expect(lastText()).toContain('тип удалить нельзя');
    await press();
    const after = await stored();
    expect(after.website).toBeUndefined();
    expect(after).toMatchObject({
      name: 'ООО «Альфа»',
      inn: INN_ALPHA,
      statuses: ['active'],
    });
  });

  test('список и ссылки заменяются целиком, ссылки другого вида и названия остаются', async () => {
    const sheets = await form();
    sheets
      .set(FORM_CARDS_SHEET, 1, 'Виды товарных групп работы / производства', 'кружки')
      .set(FORM_CARDS_SHEET, 1, 'Презентации (ссылки)', 'alfa/old.pdf; alfa/new.pdf');
    await load(sheets);
    await press();
    const after = await stored();
    expect(after.supplies.categories).toEqual(['кружки']);
    expect(after.materials).toContainEqual({
      kind: 'presentation',
      ref: 'alfa/old.pdf',
      title: 'Каталог',
    });
    expect(after.materials).toContainEqual({ kind: 'presentation', ref: 'alfa/new.pdf' });
    expect(after.materials).toContainEqual({ kind: 'portfolio', ref: 'alfa/portfolio.pdf' });
  });

  test('неверное значение не стирает верное прежнее, остальные ячейки записываются', async () => {
    const sheets = await form();
    sheets
      .set(FORM_CARDS_SHEET, 1, 'ИНН', INN_BROKEN)
      .set(FORM_CARDS_SHEET, 1, 'НДС, %', 'сколько-то')
      .set(FORM_CARDS_SHEET, 1, 'КПП', '770801001');
    await load(sheets);
    expect(lastText()).toContain('«ИНН»: значение не принято');
    expect(lastText()).toContain('«НДС, %»: значение не принято');
    expect(lastText()).not.toContain(INN_BROKEN);
    await press();
    expect(await stored()).toMatchObject({ inn: INN_ALPHA, kpp: '770801001' });
  });

  test('устаревшее нетронутое значение не откатывает чужую правку', async () => {
    const sheets = await form();
    await world.suppliers.saveCard({ ...(await stored()), website: 'fresh.example.ru' });
    sheets.set(FORM_CARDS_SHEET, 1, 'КПП', '770801001');
    await load(sheets);
    expect(lastText()).not.toContain('Сайт');
    await press();
    expect(await stored()).toMatchObject({ website: 'fresh.example.ru', kpp: '770801001' });
  });

  test('поле изменили и сотрудник, и кто-то ещё: в показе предупреждение', async () => {
    const sheets = (await form()).set(FORM_CARDS_SHEET, 1, 'Сайт', 'mine.example.ru');
    await world.suppliers.saveCard({ ...(await stored()), website: 'fresh.example.ru' });
    await load(sheets);
    expect(lastText()).toContain('было «fresh.example.ru», станет «mine.example.ru»');
    expect(lastText()).toContain('«Сайт»: после выдачи анкеты это поле уже изменили');
  });

  test('карточку изменили после показа: запись не делается', async () => {
    await load((await form()).set(FORM_CARDS_SHEET, 1, 'Сайт', 'mine.example.ru'));
    world.clock.advance(1000);
    await world.suppliers.saveCard({
      ...(await stored()),
      website: 'fresh.example.ru',
      updatedAt: world.clock.now().toISOString(),
    });
    const outcome = await press();
    expect(outcome).toMatchObject({ updated: 0, failed: [{ row: 1, code: 'card_changed' }] });
    expect(supplierCardOutcomeText(outcome)).toContain('карточка 1:');
    expect((await stored()).website).toBe('fresh.example.ru');
  });

  test('неизвестный id не создаёт, строка без id с ИНН из базы - дубль, не создаётся', async () => {
    const sheets = await form();
    const table = sheets.table(FORM_CARDS_SHEET);
    const control = sheets.column(FORM_CARDS_SHEET, FORM_CONTROL_HEADER);
    for (const id of ['sup-missing', '']) {
      const copy = [...sheets.row(FORM_CARDS_SHEET, 1)];
      copy[0] = id;
      copy[control] = '';
      copy[sheets.column(FORM_CARDS_SHEET, 'Название')] = 'ООО «Новый»';
      table.push(copy);
    }
    expect((await load(sheets)).kind).toBe('form_nothing');
    expect(lastText()).toContain('карточек с такими id нет в базе: 1');
    // .12, п.1: строка без id - новый поставщик, но ИНН у неё от «Альфы» - не создаётся.
    expect(lastText()).toContain('похоже на существующего: «ООО «Альфа»», id sup-1');
    expect(await world.suppliers.listPage(null, 10)).toHaveLength(1);
  });

  test('повтор id и id чужой строки: строки пропущены, карточки целы', async () => {
    await save('sup-2', { name: 'ООО «Бета»', inn: INN_BETA });
    const twice = await form();
    const copy = [...twice.row(FORM_CARDS_SHEET, 1)];
    copy[twice.column(FORM_CARDS_SHEET, 'Название')] = 'ООО «Копия»';
    twice.table(FORM_CARDS_SHEET).push(copy);
    expect((await load(twice)).kind).toBe('form_nothing');
    expect(lastText()).toContain('id карточки повторяется');

    const swapped = await form();
    swapped.set(FORM_CARDS_SHEET, 1, FORM_ID_HEADER, 'sup-2');
    swapped.set(FORM_CARDS_SHEET, 2, FORM_ID_HEADER, 'sup-1');
    swapped.set(FORM_CARDS_SHEET, 1, 'КПП', '770801001');
    expect((await load(swapped)).kind).toBe('form_nothing');
    expect(lastText()).toContain('id не от этой строки');
  });

  test('без контрольной ячейки сразу другие название и ИНН: карточка не меняется', async () => {
    const sheets = await form();
    sheets
      .set(FORM_CARDS_SHEET, 1, FORM_CONTROL_HEADER, '')
      .set(FORM_CARDS_SHEET, 1, 'Название', 'ООО «Бета»')
      .set(FORM_CARDS_SHEET, 1, 'ИНН', INN_BETA);
    expect((await load(sheets)).kind).toBe('form_nothing');
    expect(lastText()).toContain('похоже на другого поставщика');
    // Одно новое название - обычное переименование.
    sheets.set(FORM_CARDS_SHEET, 1, 'ИНН', INN_ALPHA);
    expect((await load(sheets)).kind).toBe('form_shown');
  });

  test('похожий поставщик: предупреждение в показе, а появившийся позже не даёт записать', async () => {
    await save('sup-2', { name: 'ООО «Бета»' });
    const rename = async () => {
      const sheets = await form({ query: 'альфа' });
      return load(sheets.set(FORM_CARDS_SHEET, 1, 'Название', 'ООО «Бета»'));
    };
    await rename();
    expect(lastText()).toContain('станет похож на «ООО «Бета»»');
    await world.suppliers.saveCard(
      cardFromFields({ name: 'ООО «Бета»', inn: INN_BETA }, CONTEXT, 'sup-3'),
    );
    expect(await press()).toMatchObject({ failed: [{ row: 1, code: 'duplicate_appeared' }] });
    expect((await stored()).name).toBe('ООО «Альфа»');
  });

  test('заметка добавляется один раз, повторная загрузка ничего не меняет', async () => {
    const sheets = await form();
    sheets
      .set(FORM_CARDS_SHEET, 1, 'Новая заметка', 'звонили 04.05')
      .set(FORM_CARDS_SHEET, 1, 'Сайт', 'new.example.ru')
      .set('Контакты', 2, 'Должность', 'менеджер');
    await load(sheets);
    await press();
    expect((await stored()).notes.map((note) => note.text)).toEqual([
      'старая заметка',
      'звонили 04.05',
    ]);
    world.clock.advance(1000);
    expect((await load(sheets)).kind).toBe('form_nothing');
    expect(lastText()).not.toContain('Предупреждения');
  });
});

describe('записи: контакты, адреса, предложения', () => {
  test('правка, новая запись из заготовки и удаление', async () => {
    const sheets = await form();
    sheets
      .set('Контакты', 1, 'Телефон', '+7 900 555-66-77')
      .set('Контакты', 2, FORM_REMOVE_HEADER, 'удалить')
      .set('Контакты', 3, 'ФИО', 'Сидоров Семён')
      .set('Адреса', 1, 'Для перевозчика', 'График: 9:00-18:00')
      .set('Продукция и услуги', 1, 'Продукция или технология', 'тампопечать');
    expect(sheets.get('Контакты', 3, 'Роли контакта')).toBe('владелец');
    await load(sheets);
    expect(lastText()).toContain('Контакт «Иванов Иван», Телефон');
    expect(lastText()).toContain('Контакт: запись удаляется');
    await press();
    const after = await stored();
    expect(after.contacts).toEqual([
      expect.objectContaining({
        fullName: 'Иванов Иван',
        phone: '+79005556677',
        roles: ['director'],
        isPrimary: true,
      }),
      expect.objectContaining({ fullName: 'Сидоров Семён', roles: ['owner'] }),
    ]);
    expect(after.locations).toEqual([
      {
        kind: 'warehouse',
        city: 'Казань',
        address: 'ул. Складская, 5',
        schedule: '9:00-18:00',
      },
    ]);
    expect(after.offerings).toEqual([{ kind: 'branding', name: 'тампопечать' }]);
  });

  test('контакт с одним телефоном при повторной загрузке не дублируется', async () => {
    const sheets = await form();
    sheets.set('Контакты', 3, 'Телефон', '+7 900 555-66-77');
    expect((await load(sheets)).kind).toBe('form_shown');
    await press();
    const saved = (await stored()).contacts;
    expect(saved.filter((item) => item.phone === '+79005556677')).toHaveLength(1);
    world.clock.advance(1000);
    expect((await load(sheets)).kind).toBe('form_nothing');
    expect((await stored()).contacts).toEqual(saved);
    // Другой телефон - другой контакт.
    sheets.set('Контакты', 3, 'Телефон', '+7 900 555-66-78');
    expect((await load(sheets)).kind).toBe('form_shown');
  });

  test('ячейка «удалить» стирает поле записи, неверный телефон прежний не стирает', async () => {
    const sheets = await form();
    sheets
      .set('Контакты', 1, 'Телефон', '12')
      .set('Контакты', 1, 'Роли контакта', 'удалить')
      .set('Адреса', 1, 'Адрес', 'удалить');
    await load(sheets);
    expect(lastText()).toContain('«Телефон»: значение не принято');
    await press();
    const after = await stored();
    expect(after.contacts[0]?.phone).toBe(PHONE);
    expect(after.contacts[0]?.roles ?? []).toEqual([]);
    expect(after.locations).toEqual([{ kind: 'warehouse', city: 'Казань' }]);
  });

  test('новый директор сменяет прежнего, сам контакт остаётся', async () => {
    await load((await form()).set('Контакты', 2, 'Роли контакта', 'генеральный директор'));
    await press();
    const roles = (await stored()).contacts.map((item) => item.roles ?? []);
    expect(roles).toEqual([[], ['director']]);
  });

  test('запись изменили после выдачи: правка пропущена с предупреждением', async () => {
    const sheets = (await form()).set('Контакты', 1, 'Должность', 'директор завода');
    const card = await stored();
    await world.suppliers.saveCard({
      ...card,
      contacts: card.contacts.map((item, index) =>
        index === 0 ? { ...item, phone: '+79009998877' } : item,
      ),
    });
    expect((await load(sheets)).kind).toBe('form_nothing');
    expect(lastText()).toContain('после выдачи анкеты запись изменили или удалили');
    expect((await stored()).contacts[0]?.phone).toBe('+79009998877');
  });

  test('скопированная строка с тем же кодом не подменяет контакт', async () => {
    const sheets = await form();
    const copy = [...sheets.row('Контакты', 1)];
    copy[sheets.column('Контакты', 'ФИО')] = 'Новый Человек';
    sheets.table('Контакты').push(copy);
    expect((await load(sheets)).kind).toBe('form_nothing');
    expect(lastText()).toContain('код записи повторяется');
    // С пустым кодом это новая запись, прежняя не меняется.
    copy[sheets.column('Контакты', FORM_CODE_HEADER)] = '';
    copy[sheets.column('Контакты', 'Роли контакта')] = '';
    await load(sheets);
    await press();
    expect((await stored()).contacts.map((item) => item.fullName)).toEqual([
      'Иванов Иван',
      'Петров Пётр',
      'Новый Человек',
    ]);
  });

  test('неполная заготовка даёт предупреждение; непонятная отметка запись не удаляет', async () => {
    const sheets = await form();
    sheets
      .set('Контакты', 3, 'Должность', 'владелец бизнеса')
      .set('Контакты', 2, FORM_REMOVE_HEADER, 'возможно');
    expect((await load(sheets)).kind).toBe('form_nothing');
    expect(lastText()).toContain('новая запись: заполните «ФИО»');
    expect(lastText()).toContain('Запись не удаляется');
    expect((await stored()).contacts).toHaveLength(2);
  });

  test('лист записей без колонки кодов пропускается', async () => {
    const sheets = (await form()).set('Контакты', 1, 'Телефон', '+7 900 555-66-77');
    const at = sheets.column('Контакты', FORM_CODE_HEADER);
    for (const row of sheets.table('Контакты')) row.splice(at, 1);
    expect((await load(sheets)).kind).toBe('form_nothing');
    expect(lastText()).toContain(`нет колонки «${FORM_CODE_HEADER}»`);
  });
});

describe('предохранители загрузки', () => {
  test('без права значения карточки не показываются и запроса нет', async () => {
    const sheets = (await form()).set(FORM_CARDS_SHEET, 1, 'Сайт', 'new.example.ru');
    const read = spyOn(world.suppliers, 'getCards');
    right.mode = 'deny';
    expect((await load(sheets, USER_B)).kind).toBe('form_no_permission');
    right.mode = 'down';
    expect((await load(sheets)).kind).toBe('form_access_unavailable');
    world.deps.access = undefined;
    expect((await load(sheets)).kind).toBe('form_no_permission');
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(lastText()).not.toContain('example.ru');
    expect(await pendingSupplierRequest(world.state, THREAD_A)).toBeNull();
  });

  test('после записи анкеты - что уточнить; заданные тип и вид не спрашиваются', async () => {
    await load((await form()).set(FORM_CARDS_SHEET, 1, 'Сайт', 'new.example.ru'));
    const out = await confirmSupplierRequest.execute(
      { decision: 'save' },
      world.host,
      turnContext(USER_A, THREAD_A),
    );
    expect(out.status).toBe('batch_done');
    const card = await stored();
    // Номер - карточки в показе анкеты; осталось уточнить только обязательные контакты.
    expect(out.cards).toEqual([
      { row: 1, supplierId: 'sup-1', name: card.name, followUps: cardFollowUps(card) },
    ]);
    expect(out.cards?.[0]?.followUps).toHaveLength(1);
  });

  test('право отозвали после показа: подтверждение не записывает', async () => {
    await load((await form()).set(FORM_CARDS_SHEET, 1, 'Сайт', 'new.example.ru'));
    right.mode = 'deny';
    const out = await confirmSupplierRequest.execute(
      { decision: 'save' },
      world.host,
      turnContext(USER_A, THREAD_A),
    );
    expect(out.status).toBe('access_denied');
    expect((await stored()).website).toBe('alfa.example.ru');
  });

  test('файл с id карточки и чужими заголовками в обычную обработку не уходит', async () => {
    const broken = new Sheets([]);
    broken.tables.set('x', [[FORM_ID_HEADER, 'Что-то'], ['sup-1', PHONE]]);
    expect((await load(broken)).kind).toBe('form_nothing');
    expect(lastText()).toContain('один из листов не узнан');
  });

  test('сбой после распознавания не отдаёт файл модели', async () => {
    const sheets = (await form()).set(FORM_CARDS_SHEET, 1, 'Сайт', 'new.example.ru');
    const read = spyOn(world.suppliers, 'getCards').mockRejectedValue(new Error('нет связи'));
    await expect(load(sheets)).rejects.toBeInstanceOf(SupplierImportFailedError);
    read.mockRestore();
  });

  test('не поместилось в сообщение: полный список файлом, без сборщика показа нет', async () => {
    const long = 'очень длинный текст '.repeat(10).trim();
    const sheets = (await form()).set(FORM_CARDS_SHEET, 1, 'Сильные стороны', long);
    await load(sheets);
    expect(sentFiles().at(-1)).toBe('Изменения по анкете.xlsx');
    expect(lastText()).toContain('Полный список - в файле');
    const [changes] = workbook.files.at(-1) ?? [];
    expect(changes?.rows[1]?.at(-1)?.text).toBe(long);
    const { token } = await lastShown(world.chat, THREAD_A, world.state);
    world.deps.formWorkbook = undefined;
    world.clock.advance(1000);
    await expect(load(sheets)).rejects.toBeInstanceOf(SupplierImportFailedError);
    expect((await pendingSupplierRequest(world.state, THREAD_A))?.token).toBe(token);
  });

  test('изменённых карточек больше предела: отказ без записи', async () => {
    const sheets = await form({ fields: ['сайт'] });
    const template = sheets.row(FORM_CARDS_SHEET, 1);
    for (let index = 0; index < SUPPLIER_BATCH_MAX_ROWS; index += 1) {
      const extra = template.map(() => '');
      extra[0] = `x-${index}`;
      extra[sheets.column(FORM_CARDS_SHEET, 'Сайт')] = 'a.example.ru';
      sheets.table(FORM_CARDS_SHEET).push(extra);
    }
    sheets.set(FORM_CARDS_SHEET, 1, 'Сайт', 'new.example.ru');
    expect((await load(sheets)).kind).toBe('form_too_many');
    expect(await pendingSupplierRequest(world.state, THREAD_A)).toBeNull();
  });

  test('сбой хранилища при записи: повторное «да» дописывает оставшееся', async () => {
    await load((await form()).set(FORM_CARDS_SHEET, 1, 'Сайт', 'new.example.ru'));
    const { token } = await lastShown(world.chat, THREAD_A, world.state);
    const write = spyOn(world.suppliers, 'saveCard').mockRejectedValueOnce(new Error('сбой'));
    expect(await press()).toMatchObject({ updated: 0, failed: [{ code: 'unexpected' }] });
    write.mockRestore();
    const raw = batchRequestSchema.parse(await world.state.get(SUPPLIER_BATCH_NAMESPACE, token));
    expect(raw).toMatchObject({ form: true, status: 'shown' });
    const again = createSupplierCardService(world.deps);
    expect(await again.press(pressOf(token, USER_A, THREAD_A, 'save'))).toMatchObject({
      updated: 1,
    });
    expect((await stored()).website).toBe('new.example.ru');
  });

  test('обычный шаблон загружается как раньше', async () => {
    const plain = new Sheets([]);
    plain.tables.set('Поставщики', [
      ['Название*', 'ИНН', 'Телефон'],
      ['ООО «Гамма»', INN_GAMMA, ''],
    ]);
    const outcome = await load(plain);
    expect(outcome.kind).toBe('shown');
    expect(await press()).toMatchObject({ created: 1, updated: 0 });
  });
});
