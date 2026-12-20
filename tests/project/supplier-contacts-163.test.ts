import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AgentDeclaration, AnyToolDefinition, ChatMessage } from '@business-ai/core';
import { callTool, say, scriptedRuntime } from '@business-ai/testing';
import {
  SUPPLIER_CONTACTS_PROMPT,
  contactsText,
  showSupplierContacts,
  shownNote,
  withSupplierContactsTool,
} from '../../src/supplier-contacts-show';
import {
  TOOL_SUMMARY_FAMILIES,
  configureToolSummaryGuard,
  fakeSummaryFamily,
  withToolCallNotes,
} from '../../src/assembly/tool-summary-guard';
import type { SupplierCard } from '../../src/kit/domain/supplier-card';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/** patch-163: контакты поставщика показывает код, модель видит только число. */

const THREAD = 'order/t-163-contacts';
/** Синтетическая карточка: вымышленные значения. */
const CARD = {
  id: 'sup-163',
  name: 'ООО Пример Посуда',
  contacts: [
    {
      fullName: 'Иван Примеров',
      position: 'менеджер',
      phone: '+7 900 000-23-28',
      isPrimary: false,
    },
    {
      fullName: 'Пётр Образцов',
      email: 'zakaz@primer-posuda.example',
      roles: ['director'],
      isPrimary: true,
    },
    { fullName: 'Без связи', isPrimary: false },
  ],
} as unknown as SupplierCard;

let replies: Array<{ threadId: string; text: string }> = [];
let audits: string[] = [];
let allowed = true;

const host = {
  supplierCards: {
    suppliers: { getCard: async (id: string) => (id === CARD.id ? CARD : null) },
    chat: {
      reply: async (threadId: string, message: ChatMessage) => {
        replies.push({ threadId, text: message.text ?? '' });
      },
    },
    clock: { now: () => new Date('2026-12-10T05:22:00Z') },
    audit: { append: async (entry: { details: string }) => void audits.push(entry.details) },
    access: { isAllowed: async () => allowed },
  },
};

const declaration: AgentDeclaration = withToolCallNotes({
  id: 'order-calc',
  prompt: 'Тест 163 контакты',
  tools: [showSupplierContacts as unknown as AnyToolDefinition],
  validators: [],
  model: MODEL_ALIAS,
});
/** Ход сотрудника в чате: так инструмент видит инициатора. */
const EMPLOYEE = { context: { initiator: { kind: 'user' as const, userId: 'u-163' } } };
const CONTACTS = TOOL_SUMMARY_FAMILIES.find((family) => family.id === 'contacts');

beforeEach(() => {
  replies = [];
  audits = [];
  allowed = true;
  configureToolSummaryGuard({ enabled: true });
});
afterAll(() => configureToolSummaryGuard({ enabled: false }));

describe('сообщение с контактами', () => {
  test('основной первым, без способов связи не печатается, значения целиком', () => {
    expect(contactsText(CARD)).toBe(
      [
        '[B]Контакты поставщика «ООО Пример Посуда»[/B]',
        '',
        '[B]Пётр Образцов, генеральный директор[/B] (основной)',
        '• zakaz@primer-posuda.example',
        '',
        '[B]Иван Примеров, менеджер[/B]',
        '• тел. +7 900 000-23-28',
      ].join('\n'),
    );
  });

  test('нет ни одного способа связи - null', () => {
    const empty = { ...CARD, contacts: [{ fullName: 'Без связи', isPrimary: true }] };
    expect(contactsText(empty as unknown as SupplierCard)).toBeNull();
  });
});

describe('инструмент', () => {
  test('контакты отправляет код, модели - только число, ход закончен', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declaration, host, [
      callTool('c1', 'showSupplierContacts', { id: CARD.id }),
    ]);
    const result = await runtime.run(spec, THREAD, 'дай контакты поставщика', EMPLOYEE);
    // Итог хода (он же в истории) - без значений контактов.
    expect(result.output).toBe(shownNote(CARD.name, 2));
    expect(replies).toEqual([{ threadId: THREAD, text: contactsText(CARD) ?? '' }]);
    expect(audits).toEqual(['supplier=sup-163 contacts=2']);
    // Шага модели после показа нет; значения в модель не уходили.
    expect(gateway.requests).toHaveLength(1);
    expect(JSON.stringify(gateway.requests)).not.toContain('2328');
  });

  test('права записи карточек не нужно: хватает доступа к боту', async () => {
    allowed = false;
    const { runtime, spec } = scriptedRuntime(declaration, host, [
      callTool('c1', 'showSupplierContacts', { id: CARD.id }),
    ]);
    await runtime.run(spec, THREAD, 'какой у них телефон', EMPLOYEE);
    expect(replies).toEqual([{ threadId: THREAD, text: contactsText(CARD) ?? '' }]);
  });

  test('не ход сотрудника в чате - ничего не отправлено', async () => {
    const { runtime, spec } = scriptedRuntime(declaration, host, [
      callTool('c1', 'showSupplierContacts', { id: CARD.id }),
      say('Не могу показать.'),
    ]);
    await runtime.run(spec, THREAD, 'дай контакты');
    expect(replies).toEqual([]);
  });

  test('сборка: инструмент и правило промпта - у агентов с поиском карточек', () => {
    const find = { name: 'findSupplierCard' } as unknown as AnyToolDefinition;
    const withFind = withSupplierContactsTool({ ...declaration, tools: [find] });
    expect(withFind.tools.map((tool) => tool.name)).toEqual([
      'findSupplierCard',
      'showSupplierContacts',
    ]);
    expect(withFind.prompt.endsWith(SUPPLIER_CONTACTS_PROMPT)).toBe(true);
    const without = withSupplierContactsTool({ ...declaration, tools: [] });
    expect(without.tools).toEqual([]);
  });
});

describe('страховка: маски контактов в ответе без показа', () => {
  test('ответы боя 05:22-05:24 пойманы, после показа - нет', () => {
    for (const text of [
      'Почта: z***@primer-posuda.example (скрыт)',
      'Почта для заказа: z***@primer-posuda.example',
      'Телефон ***2328 (скрыт)',
      'Контакты видны только в CRM.',
    ]) {
      expect(fakeSummaryFamily(text, new Set(['findSupplierCard']))?.id).toBe('contacts');
      expect(fakeSummaryFamily(text, new Set(['showSupplierContacts']))).toBeUndefined();
    }
  });

  test('ИНН по последним цифрам и обычные ответы не ловятся', () => {
    for (const text of [
      'ИНН ***1234 совпадает с карточкой.',
      'Нашла карточку «ООО Пример Посуда», основной контакт - директор.',
    ]) {
      expect(fakeSummaryFamily(text, new Set(['findSupplierCard']))).toBeUndefined();
    }
  });

  test('ход: маски без показа - повтор с принуждением, затем показ кодом', async () => {
    const { gateway, runtime, spec } = scriptedRuntime(declaration, host, [
      say('Телефон ***2328 (скрыт), остальное видно только в CRM.'),
      callTool('c1', 'showSupplierContacts', { id: CARD.id }),
    ]);
    await runtime.run(spec, THREAD, 'дай контакты', EMPLOYEE);
    expect(JSON.stringify(gateway.requests[1])).toContain(CONTACTS?.forceText ?? 'нет');
    expect(replies).toHaveLength(1);
  });
});
