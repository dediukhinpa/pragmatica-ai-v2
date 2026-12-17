import { describe, expect, test } from 'bun:test';
import type { AgentDeclaration, AnyToolDefinition, FileSource } from '@business-ai/core';
import {
  DISK_MATERIALS_FAILED_EVENT,
  diskMaterialsOf,
  diskMaterialsText,
  withSupplierDiskMaterials,
} from '../../src/supplier-disk-materials';

/** Задача 210: файлы поставщика с диска в карточке. Синтетика: имена и пути выдуманы. */

const PATHS = [
  'produkciya/Ромашка/Презентация 2026.pptx',
  'produkciya/Ромашка/прайс.xlsx',
  'produkciya/Ромашка/пароли доступа.txt',
  'produkciya/Ромашка Групп/каталог.pdf',
  'reestr/ООО Ромашка - каталог.pdf',
  'zakupki/Лютик_презентация.pptx',
  'zakupki/Лютик каталог кружек.pdf',
  'sait/7701234567/договор.pdf',
  'sait/Ромашкин/файл.pdf',
];

const names = (list: ReturnType<typeof diskMaterialsOf>): string[] => list.map((m) => m.path);

describe('файлы диска у карточки (210)', () => {
  test('папка и файл с названием поставщика привязываются, секретное исключено', () => {
    const found = diskMaterialsOf(PATHS, { name: 'ООО «Ромашка»' });
    expect(names(found)).toEqual([
      'produkciya/Ромашка/Презентация 2026.pptx',
      'reestr/ООО Ромашка - каталог.pdf',
      'produkciya/Ромашка/прайс.xlsx',
    ]);
    expect(found.map((m) => m.kind)).toEqual(['Презентация', 'Каталог', 'Прайс']);
  });

  test('неоднозначное не привязывается: лишнее слово - другая компания', () => {
    expect(names(diskMaterialsOf(PATHS, { name: 'Лютик' }))).toEqual([
      'zakupki/Лютик_презентация.pptx',
    ]);
    const group = diskMaterialsOf(PATHS, { name: 'Ромашка Групп' });
    expect(names(group)).toEqual(['produkciya/Ромашка Групп/каталог.pdf']);
  });

  test('ИНН целым числом в пути привязывает; часть числа - нет', () => {
    expect(names(diskMaterialsOf(PATHS, { name: 'Другое', inn: '7701234567' }))).toEqual([
      'sait/7701234567/договор.pdf',
    ]);
    expect(diskMaterialsOf(PATHS, { name: 'Другое', inn: '770123456' })).toEqual([]);
  });

  test('слишком короткое или пустое название ничего не привязывает', () => {
    expect(diskMaterialsOf(['a/Ро/файл.pdf'], { name: 'Ро' })).toEqual([]);
    expect(diskMaterialsOf(PATHS, { name: 'ООО' })).toEqual([]);
  });

  test('юрлицо карточки тоже название', () => {
    const found = diskMaterialsOf(PATHS, {
      name: 'Бренд',
      legalEntities: [{ name: 'ООО Лютик' }],
    });
    expect(names(found)).toEqual(['zakupki/Лютик_презентация.pptx']);
  });

  test('текст: диск, прямые слэши, хвост числом', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      path: `x\\f${i}.pdf`,
      kind: 'Файл',
      rank: 4,
    }));
    const text = diskMaterialsText(many, 'K:');
    expect(text).toContain('- Файл: K:/x/f0.pdf');
    expect(text).toContain('- и ещё 2');
    expect(diskMaterialsText([])).toBe('');
  });
});

function declarationWith(execute: AnyToolDefinition['execute']): AgentDeclaration {
  const tool = { name: 'findSupplierCard', execute } as unknown as AnyToolDefinition;
  return { id: 'suppliers', tools: [tool], prompt: '' } as unknown as AgentDeclaration;
}

const source = (paths: string[], fail = false): FileSource =>
  ({
    list: async () => {
      if (fail) throw new Error('disk down');
      return paths.map((path) => ({ path, mtimeMs: 0, hash: 'h' }));
    },
  }) as unknown as FileSource;

describe('показ карточки с файлами диска (210)', () => {
  const output = { count: 1, cards: [{ id: 's1', name: 'x', details: 'Описание' }] };
  const deps = (writes: string[]) => ({
    supplierCards: {
      suppliers: {
        getCard: async () => ({ id: 's1', name: 'Ромашка' }),
        upsert: async () => writes.push('write'),
      },
    },
  });
  const call = async (decl: AgentDeclaration, d: unknown): Promise<any> =>
    (decl.tools[0] as AnyToolDefinition).execute({}, d as never, {} as never);

  test('к описанию дописываются файлы, запись в базу не вызывается', async () => {
    const writes: string[] = [];
    const wrapped = withSupplierDiskMaterials(declarationWith(async () => output), {
      source: source(PATHS),
    });
    const result = await call(wrapped, deps(writes));
    expect(result.cards[0].details).toContain('Описание');
    expect(result.cards[0].details).toContain('K:/produkciya/Ромашка/Презентация 2026.pptx');
    expect(result.cards[0].details).not.toContain('пароли');
    expect(writes).toEqual([]);
  });

  test('сбой диска: ответ прежний, событие в журнал', async () => {
    const events: string[] = [];
    const wrapped = withSupplierDiskMaterials(declarationWith(async () => output), {
      source: source(PATHS, true),
      log: (event) => events.push(event),
    });
    expect(await call(wrapped, deps([]))).toEqual(output);
    expect(events).toEqual([DISK_MATERIALS_FAILED_EVENT]);
  });

  test('нет совпадений - ответ без изменений; другие инструменты не трогаются', async () => {
    const wrapped = withSupplierDiskMaterials(declarationWith(async () => output), {
      source: source(['a/b.pdf']),
    });
    expect(await call(wrapped, deps([]))).toEqual(output);
    const raw = { id: 'x', tools: [{ name: 'other' }], prompt: '' };
    const other = raw as unknown as AgentDeclaration;
    expect(withSupplierDiskMaterials(other, { source: source([]) })).toBe(other);
  });
});
