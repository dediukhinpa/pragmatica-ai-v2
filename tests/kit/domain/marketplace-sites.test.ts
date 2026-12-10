import { describe, expect, test } from 'bun:test';
import { isMarketplaceSite } from '../../../src/kit/domain/marketplace-sites';

// Домены площадок - публичные сайты; домены «поставщиков» - вымышленные (.test и похожие имена).

describe('площадки сверх списка платформы (patch-158)', () => {
  test('аукционы и ручная работа с боя режутся, и с поддоменами, и по адресу страницы', () => {
    for (const host of [
      'meshok.net',
      'www.meshok.net',
      'lot.meshok.net',
      'livemaster.ru',
      'www.livemaster.ru',
      'master.livemaster.ru',
      'MOLOTOK.RU',
      'krasnoyarsk.au.ru',
      'chudesenka.ru',
    ]) {
      expect(isMarketplaceSite(host)).toBe(true);
    }
    expect(isMarketplaceSite('https://www.livemaster.ru/item/123-kruzhka')).toBe(true);
    expect(isMarketplaceSite('https://meshok.net/item/456')).toBe(true);
  });

  test('похожие по имени чужие домены не режутся', () => {
    for (const host of [
      'meshok-shop.test',
      'mymeshok.net',
      'meshok.net.example.test',
      'livemaster-pro.ru',
      'livemaster.ru.supplier.test',
      'nolivemaster.ru',
      'bau.ru',
      'farpost-tara.ru',
    ]) {
      expect(isMarketplaceSite(host)).toBe(false);
    }
  });

  test('доски, где бывают настоящие поставщики, не режутся', () => {
    for (const host of ['farpost.ru', 'vladivostok.farpost.ru', 'irr.ru', 'www.irr.ru']) {
      expect(isMarketplaceSite(host)).toBe(false);
    }
  });

  test('список платформы по-прежнему действует, обычный сайт поставщика - не площадка', () => {
    expect(isMarketplaceSite('www.ozon.ru')).toBe(true);
    expect(isMarketplaceSite('market.yandex.ru')).toBe(true);
    expect(isMarketplaceSite('kruzhki-optom.test')).toBe(false);
    expect(isMarketplaceSite('')).toBe(false);
  });
});
