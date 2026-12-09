import { describe, expect, test } from 'bun:test';
import { resolveOperationKey } from '@business-ai/core';
import type { ChatFile } from '@business-ai/core';
import {
  SEND_BLANK_SPECIFICATION_TOOL,
  sendBlankSpecification,
} from '../../src/blank-specification';
import { noteEmployeeMessage } from '../../src/agents/documents/employee-messages';
import { DocumentFormRefusedError } from '../../src/document-forms-client';
import { buildFormsWorld, decode, encode, type FormsWorld } from './document-forms-support';
import { countTemplateBraces } from '../../src/template-blank-tags';
import { UNFILLED_FIELD_MARKER } from '../../src/unfilled-field-marker';
import {
  DocxRenderContract,
  para,
  paragraphTexts,
  partXml,
  syntheticDocx,
  table,
  tableRow,
} from './template-blank-support';

/** Пустая спецификация (patch-141): приложение № 1 нашего шаблона без договора. Синтетика. */

const THREAD = 'documents/u-blank';
const OTHER_THREAD = 'documents/u-blank-other';
const PR_CONTRACT = 'Шаблон_ПР_Договора_на_поставку_контрактной_продукции.docx';
const MG_CONTRACT = '2026_МГ_Шаблон_Договора_на_поставку_контрактной_продукции.docx';
const PR_READY = 'Шаблон_ПР_Договора_на_поставку_готовой_продукции.docx';
/** Тексты договоров: в файл спецификации ни один из них не попадает. */
const BODIES = {
  [PR_CONTRACT]: 'договор ПР контрактная: штраф 999',
  [MG_CONTRACT]: 'договор МГ контрактная: штраф 777',
  [PR_READY]: 'договор ПР готовая: штраф 555',
} as const;
type TemplatePath = keyof typeof BODIES;
const ALL_TEMPLATES = Object.keys(BODIES) as TemplatePath[];
const APPENDIX = 'Спецификация № {{spec_number}} от {{spec_date}}\n{{items.name}} {{items.sum}}';
const LABELS = ['spec_number', 'spec_date', 'items.name', 'items.sum'];
/** Приложение после пустого шаблона: каждое поле - ровно «[ЗАПОЛНИТЬ]». */
const BLANK_APPENDIX = [
  `Спецификация № ${UNFILLED_FIELD_MARKER} от ${UNFILLED_FIELD_MARKER}`,
  `${UNFILLED_FIELD_MARKER} ${UNFILLED_FIELD_MARKER}`,
].join('\n');
/** Просьба владельца из живого бага дословно: юрлицо в ней не названо. */
const OWNER_REQUEST = 'выдай мне шаблон спецификации к договору контрактной продукции';
const NEXT_TURN = 2;

async function blankWorld(paths: readonly TemplatePath[] = ALL_TEMPLATES): Promise<FormsWorld> {
  const world = await buildFormsWorld(THREAD);
  for (const path of paths) world.deps.files.put(path, encode(BODIES[path]), 1);
  world.forms.appendix = { text: APPENDIX, placeholders: LABELS };
  return world;
}

type BlankArgs = { entity?: 'pr' | 'mg'; variant?: 'ready' | 'contract' };

const run = (world: FormsWorld, args: BlankArgs = {}, turnNumber = 1, threadId = THREAD) =>
  sendBlankSpecification.execute(args, world.deps, world.context({ turnNumber, threadId }));

/** Ключи канала, с которыми уходили файлы. */
function spyKeys(world: FormsWorld): string[] {
  const keys: string[] = [];
  const original = world.chat.sendFile.bind(world.chat);
  world.chat.sendFile = async (threadId: string, file: ChatFile, key: string) => {
    keys.push(key);
    await original(threadId, file, key);
  };
  return keys;
}

const fileText = (file: ChatFile | undefined): string =>
  decode(file?.content ?? new Uint8Array());

