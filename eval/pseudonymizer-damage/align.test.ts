import { describe, expect, test } from 'bun:test';

import { PSEUDONYMIZER_TOKEN, replacedSpans, SANITIZE_MARK } from './align';

/* Сопоставление исходника и маскированного текста (patch-145), только вымышленные данные. */

/** Заменённые фрагменты исходника как текст и вид. */
function fragments(original: string, masked: string, marks: RegExp): string[] {
  return replacedSpans(original, masked, marks).map(
    (span) => `${span.type}:${original.slice(span.start, span.end)}`,
  );
}

describe('replacedSpans', () => {
  test('метки псевдонимизатора: фрагменты и виды, остальное нетронуто', () => {
    const original = 'Ложка чайная, звонить Тестову по +7 900 000-00-01';
    const masked = '[PERSON_1] чайная, звонить [PERSON_2] по [PHONE_1]';
    expect(fragments(original, masked, PSEUDONYMIZER_TOKEN)).toEqual([
      'PERSON:Ложка',
      'PERSON:Тестову',
      'PHONE:+7 900 000-00-01',
    ]);
  });

  test('метка с падежом и метка в конце текста', () => {
    const original = 'КП для Пробной Анны';
    const masked = 'КП для [PERSON_3|gen]';
    expect(fragments(original, masked, PSEUDONYMIZER_TOKEN)).toEqual(['PERSON:Пробной Анны']);
  });

  test('две метки подряд делят один промежуток', () => {
    const spans = replacedSpans('x ab y', 'x [PERSON_1][PHONE_1] y', PSEUDONYMIZER_TOKEN);
    expect(spans).toEqual([
      { start: 2, end: 4, type: 'PERSON' },
      { start: 2, end: 4, type: 'PHONE' },
    ]);
  });

  test('пометки очистки переводятся в коды видов', () => {
    const original = 'Пишите на test@example.ru, менеджер Тестов Иван Петрович';
    const masked = 'Пишите на [почта], менеджер [ФИО]';
    expect(fragments(original, masked, SANITIZE_MARK)).toEqual([
      'email:test@example.ru',
      'fio:Тестов Иван Петрович',
    ]);
  });

  test('без меток - пусто; без меток, но текст другой - исключение', () => {
    expect(replacedSpans('Кружка', 'Кружка', PSEUDONYMIZER_TOKEN)).toEqual([]);
    expect(() => replacedSpans('Кружка', 'Кружки', PSEUDONYMIZER_TOKEN)).toThrow('align_mismatch');
  });

  test('кусок вне исходника или чужой хвост - исключение, а не ложный счёт', () => {
    expect(() => replacedSpans('Кружка белая', '[PERSON_1] синяя', PSEUDONYMIZER_TOKEN)).toThrow(
      'align_mismatch',
    );
    expect(() => replacedSpans('Кружка белая', 'Чашка [PERSON_1]', PSEUDONYMIZER_TOKEN)).toThrow(
      'align_mismatch',
    );
  });

  test('шаблон без флага g тоже годится', () => {
    const spans = replacedSpans('Ложка', '[PERSON_1]', /\[([A-Z]+)_\d+\]/);
    expect(spans).toEqual([{ start: 0, end: 5, type: 'PERSON' }]);
  });
});
