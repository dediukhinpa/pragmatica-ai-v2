import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AgentDeclaration, AnyToolDefinition } from '@business-ai/core';
import { say, scriptedRuntime } from '@business-ai/testing';
import {
  REASONING_FALLBACK_TEXT,
  configureTurnRuntimeWrap,
} from '../../src/assembly/turn-runtime-wrap';
import { cleanReasoning } from '../../src/reply-internal-codes';
import { rememberToolNames, resetToolNames } from '../../src/tool-name-scrub';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * .74: рассуждения модели, служебные коды, имена инструментов и полей не уходят сотруднику.
 * Бой prices/2508 19:39: русские рассуждения с кодом статуса и именами инструментов.
 */

const REQUEST = 'все цены в таблице пересчитай на коэффициент 1,7';
const LEAK =
  'no_coordinates — потому что файл не разбирался через stagePriceRows. Но сначала надо было ' +
  'разобрать. Однако для xls файла сам инструмент всё равно не сможет править на месте. ' +
  'Давайте попробую через stagePriceRows разобрать и потом editPricesInSourceFile — но xls ' +
  'скорее всего даст unsupported_format. Попробуем сначала stagePriceRows. Но supplierId нет. ' +
  'Для файла из чата нужно сначала найти поставщика — в базе нет. Тогда я использую поиск по ' +
  'названию из файла. Сначала создам xlsx-копию через createPriceFileCopy — это самый ' +
  'прямой путь для xls. Но нужно согласие сотрудника. Однако он явно просит пересчёт, и я ' +
  'должен предложить копию. Скажу: файл в старом формате xls, на месте не правится. ' +
  'Предлагаю сделать xlsx-копию с ценами ×1,7. Жду ответа.';
const CLEAN =
  'Файл в старом формате xls, на месте не правится. Предлагаю сделать xlsx-копию с ценами ×1,7.';
const ONLY_REASONING =
  'no_coordinates. Попробуем сначала stagePriceRows. Но supplierId нет. ' +
  'Я должен сначала создать копию через createPriceFileCopy.';

/** Обычные ответы агента прайсов (обезличены): страховка их не меняет. */
const GOOD_REPLIES = [
  'Готово: в файле изменено 120 ячеек цен, пропущено 3 (текстовые цены «от 100»). Файл ниже.',
  'Прайс разобран: 214 позиций, 2 без цены. Показать список позиций без цены?',
  'Цены выросли на 5 %. Самое большое изменение: «Чайная пара Ромашка», 450 -> 472,50.',
  'Файл price_list_2026.xlsx готов, лист «Опт» пересчитан на коэффициент 1,7.',
  'Не нашла столбец «Опт». В шапке есть: «Цена», «Розница», «Тираж 100». Какой взять?',
  'Файл на месте поправить нельзя: цена не помещается на месте старой. Файл не отправлен.',
  'Поставщик найден в базе: «Ромашка». Обновить цены этих позиций в базе?',
  'Старый .ppt приведён к pptx, прислала pptx: вёрстка при обратной конвертации теряется.',
  'Артикул AB_12 в файле встречается дважды, уточните строку: 5 или 17.',
  'Скачать можно по ссылке https://example.test/files/price_new.xlsx, она действует сутки.',
  'Изменено 40 ячеек. Копия собрана через createPriceFileCopy, столбец «Тираж» не менялся.',
  'Я проверила файл: столбцы цен найдены, пересчёт выполнен, результат в сообщении выше.',
];

const tool = (name: string): AnyToolDefinition => ({ name }) as unknown as AnyToolDefinition;
const declaration: AgentDeclaration = {
  id: 'prices',
  prompt: 'Тест .74',
  tools: ['stagePriceRows', 'editPricesInSourceFile', 'createPriceFileCopy'].map(tool),
  validators: [],
  model: MODEL_ALIAS,
};

beforeEach(() => {
  resetToolNames();
  rememberToolNames(declaration);
});
afterAll(resetToolNames);
afterAll(() =>
  configureTurnRuntimeWrap({ enabled: false, stepTextEnabled: false, pricesAgentId: '' }),
);

