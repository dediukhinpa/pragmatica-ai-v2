import { afterAll, describe, expect, test } from 'bun:test';
import type { AgentDeclaration } from '@business-ai/core';
import { say, scriptedRuntime } from '@business-ai/testing';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { dropInternalCodeSentences } from '../../src/reply-internal-codes';
import { MODEL_ALIAS } from '../agents/support';

/**
 * .74: служебные коды статусов не уходят сотруднику. Бой prices/2508: в ответ попали русские
 * рассуждения модели с кодом статуса; латинская страховка их не видела.
 */

const LEAK =
  'Файл xls на месте не правится.\n\n' +
  'no_coordinates - потому что файл не разбирался до правки на месте. Формат старый.\n\n' +
  'Сделать xlsx-копию с тем же содержимым? Нужно ваше согласие.';
const CLEAN =
  'Файл xls на месте не правится.\n\n' +
  'Формат старый.\n\n' +
  'Сделать xlsx-копию с тем же содержимым? Нужно ваше согласие.';

const declaration: AgentDeclaration = {
  id: 'prices',
  prompt: 'Тест .74',
  tools: [],
  validators: [],
  model: MODEL_ALIAS,
};

afterAll(() =>
  configureTurnRuntimeWrap({ enabled: false, stepTextEnabled: false, pricesAgentId: '' }),
);

describe('служебные коды в ответе', () => {
  test('предложение с кодом убирается, вопрос и остальное остаются', () => {
    expect(dropInternalCodeSentences(LEAK, 'пересчитай')).toBe(CLEAN);
  });

  test('имена файлов, ссылки, код в кавычках, блоки кода и слова сотрудника не трогаются', () => {
    for (const text of [
      'Файл price_list.xlsx готов.',
      'Ссылка: https://example.test/a_b_c',
      'Поле `unit_price` не менялось.',
      '```\nstatus = no_coordinates\n```',
      'Артикул ab-12 и цена 5 руб.',
    ]) {
      expect(dropInternalCodeSentences(text, 'прайс')).toBe(text);
    }
    expect(dropInternalCodeSentences('Колонка unit_price найдена.', 'есть unit_price')).toBe(
      'Колонка unit_price найдена.',
    );
  });

  test('весь ответ из кодов не превращается в пустой', () => {
    expect(dropInternalCodeSentences('no_coordinates.', 'x')).toBe('no_coordinates.');
  });
});

describe('итог хода сотрудника', () => {
  for (const guard of [true, false]) {
    test(`страховка ${guard ? 'включена - кода нет' : 'выключена - текст прежний'}`, async () => {
      configureTurnRuntimeWrap({
        enabled: false,
        stepTextEnabled: false,
        foreignGuard: guard,
        pricesAgentId: 'prices',
      });
      const { runtime, spec } = scriptedRuntime(declaration, {}, [say(LEAK)]);
      const output = (await runtime.run(spec, 'prices/t-74', 'пересчитай')).output;
      expect(output).toBe(guard ? CLEAN : LEAK);
    });
  }
});
