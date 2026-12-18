import { describe, expect, test } from 'bun:test';
import { createToolContext } from '@business-ai/core';
import { noteEmployeeMessage } from '../../src/agents/documents/employee-messages';
import { saveIntakeRequest } from '../../src/agents/order-calc/save-intake-request';
import {
  criteriaForItem,
  employeeGroundedText,
  kindGroundedText,
  withoutUnsaidQuantity,
} from '../../src/request-intake-grounding';
import { cityIn, colorsIn, extractRequestCriteria, volumesMlIn } from '../../src/request-criteria';
import { withClarifiedCriteria } from '../../src/agents/order-calc/request-criteria-update';
import { appendClarification } from '../../src/agents/order-calc/request-clarifications';
import { guessRequestKind } from '../../src/kit/domain/request-forms';
import { loadCompleteness } from '../../src/agents/order-calc/state';
import { buildShortlist } from '../../src/agents/order-calc/build-shortlist';
import { checkRequestCompleteness } from '../../src/agents/order-calc/check-request-completeness';
import { MemoryPortalLinks, MemoryTaskReader } from '@business-ai/adapters';
import type { OrderCalcDeps } from '../../src/agents/order-calc/deps';
import { buildOrderDeps } from '../agents/order-support';

/** Ревью 18.12 (пп.1-7, 13): общие правила, синтетика. */

describe('п.1: признаки вида по семействам', () => {
  test('«кружки с логотипом» сохраняет «нанесение логотипа»', () => {
    const out = kindGroundedText('нанесение логотипа, чёрный цвет', 'кружки с логотипом');
    expect(out).toContain('нанесение логотипа');
    expect(out).toContain('чёрный');
  });
  test('«с лого» и «с гравировкой» подтверждают нанесение', () => {
    expect(kindGroundedText('нанесение логотипа', 'ручки с лого')).toContain('нанесение');
    expect(kindGroundedText('лазерная гравировка', 'ручки с гравировкой')).toContain('гравировка');
  });
  test('«под заказ» подтверждает «изготовление»', () => {
    expect(kindGroundedText('изготовление', 'нужны сумки под заказ')).toContain('изготовление');
  });
  test('выдуманное нанесение вырезается, остальное остаётся', () => {
    const out = kindGroundedText('чёрный цвет, нанесение логотипа 1 цвет', 'кружки чёрные');
    expect(out).toContain('чёрный цвет');
    expect(out).not.toContain('нанесение');
  });
  test('отрицание нанесения не подтверждает его', () => {
    expect(kindGroundedText('нанесение логотипа', 'кружки без логотипа')).not.toContain(
      'нанесение',
    );
  });
});

describe('п.3: цвета по границам слов', () => {
  test('серебро не серый, синтетика не синий, белорусский не белый, чернила не чёрный', () => {
    expect(colorsIn('серебряная ручка')).toEqual(['серебряный']);
    expect(colorsIn('синтетическая ткань')).toEqual([]);
    expect(colorsIn('белорусский товар')).toEqual([]);
    expect(colorsIn('чернила для принтера')).toEqual([]);
  });
  test('цвет в кавычках и в названии организации не критерий', () => {
    expect(colorsIn('поставщик «Синий кит»')).toEqual([]);
    expect(colorsIn('ООО Синий Кит, кружки')).toEqual([]);
    expect(colorsIn('кружки синие')).toEqual(['синий']);
  });
});

describe('п.4-5: объём и бюджет', () => {
  test('«96 л.» и «160 л» не объём, «0,7 л» и «500 мл» объём', () => {
    expect(volumesMlIn('блокнот 96 л.')).toEqual([]);
    expect(volumesMlIn('ежедневник 160 л')).toEqual([]);
    expect(volumesMlIn('термос 0,7 л')).toEqual([700]);
    expect(volumesMlIn('кружка 500 мл')).toEqual([500]);
  });
  test('«5 р.д.» не бюджет, «до 800 руб» бюджет', () => {
    expect(extractRequestCriteria('срок до 5 р.д.')?.maxPrice).toBeUndefined();
    expect(extractRequestCriteria('не дороже 800 руб')?.maxPrice).toBe(800);
  });
});

describe('п.5: несколько позиций', () => {
  test('«кружки чёрные, блокноты синие» и «0.7 л» с точкой в числе', () => {
    const names = ['кружки', 'блокноты'];
    const text = 'кружки чёрные 0.7 л, блокноты синие';
    expect(criteriaForItem('кружки', names, [text])?.colors).toEqual(['чёрный']);
    expect(criteriaForItem('блокноты', names, [text])?.colors).toEqual(['синий']);
    expect(criteriaForItem('кружки', names, [text])?.volumesMl).toEqual([700]);
  });
});

