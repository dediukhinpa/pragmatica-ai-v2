import { beforeEach, describe, expect, test } from 'bun:test';
import { DomainError } from '@business-ai/core';
import { resolveChatFileName } from '../../src/chat-file-name';
import { pagedReadCache, readChatAttachmentsPaged } from '../../src/documents-paged-reader';
import { MemoryDocumentParser } from '@business-ai/adapters';
import { prepareCleanTemplate } from '../../src/agents/site-export/prepare-clean-template';
import { transferTemplateRows } from '../../src/agents/site-export/transfer-template-rows';
import { buildTemplateWorld } from '../agents/site-template-support';
import { buildPagedRig } from './support-paged-reader';

/**
 * .74 (site/2508, 17.12): после обратной подстановки масок модель называла файл «Прайс
 * Chokodelika» вместо настоящего «CHOKODELIKA» и трижды получала «не найден». Имена здесь
 * вымышленные, написание искажено так же.
 */

const REAL = 'ПРАЙС подарочные наборы CHOKODELIKA 29.09.2026 (7).xlsx';
const DISTORTED = 'ПРАЙС подарочные наборы Прайс Chokodelika 29.09.2026 (7).xlsx';
const ATTEMPTS = 3;

beforeEach(() => {
  pagedReadCache.clear();
});

describe('имя файла чата исправляет код', () => {
  test('искажённое имя: единственный файл того же вида', () => {
    expect(resolveChatFileName([REAL, 'письмо.docx'], DISTORTED)).toBe(REAL);
  });

  test('несколько файлов одного вида: единственный лучший по словам', () => {
    const other = 'Договор поставки 01.01.2026.xlsx';
    expect(resolveChatFileName([REAL, other], DISTORTED)).toBe(REAL);
  });

  test('второй живой случай: «Прайс Ромашка» вместо «РОМАШКА»', () => {
    const real = 'ПРАЙС подарочные наборы РОМАШКА 29.09.2026 (7).xlsx';
    const asked = 'ПРАЙС подарочные наборы Прайс Ромашка 29.09.2026 (7).xlsx';
    expect(resolveChatFileName([real], asked)).toBe(real);
  });

  test('единственный файл того же вида, но другой по словам: отказ, не чужой файл', () => {
    const asked = 'ПРАЙС подарочные наборы CHOKODELIKA 29.09.2026 (7).xlsx';
    expect(resolveChatFileName(['Копия прайс чайные пары.xlsx'], asked)).toBeUndefined();
  });

  test('другой номер в скобках: «(8)» вместо единственного «(7)» - отказ', () => {
    const asked = 'ПРАЙС подарочные наборы CHOKODELIKA 29.09.2026 (8).xlsx';
    expect(resolveChatFileName([REAL], asked)).toBeUndefined();
  });

  test('другая дата при единственном файле - отказ', () => {
    const asked = 'ПРАЙС подарочные наборы CHOKODELIKA 30.10.2026 (7).xlsx';
    expect(resolveChatFileName([REAL], asked)).toBeUndefined();
  });

  test('отличаются только значимые слова: «Счёт Ромашка» против «Счёт Альфа» - отказ', () => {
    expect(resolveChatFileName(['Счёт Альфа.pdf'], 'Счёт Ромашка.pdf')).toBeUndefined();
  });

  test('в запросе нет цифр, в имени файла есть: файл берётся', () => {
    const real = 'ПРАЙС подарочные наборы Ромашка 29.09.2026 (7).xlsx';
    const asked = 'ПРАЙС подарочные наборы РОМАШКА.xlsx';
    expect(resolveChatFileName([real], asked)).toBe(real);
    const distorted = 'ПРАЙС подарочные наборы Прайс Chokodelika.xlsx';
    expect(resolveChatFileName([REAL], distorted)).toBe(REAL);
  });

  test('два похожих файла: отказ', () => {
    const near = 'ПРАЙС подарочные наборы CHOKODELIKA 29.09.2026 (8).xlsx';
    expect(resolveChatFileName([REAL, near], 'ПРАЙС подарочные наборы 29.09.2026.xlsx'))
      .toBeUndefined();
  });

  test('совсем другое имя того же вида при нескольких файлах: отказ', () => {
    expect(resolveChatFileName([REAL, 'каталог мебели.xlsx'], 'акт сверки.xlsx')).toBeUndefined();
  });

  test('читалка: искажённое имя на каждой попытке даёт файл', async () => {
    const rig = buildPagedRig({ files: [{ name: REAL, text: 'Позиция 1' }] });
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const out = await readChatAttachmentsPaged.execute(
        { fileName: DISTORTED },
        rig.deps,
        rig.context(),
      );
      expect(out.part?.fileName).toBe(REAL);
    }
  });

  test('читалка: два похожих файла - прежний отказ', async () => {
    const rig = buildPagedRig({
      files: [
        { name: REAL, text: 'Один' },
        { name: 'ПРАЙС подарочные наборы CHOKODELIKA 29.09.2026 (8).xlsx', text: 'Два' },
      ],
    });
    const call = readChatAttachmentsPaged.execute(
      { fileName: 'ПРАЙС подарочные наборы 29.09.2026.xlsx' },
      rig.deps,
      rig.context(),
    );
    await expect(call).rejects.toBeInstanceOf(DomainError);
  });

  test('перенос в шаблон: искажённое имя на каждой попытке даёт файл', async () => {
    const real = REAL.replace('.xlsx', '.csv');
    const world = await buildTemplateWorld();
    world.deps.parser = new MemoryDocumentParser();
    world.setChatFile(real, new TextEncoder().encode('Название,Артикул\nЧай,A-1\nКофе,A-2'));
    const prep = await prepareCleanTemplate.execute({}, world.deps, world.ctx);
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const out = await transferTemplateRows.execute(
        {
          file: DISTORTED.replace('.xlsx', '.csv'),
          tableIndex: 0,
          headerRows: 1,
          overwrite: true,
          requestedByEmployee: false,
          stampManager: false,
          workbookId: prep.workbookId ?? '',
          mapping: [{ from: 0, to: 'Название' }, { from: 1, to: 'Артикул' }],
        } as never,
        world.deps,
        world.ctx,
      );
      expect(out.rowsTransferred).toBe(2);
    }
  });
});
