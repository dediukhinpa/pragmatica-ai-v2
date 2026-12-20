import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AgentDeclaration, AnyToolDefinition } from '@business-ai/core';
import { say, scriptedRuntime } from '@business-ai/testing';
import {
  TOOL_SUMMARY_FAMILIES,
  asksContacts,
  configureToolSummaryGuard,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import { showSupplierContacts } from '../../src/supplier-contacts-show';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Бой 16.12 08:18: вопрос про юрлица по ИНН не должен давать отказ «не получилось показать
 * контакты». ИНН в тесте условный: длинные цифровые ряды тесты запрещают.
 */

const THREAD = 'order/t-200-contacts';
const EMPLOYEE = { context: { initiator: { kind: 'user' as const, userId: 'u-200' } } };
const MASKED = 'Почта для заказа: z***@primer.example (скрыт).';
const CONTACTS = TOOL_SUMMARY_FAMILIES.find((family) => family.id === 'contacts');

const declaration: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест 200 контакты не по теме',
  tools: [showSupplierContacts as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});

beforeEach(() => configureToolSummaryGuard({ enabled: true }));
afterAll(() => configureToolSummaryGuard({ enabled: false }));

describe('признак вопроса про контакты', () => {
  test('контакты, телефон, почта, связаться - да; юрлица и ИНН - нет', () => {
    for (const text of ['дай контакты', 'какой у них телефон', 'их e-mail?', 'как связаться']) {
      expect(asksContacts(text)).toBe(true);
    }
    for (const text of [
      'есть ли у ип мосеев инн 12345 еще юрлица?',
      'покажи реквизиты поставщика',
    ]) {
      expect(asksContacts(text)).toBe(false);
    }
  });
});

describe('ход не про контакты', () => {
  test('повтор без масок принимается: ответ по теме, не отказ про контакты', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declaration, {}, [
      say(MASKED),
      say('По ИНН 12345 других юрлиц в базе нет.'),
    ]);
    const result = await runtime.run(
      spec,
      THREAD,
      'Есть ли у ИП Мосеев ИНН 12345 ещё юрлица?',
      EMPLOYEE,
    );
    expect(result.output).toBe('По ИНН 12345 других юрлиц в базе нет.');
    expect(gateway.requests).toHaveLength(2);
    expect(JSON.stringify(gateway.requests[1])).toContain('Если вопрос не про контакты');
  });

  test('повтор снова с масками: честный отказ без слов «показать контакты»', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(MASKED),
      say(MASKED),
      say(MASKED),
    ]);
    const result = await runtime.run(
      spec,
      THREAD,
      'Есть ли у ИП Мосеев ИНН 12345 ещё юрлица?',
      EMPLOYEE,
    );
    expect(result.output).toBe(CONTACTS?.failTextOffTopic ?? 'нет');
    expect(result.output).not.toContain('показать контакты поставщика');
  });
});

describe('регрессия: настоящие контакты', () => {
  test('просят контакты, повтор без вызова инструмента - прежний отказ', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, {}, [
      say(MASKED),
      say('Контакты не нашла.'),
    ]);
    const result = await runtime.run(spec, THREAD, 'дай контакты поставщика', EMPLOYEE);
    expect(result.output).toBe(CONTACTS?.failText ?? 'нет');
  });
});