describe('пустая спецификация: что уходит', () => {
  test('просьба владельца без юрлица - один вопрос, файла нет', async () => {
    const world = await blankWorld();
    await world.say(OWNER_REQUEST);
    // Модель угадала «Прагматику», как в живом баге: код не верит догадке и спрашивает.
    const result = await run(world, { entity: 'pr', variant: 'contract' });
    expect(result.status).toBe('ask');
    expect(result.question).toBe(
      'Спецификацию для какого юрлица: «Прагматика» или «Мастер Гифтс»?',
    );
    expect(result.message).toContain('ОДИН короткий вопрос');
    expect(world.forms.extracted).toEqual([]);
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });

  test('после ответа уходит только приложение № 1 нужного шаблона, без договора', async () => {
    const world = await blankWorld();
    await world.say(OWNER_REQUEST);
    await world.say('Прагматика');
    const result = await run(world, { variant: 'contract' }, NEXT_TURN);
    expect(result.status).toBe('sent');
    // Приложение вырезано из договора ПР на контрактную продукцию, а не из другого.
    expect(world.forms.extracted).toEqual([BODIES[PR_CONTRACT]]);
    const [file] = world.chat.files(THREAD);
    expect(file?.name).toBe(`Пустая_спецификация_к_${PR_CONTRACT}`);
    // Данных сделки нет: на месте меток «[ЗАПОЛНИТЬ]» (patch-147), текста договора нет.
    expect(fileText(file)).toBe(BLANK_APPENDIX);
    expect(fileText(file)).not.toContain('штраф');
    expect(result.message).toContain('без договора и без данных сделки');
  });

  test('юрлицо и тип в одной просьбе - файл сразу, «готовая» по краткому ответу', async () => {
    const world = await blankWorld();
    await world.say('пришли шаблон спецификации МГ, контрактное производство');
    expect((await run(world)).status).toBe('sent');
    expect(world.forms.extracted).toEqual([BODIES[MG_CONTRACT]]);
    const ready = await blankWorld();
    await ready.say('бланк спецификации для Прагматики');
    expect((await run(ready, { entity: 'pr' })).question).toBe(
      'Спецификацию к какому договору: на готовую или на контрактную продукцию?',
    );
    await ready.say('готовая');
    expect((await run(ready, { entity: 'pr', variant: 'ready' }, NEXT_TURN)).status).toBe('sent');
    expect(ready.forms.extracted).toEqual([BODIES[PR_READY]]);
  });

  test('«готов подписать» и голое «контракт» типом не считаются', async () => {
    const world = await blankWorld();
    await world.say('я готов подписать, пришли шаблон спецификации к контракту ПР');
    const result = await run(world, { entity: 'pr', variant: 'ready' });
    expect(result.status).toBe('ask');
    expect(result.question).toContain('на готовую или на контрактную');
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });

  test('ничего не названо - вопрос сразу про юрлицо и тип', async () => {
    const world = await blankWorld();
    await world.say('нужен шаблон спецификации');
    const result = await run(world);
    expect(result.question).toBe(
      'Для какого юрлица («Прагматика» или «Мастер Гифтс») и к какому договору: на готовую ' +
        'или на контрактную продукцию?',
    );
  });

  test('названы оба юрлица: берётся выбранное моделью, без выбора - вопрос', async () => {
    const world = await blankWorld();
    await world.say('у Прагматики и у МГ есть договоры контрактной продукции');
    expect((await run(world, { variant: 'contract' })).status).toBe('ask');
    expect((await run(world, { entity: 'mg', variant: 'contract' })).status).toBe('sent');
    expect(world.forms.extracted).toEqual([BODIES[MG_CONTRACT]]);
  });

  test('сотрудник назвал МГ, модель передала ПР - уходит МГ', async () => {
    const world = await blankWorld();
    await world.say('шаблон спецификации Мастер Гифтс контрактной продукции');
    expect((await run(world, { entity: 'pr', variant: 'contract' })).status).toBe('sent');
    expect(world.forms.extracted).toEqual([BODIES[MG_CONTRACT]]);
  });
});

describe('пустая спецификация: ключи', () => {
  test('новая реплика - новый файл, повтор того же хода - один', async () => {
    const world = await blankWorld();
    const keys = spyKeys(world);
    await world.say('шаблон спецификации ПР контрактной продукции');
    await run(world);
    await run(world);
    expect(world.chat.files(THREAD)).toHaveLength(1);
    await run(world, {}, NEXT_TURN);
    expect(world.chat.files(THREAD)).toHaveLength(2);
    // Ключ канала: путь шаблона, тред и номер реплики.
    expect(keys).toEqual([
      `blank-specification:${PR_CONTRACT}:${THREAD}:1`,
      `blank-specification:${PR_CONTRACT}:${THREAD}:1`,
      `blank-specification:${PR_CONTRACT}:${THREAD}:${NEXT_TURN}`,
    ]);
  });

  test('ключ операции: тот же ход - тот же, другой ход или тред - другой', async () => {
    const world = await blankWorld();
    const args = { entity: 'pr', variant: 'contract' };
    const keyOf = (threadId: string, turn: number) =>
      resolveOperationKey(sendBlankSpecification, args, world.deps, threadId, '', turn);
    const first = await keyOf(THREAD, 1);
    expect(first).toBe(
      `${SEND_BLANK_SPECIFICATION_TOOL}:blank-specification:pr:contract@${THREAD}#1`,
    );
    expect(await keyOf(THREAD, 1)).toBe(first);
    expect(await keyOf(THREAD, NEXT_TURN)).not.toBe(first);
    expect(await keyOf(OTHER_THREAD, 1)).not.toBe(first);
  });

  test('другой тред - свой файл', async () => {
    const world = await blankWorld();
    await world.say('шаблон спецификации ПР контрактной продукции');
    await run(world);
    // Сообщения сотрудника у каждого треда свои: второй тред назвал юрлицо и тип сам.
    await noteEmployeeMessage(
      world.deps.state,
      OTHER_THREAD,
      'шаблон спецификации ПР контрактной продукции',
    );
    expect((await run(world, {}, 1, OTHER_THREAD)).status).toBe('sent');
    expect(world.chat.files(THREAD)).toHaveLength(1);
    expect(world.chat.files(OTHER_THREAD)).toHaveLength(1);
  });
});

