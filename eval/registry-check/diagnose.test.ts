import { describe, expect, test } from 'bun:test';

import { parseRegistryPeople } from '../../src/registry-people';
import { countReasons, diagnoseRegistryPeople } from './diagnose';
import {
  INN_A,
  brokenListPage,
  companyPage,
  formerPage,
  listorgSearchPage,
  manyOwnersPage,
} from './fixtures';

const PAGES = {
  company: companyPage(INN_A),
  former: formerPage(INN_A),
  many: manyOwnersPage(INN_A),
  broken: brokenListPage(INN_A),
  search: listorgSearchPage(),
};

describe('диагностический разбор людей', () => {
  test('копия правил принимает то же, что parseRegistryPeople (паритет)', () => {
    for (const html of Object.values(PAGES)) {
      const diagnosis = diagnoseRegistryPeople(html);
      expect(diagnosis.replica).toEqual(parseRegistryPeople(html));
      expect(diagnosis.people).toEqual(parseRegistryPeople(html));
    }
  });

  test('обычная страница: директор, два учредителя-человека, компания отброшена', () => {
    const diagnosis = diagnoseRegistryPeople(PAGES.company);
    expect(diagnosis.people.directors).toEqual(['Тестов Тест Тестович']);
    expect(diagnosis.people.owners).toEqual([
      'Пробная Проба Пробовна',
      'Примеров Пример Примерович',
    ]);
    expect(countReasons(diagnosis.rejected)).toMatchObject({ company: 1, unknown_line: 0 });
    expect(diagnosis.directorLabels).toBe(2);
    expect(diagnosis.ownerLabels).toBe(1);
  });

  test('бывший директор, ликвидатор и инициалы - отказы с причинами', () => {
    const diagnosis = diagnoseRegistryPeople(PAGES.former);
    expect(diagnosis.people).toEqual({ directors: [], owners: [] });
    expect(countReasons(diagnosis.rejected)).toMatchObject({
      former: 1,
      other_role: 1,
      not_full_name: 1,
    });
  });

  test('длинный список учредителей отброшен целиком: причина too_many', () => {
    const diagnosis = diagnoseRegistryPeople(PAGES.many);
    expect(diagnosis.people.owners).toEqual([]);
    expect(countReasons(diagnosis.rejected).too_many).toBe(1);
  });

  test('незнакомая строка прервала список, после неё человек - unknown_line', () => {
    const diagnosis = diagnoseRegistryPeople(PAGES.broken);
    expect(diagnosis.people.owners).toEqual(['Пробная Проба Пробовна']);
    expect(countReasons(diagnosis.rejected).unknown_line).toBe(1);
  });

  test('конец раздела без имени после него - не отказ', () => {
    const diagnosis = diagnoseRegistryPeople(PAGES.company);
    expect(diagnosis.rejected.some((item) => item.reason === 'unknown_line')).toBe(false);
  });
});
