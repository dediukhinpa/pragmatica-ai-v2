import { describe, expect, test } from 'bun:test';
import { shortPersonName } from '../../../src/kit/domain/own-legal-entity';
import { personNameCases, type PersonNameCase } from '../support/person-name-cases';

/** Итог по случаю: верно, оставлено как есть или испорчено (чужие или потерянные инициалы). */
type Verdict = 'верно' | 'как есть' | 'испорчено';

function verdictOf(item: PersonNameCase): Verdict {
  const output = shortPersonName(item.input);
  if (item.expected !== undefined && output === item.expected) return 'верно';
  return output === item.input.trim().replace(/\s+/gu, ' ') ? 'как есть' : 'испорчено';
}

describe('shortPersonName: «Фамилия И.О.» для строки подписи', () => {
  test('основные виды записи', () => {
    expect(shortPersonName('Иванов Иван Иванович')).toBe('Иванов И.И.');
    expect(shortPersonName('Иван Иванович Иванов')).toBe('Иванов И.И.');
    expect(shortPersonName('Смирнова Анна Ильинична')).toBe('Смирнова А.И.');
    expect(shortPersonName('Иванов И.О.')).toBe('Иванов И.О.');
    expect(shortPersonName('Иванов И. О.')).toBe('Иванов И.О.');
    expect(shortPersonName('И.О. Иванов')).toBe('Иванов И.О.');
    expect(shortPersonName('И.О.Иванов')).toBe('Иванов И.О.');
    expect(shortPersonName('Римский-Корсаков Николай Андреевич')).toBe('Римский-Корсаков Н.А.');
    expect(shortPersonName('Алиев Рашад Гасан оглы')).toBe('Алиев Р.Г.');
    expect(shortPersonName('Рашад Гасан оглы Алиев')).toBe('Алиев Р.Г.');
    expect(shortPersonName('Иванов Иван')).toBe('Иванов И.');
    expect(shortPersonName('Иван Иванов')).toBe('Иванов И.');
    expect(shortPersonName('')).toBe('');
  });

  test('уже сокращённое не теряет второй инициал (прежняя ошибка)', () => {
    expect(shortPersonName('Петров П.П.')).toBe('Петров П.П.');
    expect(shortPersonName('П.П. Петров')).toBe('Петров П.П.');
  });

  test('неуверенный разбор - как есть', () => {
    // Фамилия на -ич и отчество: «Иван Петрович Бабич» - кто из двух отчество, неясно.
    expect(shortPersonName('Иван Петрович Бабич')).toBe('Иван Петрович Бабич');
    // Без отчества и без видимой фамилии: «Ким Марина» и «Марина Ким» не различить.
    expect(shortPersonName('Ким Марина')).toBe('Ким Марина');
    expect(shortPersonName('Яков Ким')).toBe('Яков Ким');
    expect(shortPersonName('ИП Иванов Иван Иванович')).toBe('ИП Иванов Иван Иванович');
    expect(shortPersonName('Иванов ИО')).toBe('Иванов ИО');
    expect(shortPersonName('  Иванов   Иван   Иванович Петров ')).toBe(
      'Иванов Иван Иванович Петров',
    );
  });

  test('большой набор: ни одного испорченного, полные русские ФИО все верны', () => {
    const cases = personNameCases();
    expect(cases.length).toBeGreaterThan(1000);
    const spoiled = cases.filter((item) => verdictOf(item) === 'испорчено');
    expect(spoiled.map((item) => `${item.group}: ${item.input} -> ${shortPersonName(item.input)}`))
      .toEqual([]);
    // С отчеством порядок виден всегда, кроме фамилий на -ич в порядке «Имя Отчество Фамилия».
    const withPatronymic = cases.filter(
      (item) =>
        /: (?:Фамилия Имя Отчество|Фамилия И\.О\.|И\.О\. Фамилия|Фамилия И\. О\.)$/u.test(
          item.group,
        ) && !item.group.includes('без отчества'),
    );
    expect(withPatronymic.filter((item) => verdictOf(item) !== 'верно')).toEqual([]);
  });
});