describe('пустая спецификация: отказы', () => {
  test('шаблона нет на диске или он не из разрешённого перечня - файла нет', async () => {
    const world = await blankWorld([PR_READY]);
    await world.say('шаблон спецификации ПР контрактной продукции');
    const result = await run(world);
    expect(result.status).toBe('file_missing');
    const full = await blankWorld();
    const listed = { ...full, deps: { ...full.deps, templateAllowlist: [PR_READY] } };
    await listed.say('шаблон спецификации ПР контрактной продукции');
    expect((await run(listed)).status).toBe('file_missing');
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
    expect(listed.chat.outboxOf(THREAD)).toEqual([]);
  });

  test('приложение не вырезалось - понятный отказ, файла нет', async () => {
    const world = await blankWorld();
    await world.say('шаблон спецификации ПР контрактной продукции');
    world.forms.error = new DocumentFormRefusedError('appendix_not_found');
    const result = await run(world);
    expect(result.status).toBe('refused');
    expect(result.message).toContain('не удалось выделить приложение № 1');
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });

  test('без вида contract недоступна, плановый ход и вызов агентом не допускаются', async () => {
    const world = await blankWorld();
    await world.say('шаблон спецификации ПР контрактной продукции');
    const off = { ...world, deps: { ...world.deps, enabledKinds: ['invoice'] as const } };
    expect((await run(off as FormsWorld)).status).toBe('kind_disabled');
    for (const overrides of [
      { initiator: { kind: 'scheduler' } as never },
      { mode: 'call' as const, depth: 1 },
    ]) {
      const call = sendBlankSpecification.execute({}, world.deps, world.context(overrides));
      await expect(call).rejects.toThrow();
    }
    expect(world.chat.outboxOf(THREAD)).toEqual([]);
  });
});

/**
 * patch-147: приложение docx уходит тем же рендером, что сборка; в файле нет `{{`/`}}`. Живой
 * журнал 09.12: «пришли пустой шаблон NDA» попало в этот инструмент - NDA им не отправляется.
 */
describe('пустая спецификация: без сырых меток и не для NDA', () => {
  test('приложение docx: поля, строка позиций, условие и метка из нескольких run', async () => {
    const world = await blankWorld();
    const renderer = new DocxRenderContract();
    world.deps.renderer = renderer;
    world.forms.appendix = {
      text: '',
      placeholders: LABELS,
      bytes: syntheticDocx({
        body:
          para('Спецификация № {{spec_', 'number}} от {{spec_date}}') +
          table(tableRow('{{items.name}}', '{{items.sum}}')) +
          para('{{#if delivery_variant=pickup}}') +
          para('Самовывоз со склада') +
          para('{{/if}}'),
      }),
    };
    await world.say('шаблон спецификации Прагматика, контрактная продукция');
    expect((await run(world)).status).toBe('sent');
    const [file] = world.chat.files(THREAD);
    const content = file?.content ?? new Uint8Array();
    expect(renderer.requests).toHaveLength(1);
    expect(countTemplateBraces(content)).toBe(0);
    expect(paragraphTexts(partXml(content, 'word/document.xml'))).toEqual([
      `Спецификация № ${UNFILLED_FIELD_MARKER} от ${UNFILLED_FIELD_MARKER}`,
      UNFILLED_FIELD_MARKER,
      UNFILLED_FIELD_MARKER,
      'Самовывоз со склада',
    ]);
  });

  test('остались скобки - отказ, файла нет, событие журнала', async () => {
    const world = await blankWorld();
    const events: string[] = [];
    world.deps.log = (event: string) => {
      events.push(event);
    };
    world.forms.appendix = { text: 'Спецификация № {{spec_number}', placeholders: LABELS };
    await world.say('шаблон спецификации Прагматика, контрактная продукция');
    await expect(run(world)).rejects.toMatchObject({ code: 'validation_failed' });
    expect(world.chat.files(THREAD)).toEqual([]);
    expect(events).toEqual(['template_blank_tags_left']);
  });

  const ndaRequests = ['пришли пустой шаблон NDA Прагматики', 'пустое соглашение о неразглашении'];
  for (const request of ndaRequests) {
    test(`«${request}» - не спецификация: файла нет, модель идёт в sendTemplateFile`, async () => {
      const world = await blankWorld();
      await world.say(request);
      const result = await run(world, { entity: 'pr', variant: 'contract' });
      expect(result.status).toBe('not_specification');
      expect(result.message).toContain('sendTemplateFile');
      expect(world.forms.extracted).toEqual([]);
      expect(world.chat.outboxOf(THREAD)).toEqual([]);
    });
  }

  test('спецификация к NDA в той же фразе - это просьба о спецификации, отказа нет', async () => {
    const world = await blankWorld();
    await world.say('шаблон спецификации Прагматика контрактная, не NDA');
    expect((await run(world)).status).toBe('sent');
  });
});
