import { beforeEach, describe, expect, test } from 'bun:test';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  createSupplierCardService,
  supplierCardOutcomeText,
} from '../../src/agents/suppliers/card-approval';
import { cardFromFields } from '../../src/agents/suppliers/card-fields';
import { confirmSupplierRequest } from '../../src/agents/suppliers/card-decision';
import {
  batchRequestSchema,
  pendingSupplierRequest,
} from '../../src/agents/suppliers/card-request';
import { SUPPLIER_BATCH_MAX_ROWS, SUPPLIER_BATCH_NAMESPACE } from '../../src/agents/suppliers/deps';
import { importSuppliersFile } from '../../src/agents/suppliers/import-suppliers-file';
import { buildFormGuideSheet } from '../../src/agents/suppliers/update-form-guide';
import { SUPPLIER_TEMPLATE_COLUMNS } from '../../src/agents/suppliers/supplier-template';
import {
  FORM_CODE_HEADER,
  FORM_CONTROL_HEADER,
  FORM_ID_HEADER,
  FORM_REMOVE_HEADER,
  FORM_SUPPLIER_HEADER,
} from '../../src/agents/suppliers/update-form-layout';
import {
  INN_ALPHA,
  INN_BETA,
  INN_BROKEN,
  INN_GAMMA,
  SwitchableAccess,
  THREAD_A,
  USER_A,
  buildSupplierWorld,
  lastShown,
  pressOf,
  turnContext,
  validInn,
  type SupplierWorld,
} from './suppliers-support';

/**
 * Новые поставщики строками анкеты (.12, п.1): строка основного листа без id = новый поставщик,
 * проверки как у файла-шаблона, записи других листов привязываются колонкой «Поставщик», один
 * показ и одно подтверждение на всю анкету. Все названия и ИНН вымышленные.
 */

const CONTEXT = { userId: 'u1', nowIso: '2026-05-01T10:00:00.000Z', source: 'chat' as const };
const INN_DELTA = validInn('631234567');

const CARD_HEADERS = [FORM_ID_HEADER, 'Название', 'ИНН', 'Сайт', FORM_CONTROL_HEADER];
const CONTACT_HEADERS = [
  FORM_ID_HEADER,
  FORM_SUPPLIER_HEADER,
  FORM_CODE_HEADER,
  'Роли контакта',
  'ФИО',
  'Телефон',
  'Email',
  FORM_REMOVE_HEADER,
];
const PLACE_HEADERS = [
  FORM_ID_HEADER,
  FORM_SUPPLIER_HEADER,
  FORM_CODE_HEADER,
  'Вид места',
  'Город',
  'Адрес места',
  FORM_REMOVE_HEADER,
];

let world: SupplierWorld;
let right: SwitchableAccess;

beforeEach(async () => {
  world = buildSupplierWorld();
  right = new SwitchableAccess();
  world.deps.access = right;
  // Длинный показ уходит ещё и файлом: сборщик-заглушка.
  world.deps.formWorkbook = { build: () => new Uint8Array([1]) };
  await world.suppliers.saveCard(
    cardFromFields(
      { name: 'ООО «Альфа»', inn: INN_ALPHA, website: 'alfa.example.ru' },
      CONTEXT,
      'sup-1',
    ),
  );
});

/** Строка основного листа: id, название, ИНН, сайт; контрольной ячейки нет. */
const cardRow = (id: string, name: string, inn = '', site = ''): string[] => [
  id,
  name,
  inn,
  site,
  '',
];

async function load(sheets: {
  cards: string[][];
  contacts?: string[][];
  places?: string[][];
}) {
  world.parser.tables = [
    [CARD_HEADERS, ...sheets.cards],
    ...(sheets.contacts === undefined ? [] : [[CONTACT_HEADERS, ...sheets.contacts]]),
    ...(sheets.places === undefined ? [] : [[PLACE_HEADERS, ...sheets.places]]),
  ];
  return importSuppliersFile(world.deps, {
    agentId: 'prices',
    threadId: THREAD_A,
    userId: USER_A,
    fileName: 'анкета.xlsx',
    content: new Uint8Array([1]),
  });
}

async function press(action: 'save' | 'update' = 'save') {
  const { token } = await lastShown(world.chat, THREAD_A, world.state);
  return createSupplierCardService(world.deps).press(pressOf(token, USER_A, THREAD_A, action));
}

