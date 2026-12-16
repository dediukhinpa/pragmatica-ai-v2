import { beforeEach, describe, expect, test } from 'bun:test';
import { readIntakeFile } from '../../src/agents/prices/intake-tools';
import {
  openPriceSource,
  resolveIntakePath,
} from '../../src/agents/prices/price-sources';
import { isDomainError, type ToolContext } from '@business-ai/core';
import {
  EMPLOYEE_THREAD,
  USER_1,
  USER_THREAD_1,
  buildFullPricesDeps,
  employeeContext,
  encode,
  skuCsv,
  type FullPricesDeps,
} from './prices-support';

/**
 * Жалоба 15.12: «файл из чата не найден по пути, путь и название расходятся». Модель передаёт
 * не идентификатор приёма, а имя (кириллица, двойные пробелы, другая форма Юникода, токен ПДн
 * вместо фамилии, искажённый каталог): код находит единственный файл ЭТОГО чата.
 */
const CTX: ToolContext = { ...employeeContext(USER_1, USER_THREAD_1), threadId: EMPLOYEE_THREAD };
const NAME = 'Прайс  Иванов (новый) 12.csv';
const CSV = skuCsv([['Болт', 10, 'B1']]);
const HASH_CHARS = 32;

let deps: FullPricesDeps;
let path: string;
beforeEach(async () => {
  deps = await buildFullPricesDeps();
  path = (await deps.intake.put(EMPLOYEE_THREAD, NAME, encode(CSV))).path;
  await deps.intake.put(EMPLOYEE_THREAD, 'Другой прайс.csv', encode(skuCsv([['Гайка', 5, 'G1']])));
});

const resolve = (value: string): Promise<string | null> =>
  resolveIntakePath(deps, EMPLOYEE_THREAD, value);

describe('resolveIntakePath', () => {
  test('точный идентификатор возвращается как есть', async () => {
    expect(await resolve(path)).toBe(path);
  });

  test('одно имя файла, схлопнутые пробелы и регистр', async () => {
    expect(await resolve(NAME)).toBe(path);
    expect(await resolve('прайс иванов (новый) 12.CSV')).toBe(path);
  });

  test('имя в другой форме Юникода (NFD) и подчёркивание вместо пробела', async () => {
    expect(await resolve(NAME.normalize('NFD'))).toBe(path);
    expect(await resolve('Прайс_Иванов_(новый)_12.csv')).toBe(path);
  });

  test('токен ПДн вместо фамилии', async () => {
    expect(await resolve('Прайс [PERSON_1] (новый) 12.csv')).toBe(path);
  });

  test('хэш содержимого при искажённых каталоге и имени', async () => {
    const hash = path.slice(path.indexOf('/') + 1, path.indexOf('/') + 1 + HASH_CHARS);
    expect(await resolve(`ffffffffffffffff/${hash}_Прайс [PERSON_1].csv`)).toBe(path);
    expect(await resolve(`${hash}_что-то.csv`)).toBe(path);
  });

  test('неоднозначность, чужое имя и файлы другого чата не угадываются', async () => {
    await deps.intake.put(EMPLOYEE_THREAD, 'Прайс  Петров (новый) 12.csv', encode(CSV + '\n1,1,1'));
    expect(await resolve('Прайс [PERSON_1] (новый) 12.csv')).toBeNull();
    expect(await resolve('нет такого.csv')).toBeNull();
    await deps.intake.put('other-thread', 'Только у соседа.csv', encode(CSV));
    expect(await resolve('Только у соседа.csv')).toBeNull();
  });
});

describe('инструменты принимают имя файла из чата', () => {
  test('readIntakeFile читает файл по имени', async () => {
    const out = await readIntakeFile.execute({ path: NAME.normalize('NFD') }, deps, CTX);
    expect(out.markdown).toContain('Болт');
  });

  test('openPriceSource открывает файл чата по имени и по искажённому идентификатору', async () => {
    const byName = await openPriceSource(deps, 'Прайс [PERSON_1] (новый) 12.csv', CTX);
    expect(byName).toMatchObject({ kind: 'intake', path });
    const hash = path.slice(path.indexOf('/') + 1, path.indexOf('/') + 1 + HASH_CHARS);
    const bent = `${path.slice(0, path.indexOf('/'))}/${hash}_Прайс [PERSON_1].csv`;
    expect(await openPriceSource(deps, bent, CTX)).toMatchObject({ kind: 'intake', path });
  });

  test('нет файла - прежняя ошибка not_found, а не путь на диске', async () => {
    const error = await openPriceSource(deps, 'нет такого.csv', CTX).catch((e: unknown) => e);
    expect(isDomainError(error) && error.code).toBe('not_found');
  });
});
