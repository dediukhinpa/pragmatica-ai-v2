import { describe, expect, test } from 'bun:test';
import {
  cityMentions,
  nameForms,
  parsePlaceRequest,
  phonePlace,
  placeIndex,
  placeTokens,
  type CityData,
  type PlaceTarget,
} from '../../src/ru-places';
import { RU_REGIONS } from '../../src/ru-places-data';

/**
 * Справочник мест (fix/candidate-region): разбор места в просьбе сотрудника во всех
 * справочных городах и субъектах и место по телефонному коду. Проверка на всём справочнике,
 * а не на одном Челябинске.
 */

const index = placeIndex();

/** Город ли цель (по названию: тёзки в разных субъектах дают несколько записей). */
function targetOf(text: string): PlaceTarget {
  const parsed = parsePlaceRequest(text);
  if (parsed.kind !== 'target') throw new Error(`не разобрано: ${text} (${parsed.kind})`);
  return parsed.target;
}

const hasCity = (target: PlaceTarget, city: CityData): boolean =>
  target.cities.some((item) => item.name === city.name);

/** Предложный падеж формой справочника: вторая форма на «е»/«и»/«ах» или несклоняемое. */
function prepositionalOf(city: CityData): string {
  return targetOf(city.name).where.replace(/^в /u, '');
}

describe('место в просьбе: каждый город справочника', () => {
  test('именительный, «в» + предложный, прилагательное - тот же город', () => {
    const misses: string[] = [];
    for (const city of index.cities) {
      const forms = [city.name, `в ${prepositionalOf(city)}`, `г. ${city.name}`];
      if (city.adjective !== undefined) forms.push(`${city.adjective}ие`);
      for (const form of forms) {
        const target = targetOf(form);
        if (!hasCity(target, city)) misses.push(`${city.name}: «${form}» -> ${target.label}`);
      }
    }
    expect(misses).toEqual([]);
    expect(index.cities.length).toBeGreaterThan(400);
  });

  test('город с «и область» - субъект города (кроме городов федерального значения)', () => {
    for (const city of index.cities) {
      const target = targetOf(`${city.name} и область`);
      if (city.region.kind === 'federal') {
        expect(hasCity(target, city)).toBe(true);
      } else {
        expect(target.regions.map((region) => region.id)).toContain(city.region.id);
      }
    }
  });

  test('регистр, «ё» и лишние слова не мешают', () => {
    expect(targetOf('ЧЕЛЯБИНСК').label).toBe('Челябинск');
    expect(targetOf('в городе Королеве').label).toBe('Королёв');
    expect(targetOf('фирмы в г. Орле').label).toBe('Орёл');
    expect(targetOf('из Ельца').label).toBe('Елец');
    expect(targetOf('по Череповцу').label).toBe('Череповец');
    expect(targetOf('в Набережных Челнах').label).toBe('Набережные Челны');
    expect(targetOf('в Ростове-на-Дону').label).toBe('Ростов-на-Дону');
    expect(targetOf('в Петропавловске-Камчатском').label).toBe('Петропавловск-Камчатский');
    expect(targetOf('в Сочи').label).toBe('Сочи');
  });
});

