import { beforeEach, describe, expect, test } from 'bun:test';
import {
  PAGED_FILE_ABSOLUTE_MAX_CHARS,
  pagedReadCache,
  readChatAttachmentsPaged,
} from '../../src/documents-paged-reader';
import { buildPagedRig } from './support-paged-reader';

/**
 * .75 (владелец 2508, 18.12): тот же прайс прислан снова под новым «(N)» после сессии с другими
 * прочитанными файлами. Копии по содержимому читаются один раз, под первым именем, и просьба
 * прочитать файл по новому имени получала «не найден». Имена и тексты вымышленные.
 */

const OLD_COPY = 'Прайс чайные наборы (3).xlsx';
const NEW_COPY = 'Прайс чайные наборы (4).xlsx';
const PRICE_TEXT = 'Позиция 1; цена 100';

beforeEach(() => {
  pagedReadCache.clear();
});

function rigWith(files: Array<{ name: string; text: string }>) {
  return buildPagedRig({ files });
}

describe('повтор того же файла под новым именем', () => {
  const others = [
    { name: 'Каталог подарочных наборов (9).pdf', text: 'Каталог' },
    { name: 'Прайс шоколад (8).xlsx', text: 'Шоколад' },
  ];

  test('новое имя читается: файл тот же по содержимому', async () => {
    const rig = rigWith([
      ...others,
      { name: OLD_COPY, text: PRICE_TEXT },
      { name: NEW_COPY, text: PRICE_TEXT },
    ]);
    const out = await readChatAttachmentsPaged.execute(
      { fileName: NEW_COPY },
      rig.deps,
      rig.context(),
    );
    expect(out.part?.text).toContain(PRICE_TEXT);
  });

  test('старое имя по-прежнему читается', async () => {
    const rig = rigWith([
      ...others,
      { name: OLD_COPY, text: PRICE_TEXT },
      { name: NEW_COPY, text: PRICE_TEXT },
    ]);
    const out = await readChatAttachmentsPaged.execute(
      { fileName: OLD_COPY },
      rig.deps,
      rig.context(),
    );
    expect(out.part?.text).toContain(PRICE_TEXT);
  });

  test('разные по содержимому файлы с похожими именами не склеиваются', async () => {
    const rig = rigWith([
      ...others,
      { name: OLD_COPY, text: PRICE_TEXT },
      { name: NEW_COPY, text: 'Другой прайс; цена 200' },
    ]);
    const out = await readChatAttachmentsPaged.execute(
      { fileName: NEW_COPY },
      rig.deps,
      rig.context(),
    );
    expect(out.part?.text).toContain('цена 200');
  });

  test('два больших файла до нового: общий объём не выбрасывает новый файл', async () => {
    const big = 'x'.repeat(PAGED_FILE_ABSOLUTE_MAX_CHARS + 10);
    const rig = rigWith([
      { name: 'Каталог подарочных наборов (9).pdf', text: big },
      { name: 'Прайс шоколад (8).xlsx', text: big.replace('x', 'y') },
      { name: NEW_COPY, text: PRICE_TEXT },
    ]);
    const out = await readChatAttachmentsPaged.execute(
      { fileName: NEW_COPY },
      rig.deps,
      rig.context(),
    );
    expect(out.part?.text).toContain(PRICE_TEXT);
  }, 60_000);
});
