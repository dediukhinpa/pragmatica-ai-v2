import { describe, expect, test } from 'bun:test';
import { createSiteExportAgent } from '../../src/agents/site-export/declaration';
import { fillTemplateRows } from '../../src/agents/site-export/fill-template-rows';
import { openChatTemplate } from '../../src/agents/site-export/open-chat-template';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { reopenLastWorkbook } from '../../src/agents/site-export/reopen-last-workbook';
import { SITE_EXPORT_PROMPT } from '../../src/agents/site-export/prompt';
import { sendTemplateFile } from '../../src/agents/site-export/send-template-file';
import {
  TEMPLATE_LAST_NAMESPACE,
  readLastWorkbookId,
} from '../../src/agents/site-export/template-store';
import { THREAD_ID, buildBook, buildTemplateWorld } from './site-template-support';

/** Последняя книга треда (бой site/1952, 16.12): правки к отправленному файлу в новом ходе. */

const flags = {
  requestedByEmployee: false,
  confirmedByEmployee: false,
  overwrite: false,
  stampManager: true,
} as const;
/** Номер реплики сотрудника в «новом» ходе (отправка шла в ходе по умолчанию). */
const LATER_TURN = 40;

describe('указатель последней книги', () => {
  test('его пишет saveWorkbook: открытие, чистый шаблон и правка', async () => {
    const world = await buildTemplateWorld();
    expect(await readLastWorkbookId(world.deps, THREAD_ID)).toBeNull();
    const clean = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    expect(await readLastWorkbookId(world.deps, THREAD_ID)).toBe(clean.workbookId ?? '');
    world.setChatFile('мой.xlsx', buildBook({}));
    const opened = await openChatTemplate.execute({}, world.deps, world.ctxOf('op-2'));
    expect(opened.workbookId).not.toBe(clean.workbookId);
    expect(await readLastWorkbookId(world.deps, THREAD_ID)).toBe(opened.workbookId ?? '');
  });

  test('указатель живёт в своём пространстве и хранится по threadId', async () => {
    const world = await buildTemplateWorld();
    await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    expect(TEMPLATE_LAST_NAMESPACE).toBe('site-template-last.v1');
    const stored = await world.deps.state.get(TEMPLATE_LAST_NAMESPACE, THREAD_ID);
    expect(stored).not.toBeNull();
    expect(await world.deps.state.get(TEMPLATE_LAST_NAMESPACE, 'orders/other')).toBeNull();
  });
});

describe('reopenLastWorkbook', () => {
  test('после отправки в новом ходе: тот же workbookId, alreadySent, правка дописывает строки', async () => {
    const world = await buildTemplateWorld();
    const { workbookId = '' } = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    await fillTemplateRows.execute(
      { ...flags, workbookId, items: [{ cells: [{ column: 'Название', value: 'Кепка' }] }] },
      world.deps,
      world.ctxOf('op-2'),
    );
    await sendTemplateFile.execute({ workbookId }, world.deps, world.ctxOf('op-3'));
    const later = { ...world.ctxOf('op-4'), turnNumber: LATER_TURN };
    const out = await reopenLastWorkbook.execute({}, world.deps, later);
    expect(out).toMatchObject({
      status: 'ok',
      workbookId,
      alreadySent: true,
      sentRevision: 1,
      changedSinceSend: false,
      revision: 1,
    });
    expect(out.summary?.firstFreeRow).toBe(13);
    // Правка идёт в ту же книгу и поднимает версию: у сотрудника теперь старая.
    await fillTemplateRows.execute(
      {
        ...flags,
        workbookId: out.workbookId ?? '',
        items: [{ cells: [{ column: 'Название', value: 'Ручка' }] }],
      },
      world.deps,
      world.ctxOf('op-5'),
    );
    const again = await reopenLastWorkbook.execute({}, world.deps, world.ctxOf('op-6'));
    expect(again).toMatchObject({ workbookId, revision: 2, changedSinceSend: true });
    expect(JSON.stringify(again)).not.toContain('base64');
  });

  test('книга не отправлялась: alreadySent=false без sentRevision', async () => {
    const world = await buildTemplateWorld();
    await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    const out = await reopenLastWorkbook.execute({}, world.deps, world.ctxOf('op-2'));
    expect(out.status).toBe('ok');
    expect(out.alreadySent).toBe(false);
    expect(out.sentRevision).toBeUndefined();
  });

  test('нет указателя: честный not_found без workbookId', async () => {
    const world = await buildTemplateWorld();
    const out = await reopenLastWorkbook.execute({}, world.deps, world.ctx);
    expect(out.status).toBe('not_found');
    expect(out.workbookId).toBeUndefined();
    expect(out.message).toContain('prepareCleanTemplate');
  });

  test('указатель есть, а книга исчезла (ретенция): not_found, а не сбой', async () => {
    const world = await buildTemplateWorld();
    await world.deps.state.put(TEMPLATE_LAST_NAMESPACE, THREAD_ID, { workbookId: 'wb-gone' });
    const out = await reopenLastWorkbook.execute({}, world.deps, world.ctxOf('op-2'));
    expect(out.status).toBe('not_found');
  });

  test('инструмент объявлен у агента, правило и запрет «пришлите шаблон» в промпте', () => {
    const names = createSiteExportAgent({ model: 'm' }).tools.map((tool) => tool.name);
    expect(names).toContain('reopenLastWorkbook');
    expect(SITE_EXPORT_PROMPT).toContain('reopenLastWorkbook');
    expect(SITE_EXPORT_PROMPT).toContain('«пришлите шаблон»');
  });
});
