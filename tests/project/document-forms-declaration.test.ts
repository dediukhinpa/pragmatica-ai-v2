import { afterAll, describe, expect, test } from 'bun:test';
import { removeTempDirs } from '@business-ai/testing';
import { createDocumentsAgent } from '../../src/agents/documents/declaration';
import {
  CHAT_FORM_PROMPT,
  FILL_REPORT_PROMPT,
  SPECIFICATION_FILE_PROMPT,
  SPECIFICATION_PROMPT,
} from '../../src/documents-forms-prompt';
import { PROJECT_EVENT_SEVERITY } from '../../src/event-severity';
import {
  DOCUMENT_SEND_FAILED_EVENT,
  FILL_REPORT_FAILED_EVENT,
} from '../../src/fill-report';
import { FILL_REPORT_APPENDED_EVENT } from '../../src/assembly/fill-report-guard';
import { buildPragmatika } from './support';

/** Подключение спецификаций, форм и списка «заполнено / осталось» к агенту (п.11). */

afterAll(removeTempDirs);

const NEW_TOOLS = [
  'sendSpecification',
  // Пустая спецификация (patch-141): «шаблон спецификации» без договора.
  'sendBlankSpecification',
  'sendSpecificationFromFile',
  'showFormFields',
  'fillForm',
];
type Options = Parameters<typeof createDocumentsAgent>[0];

const build = (options: Partial<Options>) => createDocumentsAgent({ model: 'm', ...options });
const added = (options: Partial<Options>): string[] =>
  build(options)
    .tools.map((tool) => tool.name)
    .filter((name) => NEW_TOOLS.includes(name));

describe('набор инструментов', () => {
  test('без флага нет ни инструментов, ни абзацев промпта', () => {
    const agent = build({ chatAttachments: true });
    expect(added({ chatAttachments: true })).toEqual([]);
    for (const text of [SPECIFICATION_PROMPT, SPECIFICATION_FILE_PROMPT, CHAT_FORM_PROMPT]) {
      expect(agent.prompt).not.toContain(text);
    }
    expect(agent.prompt).not.toContain(FILL_REPORT_PROMPT);
  });

  test('при DOCUMENTS_ENABLED_KINDS=contract есть все, виды при этом не включаются', () => {
    const base = { chatAttachments: true, specsForms: true, enabledKinds: ['contract'] } as const;
    expect(added(base as never)).toEqual(NEW_TOOLS);
    const agent = build(base as never);
    expect(agent.prompt).toContain(SPECIFICATION_PROMPT);
    const before = build({ chatAttachments: true, enabledKinds: ['contract'] } as never);
    const rest = agent.tools.filter((tool) => !NEW_TOOLS.includes(tool.name));
    expect(rest.map((tool) => tool.name)).toEqual(before.tools.map((tool) => tool.name));
  });

  test('без договоров спецификаций нет, формы от видов не зависят', () => {
    expect(
      added({ chatAttachments: true, specsForms: true, enabledKinds: ['invoice'] } as never),
    ).toEqual(['showFormFields', 'fillForm']);
  });

  test('без чтения файлов чата остаётся только наш шаблон', () => {
    expect(added({ specsForms: true })).toEqual(['sendSpecification', 'sendBlankSpecification']);
    expect(build({ specsForms: true }).prompt).not.toContain('sendSpecificationFromFile');
  });

  test('абзац о списке включается своей опцией', () => {
    expect(build({ fillReport: true }).prompt).toContain(FILL_REPORT_PROMPT);
  });
});

describe('сборка проекта', () => {
  const promptOf = (env: Record<string, string>): string =>
    buildPragmatika(env).app.registry.get('documents').prompt;

  test('список включён по умолчанию, false возвращает прежний промпт', () => {
    expect(promptOf({})).toContain(FILL_REPORT_PROMPT);
    expect(promptOf({ DOCUMENTS_FILL_REPORT_ENABLED: 'false' })).not.toContain(FILL_REPORT_PROMPT);
  });

  test('флаг спецификаций добавляет инструменты только агенту документов', () => {
    const on = buildPragmatika({ DOCUMENTS_SPECS_FORMS_ENABLED: 'true' }).app;
    const off = buildPragmatika().app;
    const names = (app: typeof on, id: string): string[] =>
      app.registry.get(id).tools.map((tool) => tool.name);
    expect(names(off, 'documents').filter((name) => NEW_TOOLS.includes(name))).toEqual([]);
    expect(names(on, 'documents')).toContain('sendSpecification');
    expect(names(on, 'documents')).toContain('sendBlankSpecification');
    for (const id of ['prices', 'order-calc', 'site-export']) {
      expect(names(on, id)).toEqual(names(off, id));
    }
  });

  test('у событий есть важность', () => {
    expect(PROJECT_EVENT_SEVERITY[DOCUMENT_SEND_FAILED_EVENT]).toBe('serious');
    expect(PROJECT_EVENT_SEVERITY[FILL_REPORT_FAILED_EVENT]).toBe('warning');
    expect(PROJECT_EVENT_SEVERITY[FILL_REPORT_APPENDED_EVENT]).toBe('info');
  });
});
