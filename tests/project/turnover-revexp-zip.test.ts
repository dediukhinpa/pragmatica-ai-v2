import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { zipTextParts } from '../../src/adapters/zip-parts';
import { isValidInn } from '../../src/kit/domain/requisites';
import {
  RevexpFormatError,
  parseRevexpAmount,
  readRevexpFile,
  releaseDateFromName,
} from '../../src/revexp-zip';

/*
 * Чтение выпуска набора ФНС revexp (patch-149). Архивы собираются в тесте из синтетических XML
 * по структуре structure-20180110: названия вымышлены, ИНН с кодом региона «00» (такого региона
 * нет) и верной контрольной суммой.
 */

/** Весовые коэффициенты контрольной цифры ИНН юрлица (алгоритм ФНС). */
const LEGAL_WEIGHTS = [2, 4, 10, 3, 5, 9, 4, 6, 8];
const INN_MODULUS = 11;
const DECIMAL = 10;

/** ИНН юрлица из девяти цифр основы с верной контрольной цифрой. */
function legalInn(base: string): string {
  const sum = LEGAL_WEIGHTS.reduce((acc, weight, index) => acc + weight * Number(base[index]), 0);
  return `${base}${(sum % INN_MODULUS) % DECIMAL}`;
}

const INN_A = legalInn('001000001');
const INN_B = legalInn('001000002');
const INN_C = legalInn('001000003');
const RELEASE = '25.11.2026';
const STATE_DATE = '31.12.2025';
const DATA_YEAR = 2025;
const RELEASE_YEAR = 2026;
const ZIP_NAME = 'data-20261125-structure-20180110.zip';
const INCOME_A = 708_000;
const INCOME_B = 1_250_000;
/** Сколько байт настоящего архива оставить в «обрезанном» файле. */
const TRUNCATED_BYTES = 40;

const DIRS: string[] = [];

afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'revexp-zip-'));
  DIRS.push(dir);
  return dir;
}

/** Документ набора; `null` у даты - атрибута нет. */
function revexpDocument(options: {
  inn: string;
  income: string;
  index: number;
  dateDoc?: string | null;
  dateState?: string | null;
}): string {
  const id = `00000000-0000-4000-8000-${String(options.index).padStart(12, '0')}`;
  const dateDoc = options.dateDoc === undefined ? RELEASE : options.dateDoc;
  const dateState = options.dateState === undefined ? STATE_DATE : options.dateState;
  const dates =
    (dateDoc === null ? '' : ` ДатаДок="${dateDoc}"`) +
    (dateState === null ? '' : ` ДатаСост="${dateState}"`);
  return (
    `<Документ ИдДок="${id}"${dates}>` +
    `<СведНП НаимОрг="ОБЩЕСТВО С ОГРАНИЧЕННОЙ ОТВЕТСТВЕННОСТЬЮ &quot;ВЫМЫСЕЛ-${options.index}` +
    `&quot;" ИННЮЛ="${options.inn}"/>` +
    `<СведДохРасх СумДоход="${options.income}" СумРасход="700000.00"/></Документ>`
  );
}

/** Файл набора из документов (UTF-8, без пробелов между тегами). */
function revexpXml(documents: readonly string[]): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Файл ИдФайл="VO_OTKRDAN_5_9965_9965_20261125_test" ВерсФорм="4.01" ВерсПрог="1.0" ' +
    `ТипИнф="ОТКРДАННЫЕ5" КолДок="${documents.length}">` +
    '<ИдОтпр><ФИООтв Фамилия="_" Имя="_"/></ИдОтпр>' +
    `${documents.join('')}</Файл>`
  );
}

function entryName(index: number): string {
  const uuid = `00000000-0000-4000-9000-${String(index).padStart(12, '0')}`;
  return `VO_OTKRDAN_5_9965_9965_20261125_${uuid}.xml`;
}

/** Записать архив во временный файл с именем выпуска. */
function writeZip(parts: ReadonlyArray<[string, string]>, name = ZIP_NAME): string {
  const file = join(tempDir(), name);
  writeFileSync(file, zipTextParts(parts));
  return file;
}

/** Два XML: в первом A и C (C не запрашивается), во втором B. */
function twoFileZip(): string {
  return writeZip([
    [
      entryName(1),
      revexpXml([
        revexpDocument({ inn: INN_A, income: '708000.00', index: 1 }),
        revexpDocument({ inn: INN_C, income: '5000.00', index: 2 }),
      ]),
    ],
    [entryName(2), revexpXml([revexpDocument({ inn: INN_B, income: '1250000.00', index: 3 })])],
  ]);
}

