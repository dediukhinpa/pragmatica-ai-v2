import { basename } from 'node:path';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

/*
 * Чтение открытого набора ФНС `7707329152-revexp` (patch-149): «Сведения о суммах доходов и
 * расходов по данным бухгалтерской (финансовой) отчётности». Выпуск - ZIP (~99 МБ, ~2000 XML по
 * ~370 КБ, всего ~730 МБ текста). Целиком в память архив не читается: центральный каталог
 * берётся из хвоста файла, каждая запись читается по смещению и распаковывается отдельно,
 * а в индекс попадают только ИНН, которые есть в базе. Своя минимальная распаковка, потому что
 * `src/adapters/zip-parts.ts` умеет только собирать zip, а новых зависимостей не ставим.
 *
 * Структура XML (structure-20180110.xsd): `Файл > Документ(ДатаДок, ДатаСост) > СведНП(ИННЮЛ)
 * + СведДохРасх(СумДоход, СумРасход)`. Суммы - в рублях с копейками (на деле кратны 1000:
 * исходник в тыс. руб.), то есть в тех же единицах, что `turnoverByYear`.
 */

const ZIP_END_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_END_SIZE = 22;
/** Конец каталога плюс наибольший комментарий архива. */
const ZIP_END_SEARCH = ZIP_END_SIZE + 0xffff;
const ZIP_CENTRAL_SIZE = 46;
const ZIP_LOCAL_SIZE = 30;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_FLAG_ENCRYPTED = 1;
/** Признак zip64 в 16- и 32-битных полях: такие архивы набор не выпускает, не поддерживаем. */
const ZIP64_MARK_16 = 0xffff;
const ZIP64_MARK_32 = 0xffffffff;
/** Предел распакованной записи: реальная ~370 КБ, запас от «zip-бомбы» и битого заголовка. */
export const REVEXP_MAX_ENTRY_BYTES = 64 * 1024 * 1024;

/** Документ набора: атрибуты, ИНН и сумма доходов. */
const DOCUMENT = /<Документ(?=[\s>])([^>]*)>([\s\S]*?)<\/Документ>/g;
const PAYER = /<СведНП(?=[\s/>])([^>]*?)\/?>/;
const AMOUNTS = /<СведДохРасх(?=[\s/>])([^>]*?)\/?>/;
const ATTRIBUTE = /([^\s=]+)="([^"]*)"/g;
const DATE = /^(\d{2})\.(\d{2})\.(\d{4})$/;
/**
 * Сумма по XSD: decimal, до 19 цифр, до 2 знаков после точки. Отрицательные встречаются (305 из
 * 1,8 млн в выпуске 25.11.2026): читаются как есть, решает правило записи.
 */
const AMOUNT = /^-?\d{1,17}(?:\.\d{1,2})?$/;
const LEGAL_INN = /^\d{10}$/;
/** Дата выпуска в имени файла набора: `data-20261125-structure-20180110.zip`. */
const RELEASE_IN_NAME = /data-(\d{4})(\d{2})(\d{2})/;

/** Ошибка формата набора: текст без данных набора, его можно показать на экране. */
export class RevexpFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RevexpFormatError';
  }
}

/** Доходы одного года из одного выпуска набора (только ИНН из запроса). */
export interface RevexpYear {
  year: number;
  /** Дата выпуска `ДД.ММ.ГГГГ` (ДатаДок; нет - из имени файла). */
  releaseDate: string;
  /** ИНН -> сумма доходов, руб. */
  incomes: Map<string, number>;
}

/** Итог чтения файла: годы и счётчики (только числа). */
export interface RevexpFile {
  years: RevexpYear[];
  documents: number;
  /** Документы с битой суммой, ИНН или датой: пропущены. */
  malformed: number;
}

/** Запись центрального каталога, нужная для чтения. */
interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

