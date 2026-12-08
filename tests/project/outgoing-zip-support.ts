import { deflateRawSync } from 'node:zlib';

/**
 * Синтетические zip для тестов проверки исходящих файлов: части stored или deflate, подделка
 * заявленного размера, флагов и метода. Реальных файлов нет: всё собирается в памяти теста.
 */

const ENCODER = new TextEncoder();
const ZIP_VERSION = 20;
const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const END_RECORD_SIZE = 22;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const ZIP64_MARKER_32 = 0xffffffff;

/** Часть архива для сборки. */
export interface TestZipPart {
  name: string;
  data: string | Uint8Array;
  /** Без сжатия (по умолчанию deflate). */
  stored?: boolean | undefined;
  /** Заявленный в каталоге размер распакованных данных (подделка зип-бомбы). */
  declaredSize?: number | undefined;
  /** Флаги записи (например, 1 - зашифровано). */
  flags?: number | undefined;
  /** Метод записи вместо настоящего (неподдерживаемый метод). */
  method?: number | undefined;
}

/** Настройки архива целиком. */
export interface TestZipOptions {
  /** Смещение каталога как у zip64 (0xFFFFFFFF). */
  zip64Offset?: boolean | undefined;
}

/** Байты части. */
function bytesOf(data: string | Uint8Array): Uint8Array {
  return typeof data === 'string' ? ENCODER.encode(data) : data;
}

/** Собрать zip: локальные заголовки и данные, центральный каталог, конец каталога. */
export function buildTestZip(parts: readonly TestZipPart[], options: TestZipOptions = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const raw = bytesOf(part.data);
    const packed = part.stored === true ? Buffer.from(raw) : deflateRawSync(raw);
    const method = part.method ?? (part.stored === true ? METHOD_STORED : METHOD_DEFLATE);
    const name = Buffer.from(part.name, 'utf8');
    const size = part.declaredSize ?? raw.length;
    const flags = part.flags ?? 0;
    const local = Buffer.alloc(LOCAL_HEADER_SIZE);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(ZIP_VERSION, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, packed);
    const central = Buffer.alloc(CENTRAL_HEADER_SIZE);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(ZIP_VERSION, 4);
    central.writeUInt16LE(ZIP_VERSION, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(END_RECORD_SIZE);
  end.writeUInt32LE(END_SIGNATURE, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(options.zip64Offset === true ? ZIP64_MARKER_32 : offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}

/** Минимальная книга xlsx: книга, лист и дополнительные части. */
export function testWorkbook(sheetXml: string, extra: readonly TestZipPart[] = []): TestZipPart[] {
  return [
    { name: '[Content_Types].xml', data: '<Types/>' },
    {
      name: 'xl/workbook.xml',
      data: '<workbook><sheets><sheet name="Прайс"/></sheets></workbook>',
    },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
    ...extra,
  ];
}

/** Лист с одной строкой из встроенных строк. */
export function sheetWithCells(...cells: string[]): string {
  const row = cells.map((text) => `<c t="inlineStr"><is><t>${text}</t></is></c>`).join('');
  return `<worksheet><sheetData><row r="1">${row}</row></sheetData></worksheet>`;
}

/** Детерминированный генератор псевдослучайных чисел (xorshift32) для повторяемых тестов. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

/** Байты, которые не сжимаются (псевдослучайные). */
export function noiseBytes(length: number, seed: number): Uint8Array {
  const next = seededRandom(seed);
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) out[index] = Math.floor(next() * 256);
  return out;
}