describe('п.13: доставка не место поставщика', () => {
  test('«доставить в Москву» не город', () => {
    expect(cityIn('доставить в Москву')).toBeUndefined();
    expect(cityIn('поставщики в Москве')).toBeDefined();
  });
});

describe('п.7: уточнение к принятой заявке обновляет критерии', () => {
  test('«нет, до 800» заменяет бюджет', async () => {
    const deps = await buildOrderDeps({ request: null });
    const ctx = createToolContext({ threadId: 'bot/r', agentId: 'a', operationId: 'o' });
    await noteEmployeeMessage(deps.state, 'bot/r', 'ежедневники не дороже 1000 руб');
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name: 'ежедневники' }] } as never,
      deps,
      ctx,
    );
    const stored = await deps.requests.get(saved.requestId);
    expect(stored?.items[0]?.criteria?.maxPrice).toBe(1000);
    await appendClarification(deps, saved.requestId, 'нет, до 800 руб');
    const fresh = await withClarifiedCriteria(deps, stored!);
    expect(fresh.items[0]?.criteria?.maxPrice).toBe(800);
  });
});

describe('живые прогоны 18.12', () => {
  test('(а) «0,7 л» не рвётся на «0, 7 л»', async () => {
    const deps = await buildOrderDeps({ request: null });
    const ctx = createToolContext({ threadId: 'bot/z', agentId: 'a', operationId: 'o' });
    await noteEmployeeMessage(deps.state, 'bot/z', 'Найти термокружки черного цвета 0,7 л');
    const saved = await saveIntakeRequest.execute(
      {
        source: 'text',
        items: [{ name: 'термокружка', requirements: 'чёрный цвет, ёмкость 0,7 л' }],
      } as never,
      deps,
      ctx,
    );
    const request = await deps.requests.get(saved.requestId);
    expect(request?.items[0]?.requirements).toContain('0,7 л');
    expect(request?.items[0]?.requirements).not.toContain('0, 7');
  });
  test('(б) количество без опоры в словах сотрудника не сохраняется', () => {
    const item: { name: string; quantity?: number } = { name: 'ежедневники', quantity: 1 };
    const unsaid = withoutUnsaidQuantity(item, 'нужны ежедневники');
    expect(unsaid).toEqual({ name: 'ежедневники' });
    expect(withoutUnsaidQuantity({ name: 'x', quantity: 200 }, 'нужно 200 штук').quantity).toBe(
      200,
    );
    expect(withoutUnsaidQuantity({ name: 'x', quantity: 1000 }, 'тираж 1 000 шт').quantity).toBe(
      1000,
    );
  });
  test('(в) несказанные спецификации вырезаются, сказанные остаются', () => {
    const said = 'термокружки черного цвета 0,7 л';
    const out = employeeGroundedText(
      'чёрный цвет, двойные стенки, нержавеющая сталь, без логотипа и нанесения, 0,7 л',
      said,
    );
    expect(out).toContain('чёрный цвет');
    expect(out).toContain('0,7 л');
    expect(out).not.toContain('стенки');
    expect(out).not.toContain('нержавеющая');
    expect(out).not.toContain('нанесения');
  });
});

describe('второе ревью 18.12: нормализация модели сохраняется', () => {
  test('единицы: «0,7 л» -> «объём 700 мл», «0,5 л» -> «ёмкость 500 мл»', () => {
    expect(employeeGroundedText('объём 700 мл', 'термокружка 0,7 л')).toBe('объём 700 мл');
    expect(employeeGroundedText('ёмкость 500 мл', 'бутылка 0,5 л')).toBe('ёмкость 500 мл');
  });
  test('размеры: XL и «М» (кириллица) сохраняются', () => {
    const out = employeeGroundedText('цвет: белый, размер: XL', 'футболки белые XL');
    expect(out).toContain('размер: XL');
    expect(employeeGroundedText('размер: M', 'футболки М')).toBe('размер: M');
  });
  test('форматы: A4 в требованиях при «А4» у сотрудника', () => {
    expect(employeeGroundedText('формат A4', 'блокноты А4')).toBe('формат A4');
  });
  test('несказанное по-прежнему вырезается', () => {
    const said = 'термокружка 0,7 л';
    expect(employeeGroundedText('двойные стенки, нержавеющая сталь', said)).toBe('');
    expect(employeeGroundedText('без логотипа и нанесения', said)).toBe('');
  });
  test('бюджет без «до», чёрно-белые, доставка после города', () => {
    expect(extractRequestCriteria('бюджет 500 руб')?.maxPrice).toBe(500);
    expect(extractRequestCriteria('цена 500 р')?.maxPrice).toBe(500);
    expect(colorsIn('чёрно-белые кружки').sort()).toEqual(['белый', 'чёрный']);
    expect(cityIn('в Москву доставить')).toBeUndefined();
  });
});