/** Прочитать `length` байт с позиции; короче - файл обрезан. */
function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const got = length === 0 ? 0 : readSync(fd, buf, 0, length, position);
  if (got !== length) throw new RevexpFormatError('архив обрезан: файл короче, чем в каталоге');
  return buf;
}

/** Центральный каталог архива; нет конца каталога - файл не zip или обрезан. */
function readEntries(fd: number, fileSize: number): ZipEntry[] {
  const tailSize = Math.min(fileSize, ZIP_END_SEARCH);
  const tail = readAt(fd, fileSize - tailSize, tailSize);
  let end = -1;
  for (let at = tail.length - ZIP_END_SIZE; at >= 0; at -= 1) {
    if (tail.readUInt32LE(at) === ZIP_END_SIGNATURE) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new RevexpFormatError('не zip или архив обрезан: нет конца каталога');
  const total = tail.readUInt16LE(end + 10);
  const directorySize = tail.readUInt32LE(end + 12);
  const directoryOffset = tail.readUInt32LE(end + 16);
  if (total === ZIP64_MARK_16 || directoryOffset === ZIP64_MARK_32) {
    throw new RevexpFormatError('архив zip64 не поддерживается');
  }
  if (directoryOffset + directorySize > fileSize) {
    throw new RevexpFormatError('архив обрезан: каталог за концом файла');
  }
  const directory = readAt(fd, directoryOffset, directorySize);
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let index = 0; index < total; index += 1) {
    if (at + ZIP_CENTRAL_SIZE > directory.length) {
      throw new RevexpFormatError('битый каталог архива');
    }
    if (directory.readUInt32LE(at) !== ZIP_CENTRAL_SIGNATURE) {
      throw new RevexpFormatError('битый каталог архива');
    }
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    entries.push({
      flags: directory.readUInt16LE(at + 8),
      method: directory.readUInt16LE(at + 10),
      compressedSize: directory.readUInt32LE(at + 20),
      size: directory.readUInt32LE(at + 24),
      localOffset: directory.readUInt32LE(at + 42),
      name: directory.toString('utf8', at + ZIP_CENTRAL_SIZE, at + ZIP_CENTRAL_SIZE + nameLength),
    });
    at += ZIP_CENTRAL_SIZE + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Распаковать одну запись, читая с диска только её байты. */
function readEntry(fd: number, fileSize: number, entry: ZipEntry): Buffer {
  if ((entry.flags & ZIP_FLAG_ENCRYPTED) !== 0) {
    throw new RevexpFormatError('зашифрованная запись архива');
  }
  if (entry.size > REVEXP_MAX_ENTRY_BYTES) throw new RevexpFormatError('запись архива велика');
  if (entry.localOffset + ZIP_LOCAL_SIZE > fileSize) {
    throw new RevexpFormatError('архив обрезан: запись за концом файла');
  }
  const head = readAt(fd, entry.localOffset, ZIP_LOCAL_SIZE);
  if (head.readUInt32LE(0) !== ZIP_LOCAL_SIGNATURE) {
    throw new RevexpFormatError('битый заголовок записи архива');
  }
  const start = entry.localOffset + ZIP_LOCAL_SIZE + head.readUInt16LE(26) + head.readUInt16LE(28);
  if (start + entry.compressedSize > fileSize) {
    throw new RevexpFormatError('архив обрезан: данные записи за концом файла');
  }
  const packed = readAt(fd, start, entry.compressedSize);
  if (entry.method === ZIP_METHOD_STORED) return packed;
  if (entry.method !== ZIP_METHOD_DEFLATE) throw new RevexpFormatError('неизвестное сжатие');
  try {
    // Заявленный в каталоге размер может лгать: предел действует и на сам поток.
    return inflateRawSync(packed, { maxOutputLength: REVEXP_MAX_ENTRY_BYTES });
  } catch {
    throw new RevexpFormatError('запись архива не распаковывается (битая или обрезана)');
  }
}

/** Атрибуты тега словарём. */
function attributes(text: string): Map<string, string> {
  return new Map([...text.matchAll(ATTRIBUTE)].map((match) => [match[1] ?? '', match[2] ?? '']));
}

/** Год из даты `ДД.ММ.ГГГГ`; не дата - null. */
function yearOf(date: string | undefined): number | null {
  const match = DATE.exec(date ?? '');
  return match === null ? null : Number(match[3]);
}

/** Дата выпуска из имени файла (`data-20261125-...`) в виде `ДД.ММ.ГГГГ`. */
export function releaseDateFromName(fileName: string): string | null {
  const match = RELEASE_IN_NAME.exec(basename(fileName));
  return match === null ? null : `${match[3]}.${match[2]}.${match[1]}`;
}

/** Сумма набора (`708000.00`) в рублях; не по формату - null. */
export function parseRevexpAmount(text: string | undefined): number | null {
  if (text === undefined || !AMOUNT.test(text)) return null;
  return Number(text);
}

/**
 * Разобрать XML одного файла набора и добавить доходы нужных ИНН в `years` (по году).
 * Год - из ДатаСост (данные «по состоянию на 31.12.N»); нет её - год, предшествующий году
 * выпуска (так набор определён в паспорте). Возвращает число документов и битых.
 */
export function collectRevexpXml(
  xml: string,
  wanted: ReadonlySet<string>,
  fallbackRelease: string | null,
  years: Map<number, RevexpYear>,
): { documents: number; malformed: number } {
  let documents = 0;
  let malformed = 0;
  for (const match of xml.matchAll(DOCUMENT)) {
    documents += 1;
    const head = attributes(match[1] ?? '');
    const body = match[2] ?? '';
    const inn = attributes(PAYER.exec(body)?.[1] ?? '').get('ИННЮЛ') ?? '';
    const amount = parseRevexpAmount(attributes(AMOUNTS.exec(body)?.[1] ?? '').get('СумДоход'));
    const issued = head.get('ДатаДок') ?? '';
    const releaseDate = DATE.test(issued) ? issued : fallbackRelease;
    const releaseYear = yearOf(releaseDate ?? undefined);
    const year = yearOf(head.get('ДатаСост')) ?? (releaseYear === null ? null : releaseYear - 1);
    if (!LEGAL_INN.test(inn) || amount === null || year === null || releaseDate === null) {
      malformed += 1;
      continue;
    }
    if (!wanted.has(inn)) continue;
    let bucket = years.get(year);
    if (bucket === undefined) {
      bucket = { year, releaseDate, incomes: new Map() };
      years.set(year, bucket);
    }
    bucket.incomes.set(inn, amount);
  }
  return { documents, malformed };
}

/**
 * Прочитать выпуск набора (ZIP) и вернуть доходы по годам только для ИНН из `wanted`.
 * Битый, обрезанный или не тот файл - `RevexpFormatError`; файл без документов - тоже ошибка
 * (иначе пустой выпуск выглядел бы как «нет данных» по всем ИНН).
 */
export function readRevexpFile(file: string, wanted: ReadonlySet<string>): RevexpFile {
  const fd = openSync(file, 'r');
  try {
    const fileSize = fstatSync(fd).size;
    const years = new Map<number, RevexpYear>();
    let documents = 0;
    let malformed = 0;
    const fallback = releaseDateFromName(file);
    for (const entry of readEntries(fd, fileSize)) {
      if (!entry.name.toLowerCase().endsWith('.xml')) continue;
      const counts = collectRevexpXml(readEntry(fd, fileSize, entry).toString('utf8'), wanted,
        fallback, years);
      documents += counts.documents;
      malformed += counts.malformed;
    }
    if (documents === 0) throw new RevexpFormatError('в архиве нет документов набора');
    return { years: [...years.values()], documents, malformed };
  } finally {
    closeSync(fd);
  }
}
