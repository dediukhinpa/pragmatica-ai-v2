import { describe, expect, test } from 'bun:test';
import { cardCellValue } from '../../src/agents/suppliers/card-cells';
import { describeSupplierCard } from '../../src/agents/suppliers/card-view';
import { parseSupplierCells } from '../../src/agents/suppliers/import-row';
import type { SupplierColumnKey } from '../../src/agents/suppliers/supplier-template';
import {
  WEB_FILL_NOTE,
  WEB_FILL_SOURCE_PREFIX,
  type SupplierCard,
} from '../../src/kit/domain/supplier-card';

/**
 * 174: сайт, срок и контакт, записанные в карточку из интернета, видны с пометкой «из
 * интернета, не проверено» и в карточке сотруднику (`describeSupplierCard`), и в выгрузке
 * (`cardCellValue`). Выгрузку можно загрузить обратно: ячейка с пометкой не загружается (не
 * становится «проверенным» значением), пока сотрудник не уберёт пометку. Данные синтетические,
 * две категории и разные формулировки срока.
 */

const CHECKED_AT = '2026-12-12T08:00:00.000Z';
const NOTE = `(${WEB_FILL_NOTE}`;

interface Sample {
  id: string;
  name: string;
  category: string;
  site: string;
  leadTime: string;
  phone: string;
}

const SAMPLES: readonly Sample[] = [
  {
    id: 'metiz',
    name: 'ООО «Крепёж Юг»',
    category: 'Метизы',
    site: 'https://krepezh-yug.test/',
    leadTime: '7 рабочих дней',
    phone: '+78632047135',
  },
  {
    id: 'paper',
    name: 'ИП Бумага Волги',
    category: 'Бумага',
    site: 'bumaga-volgi.test',
    leadTime: 'отгрузка на следующий день после оплаты',
    phone: '+78312664015',
  },
];

/** Карточка, в которую дозаполнение записало сайт, срок и телефон с пометками. */
function webCard(sample: Sample): SupplierCard {
  return {
    id: sample.id,
    name: sample.name,
    status: 'new',
    contacts: [
      {
        phone: sample.phone,
        isPrimary: false,
        source: `${WEB_FILL_SOURCE_PREFIX}https://${sample.id}.test/kontakty, 2026-12-12`,
      },
    ],
    supplies: { categories: [sample.category], brands: [], regions: [] },
    terms: { leadTime: sample.leadTime },
    notes: [],
    website: sample.site,
    webMarks: [
      {
        field: 'website',
        value: sample.site,
        url: `https://${sample.id}.test/`,
        checkedAt: CHECKED_AT,
      },
      {
        field: 'leadTime',
        value: sample.leadTime,
        url: `https://${sample.id}.test/dostavka`,
        checkedAt: CHECKED_AT,
      },
    ],
  };
}

/** Та же карточка после правки человеком: значения другие, пометки не действуют. */
function humanCard(sample: Sample): SupplierCard {
  const card = webCard(sample);
  return {
    ...card,
    website: `https://${sample.id}-ofis.test/`,
    terms: { leadTime: '2 недели' },
    contacts: [{ phone: sample.phone, isPrimary: true }],
  };
}

describe('174: пометка «из интернета» в карточке сотруднику и в выгрузке', () => {
  for (const sample of SAMPLES) {
    test(`${sample.category}: карточка сотруднику - сайт, срок, контакт с пометкой`, () => {
      const text = describeSupplierCard(webCard(sample), 'Карточка');
      const line = (prefix: string): string =>
        text.split('\n').find((item) => item.startsWith(prefix)) ?? '';
      expect(line('Сайт:')).toContain(sample.site);
      expect(line('Сайт:')).toContain(`${NOTE}: https://${sample.id}.test/, 2026-12-12)`);
      expect(line('Сроки:')).toContain(sample.leadTime);
      const leadNote = `${NOTE}: https://${sample.id}.test/dostavka, 2026-12-12)`;
      expect(line('Сроки:')).toContain(leadNote);
      expect(text).toContain(WEB_FILL_SOURCE_PREFIX);
      const human = describeSupplierCard(humanCard(sample), 'Карточка');
      expect(human).not.toContain(WEB_FILL_NOTE);
      expect(human).not.toContain(WEB_FILL_SOURCE_PREFIX);
    });

    test(`${sample.category}: выгрузка - ячейки с пометкой, после правки без`, () => {
      const card = webCard(sample);
      const cell = (key: SupplierColumnKey): string => String(cardCellValue(card, key) ?? '');
      expect(cell('website')).toStartWith(sample.site);
      expect(cell('website')).toContain(NOTE);
      expect(cell('leadTime')).toStartWith(sample.leadTime);
      expect(cell('leadTime')).toContain(NOTE);
      expect(cell('phone')).toStartWith(sample.phone);
      expect(cell('phone')).toContain(NOTE);
      const human = humanCard(sample);
      for (const key of ['website', 'leadTime', 'phone'] as const) {
        expect(String(cardCellValue(human, key) ?? '')).not.toContain(WEB_FILL_NOTE);
      }
    });

    test(`${sample.category}: загрузка выгрузки - ячейка с пометкой не загружается`, () => {
      const card = webCard(sample);
      const parsed = parseSupplierCells((key) => {
        const value = cardCellValue(card, key);
        return value === null ? undefined : String(value);
      });
      expect(parsed.fields.website).toBeUndefined();
      expect(parsed.fields.terms?.leadTime).toBeUndefined();
      expect(parsed.fields.contacts?.[0]?.phone).toBeUndefined();
      expect(parsed.warnings.some((warning) => warning.includes(WEB_FILL_NOTE))).toBe(true);
      // Сотрудник проверил и убрал пометку - значение загружается.
      const cleaned = parseSupplierCells((key) => {
        const value = cardCellValue(humanCard(sample), key);
        return value === null ? undefined : String(value);
      });
      expect(cleaned.fields.website).toBe(`https://${sample.id}-ofis.test/`);
      expect(cleaned.fields.terms?.leadTime).toBe('2 недели');
    });
  }

  test('пометка в середине текста или чужая скобка - не пометка выгрузки', () => {
    const parsed = parseSupplierCells((key) =>
      key === 'name'
        ? 'ООО «Тест»'
        : key === 'leadTime'
          ? '5 дней (по данным менеджера)'
          : undefined,
    );
    expect(parsed.fields.terms?.leadTime).toBe('5 дней (по данным менеджера)');
  });
});