describe('чтение выпуска revexp', () => {
  test('синтетические ИНН проходят проверку контрольной суммы', () => {
    for (const inn of [INN_A, INN_B, INN_C]) expect(isValidInn(inn)).toBe(true);
  });

  test('два XML: только запрошенные ИНН, год из ДатаСост, выпуск из ДатаДок', () => {
    const read = readRevexpFile(twoFileZip(), new Set([INN_A, INN_B]));
    expect(read.documents).toBe(3);
    expect(read.malformed).toBe(0);
    expect(read.years).toHaveLength(1);
    const year = read.years[0];
    expect(year?.year).toBe(DATA_YEAR);
    expect(year?.releaseDate).toBe(RELEASE);
    expect(year?.incomes.size).toBe(2);
    expect(year?.incomes.get(INN_A)).toBe(INCOME_A);
    expect(year?.incomes.get(INN_B)).toBe(INCOME_B);
    expect(year?.incomes.has(INN_C)).toBe(false);
  });

  test('суммы в рублях без пересчёта; отрицательные читаются, мусор - null', () => {
    expect(parseRevexpAmount('708000.00')).toBe(INCOME_A);
    expect(parseRevexpAmount('-12345.67')).toBe(-12345.67);
    expect(parseRevexpAmount('0.00')).toBe(0);
    expect(parseRevexpAmount('abc')).toBeNull();
    expect(parseRevexpAmount(undefined)).toBeNull();
    expect(parseRevexpAmount('1,5')).toBeNull();
    const file = writeZip([
      [entryName(1), revexpXml([revexpDocument({ inn: INN_A, income: '-12345.67', index: 1 })])],
    ]);
    expect(readRevexpFile(file, new Set([INN_A])).years[0]?.incomes.get(INN_A)).toBe(-12345.67);
  });

  test('нет ДатаСост - год выпуска минус один; нет и ДатаДок - дата из имени файла', () => {
    expect(releaseDateFromName(`/var/data/${ZIP_NAME}`)).toBe(RELEASE);
    expect(releaseDateFromName('revexp.zip')).toBeNull();
    const noState = writeZip([
      [
        entryName(1),
        revexpXml([
          revexpDocument({ inn: INN_A, income: '708000.00', index: 1, dateState: null }),
        ]),
      ],
    ]);
    const first = readRevexpFile(noState, new Set([INN_A])).years[0];
    expect(first?.year).toBe(RELEASE_YEAR - 1);
    expect(first?.releaseDate).toBe(RELEASE);
    const noDates = writeZip([
      [
        entryName(1),
        revexpXml([
          revexpDocument({
            inn: INN_A,
            income: '708000.00',
            index: 1,
            dateState: null,
            dateDoc: null,
          }),
        ]),
      ],
    ]);
    const second = readRevexpFile(noDates, new Set([INN_A]));
    expect(second.malformed).toBe(0);
    expect(second.years[0]?.year).toBe(DATA_YEAR);
    expect(second.years[0]?.releaseDate).toBe(RELEASE);
  });

  test('без дат и без даты в имени файла документ считается битым', () => {
    const file = writeZip(
      [
        [
          entryName(1),
          revexpXml([
            revexpDocument({
              inn: INN_A,
              income: '1.00',
              index: 1,
              dateState: null,
              dateDoc: null,
            }),
          ]),
        ],
      ],
      'revexp.zip',
    );
    expect(readRevexpFile(file, new Set([INN_A]))).toMatchObject({ documents: 1, malformed: 1 });
  });

  test('обрезанный файл, не zip и zip без документов - RevexpFormatError', () => {
    const dir = tempDir();
    const whole = zipTextParts([
      [entryName(1), revexpXml([revexpDocument({ inn: INN_A, income: '1.00', index: 1 })])],
    ]);
    const truncated = join(dir, 'cut-data-20261125.zip');
    writeFileSync(truncated, whole.subarray(0, TRUNCATED_BYTES));
    const halved = join(dir, 'half-data-20261125.zip');
    writeFileSync(halved, whole.subarray(0, Math.floor(whole.length / 2)));
    const notZip = join(dir, 'data-20261125.zip');
    writeFileSync(notZip, 'это не архив, а просто текст\n');
    const empty = writeZip([[entryName(1), revexpXml([])]]);
    const wanted = new Set([INN_A]);
    for (const file of [truncated, halved, notZip]) {
      expect(() => readRevexpFile(file, wanted)).toThrow(RevexpFormatError);
      expect(() => readRevexpFile(file, wanted)).toThrow(/обрезан|не zip/);
    }
    expect(() => readRevexpFile(empty, wanted)).toThrow(RevexpFormatError);
    expect(() => readRevexpFile(empty, wanted)).toThrow('в архиве нет документов набора');
  });

  test('не-xml записи архива пропускаются', () => {
    const fake = revexpXml([revexpDocument({ inn: INN_A, income: '999000.00', index: 9 })]);
    const file = writeZip([
      ['readme.txt', fake],
      [entryName(1), revexpXml([revexpDocument({ inn: INN_A, income: '708000.00', index: 1 })])],
    ]);
    const read = readRevexpFile(file, new Set([INN_A]));
    expect(read.documents).toBe(1);
    expect(read.years[0]?.incomes.get(INN_A)).toBe(INCOME_A);
    const onlyText = writeZip([['readme.txt', fake]]);
    expect(() => readRevexpFile(onlyText, new Set([INN_A]))).toThrow(RevexpFormatError);
  });

  test('документ с ИНН не из 10 цифр и с битой суммой считается в malformed', () => {
    const file = writeZip([
      [
        entryName(1),
        revexpXml([
          revexpDocument({ inn: '12345', income: '708000.00', index: 1 }),
          revexpDocument({ inn: INN_B, income: 'abc', index: 2 }),
          revexpDocument({ inn: INN_A, income: '708000.00', index: 3 }),
        ]),
      ],
    ]);
    const read = readRevexpFile(file, new Set([INN_A, INN_B]));
    expect(read).toMatchObject({ documents: 3, malformed: 2 });
    expect(read.years[0]?.incomes.get(INN_A)).toBe(INCOME_A);
    expect(read.years[0]?.incomes.has(INN_B)).toBe(false);
  });
});
