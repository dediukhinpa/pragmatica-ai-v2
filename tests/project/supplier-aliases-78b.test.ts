import { describe, expect, test } from 'bun:test';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { exactNameMatches } from '../../src/agents/prices/disk-sync-file-name';
import { supplierNameAliases } from '../../src/kit/domain/shortlist';

/** Другие имена карточки: названия в скобках через запятую, «ТМ ...», часть до скобок. */

const find = async (name: string, ...cards: string[]): Promise<string[]> => {
  const repo = new MemorySupplierRepository();
  for (const [index, card] of cards.entries()) await repo.upsert({ id: `s${index}`, name: card });
  return (await repo.findDuplicates({ name })).map((match) => match.name);
};

describe('алиасы названия карточки', () => {
  test('имена в скобках через запятую и часть до скобок находят карточку', async () => {
    const card = 'Вельторн (Veltorn, Veltornsport)';
    expect(await find('Veltornsport', card)).toEqual([card]);
    expect(await find('Veltorn', card)).toEqual([card]);
    expect(await find('вельторн', card)).toEqual([card]);
  });

  test('«ТМ ...» в скобках - имя; юрформа до скобок не мешает', async () => {
    const card = 'ООО «Пони» (ТМ Брендо)';
    expect(await find('Брендо', card)).toEqual([card]);
    expect(await find('Пони', card)).toEqual([card]);
  });

  test('город, пояснение товара и представительство в скобках именем не считаются', async () => {
    expect(await find('полотенца', 'Бёрнмейер (полотенца)')).toEqual([]);
    const office = 'российское представительство';
    expect(await find(office, `Бёрнмейер (${office})`)).toEqual([]);
    expect(await find('Омск', 'Акцент (Омск)')).toEqual([]);
    expect(await find('ООО', 'Икс (ООО)')).toEqual([]);
  });

  test('обратный случай: разные названия не дубли, полное совпадение остаётся', async () => {
    expect(await find('Вельторн Плюс Альфа', 'Вельторн (Veltorn, Veltornsport)')).toEqual([]);
    expect(await find('Лотос', 'ООО «Лотос»')).toEqual(['ООО «Лотос»']);
  });

  test('перечень имён и сопоставление имени файла прайса', () => {
    expect(supplierNameAliases('Вельторн (Veltorn, Veltornsport)')).toEqual([
      'Вельторн (Veltorn, Veltornsport)',
      'Вельторн',
      'Veltorn',
      'Veltornsport',
    ]);
    const cards = [
      { id: 'a', name: 'Вельторн (Veltorn, Veltornsport)' },
      { id: 'b', name: 'Лотос' },
    ];
    expect(exactNameMatches('Veltornsport', cards).map((card) => card.id)).toEqual(['a']);
    expect(exactNameMatches('Лотос', cards).map((card) => card.id)).toEqual(['b']);
  });
});
