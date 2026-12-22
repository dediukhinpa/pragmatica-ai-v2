import { describe, expect, test } from 'bun:test';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import { exactNameMatches } from '../../src/agents/prices/disk-sync-file-name';
import { createAutoSupplierCard } from '../../src/agents/suppliers/draft-card';
import { supplierNameAliases } from '../../src/kit/domain/shortlist';

/** Общее слово с пояснением в скобках не становится именем карточки (78-B, п.11). */

const CONTEXT = { userId: 'u1', nowIso: '2026-12-19T10:00:00.000Z' };

describe('общее слово вне скобок', () => {
  test('«Типография (сайт)» - только полное название', () => {
    expect(supplierNameAliases('Типография (5050.ru)')).toEqual(['Типография (5050.ru)']);
    expect(supplierNameAliases('Студия (www.example.com)')).toEqual(['Студия (www.example.com)']);
    expect(supplierNameAliases('Фабрика (ООО Вектор)')).toEqual(['Фабрика (ООО Вектор)']);
  });

  test('одно общее слово не имя и при пояснении без сайта', () => {
    expect(supplierNameAliases('Типография (Рога и копыта)')).toEqual([
      'Типография (Рога и копыта)',
    ]);
  });

  test('exactNameMatches не отдаёт чужую карточку по общему слову', () => {
    const cards = [{ id: 'a', name: 'Типография (5050.ru)' }];
    expect(exactNameMatches('Типография', cards)).toEqual([]);
    expect(exactNameMatches('Типография (5050.ru)', cards).map((card) => card.id)).toEqual(['a']);
  });

  test('createAutoSupplierCard не возвращает чужую карточку по общему слову', async () => {
    const repo = new MemorySupplierRepository();
    await repo.upsert({ id: 's1', name: 'Типография (5050.ru)' });
    const result = await createAutoSupplierCard(
      repo,
      { nameOrigin: 'document', name: 'Типография' },
      CONTEXT,
    );
    expect(result.created).toBe(true);
    expect(result.card.id).not.toBe('s1');
  });

  test('обратный случай: собственное имя вне скобок остаётся псевдонимом', async () => {
    expect(supplierNameAliases('Вельторн (Veltorn, Veltornsport)')).toContain('Вельторн');
    expect(supplierNameAliases('Вельторн (г. Омск)')).toContain('Вельторн');
    const repo = new MemorySupplierRepository();
    await repo.upsert({ id: 's1', name: 'Вельторн (Veltorn, Veltornsport)' });
    const result = await createAutoSupplierCard(
      repo,
      { nameOrigin: 'document', name: 'Вельторн' },
      CONTEXT,
    );
    expect(result.created).toBe(false);
    expect(result.card.id).toBe('s1');
  });
});
