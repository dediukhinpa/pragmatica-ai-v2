import { describe, expect, test } from 'bun:test';
import {
  mergeCandidates,
  ownSiteDomain,
  type SourceResult,
  type SupplierCandidate,
} from '../../../src/kit/domain/shortlist';

/** Слияние веб-находки с карточкой базы по домену сайта (поток 78-C). */

const OPTIONS = { limit: 10, externalId: (name: string): string => `ext-${name}` };

function card(over: Partial<SupplierCandidate> = {}): SupplierCandidate {
  return {
    name: 'Дарим Радость',
    supplierId: 's1',
    status: 'active',
    website: 'https://darim.test',
    city: 'Казань',
    score: 0.5,
    ...over,
  };
}
function found(over: Partial<SupplierCandidate> = {}): SupplierCandidate {
  return {
    name: 'darim.test',
    reference: 'https://www.darim.test/catalog/cup-1',
    city: 'Пермь',
    contacts: 'тел. +70000000001',
    score: 0.7,
    ...over,
  };
}
const base = (...candidates: SupplierCandidate[]): SourceResult => ({
  source: 'knowledge',
  status: 'ok',
  candidates,
});
const web = (...candidates: SupplierCandidate[]): SourceResult => ({
  source: 'web',
  status: 'ok',
  candidates,
});

describe('ownSiteDomain', () => {
  test('www и поддомен сводятся к регистрируемому домену', () => {
    expect(ownSiteDomain('https://www.darim.test/a/b')).toBe('darim.test');
    expect(ownSiteDomain('shop.darim.test')).toBe('darim.test');
  });
  test('портал, соцсеть, файлообменник, площадка и не адрес - нет домена', () => {
    expect(ownSiteDomain('https://yandex.ru/search')).toBeUndefined();
    expect(ownSiteDomain('https://instagram.com/firma')).toBeUndefined();
    expect(ownSiteDomain('https://www.dropbox.com/s/abc')).toBeUndefined();
    expect(ownSiteDomain('https://www.ozon.ru/product/1')).toBeUndefined();
    expect(ownSiteDomain('kb:123')).toBeUndefined();
  });
  test('адрес карточки со страницей внутри чужого сайта - не сайт компании', () => {
    expect(ownSiteDomain('https://catalog.test/firms/1', true)).toBeUndefined();
    expect(ownSiteDomain('https://darim.test/', true)).toBe('darim.test');
  });
});

describe('mergeCandidates: веб-находка и карточка по домену сайта', () => {
  test('находка на сайте карточки с другим названием - одна строка', () => {
    const { entries } = mergeCandidates([base(card()), web(found())], OPTIONS);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.supplierId).toBe('s1');
    expect(entries[0]?.name).toBe('Дарим Радость');
    expect(entries[0]?.sources.sort()).toEqual(['knowledge', 'web']);
    expect(entries[0]?.references).toEqual(['https://www.darim.test/catalog/cup-1']);
  });

  test('данные карточки не затираются, пустые поля берутся из интернета с пометкой', () => {
    const { entries } = mergeCandidates([base(card()), web(found())], OPTIONS);
    expect(entries[0]?.city).toBe('Казань');
    expect(entries[0]?.contacts).toBe('тел. +70000000001');
    expect(entries[0]?.webFields).toContain('contacts');
    expect(entries[0]?.webFields).not.toContain('city');
  });

  test('поддомен находки присоединяется к карточке с www-адресом', () => {
    const { entries } = mergeCandidates(
      [base(card({ website: 'www.darim.test' })), web(found({ reference: 'https://shop.darim.test/x' }))],
      OPTIONS,
    );
    expect(entries).toHaveLength(1);
  });

  test('домен у двух карточек - не сливать', () => {
    const second = card({ supplierId: 's2', name: 'Другая компания', website: 'darim.test' });
    const { entries } = mergeCandidates([base(card(), second), web(found())], OPTIONS);
    expect(entries).toHaveLength(3);
  });

  test('домен у нескольких карточек по всей базе (sharedSiteDomains) - не сливать', () => {
    const { entries } = mergeCandidates([base(card()), web(found())], {
      ...OPTIONS,
      sharedSiteDomains: new Set(['darim.test']),
    });
    expect(entries).toHaveLength(2);
  });

  test('портал или соцсеть в сайте карточки и в находке - не сливать', () => {
    const portal = card({ website: 'https://vk.com' });
    const { entries } = mergeCandidates(
      [base(portal), web(found({ reference: 'https://vk.com/club1' }))],
      OPTIONS,
    );
    expect(entries).toHaveLength(2);
  });

  test('карточка «не работаем»: строка исключена вместе с находкой', () => {
    const out = mergeCandidates([base(card({ status: 'inactive' })), web(found())], OPTIONS);
    expect(out.entries).toHaveLength(0);
    expect(out.excludedInactive).toBe(1);
  });

  test('чужой домен находки: отдельная строка, как раньше', () => {
    const { entries } = mergeCandidates(
      [base(card()), web(found({ reference: 'https://other.test/p' }))],
      OPTIONS,
    );
    expect(entries).toHaveLength(2);
  });

  test('другая категория товара: слияние по домену не зависит от товара и не рвёт названия', () => {
    const other = card({ supplierId: 's9', name: 'Бумажная фабрика', website: 'paper.test' });
    const { entries } = mergeCandidates(
      [base(card(), other), web(found(), found({ name: 'paper.test', reference: 'https://paper.test/a' }))],
      OPTIONS,
    );
    expect(entries.map((entry) => entry.supplierId).sort()).toEqual(['s1', 's9']);
  });

  test('находка с карточкой того же названия: прежнее слияние по названию цело', () => {
    const { entries } = mergeCandidates(
      [base(card()), web(found({ name: 'Дарим Радость', reference: 'https://elsewhere.test/a' }))],
      OPTIONS,
    );
    expect(entries).toHaveLength(1);
  });
});