const messages = (): string[] =>
  world.chat.outbox.flatMap((item) => (item.message === undefined ? [] : [item.message.text]));
const lastText = (): string => messages().at(-1) ?? '';

async function allCards(): Promise<SupplierCard[]> {
  const page = await world.suppliers.listPage(null, 1000);
  const cards = await world.suppliers.getCards(page.map((item) => item.id));
  return cards;
}

async function byName(name: string): Promise<SupplierCard | undefined> {
  return (await allCards()).find((card) => card.name === name);
}

describe('новые строки анкеты', () => {
  test('2 новых + 1 изменение: один показ, после «сохраняй» 2 созданы и 1 изменена', async () => {
    const outcome = await load({
      cards: [
        cardRow('sup-1', 'ООО «Альфа»', INN_ALPHA, 'new-alfa.example.ru'),
        cardRow('', 'ООО «Бета»', INN_BETA, 'beta.example.ru'),
        cardRow('', 'ООО «Гамма»', INN_GAMMA),
      ],
    });
    expect(outcome.kind).toBe('form_shown');
    // Один показ с вопросом и одно ожидание ответа на всю анкету.
    expect(messages().filter((text) => text.includes('Например:'))).toHaveLength(1);
    const pending = await pendingSupplierRequest(world.state, THREAD_A);
    expect(pending?.tokens).toHaveLength(1);
    const text = lastText();
    expect(text).toContain('карточек изменится 1');
    expect(text).toContain('Будет создано поставщиков: 2.');
    expect(text).toContain('2. Новый: [B]ООО «Бета»[/B] (лист карточек, строка 3)');
    expect(text).toContain('Сохранить изменения и создать новых?');
    // До подтверждения в базе ничего нового.
    expect(await allCards()).toHaveLength(1);
    const done = await press();
    expect(done).toMatchObject({ kind: 'batch_done', created: 2, updated: 1, failed: [] });
    const doneText = supplierCardOutcomeText(done);
    expect(doneText).toContain('Записано новых: 2. Обновлено существующих: 1.');
    expect((await world.suppliers.getCard('sup-1'))?.website).toBe('new-alfa.example.ru');
    expect(await byName('ООО «Бета»')).toMatchObject({ inn: INN_BETA, website: 'beta.example.ru' });
    expect((await byName('ООО «Гамма»'))?.inn).toBe(INN_GAMMA);
    expect(await allCards()).toHaveLength(3);
  });

  test('только новые строки: показ и запись без изменений существующих', async () => {
    expect((await load({ cards: [cardRow('', 'ООО «Бета»', INN_BETA)] })).kind).toBe('form_shown');
    expect(lastText()).toContain('карточек изменится 0');
    expect(await press()).toMatchObject({ created: 1, updated: 0 });
  });

  test('ответ словами: «отмена» ничего не создаёт, «да» создаёт всё одним ответом', async () => {
    const confirm = (decision: 'save' | 'cancel') =>
      confirmSupplierRequest.execute({ decision }, world.host, turnContext(USER_A, THREAD_A));
    await load({ cards: [cardRow('', 'ООО «Бета»', INN_BETA)] });
    expect((await confirm('cancel')).status).toBe('cancelled');
    expect(await allCards()).toHaveLength(1);
    world.clock.advance(1000);
    await load({
      cards: [
        cardRow('sup-1', 'ООО «Альфа»', INN_ALPHA, 'n.example.ru'),
        cardRow('', 'ООО «Бета»', INN_BETA),
      ],
    });
    expect((await confirm('save')).status).toBe('batch_done');
    expect(await allCards()).toHaveLength(2);
    expect((await world.suppliers.getCard('sup-1'))?.website).toBe('n.example.ru');
  });

  test('дубль по ИНН с базой не создаётся: предупреждение с названием и id', async () => {
    const outcome = await load({
      cards: [cardRow('', 'ООО «Альфа Плюс»', INN_ALPHA), cardRow('', 'ООО «Бета»', INN_BETA)],
    });
    expect(outcome.kind).toBe('form_shown');
    const text = lastText();
    expect(text).toContain('похоже на существующего: «ООО «Альфа»», id sup-1');
    expect(text).toContain('Будет создано поставщиков: 1.');
    expect(await press()).toMatchObject({ created: 1 });
    expect(await byName('ООО «Альфа Плюс»')).toBeUndefined();
  });

  test('только дубль базы - записывать нечего, запроса нет', async () => {
    expect((await load({ cards: [cardRow('', 'ООО «Альфа»')] })).kind).toBe('form_nothing');
    expect(lastText()).toContain('похоже на существующего');
    expect(await pendingSupplierRequest(world.state, THREAD_A)).toBeNull();
  });

  test('дубль внутри файла: создаётся только первая строка', async () => {
    await load({
      cards: [cardRow('', 'ООО «Бета»', INN_BETA), cardRow('', 'ООО «Бета-2»', INN_BETA)],
    });
    expect(lastText()).toContain('лист карточек, строка 3: повторяет строку 2');
    expect(await press()).toMatchObject({ created: 1 });
    expect(await byName('ООО «Бета-2»')).toBeUndefined();
  });

  test('неверный ИНН: поставщик создаётся без ИНН, в показе предупреждение', async () => {
    await load({ cards: [cardRow('', 'ООО «Дельта»', INN_BROKEN)] });
    expect(lastText()).toContain('лист карточек, строка 2: ');
    expect(lastText()).toContain('ИНН');
    expect(await press()).toMatchObject({ created: 1 });
    const card = await byName('ООО «Дельта»');
    expect(card).toBeDefined();
    expect(card?.inn).toBeUndefined();
  });

  test('строка без названия с данными - предупреждение; пустая - молча', async () => {
    const outcome = await load({
      cards: [cardRow('', '', INN_BETA, 'beta.example.ru'), ['', '', '', '', ''], cardRow('', '')],
    });
    expect(outcome.kind).toBe('form_nothing');
    const text = lastText();
    expect(text).toContain('строка 2: нет ни id карточки, ни названия');
    expect(text).not.toContain('строка 3');
    expect(text).not.toContain('строка 4');
    expect(await allCards()).toHaveLength(1);
  });

  test('без права новые не пишутся, отказ называет их; при сбое - текст сбоя', async () => {
    right.mode = 'deny';
    const cards = [cardRow('', 'ООО «Бета»', INN_BETA), cardRow('', 'ООО «Гамма»', INN_GAMMA)];
    expect((await load({ cards })).kind).toBe('form_no_permission');
    expect(lastText()).toContain('Новые поставщики из анкеты (2) тоже не созданы.');
    expect(await pendingSupplierRequest(world.state, THREAD_A)).toBeNull();
    right.mode = 'down';
    expect((await load({ cards })).kind).toBe('form_access_unavailable');
    expect(await allCards()).toHaveLength(1);
  });

  test('больше 500 строк в сумме (изменения + новые) - отказ, в базу ничего', async () => {
    const cards = [cardRow('sup-1', 'ООО «Альфа»', INN_ALPHA, 'x.example.ru')];
    for (let index = 0; index < SUPPLIER_BATCH_MAX_ROWS; index += 1) {
      cards.push(cardRow('', `ООО «Поставщик ${index}»`));
    }
    expect((await load({ cards })).kind).toBe('form_too_many');
    const total = SUPPLIER_BATCH_MAX_ROWS + 1;
    expect(lastText()).toContain(`изменённых карточек и новых строк ${total}`);
    expect(await allCards()).toHaveLength(1);
    // Ровно предел проходит.
    cards.pop();
    expect((await load({ cards })).kind).toBe('form_shown');
  });

  test('связанные листы: запись по названию и по ИНН привязана к новому поставщику', async () => {
    await load({
      cards: [cardRow('', 'ООО «Бета»', INN_BETA), cardRow('', 'ООО «Гамма»', INN_GAMMA)],
      contacts: [
        ['', 'ооо "бета"', '', 'генеральный директор', 'Сидоров Сидор', '+7 900 000-00-01', '', ''],
        ['', INN_GAMMA, '', '', 'Кузнецов Кузьма', '', 'k@gamma.example.ru', ''],
      ],
      places: [['', 'ООО «Бета»', '', 'склад', 'Самара', 'ул. Примерная, 1', '']],
    });
    const text = lastText();
    expect(text).toContain('Контакт: новая запись');
    expect(text).not.toContain('Предупреждения');
    expect(await press()).toMatchObject({ created: 2, failed: [] });
    const beta = await byName('ООО «Бета»');
    expect(beta?.contacts.map((item) => item.fullName)).toEqual(['Сидоров Сидор']);
    expect(beta?.contacts[0]?.roles).toEqual(['director']);
    // Единственный контакт нового поставщика - основной (правило карточки).
    expect(beta?.contacts[0]?.isPrimary).toBe(true);
    expect(beta?.locations).toEqual([
      { kind: 'warehouse', city: 'Самара', address: 'ул. Примерная, 1' },
    ]);
    const gamma = await byName('ООО «Гамма»');
    expect(gamma?.contacts.map((item) => item.email)).toEqual(['k@gamma.example.ru']);
  });

  test('связанные листы: неоднозначная, чужая и пустая привязка - предупреждение', async () => {
    await load({
      cards: [cardRow('', 'ООО «Бета»', INN_BETA), cardRow('', 'ООО «Бета»', INN_DELTA)],
      contacts: [
        ['', 'ООО «Бета»', '', '', 'Сидоров Сидор', '', '', ''],
        ['', 'ООО «Альфа»', '', '', 'Петров Пётр', '', '', ''],
        ['', '', '', '', 'Иванов Иван', '', '', ''],
      ],
    });
    const text = lastText();
    const contactsPlace = 'лист «Контакты», строка';
    expect(text).toContain(`${contactsPlace} 2: подходит к нескольким новым строкам (2, 3)`);
    expect(text).toContain('лист «Контакты», строка 3: нет id карточки, а в колонке «Поставщик»');
    expect(text).toContain('лист «Контакты», строка 4: нет id карточки, строка пропущена');
    await press();
    const contacts = (await allCards()).flatMap((card) => card.contacts);
    expect(contacts).toEqual([]);
  });

  test('дубль по почте контакта с листа «Контакты» ловится, как у шаблона', async () => {
    await world.suppliers.saveCard(
      cardFromFields(
        { name: 'ООО «Омега»', contacts: [{ email: 'sales@omega.example.ru' }] },
        CONTEXT,
        'sup-9',
      ),
    );
    await load({
      cards: [cardRow('', 'ООО «Новая Омега»')],
      contacts: [['', 'ООО «Новая Омега»', '', '', '', '', 'sales@omega.example.ru', '']],
    });
    expect(lastText()).toContain('id sup-9');
    expect(lastText()).toContain('Её строки на других листах тоже не записаны.');
  });

  test('в запросе одна пачка: новые - строки создания, изменения - строки правки', async () => {
    await load({
      cards: [
        cardRow('sup-1', 'ООО «Альфа»', INN_ALPHA, 'n.example.ru'),
        cardRow('', 'ООО «Бета»'),
      ],
    });
    const { token } = await lastShown(world.chat, THREAD_A, world.state);
    const raw = await world.state.get(SUPPLIER_BATCH_NAMESPACE, token);
    const request = batchRequestSchema.parse(raw);
    expect(request.form).toBe(true);
    expect(request.rows.map((row) => row.row)).toEqual([2]);
    expect(request.duplicates.map((row) => row.row)).toEqual([1]);
  });
});

