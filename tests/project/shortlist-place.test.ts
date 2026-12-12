import { describe, expect, test } from 'bun:test';
import { parsePlaceRequest, placeIndex, type PlaceTarget } from '../../src/ru-places';
import {
  arrangeByRequiredPlace,
  entryPlaceVerdict,
  placeArranged,
  placeCheckOf,
  requiredPlaceOf,
  shortlistPlaceOf,
} from '../../src/shortlist-place';

/**
 * «Обязательно в <город>» в шорт-листе (разбор order/2466). Синтетика: поставщики и адреса
 * вымышлены; города - из общего справочника, проверка идёт по всем его городам.
 */

function targetOf(text: string): PlaceTarget {
  const parsed = parsePlaceRequest(text);
  if (parsed.kind !== 'target') throw new Error(`не место: ${text}`);
  return parsed.target;
}

describe('requiredPlaceOf: требование места в заявке', () => {
  test('разные формулировки и падежи', () => {
    const cases: Array<[string, string]> = [
      ['поставщик наполнителя, обязательно в Екатеринбурге', 'Екатеринбург'],
      ['Коробки для пиццы только из Казани', 'Казань'],
      ['строго в Нижнем Новгороде', 'Нижний Новгород'],
      ['пледы (исключительно в Свердловской области, самовывоз)', 'Свердловская область'],
    ];
    for (const [text, label] of cases) {
      expect(requiredPlaceOf([text])?.target.label).toBe(label);
    }
  });

  test('каждый город справочника в предложном падеже узнаётся', () => {
    let missed = 0;
    for (const city of placeIndex().cities) {
      const parsed = parsePlaceRequest(city.name);
      if (parsed.kind !== 'target' || parsed.target.cities.length !== 1) continue;
      const found = requiredPlaceOf([`нужен поставщик, обязательно ${parsed.target.where}`]);
      // «в Пушкине» - и Пушкин, и Пушкино: город должен быть среди найденных.
      if (found?.target.cities.includes(city) !== true) missed += 1;
    }
    expect(missed).toBe(0);
  });

  test('доставка, сроки, цвет, упаковка и системы - не место фирмы', () => {
    const negatives = [
      'доставка обязательно в Москву',
      'Отгрузка только в Казань',
      'только в срок',
      'только белого цвета',
      'обязательно в наличии',
      'исключительно в подарочной упаковке',
      'строго в системе SAP SRM',
      'только в рабочие дни',
    ];
    for (const text of negatives) expect(requiredPlaceOf([text])).toBeUndefined();
  });

  test('слово вне справочника - не требование: материал, страна, упаковка, цвет', () => {
    const texts = [
      'только в Верхнеозёрске',
      'только из Хлопка',
      'только из ЛДСП',
      'только из Китая',
      'только в Коробках',
      'только в Белом цвете',
      'только в CMYK',
    ];
    for (const text of texts) expect(requiredPlaceOf([text])).toBeUndefined();
    expect(requiredPlaceOf(['обязательно в Питере'])?.target.label).toBe('Санкт-Петербург');
  });
});

