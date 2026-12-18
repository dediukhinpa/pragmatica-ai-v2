import { beforeEach, describe, expect, test } from 'bun:test';
import { pagedReadCache, readChatAttachmentsPaged } from '../../src/documents-paged-reader';
import { buildPagedRig } from './support-paged-reader';

/**
 * Жалоба 8 (.76): присланный файл вышел из реестра чата (ссылки живут около часа, перезапуск
 * службы их стирает), а модель просит его по имени. Ответ должен честно сказать об этом.
 * Имена вымышленные.
 */

const ASKED = 'Прайс чайные наборы (4).xlsx';
const GONE_PHRASE = 'больше не доступен в чате: пришлите его заново';

beforeEach(() => {
  pagedReadCache.clear();
});

describe('файл вышел из реестра чата', () => {
  test('реестр пуст: ответ говорит «пришлите заново», а не «в чате нет файлов»', async () => {
    const rig = buildPagedRig({ files: [] });
    const out = await readChatAttachmentsPaged.execute(
      { fileName: ASKED },
      rig.deps,
      rig.context(),
    );
    expect(out.instruction).toContain(GONE_PHRASE);
    expect(out.instruction).toContain(ASKED);
  });

  test('в чате другие файлы, названного нет: ошибка с той же фразой', async () => {
    const rig = buildPagedRig({ files: [{ name: 'Каталог (9).pdf', text: 'Каталог' }] });
    const call = readChatAttachmentsPaged.execute({ fileName: ASKED }, rig.deps, rig.context());
    await expect(call).rejects.toThrow(GONE_PHRASE);
  });

  test('неоднозначное имя: прежний текст без «пришлите заново»', async () => {
    const rig = buildPagedRig({
      files: [
        { name: 'договор_1.txt', text: 'Один' },
        { name: 'договор_2.txt', text: 'Два' },
      ],
    });
    const call = readChatAttachmentsPaged.execute({ fileName: 'договор' }, rig.deps, rig.context());
    await expect(call).rejects.toThrow('неоднозначно');
  });
});