describe('рассуждения в ответе', () => {
  test('дословный ответ боя 2508: остаётся то, что сказать сотруднику', () => {
    expect(cleanReasoning(LEAK, REQUEST).text).toBe(CLEAN);
  });

  test('хороший отчёт с кодами: убираются только коды, текст и строки остаются', () => {
    const text =
      'Файл отправлен: изменено 41 цена.\nПропущено 2 строки (no_price).\n' +
      'В одной строке статус unknown_column.';
    expect(cleanReasoning(text, 'x').text).toBe(
      'Файл отправлен: изменено 41 цена.\nПропущено 2 строки.\nВ одной строке.',
    );
  });

  test('список и таблица с кодом: переводы строк и строки с числами целы', () => {
    const text =
      'Шорт-лист: 10 поставщиков.\n1. Ромашка, Москва, 450.\n2. Василёк, Казань, 380.\n' +
      '3. Лютик, Пермь.\n\n| Статус | Число |\n| no_price | 12 |\nКого берём?';
    expect(cleanReasoning(text, 'x').text).toBe(
      text.replace('no_price', '').replace('|  |', '| |'),
    );
  });

  test('две пометки без фраз о себе - не рассуждение: стираются только коды', () => {
    const text = 'Статус no_price у 3 строк. Статус unknown_column у 2 строк.';
    const cut = cleanReasoning(text, 'x');
    expect(cut.text).toBe('Статус у 3 строк. Статус у 2 строк.');
    expect(cut.empty).toBe(false);
  });

  test('рассуждения в конце отчёта: отчёт цел, фразы о себе убраны, код снят', () => {
    const text =
      'Файл «прайс.xlsx» отправлен в чат: изменено 41 цена.\n' +
      '1. Строка 12 без цены (no_price).\nЯ должен был проверить supplierId.';
    const cut = cleanReasoning(text, REQUEST);
    expect(cut.text).toBe(
      'Файл «прайс.xlsx» отправлен в чат: изменено 41 цена.\n1. Строка 12 без цены.',
    );
    expect(cut.empty).toBe(false);
  });

  test('шорт-лист с рассуждением в конце: список цел', () => {
    const text =
      'Шорт-лист: 3 поставщика.\n1. Ромашка, Москва.\n2. Василёк, Казань.\n' +
      'Нужно согласие сотрудника, статус need_consent.';
    const cut = cleanReasoning(text, 'собери шорт-лист');
    expect(cut.text).toBe('Шорт-лист: 3 поставщика.\n1. Ромашка, Москва.\n2. Василёк, Казань.');
    expect(cut.empty).toBe(false);
  });

  test('одни явные рассуждения - пустой итог (вместо него короткий текст)', () => {
    const cut = cleanReasoning(ONLY_REASONING, REQUEST);
    expect(cut.found).toBe(true);
    expect(cut.empty).toBe(true);
  });

  for (const [index, reply] of GOOD_REPLIES.entries()) {
    test(`обычный ответ ${index + 1} не меняется`, () => {
      const cut = cleanReasoning(reply, REQUEST);
      expect(cut.found).toBe(false);
      expect(cut.text).toBe(reply);
    });
  }

  test('слова из просьбы сотрудника (код, имя поля) не считаются рассуждением', () => {
    const text = 'Колонка unit_price найдена, пересчёт готов.';
    expect(cleanReasoning(text, 'пересчитай unit_price').found).toBe(false);
  });
});

describe('итог хода сотрудника', () => {
  const wrap = (guard: boolean): void =>
    configureTurnRuntimeWrap({
      enabled: false,
      stepTextEnabled: false,
      foreignGuard: guard,
      pricesAgentId: 'prices',
    });

  test('страховка включена - итог без рассуждений', async () => {
    wrap(true);
    const { runtime, spec } = scriptedRuntime(declaration, {}, [say(LEAK)]);
    expect((await runtime.run(spec, 'prices/t-74', REQUEST)).output).toBe(CLEAN);
  });

  test('страховка выключена - текст прежний', async () => {
    wrap(false);
    const { runtime, spec } = scriptedRuntime(declaration, {}, [say(LEAK)]);
    expect((await runtime.run(spec, 'prices/t-74', REQUEST)).output).toBe(LEAK);
  });

  test('одни рассуждения: короткий текст, повтора хода нет (файл не уйдёт дважды)', async () => {
    wrap(true);
    const { runtime, spec } = scriptedRuntime(declaration, {}, [say(ONLY_REASONING)]);
    expect((await runtime.run(spec, 'prices/t-74b', REQUEST)).output).toBe(
      REASONING_FALLBACK_TEXT,
    );
  });

  test('отчёт с кодом: итог без кода, строки на месте', async () => {
    wrap(true);
    const report = 'Файл отправлен: изменено 41 цена.\nПропущено 2 строки (no_price).';
    const { runtime, spec } = scriptedRuntime(declaration, {}, [say(report)]);
    expect((await runtime.run(spec, 'prices/t-74c', REQUEST)).output).toBe(
      'Файл отправлен: изменено 41 цена.\nПропущено 2 строки.',
    );
  });
});