describe('entryPlaceVerdict: место поставщика шорт-листа', () => {
  const ekb = targetOf('Екатеринбург');

  test('город или адрес карточки, город с сайта - подтверждено', () => {
    expect(entryPlaceVerdict({ city: 'Екатеринбург' }, ekb).status).toBe('local');
    expect(entryPlaceVerdict({ city: 'Пермь, Екатеринбург' }, ekb).status).toBe('local');
    const address = { address: '620000, г. Екатеринбург, ул. Московская, 1' };
    expect(entryPlaceVerdict(address, ekb).status).toBe('local');
    expect(entryPlaceVerdict({ webEnrichment: { city: 'Екатеринбург' } }, ekb).status).toBe(
      'local',
    );
  });

  test('другой город - честно назван; улица с именем города не место', () => {
    expect(entryPlaceVerdict({ city: 'Пермь' }, ekb)).toEqual({
      status: 'other',
      note: 'другой город: Пермь',
    });
    const street = { address: '614000, г. Пермь, ул. Екатеринбургская, 3' };
    expect(entryPlaceVerdict(street, ekb).status).toBe('other');
  });

  test('улица с названием города-цели не делает адрес местным', () => {
    const tolyatti = targetOf('Тольятти');
    expect(entryPlaceVerdict({ address: 'г. Самара, ул. Тольятти, 5' }, tolyatti)).toEqual({
      status: 'other',
      note: 'другой город: Самара',
    });
  });

  test('город важнее субъекта: город другого субъекта при названном субъекте цели', () => {
    const region = targetOf('Свердловская область');
    const mixed = { address: 'Свердловская обл., г. Челябинск, ул. Мира, 1' };
    expect(entryPlaceVerdict(mixed, region).status).toBe('other');
  });

  test('одноимённый город при цели-субъекте не подтверждён', () => {
    const region = targetOf('Челябинская область');
    expect(entryPlaceVerdict({ city: 'Троицк' }, region).status).toBe('unknown');
  });

  test('склад или филиал в месте цели подтверждает, даже если город карточки другой', () => {
    const entry = { city: 'Москва', address: 'склад: г. Екатеринбург, ул. Бахчиванджи, 2' };
    expect(entryPlaceVerdict(entry, ekb).status).toBe('local');
  });

  test('город федерального значения включает свои города; субъект - «другой регион»', () => {
    const moscow = targetOf('Москва');
    expect(entryPlaceVerdict({ city: 'Зеленоград' }, moscow).status).toBe('local');
    expect(entryPlaceVerdict({ city: 'Химки' }, moscow).note).toBe('другой город: Химки');
    expect(entryPlaceVerdict({ city: 'Московская область' }, moscow).note).toBe(
      'другой регион: Московская область',
    );
  });

  test('сокращение «Н. Новгород» - Нижний, а не Великий', () => {
    const nizhny = targetOf('Нижний Новгород');
    expect(entryPlaceVerdict({ city: 'Н. Новгород' }, nizhny).status).toBe('local');
    expect(entryPlaceVerdict({ city: 'Н.Новгород' }, nizhny).status).toBe('local');
    expect(entryPlaceVerdict({ city: 'Великий Новгород' }, nizhny).status).toBe('other');
  });

  test('места нет или только субъект при цели-городе - не подтверждено', () => {
    expect(entryPlaceVerdict({}, ekb)).toEqual({
      status: 'unknown',
      note: 'город не подтверждён',
    });
    expect(entryPlaceVerdict({ city: 'Свердловская обл.' }, ekb).status).toBe('unknown');
    expect(entryPlaceVerdict({ city: 'Нигдеград' }, ekb).note).toBe(
      'город не подтверждён: Нигдеград',
    );
  });

  test('цель-субъект: город субъекта подтверждён, соседний - нет', () => {
    const region = targetOf('Свердловская область');
    expect(entryPlaceVerdict({ city: 'Нижний Тагил' }, region).status).toBe('local');
    expect(entryPlaceVerdict({ city: 'Челябинск' }, region).status).toBe('other');
  });

  test('город федерального значения и одноимённые города', () => {
    expect(entryPlaceVerdict({ city: 'Москва' }, targetOf('Москва')).status).toBe('local');
    const troitsk = targetOf('Троицк');
    const verdict = entryPlaceVerdict({ city: 'Троицк' }, targetOf('Челябинск'));
    expect(verdict.status).toBe('other');
    expect(troitsk.cities.length).toBeGreaterThan(1);
  });

  test('все города справочника: свой - подтверждён, чужой - нет', () => {
    const cities = placeIndex().cities;
    let missed = 0;
    let falseLocal = 0;
    for (const [index, city] of cities.entries()) {
      const parsed = parsePlaceRequest(city.name);
      if (parsed.kind !== 'target' || parsed.target.cities.length !== 1) continue;
      const other = cities[(index + 7) % cities.length];
      if (other === undefined || other.region === city.region) continue;
      if (entryPlaceVerdict({ city: city.name }, parsed.target).status !== 'local') missed += 1;
      const address = { address: `г. ${city.name}, ул. Ленина, 1` };
      if (entryPlaceVerdict(address, parsed.target).status !== 'local') missed += 1;
      if (entryPlaceVerdict({ city: other.name }, parsed.target).status === 'local') {
        falseLocal += 1;
      }
    }
    expect({ missed, falseLocal }).toEqual({ missed: 0, falseLocal: 0 });
  });
});