describe('место в просьбе: субъекты', () => {
  test('каждый субъект: название, «в ...», «по ...ой области/краю»', () => {
    const misses: string[] = [];
    for (const region of RU_REGIONS) {
      const target = targetOf(region.name);
      const ok =
        region.kind === 'federal'
          ? target.cities.some((city) => city.name === region.name)
          : target.regions.some((item) => item.id === region.id);
      if (!ok) misses.push(`${region.name} -> ${target.label}`);
      if (region.kind === 'federal') continue;
      const where = targetOf(target.where);
      if (!where.regions.some((item) => item.id === region.id)) {
        misses.push(`${target.where} -> ${where.label}`);
      }
    }
    expect(misses).toEqual([]);
  });

  test('формы области и края, синонимы и сокращения', () => {
    const ids = (text: string): string[] => targetOf(text).regions.map((region) => region.id);
    expect(ids('Челябинская область')).toEqual(['chelyabinsk']);
    expect(ids('по Челябинской обл.')).toEqual(['chelyabinsk']);
    expect(ids('в Пермском крае')).toEqual(['perm']);
    expect(ids('по Краснодарскому краю')).toEqual(['krasnodar']);
    expect(ids('Кубань')).toEqual(['krasnodar']);
    expect(ids('в Подмосковье')).toEqual(['mo']);
    expect(ids('МО')).toEqual(['mo']);
    expect(ids('ХМАО')).toEqual(['hmao']);
    expect(ids('в Татарстане')).toEqual(['tatarstan']);
    expect(ids('Республика Башкортостан')).toEqual(['bashkortostan']);
    expect(ids('в Крыму')).toEqual(['krym']);
    // Прилагательное без «область» - город; субъект без города с таким прилагательным - субъект.
    expect(targetOf('челябинские').label).toBe('Челябинск');
    expect(ids('свердловские')).toEqual(['sverdlovsk']);
    expect(targetOf('Москва и область').regions.map((region) => region.id)).toEqual(['mo']);
  });

  test('широкие места не проверяются, непонятное - не цель', () => {
    expect(parsePlaceRequest('Урал').kind).toBe('broad');
    expect(parsePlaceRequest('в Сибири').kind).toBe('broad');
    expect(parsePlaceRequest('по России').kind).toBe('broad');
    expect(parsePlaceRequest('на Дальнем Востоке').kind).toBe('broad');
    expect(parsePlaceRequest('').kind).toBe('none');
  });

  test('слово вне справочника - не место: не уверены - не проверяем (разбор e7aa359)', () => {
    const texts = ['в Нязепетровске', 'Китай', 'любой город', 'центральный регион', 'Хлопка'];
    for (const text of texts) {
      expect(parsePlaceRequest(text).kind).toBe('none');
    }
  });

  test('разговорное название склоняется: «в Питере», «из Питера»', () => {
    expect(targetOf('в Питере').label).toBe('Санкт-Петербург');
    expect(targetOf('из Питера').label).toBe('Санкт-Петербург');
    expect(targetOf('в Петербурге').label).toBe('Санкт-Петербург');
  });

  test('сокращение первого слова: «Н. Новгород», «Н.Тагил», «С-Петербург»', () => {
    const mention = (text: string): string[] =>
      cityMentions(placeTokens(text)).flatMap((hit) => hit.cities.map((form) => form.city.name));
    expect(mention('г. Н. Новгород, ул. Ленина')).toEqual(['Нижний Новгород']);
    expect(mention('Н.Новгород')).toEqual(['Нижний Новгород']);
    expect(mention('Н.Тагил')).toEqual(['Нижний Тагил']);
    expect(mention('С-Петербург')).toEqual(['Санкт-Петербург']);
    expect(mention('в Н. Новгороде')).toEqual(['Нижний Новгород']);
    // Такого сокращения в справочнике нет - город не угадывается.
    expect(mention('Б. Новгород')).toEqual([]);
  });

  test('каждый составной город справочника узнаётся по сокращению первого слова', () => {
    let missed = 0;
    for (const city of placeIndex().cities) {
      const [first = '', ...rest] = city.name.split(' ');
      if (rest.length === 0) continue;
      const text = `${first.charAt(0)}. ${rest.join(' ')}`;
      const found = cityMentions(placeTokens(text)).flatMap((hit) => hit.cities.map((f) => f.city));
      if (!found.includes(city)) missed += 1;
    }
    expect(missed).toBe(0);
  });
});

describe('место по телефону', () => {
  test('код города справочника - этот город, код АВС - только субъект', () => {
    for (const city of index.cities) {
      for (const code of city.codes) {
        const number = `+7${code}${'2345678901'.slice(0, 10 - code.length)}`;
        expect(phonePlace(number)?.city?.name).toBe(city.name);
      }
    }
    expect(phonePlace('+73512223344')?.city).toBeUndefined();
    expect(phonePlace('+73512223344')?.regions.map((region) => region.id)).toEqual([
      'chelyabinsk',
    ]);
  });

  test('общий код - два субъекта; мобильный, 8-800 и Казахстан - без места', () => {
    expect(phonePlace('+74951234567')?.regions.map((region) => region.id)).toEqual([
      'moskva',
      'mo',
    ]);
    expect(phonePlace('+78121234567')?.regions.length).toBe(2);
    expect(phonePlace('+79181234567')).toBeUndefined();
    expect(phonePlace('+78001234567')).toBeUndefined();
    expect(phonePlace('+77172123456')).toBeUndefined();
    expect(phonePlace('123')).toBeUndefined();
  });

  test('коды городов в справочнике не повторяются и не пересекаются с кодами субъектов', () => {
    const codes = index.cities.flatMap((city) => city.codes);
    expect(new Set(codes).size).toBe(codes.length);
    for (const city of index.cities) {
      for (const code of city.codes) {
        const area = index.regionCodes.get(code.slice(0, 3)) ?? [];
        // Код города лежит в коде своего субъекта (кроме субъектов без своего АВС: НАО).
        if (area.length > 0 && city.region.codes.length > 0) {
          expect(area.map((region) => region.id)).toContain(city.region.id);
        }
      }
    }
  });
});

describe('падежи', () => {
  test('формы составных названий', () => {
    expect(nameForms('Ростов-на-Дону')).toContain('ростове-на-дону');
    expect(nameForms('Нижний Новгород')).toContain('нижнем новгороде');
    expect(nameForms('Каменск-Уральский')).toContain('каменске-уральском');
    expect(nameForms('Йошкар-Ола')).toContain('йошкар-оле');
    expect(nameForms('Сочи', true)).toEqual(['сочи']);
  });
});
