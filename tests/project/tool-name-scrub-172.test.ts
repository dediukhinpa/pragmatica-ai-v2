import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AgentDeclaration, AnyToolDefinition } from '@business-ai/core';
import { say, scriptedRuntime } from '@business-ai/testing';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import { LEGACY_EMPLOYEE_LANGUAGE_PROMPT } from '../../src/legacy-tool-texts';
import {
  TOOL_NAME_REPLACEMENT,
  rememberToolNames,
  resetToolNames,
  scrubToolNames,
} from '../../src/tool-name-scrub';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * patch-172: имена инструментов не уходят собеседнику; остальной текст ответа не меняется.
 * Бой 09:33: «прочитала readChatAttachments…» и «попросите сотрудника прислать .xlsx».
 */

const tool = (name: string): AnyToolDefinition => ({ name }) as unknown as AnyToolDefinition;

function declarationWith(...names: string[]): AgentDeclaration {
  return {
    id: 'site-export',
    prompt: 'Тест 172',
    tools: names.map(tool),
    validators: [],
    model: MODEL_ALIAS,
  };
}

beforeEach(() => {
  resetToolNames();
  rememberToolNames(
    declarationWith('readChatAttachments', 'readChatAttachmentsPaged', 'fillTemplateRows'),
  );
});
afterAll(resetToolNames);
afterAll(() =>
  configureTurnRuntimeWrap({ enabled: false, stepTextEnabled: false, pricesAgentId: '' }),
);

describe('имена инструментов в ответе', () => {
  test('имя в любом обрамлении - нейтральное слово, остальное как было', () => {
    expect(scrubToolNames('Прочитала файл через readChatAttachments, дальше заполню.')).toBe(
      `Прочитала файл через ${TOOL_NAME_REPLACEMENT}, дальше заполню.`,
    );
    expect(scrubToolNames('Вызвала `fillTemplateRows()` для 25 строк.')).toBe(
      `Вызвала ${TOOL_NAME_REPLACEMENT} для 25 строк.`,
    );
    expect(scrubToolNames('Шаг «readChatAttachmentsPaged» не нужен.')).toBe(
      `Шаг ${TOOL_NAME_REPLACEMENT} не нужен.`,
    );
  });

  test('длинное имя не режется более коротким, вложенным в него', () => {
    expect(scrubToolNames('readChatAttachmentsPaged')).toBe(TOOL_NAME_REPLACEMENT);
  });

  test('слова, названия товаров и латиница без имён инструментов не меняются', () => {
    for (const text of [
      'Заполнила 120 строк шаблона, файл ниже.',
      'Плед iPhone-чехол и readChat без имени инструмента.',
      'Сотрудник отдела закупок прислал прайс: прочитала его целиком.',
      'Ссылка: https://example.test/fillTemplateRowsX',
    ]) {
      expect(scrubToolNames(text)).toBe(text);
    }
  });

  test('не camelCase-имена не запоминаются; без имён текст прежний', () => {
    resetToolNames();
    rememberToolNames(declarationWith('search', 'web_fetch'));
    const text = 'Поиск search и web_fetch.';
    expect(scrubToolNames(text)).toBe(text);
  });
});

describe('итог хода сотрудника', () => {
  const reply = 'Прочитала прайс через readChatAttachments и заполнила 120 строк.';
  const clean = `Прочитала прайс через ${TOOL_NAME_REPLACEMENT} и заполнила 120 строк.`;

  for (const guard of [true, false]) {
    const title = guard ? 'включена - имени нет' : 'выключена - текст прежний';
    test(`страховка итога ${title}`, async () => {
      configureTurnRuntimeWrap({
        enabled: false,
        stepTextEnabled: false,
        foreignGuard: guard,
        pricesAgentId: 'prices',
      });
      const { runtime, spec } = scriptedRuntime(declarationWith(), {}, [say(reply)]);
      const output = (await runtime.run(spec, 'site/t-172', 'заполни')).output;
      expect(output).toBe(guard ? clean : reply);
    });
  }
});

describe('промпт всех агентов', () => {
  test('обращение напрямую, на «вы»; пояснения инструментов - пересказать своими словами', () => {
    expect(LEGACY_EMPLOYEE_LANGUAGE_PROMPT).toContain('напрямую, на «вы»');
    expect(LEGACY_EMPLOYEE_LANGUAGE_PROMPT).toContain('а не «попросите сотрудника');
  });
});