describe('порядок и пометки шорт-листа', () => {
  const required = { target: targetOf('Екатеринбург') };
  interface Row {
    supplierId: string;
    name: string;
    city?: string;
    webEnrichment?: { city?: string };
    locationGroup?: string;
  }
  const entries: Row[] = [
    { supplierId: 'base-none', name: 'База без города' },
    { supplierId: 'base-perm', name: 'База Пермь', city: 'Пермь' },
    { supplierId: 'web-ekb', name: 'Веб Екатеринбург', webEnrichment: { city: 'Екатеринбург' } },
    { supplierId: 'base-ekb', name: 'База Екатеринбург', city: 'Екатеринбург' },
  ];

  test('подтверждённые из любого источника первыми, затем без города, затем другой город', () => {
    const arranged = arrangeByRequiredPlace(entries, required);
    expect(arranged.map((entry) => entry.supplierId)).toEqual([
      'web-ekb',
      'base-ekb',
      'base-none',
      'base-perm',
    ]);
    expect(arranged[0]?.locationGroup).toBe('Екатеринбург');
    expect(arranged[2]?.placeNote).toBe('город не подтверждён');
    expect(arranged[3]?.placeNote).toBe('другой город: Пермь');
  });

  test('названные сотрудником остаются первыми; без места порядок прежний', () => {
    const named = placeArranged(entries, 1, required);
    expect(named[0]?.supplierId).toBe('base-none');
    expect(placeArranged(entries, 0, undefined)).toEqual(entries);
  });

  test('старое отнесение к локации снимается, если место не подтверждено', () => {
    const stale = [{ supplierId: 's', name: 'S', city: 'Пермь', locationGroup: 'Екатеринбург' }];
    const [entry] = arrangeByRequiredPlace(stale, required);
    expect(entry?.locationGroup).toBeUndefined();
    expect(entry?.placeNote).toBe('другой город: Пермь');
  });

  test('итог для модели: сколько подтверждено из показанных', () => {
    const check = placeCheckOf(entries, required).placeCheck;
    expect(check).toMatchObject({ where: 'в Екатеринбурге', confirmed: 2, shown: 4 });
    expect(check?.note).toContain('местными их не называйте');
    expect(placeCheckOf(entries, undefined)).toEqual({});
  });
});

describe('shortlistPlaceOf: откуда берётся место', () => {
  const request = {
    items: [{ name: 'Наполнитель бумажный', requirements: 'обязательно в Екатеринбурге' }],
  };

  test('требование из заявки без локации модели становится локацией', () => {
    const place = shortlistPlaceOf(request, undefined, undefined, []);
    expect(place.locations).toEqual(['Екатеринбург']);
    expect(place.required?.target.label).toBe('Екатеринбург');
  });

  test('локация модели, которую знает справочник, проверяется всегда', () => {
    const place = shortlistPlaceOf({ items: [] }, undefined, 'Пермь', ['Пермь']);
    expect(place.locations).toEqual(['Пермь']);
    expect(place.required?.target.label).toBe('Пермь');
  });

  test('место вне справочника от модели («Китай», «любой город») - никого не помечаем', () => {
    for (const location of ['Китай', 'любой город', 'Хлопка']) {
      expect(shortlistPlaceOf({ items: [] }, undefined, location, [location]).required).toBe(
        undefined,
      );
    }
    const piter = shortlistPlaceOf({ items: [] }, undefined, 'в Питере', ['в Питере']);
    expect(piter.required?.target.label).toBe('Санкт-Петербург');
  });

  test('поля формы тоже читаются; широкое или пустое место - как прежде', () => {
    const fields = { delivery: 'самовывоз', city: 'только из Казани' };
    expect(shortlistPlaceOf({ items: [] }, fields, undefined, []).locations).toEqual(['Казань']);
    expect(shortlistPlaceOf({ items: [] }, undefined, 'Урал', ['Урал'])).toEqual({
      locations: ['Урал'],
    });
    expect(shortlistPlaceOf(null, undefined, undefined, [])).toEqual({ locations: [] });
  });
});