describe('инструкция анкеты', () => {
  test('новый поставщик - строка без ID; шаблон как путь не предлагается', () => {
    const text = buildFormGuideSheet([], ['contacts'])
      .rows.flat()
      .map((cell) => cell.text)
      .join('\n');
    expect(text).toContain('новый поставщик - строка внизу основного листа без номера (ID)');
    expect(text).toContain(`в колонке «${FORM_SUPPLIER_HEADER}» - его название или ИНН`);
    expect(text).not.toContain('шаблон');
  });
});

describe('прежний файл-шаблон', () => {
  test('принимается как раньше: отчёт и запись новых', async () => {
    const headers = SUPPLIER_TEMPLATE_COLUMNS.map((column) => column.header);
    const row = SUPPLIER_TEMPLATE_COLUMNS.map((column) =>
      column.key === 'name' ? 'ООО «Бета»' : column.key === 'inn' ? INN_BETA : '',
    );
    world.parser.tables = [[headers, row]];
    const outcome = await importSuppliersFile(world.deps, {
      agentId: 'prices',
      threadId: THREAD_A,
      userId: USER_A,
      fileName: 'поставщики.xlsx',
      content: new Uint8Array([1]),
    });
    expect(outcome.kind).toBe('shown');
    expect(lastText()).toContain('Можно записать новыми: 1.');
    expect(await press()).toMatchObject({ created: 1 });
  });
});
