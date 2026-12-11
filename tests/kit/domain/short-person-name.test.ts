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
    expect(shortPersonName('')).toBe('');
  });

  test('уже сокращённое не теряет второй инициал (прежняя ошибка)', () => {
    expect(shortPersonName('Петров П.П.')).toBe('Петров П.П.');
    expect(shortPersonName('П.П. Петров')).toBe('Петров П.П.');
  });

  test('неуверенный разбор - как есть', () => {
    // Фамилия на -ич и отчество: «Иван Петрович Бабич» - кто из двух отчество, неясно.
    expect(shortPersonName('Иван Петрович Бабич')).toBe('Иван Петрович Бабич');
    // Без отчества имя не отличить от должности или названия: два слова не сокращаются.
    expect(shortPersonName('Иванов Иван')).toBe('Иванов Иван');
    expect(shortPersonName('Директор Петров')).toBe('Директор Петров');
    expect(shortPersonName('Нет Петрова')).toBe('Нет Петрова');
    // Должность или название с отчеством: «фамилия» без окончания фамилии или служебное слово.
    expect(shortPersonName('Директор Иван Петрович')).toBe('Директор Иван Петрович');
    expect(shortPersonName('Торговый Дом Петрович')).toBe('Торговый Дом Петрович');
    expect(shortPersonName('Директор Петров П.П.')).toBe('Директор Петров П.П.');
    // Фамилия без русского окончания при полном ФИО - как есть.
    expect(shortPersonName('Шевчук Тарас Григорьевич')).toBe('Шевчук Тарас Григорьевич');
    expect(shortPersonName('Шевчук Т.Г.')).toBe('Шевчук Т.Г.');
    expect(shortPersonName('ИП Иванов Иван Иванович')).toBe('ИП Иванов Иван Иванович');
    expect(shortPersonName('Иванов ИО')).toBe('Иванов ИО');
    expect(shortPersonName('  Иванов   Иван   Иванович Петров ')).toBe(
      'Иванов Иван Иванович Петров',
    );
  });

  test('большой набор: ни одного испорченного, уже сокращённые все верны', () => {
    const cases = personNameCases();
    expect(cases.length).toBeGreaterThan(1500);
    const spoiled = cases.filter((item) => verdictOf(item) === 'испорчено');
    expect(spoiled.map((item) => `${item.group}: ${item.input} -> ${shortPersonName(item.input)}`))
      .toEqual([]);
    const abbreviated = cases.filter((item) =>
      /: (?:Фамилия И\.О\.|И\.О\. Фамилия)$/u.test(item.group),
    );
    expect(abbreviated.filter((item) => verdictOf(item) !== 'верно')).toEqual([]);
    // Полные ФИО с русской фамилией сокращаются в обоих порядках.
    const fullForm = /^русская(?:, женская)?: (?:Фамилия Имя Отчество|Имя Отчество Фамилия)$/u;
    const full = cases.filter((item) => fullForm.test(item.group));
    const right = full.filter((item) => verdictOf(item) === 'верно');
    expect(right.length).toBeGreaterThan(full.length / 2);
  });
});
