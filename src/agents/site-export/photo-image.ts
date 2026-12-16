/**
 * Картинки из внешних источников (каталог PDF, сайт поставщика) - недоверенные данные. Формат
 * определяется по первым байтам, а не по имени или заявленному типу; размеры читаются из
 * заголовка без разбора пикселей. Ничего не исполняется и не перекодируется.
 */

/** Допустимые форматы фото для сайта. */
export interface SniffedImage {
  mime: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  /** Расширение файла по содержимому, без точки. */
  ext: 'jpg' | 'png' | 'gif' | 'webp';
  /** Размеры из заголовка; нет - формат не позволил их прочитать. */
  width?: number | undefined;
  height?: number | undefined;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IHDR_OFFSET = 16;
const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb]);
const JPEG_MIN_SEGMENT = 4;
const WEBP_HEADER_BYTES = 30;
const BYTE = 8;
const U16 = 0x10000;
const WEBP_14_BITS = 0x3fff;

function startsWith(bytes: Uint8Array, signature: readonly number[], at = 0): boolean {
  return signature.every((value, index) => bytes[at + index] === value);
}

function ascii(bytes: Uint8Array, at: number, length: number): string {
  let text = '';
  for (let index = at; index < at + length && index < bytes.length; index += 1) {
    text += String.fromCharCode(bytes[index] ?? 0);
  }
  return text;
}

const u32be = (b: Uint8Array, at: number): number =>
  ((b[at] ?? 0) * 0x1000000) + ((b[at + 1] ?? 0) << 16) + ((b[at + 2] ?? 0) << BYTE) + (b[at + 3] ?? 0);
const u16be = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << BYTE) | (b[at + 1] ?? 0);
const u16le = (b: Uint8Array, at: number): number => ((b[at + 1] ?? 0) << BYTE) | (b[at] ?? 0);
const u24le = (b: Uint8Array, at: number): number => u16le(b, at) + (b[at + 2] ?? 0) * U16;

function jpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  let at = 2;
  while (at + JPEG_MIN_SEGMENT <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1] ?? 0;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    const length = u16be(bytes, at + 2);
    if (JPEG_SOF_MARKERS.has(marker)) {
      return { height: u16be(bytes, at + 5), width: u16be(bytes, at + 7) };
    }
    if (length < 2) return undefined;
    at += 2 + length;
  }
  return undefined;
}

function webpSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < WEBP_HEADER_BYTES) return undefined;
  const kind = ascii(bytes, 12, 4);
  if (kind === 'VP8X') return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
  if (kind === 'VP8 ') {
    return { width: u16le(bytes, 26) & WEBP_14_BITS, height: u16le(bytes, 28) & WEBP_14_BITS };
  }
  if (kind === 'VP8L') {
    const bits = (bytes[21] ?? 0) | ((bytes[22] ?? 0) << 8) | ((bytes[23] ?? 0) << 16);
    const more = (bytes[24] ?? 0) << 24;
    return { width: (bits & WEBP_14_BITS) + 1, height: (((bits >> 14) | more) & WEBP_14_BITS) + 1 };
  }
  return undefined;
}

/** Формат картинки по содержимому; не jpeg, png, gif и webp - null (файл не берётся). */
export function sniffImage(bytes: Uint8Array): SniffedImage | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg', ...jpegSize(bytes) };
  }
  if (startsWith(bytes, PNG_SIGNATURE)) {
    const size =
      ascii(bytes, 12, 4) === 'IHDR'
        ? { width: u32be(bytes, PNG_IHDR_OFFSET + 0), height: u32be(bytes, PNG_IHDR_OFFSET + 4) }
        : {};
    return { mime: 'image/png', ext: 'png', ...size };
  }
  const gif = ascii(bytes, 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') {
    return { mime: 'image/gif', ext: 'gif', width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp', ...webpSize(bytes) };
  }
  return null;
}