describe('предохранитель формы заявки (живой прогон 18.12)', () => {
  async function formOf(names: string[], source: 'text' | 'bitrix' = 'text') {
    const deps = await buildOrderDeps({ request: null });
    const ctx = createToolContext({ threadId: 'bot/f', agentId: 'a', operationId: 'o' });
    await noteEmployeeMessage(deps.state, 'bot/f', `нужно найти ${names.join(' и ')}`);
    const saved = await saveIntakeRequest.execute(
      { source, items: names.map((name) => ({ name })) } as never,
      deps,
      ctx,
    );
    return (await loadCompleteness(deps, saved.requestId))?.kind ?? null;
  }
  test('календари с объёмными шапками -> квартальный настенный', async () => {
    expect(await formOf(['календари с объемными шапками'])).toBe('print_wall_calendar');
  });
  test('другой однозначный вид из каталога: листовки', async () => {
    expect(await formOf(['листовки'])).toBe('print_leaflet');
  });
  test('неоднозначно (просто «календари») или нет совпадений - форма не ставится', async () => {
    expect(await formOf(['календари'])).toBeNull();
    expect(await formOf(['термокружки'])).toBeNull();
  });
  test('guessRequestKind: «прочее» не подбирается, пустое - null', () => {
    expect(guessRequestKind([])).toBeNull();
    expect(guessRequestKind(['настольные календари домик'])).toBe('print_desk_calendar');
  });
});

describe('review-3 п.2: множители «тыс» и «млн»', () => {
  const said = 'нужен лимит 500 тыс руб';
  test('«500 тыс руб» не подтверждает «500 ₽», но подтверждает 500000', () => {
    expect(employeeGroundedText('до 500 ₽', said)).toBe('');
    expect(employeeGroundedText('до 500000 ₽', said)).toBe('до 500000 ₽');
    expect(employeeGroundedText('до 500 ₽', 'нужен лимит 500 руб')).toBe('до 500 ₽');
  });
});

describe('угаданная форма не основание вида поставки', () => {
  async function kindOf(name: string, employee: string, model = false) {
    const deps = await buildOrderDeps({ request: null });
    const ctx = createToolContext({
      threadId: 'bot/k',
      agentId: 'a',
      operationId: 'o',
      turnNumber: 1,
    });
    await noteEmployeeMessage(deps.state, 'bot/k', employee);
    const saved = await saveIntakeRequest.execute(
      { source: 'text', items: [{ name }] } as never,
      deps,
      ctx,
    );
    if (model) {
      await checkRequestCompleteness.execute(
        { requestId: saved.requestId, kind: 'print_wall_calendar', values: {} } as never,
        deps,
        ctx,
      );
    }
    const built = await buildShortlist.execute({ requestId: saved.requestId }, deps, ctx);
    return {
      form: (await loadCompleteness(deps, saved.requestId))?.kind ?? null,
      supply: built.supplyKind?.kind,
      basis: built.supplyKind?.basis,
    };
  }
  test('календари с шапками: форма есть, вид не contract', async () => {
    const out = await kindOf(
      'календари с объемными шапками',
      'Нужно найти поставщиков на календари с объемными шапками',
    );
    expect(out.form).toBe('print_wall_calendar');
    expect(out.supply).not.toBe('contract');
  });
  test('ежедневник и блокноты: вид не contract', async () => {
    const diary = await kindOf(
      'ежедневник с обложкой синего цвета',
      'нужен ежедневник с обложкой синего цвета по цене не дороже 550руб\\шт',
    );
    expect(diary.supply).not.toBe('contract');
    const notebooks = await kindOf('блокноты', 'блокноты 100 шт');
    expect(notebooks.supply).not.toBe('contract');
  });
  test('форму выбрала модель (checkRequestCompleteness) - основание form, как на .76', async () => {
    const out = await kindOf('календари с объемными шапками', 'календари с шапками', true);
    expect(out.basis).toBe('form');
    expect(out.supply).toBe('contract');
  });
});

describe('заявка из задачи Б24 не получает угаданную форму', () => {
  test('source=task: записи полноты нет', async () => {
    const host = 'portal.example.test';
    const tasks = new MemoryTaskReader();
    tasks.set({
      id: '77',
      title: 'Календари',
      description: 'календари с объемными шапками, 100 шт',
      checklist: [],
    });
    const base = await buildOrderDeps({ request: null });
    const deps = {
      ...base,
      tasks,
      links: new MemoryPortalLinks(host),
    } as OrderCalcDeps;
    const ctx = createToolContext({ threadId: 'bot/t', agentId: 'a', operationId: 'o' });
    const saved = await saveIntakeRequest.execute(
      {
        source: 'task',
        link: `https://${host}/company/personal/user/1/tasks/task/view/77/`,
        items: [{ name: 'календари с объемными шапками', quantity: 100 }],
      } as never,
      deps,
      ctx,
    );
    expect(await loadCompleteness(deps, saved.requestId)).toBeNull();
  });
});
