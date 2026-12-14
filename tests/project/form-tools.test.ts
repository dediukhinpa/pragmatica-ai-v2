import { describe, expect, test } from 'bun:test';
import { DocumentFormRefusedError, type FormField } from '../../src/document-forms-client';
import { fillForm, showFormFields } from '../../src/form-tools';
import { buildFormsWorld, type FormsWorld } from './document-forms-support';

/** Формы, присланные в чат (п.11): показать поля и заполнить. Данные синтетические. */

const THREAD = 'documents/u-form';
const FORM = { name: 'Анкета.docx', text: 'ИНН ____ Город: Тула' };
const SECRET = '40702810770100123800';

const field = (id: string, label: string, current = ''): FormField => ({
  id,
  label,
  kind: 'blank',
  current,
  options: [],
});

async function formWorld(said: string, uploads = [FORM]): Promise<FormsWorld> {
  const world = await buildFormsWorld(THREAD, uploads);
  world.forms.form = {
    convertedFrom: null,
    fields: [field('f1', 'ИНН'), field('f2', `Счёт ${SECRET}`)],
    occupied: [field('f3', 'Город', 'Тула')],
    unsupported: { signature: 1 },
    truncated: false,
  };
  await world.say(said);
  return world;
}

const show = (world: FormsWorld, overrides = {}) =>
  showFormFields.execute({}, world.deps, world.context(overrides));

const fill = (world: FormsWorld, values: { id: string; label: string; value: string }[]) =>
  fillForm.execute({ values }, world.deps, world.context());

const INN = { id: 'f1', label: 'ИНН', value: '7701001238' };
const CITY = { id: 'f3', label: 'Город', value: 'Москва' };

describe('showFormFields', () => {
  test('модель видит подписи без длинных номеров и без значений занятых полей', async () => {
    const result = await show(await formWorld('заполни анкету'));
    expect(result.status).toBe('ok');
    const text = JSON.stringify(result);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('Тула');
    expect(result.occupied?.map((item) => item.label)).toEqual(['Город']);
    expect(result.incomplete).toContain('места для подписи и печати - 1');
  });

  test('нет полей: сказать прямо и предложить наш шаблон', async () => {
    const world = await formWorld('заполни');
    world.forms.form = { ...world.forms.form, fields: [], occupied: [] };
    const result = await show(world);
    expect(result.status).toBe('not_recognized');
    expect(result.message).toContain('форма не распознана');
    expect(result.message).toContain('предложи наш шаблон');
    expect((await fill(world, [INN])).status).toBe('not_recognized');
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });

  test.each([
    ['pdf_not_fillable', 'PDF и сканы не заполняются'],
    ['unsupported_format', 'или файл повреждён'],
    ['macros_not_allowed', 'макросы'],
    ['damaged_file', 'не открывается'],
    ['service_outdated', 'пока недоступны'],
  ] as const)('отказ %s объясняется', async (reason, text) => {
    const world = await formWorld('заполни', [{ name: 'Анкета.pdf', text: '%PDF' }]);
    world.forms.error = new DocumentFormRefusedError(reason);
    expect(await show(world)).toMatchObject({ status: 'refused', reason });
    expect((await fill(world, [INN])).message).toContain(text);
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });

  test('чужой тред файла не видит, несколько файлов - вопрос, без сотрудника - отказ', async () => {
    const world = await formWorld('заполни');
    expect((await show(world, { threadId: 'documents/u-other' })).status).toBe('no_file');
    const many = await formWorld('заполни', [FORM, { name: 'Форма.xlsx', text: 'другая' }]);
    const asked = await show(many);
    expect(asked.status).toBe('no_file');
    expect(asked.message).toContain('«Анкета.docx», «Форма.xlsx»');
    const scheduler = { initiator: { kind: 'scheduler' } as never };
    await expect(show(world, scheduler)).rejects.toThrow();
  });
});

describe('fillForm', () => {
  test('пишет подтверждённое, остальное называет; список приходит один раз', async () => {
    const world = await formWorld('ИНН 7701 001 238, заполни анкету');
    world.forms.filled = { remaining: ['Счёт'], unsupported: { signature: 1 } };
    const values = [
      INN,
      { id: 'f2', label: 'Счёт [номер скрыт]', value: '12345' },
      { id: 'f9', label: 'Нет такого', value: '7701001238' },
      { id: 'f1', label: 'Другая подпись', value: '7701001238' },
    ];
    const result = await fill(world, values);
    expect(result.status).toBe('sent');
    expect(world.forms.fills).toEqual([[INN]]);
    expect(result.skipped?.map((item) => item.reason)).toEqual([
      'not_confirmed',
      'unknown_field',
      'label_mismatch',
    ]);
    const [report] = world.chat.texts(THREAD);
    expect(report).toContain('[B]Заполнено (1):[/B]\n- ИНН');
    expect(report).toContain('[B]Осталось заполнить (1):[/B]\n- Счёт');
    expect(report).toContain('места для подписи и печати - 1');
    expect(report).toContain('не записано «Другая подпись»'.replace('Другая подпись', 'ИНН'));
    await fill(world, values);
    expect(world.chat.files(THREAD)).toHaveLength(1);
    expect(world.chat.texts(THREAD)).toHaveLength(1);
  });

  test('скрытая подпись принимается, а сервису уходит настоящая', async () => {
    const world = await formWorld('счёт 12345');
    await fill(world, [{ id: 'f2', label: 'Счёт [номер скрыт]', value: '12345' }]);
    expect(world.forms.fills[0]?.[0]?.label).toBe(`Счёт ${SECRET}`);
  });

  test('занятое поле меняется только по прямой просьбе о нём', async () => {
    for (const said of ['Город Москва', 'замени телефон на Москва', 'замени город на Казань']) {
      const world = await formWorld(said);
      const result = await fill(world, [CITY]);
      expect(result.status).toBe('nothing_filled');
      expect(world.forms.fills).toEqual([]);
      expect(world.chat.outboxOf(THREAD)).toEqual([]);
    }
    const asked = await formWorld('замени город на Москва');
    expect((await fill(asked, [CITY])).status).toBe('sent');
    expect(asked.forms.fills[0]?.[0]).toMatchObject({ value: 'Москва', replaceCurrent: 'Тула' });
  });

  test('значение из другого файла занятое поле не меняет', async () => {
    const card = { name: 'Карточка.txt', text: 'замени город на Москва' };
    const world = await formWorld('заполни по карточке', [FORM, card]);
    const result = await fill(world, [CITY]);
    expect(result.skipped?.[0]?.reason).toBe('not_empty');
  });

  test('карточка поставщика - источник, только если её назвали', async () => {
    const world = await formWorld('заполни по карточке поставщика');
    await world.deps.suppliers.upsert({ id: 's-form', name: 'Ромашка', inn: INN.value } as never);
    expect((await fill(world, [INN])).status).toBe('nothing_filled');
    const result = await fillForm.execute(
      { values: [INN], supplierId: 's-form' },
      world.deps,
      world.context(),
    );
    expect(result.status).toBe('sent');
  });

  test('сервис ничего не записал: файл не уходит', async () => {
    const world = await formWorld('ИНН 7701001238');
    world.forms.filled = {
      file: undefined,
      filled: [],
      skipped: [{ id: 'f1', label: 'ИНН', reason: 'formula_like' }],
    };
    const result = await fill(world, [INN]);
    expect(result.status).toBe('nothing_filled');
    expect(result.message).toContain('похоже на формулу');
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });
});
