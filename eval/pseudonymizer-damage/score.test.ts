import { describe, expect, test } from 'bun:test';

import { PSEUDONYMIZER_TOKEN, replacedSpans } from './align';
import {
  addText,
  emptyScore,
  finishScore,
  occurrences,
  productDictionary,
  stemOf,
  type DetailRow,
  type MeasuredText,
  type ScoreOptions,
} from './score';

/* Счёт по классам полей (patch-145) на вымышленных текстах. */

const OPTIONS: ScoreOptions = {
  dictionary: productDictionary(['Кружка керамическая белая', 'Ложка чайная']),
  personLike: (word) => word === 'Тестов',
};

/** Счёт одного текста по паре «исходник - маскированный». */
function scoreOne(item: MeasuredText, masked: string) {
  const score = emptyScore();
  const details = new Map<string, DetailRow>();
  addText(score, details, item, replacedSpans(item.text, masked, PSEUDONYMIZER_TOKEN), OPTIONS);
  return { score: finishScore(score), details: [...details.values()] };
}

describe('счёт по классам полей', () => {
  test('товарное поле с заменой - порча; доля и замены на 100 полей', () => {
    const text = '{"position":"Ложка чайная","names":["Кружка белая","Блокнот А5"]}';
    const item: MeasuredText = {
      text,
      fields: [
        { cls: 'product', value: 'Ложка чайная' },
        { cls: 'product', value: 'Кружка белая' },
        { cls: 'product', value: 'Блокнот А5' },
      ],
    };
    const masked = '{"position":"[PERSON_1] чайная","names":["[PERSON_2] белая","Блокнот А5"]}';
    const { score, details } = scoreOne(item, masked);
    expect(score.product).toEqual({
      fields: 3,
      damagedFields: 2,
      replacements: 2,
      damagedShare: 0.667,
      per100: 66.667,
    });
    expect(score.byType).toEqual({ PERSON: 2 });
    expect(details.map((row) => `${row.cls}:${row.word}:${row.count}`).sort()).toEqual([
      'product:кружка:1',
      'product:ложка:1',
    ]);
  });

  test('контакт закрыт целиком - не утечка; закрыт частично или открыт - утечка', () => {
    const text = 'Тестов Иван, test@example.ru, +7 900 000-00-01';
    const item: MeasuredText = {
      text,
      fields: [
        { cls: 'contact', value: 'Тестов Иван' },
        { cls: 'contact', value: 'test@example.ru' },
        { cls: 'contact', value: '+7 900 000-00-01' },
      ],
    };
    const { score } = scoreOne(item, '[PERSON_1] Иван, [EMAIL_1], +7 900 000-00-01');
    expect(score.contact).toEqual({ fields: 3, masked: 1, leaked: 2, open: 1 });
  });

  test('свободный текст: замена слова из словаря товаров - кандидат порчи', () => {
    const text = 'Нужна Кружка к пятнице, звонить Тестову';
    const item: MeasuredText = { text, fields: [{ cls: 'free', value: text }] };
    const { score, details } = scoreOne(item, 'Нужна [PERSON_1] к пятнице, звонить [PERSON_2]');
    expect(score.free).toEqual({ fields: 1, replacements: 2, dictionaryHits: 1 });
    // В подробностях только слово словаря; фамилия - не слово словаря, её там нет.
    expect(details.map((row) => `${row.cls}:${row.word}`)).toEqual(['free-dict:кружка']);
  });

  test('организация: слова в подробности, кроме ИП и похожих на ФИО', () => {
    const item: MeasuredText = {
      text: 'ООО Ромашка-Трейд; ИП Тестов Иван; Тестов и партнёры',
      fields: [
        { cls: 'org', value: 'ООО Ромашка-Трейд' },
        { cls: 'org', value: 'ИП Тестов Иван' },
        { cls: 'org', value: 'Тестов и партнёры' },
      ],
    };
    const masked = 'ООО [PERSON_1]; ИП [PERSON_2]; [PERSON_3] и партнёры';
    const { score, details } = scoreOne(item, masked);
    expect(score.org).toEqual({ fields: 3, damagedFields: 3, replacements: 3 });
    expect(details.map((row) => row.word)).toEqual(['ромашка-трейд']);
    // ИП (1 фрагмент) и слово, похожее на ФИО (1), - только числом.
    expect(score.hiddenWords).toBe(2);
  });

  test('инструкции считаются отдельно; поле, которого нет в тексте, - не найдено', () => {
    const text = 'Ты оцениваешь Кружки по названию.';
    const item: MeasuredText = {
      text,
      fields: [
        { cls: 'instructions', value: text },
        { cls: 'product', value: 'Пауэрбанк' },
      ],
    };
    const { score } = scoreOne(item, 'Ты оцениваешь [PERSON_1] по названию.');
    expect(score.instructions).toEqual({ texts: 1, replacements: 1 });
    expect(score.fieldsNotFound).toBe(1);
    expect(score.product.fields).toBe(0);
  });

  test('не сопоставленный текст - в unaligned, без замен', () => {
    const score = emptyScore();
    addText(score, new Map(), { text: 'Кружка', fields: [] }, undefined, OPTIONS);
    expect(score).toMatchObject({ texts: 1, chars: 6, unaligned: 1, replacements: 0 });
  });

  test('вхождения ищутся и в виде строки JSON (кавычки экранированы)', () => {
    const value = 'Кружка "Утро"';
    const text = JSON.stringify({ name: value });
    expect(occurrences(text, value)).toEqual([[9, 24]]);
  });

  test('основа слова: регистр, ё и падежный хвост', () => {
    expect(stemOf('Кружки')).toBe(stemOf('кружка'));
    expect(stemOf('Ёлка')).toBe('елка');
  });
});
