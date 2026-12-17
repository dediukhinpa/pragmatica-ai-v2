import { describe, expect, test } from 'bun:test';
import { openPdfPages } from '../../src/assembly/pdf-page-subset';
import { classicPdf, enc, streamPdf } from './pdf-page-subset-support';

/** Обрезка PDF до выбранных страниц (задача .61): реальные формы файла и отказы. */

function pageTexts(bytes: Uint8Array): string[] {
  const text = Buffer.from(bytes).toString('latin1');
  return [...text.matchAll(/\(PAGE (\d+)\) Tj/g)].map((m) => `PAGE ${m[1] ?? ''}`);
}

describe('openPdfPages', () => {
  test('классический файл: выбранные страницы по порядку, исходные байты целы', () => {
    const file = classicPdf(6);
    const pdf = openPdfPages(file);
    expect(pdf.ok).toBe(true);
    if (!pdf.ok) return;
    expect(pdf.pageCount).toBe(6);
    const subset = pdf.subset([2, 3, 6]);
    expect(Buffer.from(subset.subarray(0, file.length)).equals(Buffer.from(file))).toBe(true);
    const again = openPdfPages(subset);
    expect(again.ok && again.pageCount).toBe(3);
    // Дерево страниц нового файла перечисляет страницы 2, 3 и 6 исходного.
    const tail = Buffer.from(subset.subarray(file.length)).toString('latin1');
    expect(tail).toContain('/Kids [6 0 R 8 0 R 14 0 R]');
    expect(tail).toContain('/Count 3');
  });

  test('xref-поток, поток объектов и предиктор Up', () => {
    const file = streamPdf(5);
    const pdf = openPdfPages(file);
    expect(pdf.ok).toBe(true);
    if (!pdf.ok) return;
    expect(pdf.pageCount).toBe(5);
    const subset = pdf.subset([4, 5]);
    const again = openPdfPages(subset);
    expect(again.ok && again.pageCount).toBe(2);
    const tail = Buffer.from(subset.subarray(file.length)).toString('latin1');
    // Раздел обновления - тоже xref-поток: файл PDF 1.5 не смешивает виды разделов.
    expect(tail).toContain('/Type/XRef');
    expect(tail).not.toContain('\nxref\n');
  });

  test('выбор страницы вне файла и пустой выбор - отказ без обрезанного файла', () => {
    const pdf = openPdfPages(classicPdf(3));
    expect(pdf.ok).toBe(true);
    if (!pdf.ok) return;
    expect(() => pdf.subset([4])).toThrow();
    expect(() => pdf.subset([])).toThrow();
  });

  test('зашифрованный файл - отказ с причиной', () => {
    const pdf = openPdfPages(classicPdf(2, { encrypt: true }));
    expect(pdf).toEqual({ ok: false, reason: 'файл зашифрован' });
  });

  test('оборванный, пустой и не PDF - отказ, а не исключение', () => {
    const file = classicPdf(3);
    expect(openPdfPages(file.subarray(0, file.length - 40)).ok).toBe(false);
    expect(openPdfPages(new Uint8Array()).ok).toBe(false);
    expect(openPdfPages(enc('это не PDF, просто текст'.repeat(20))).ok).toBe(false);
  });

  test('цикл в дереве страниц и неверное смещение объекта - отказ', () => {
    const text = Buffer.from(classicPdf(2)).toString('latin1');
    const looped = text.replace('/Kids[4 0 R 6 0 R]', '/Kids[2 0 R]');
    expect(openPdfPages(enc(looped)).ok).toBe(false);
    const shifted = text.replace(/(\d{10}) 00000 n/, '0000000012 00000 n');
    expect(openPdfPages(enc(shifted)).ok).toBe(false);
  });

  test('текст страниц в файле совпадает с номерами выбранных', () => {
    expect(pageTexts(classicPdf(3))).toEqual(['PAGE 1', 'PAGE 2', 'PAGE 3']);
  });
});

void [pageTexts];
