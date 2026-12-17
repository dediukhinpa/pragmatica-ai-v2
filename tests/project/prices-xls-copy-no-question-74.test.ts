import { describe, expect, test } from 'bun:test';
import {
  UNSUPPORTED_MESSAGE,
  editPricesInSourceFile,
} from '../../src/agents/prices/price-edit-source';
import { PRICES_PROMPT } from '../../src/agents/prices/prompt';

/**
 * .74 (решение владельца 17.12): на просьбу пересчитать цены в файле xls xlsx-копия делается
 * сразу, без вопроса о согласии. Для скана, pdf и отказа проверок согласие остаётся.
 */

describe('xls: xlsx-копия без вопроса', () => {
  test('промпт: для xls копия сразу, для остальных по согласию', () => {
    const rule = PRICES_PROMPT.slice(PRICES_PROMPT.indexOf('Единственное исключение'));
    expect(rule).toContain('Для xls xlsx-копию с тем же содержимым делай сразу, без вопроса');
    expect(rule).toContain('ТОЛЬКО если он согласится');
    const step = PRICES_PROMPT.slice(PRICES_PROMPT.indexOf('При unsupported_format для файла xls'));
    expect(step).toContain('БЕЗ вопроса о согласии');
    expect(step).toContain('только с согласия сотрудника');
  });

  test('ответ инструмента и описание: xls без вопроса, остальное по согласию', () => {
    expect(UNSUPPORTED_MESSAGE).toContain('Если файл xls - сразу сделайте xlsx-копию');
    expect(UNSUPPORTED_MESSAGE).toContain('без вопроса о согласии');
    expect(UNSUPPORTED_MESSAGE).toContain('ТОЛЬКО с согласия');
    expect(editPricesInSourceFile.description).toContain('для xls сразу делайте xlsx-копию');
  });
});
