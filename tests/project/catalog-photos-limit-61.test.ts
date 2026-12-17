import { describe, expect, test } from 'bun:test';
import { readCatalogImages, type CatalogParsed } from '../../src/assembly/catalog-pdf-reader';
import { openPdfPages } from '../../src/assembly/pdf-page-subset';
import {
  matchCatalogImages,
  nameCoreOf,
} from '../../src/agents/site-export/extract-catalog-photos';
import {
  nameColumnByContent,
  parseCatalogProbeArgs,
  probeItemsOf,
} from '../../src/catalog-photos-probe';
import { classicPdf } from './pdf-page-subset-support';

/** Задача .61: фото каталога за пределом 20 картинок, колонка названий по содержимому, привязка. */

const SERVICE_LIMIT = 20;
const SIDE = 200;
const HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
function png(seed: number): Uint8Array {
  const out = new Uint8Array(HEAD.length + 16);
  out.set(HEAD);
  new DataView(out.buffer).setUint32(HEAD.length, SIDE);
  new DataView(out.buffer).setUint32(HEAD.length + 4, SIDE);
  out[out.length - 1] = seed;
  return out;
}
const image = (n: number) => ({ placeholder: `[[IMAGE:${n}]]`, bytes: png(n), rendered: false });

/** Страницы выбранной группы читает «сервис» с пределом: 3 картинки на страницу, всего 20. */
function fakeService(imagesPerPage: number) {
  const calls: number[][] = [];
  const parse = async (_name: string, bytes: Uint8Array): Promise<CatalogParsed> => {
    const text = Buffer.from(bytes).toString('latin1');
    // Страницы группы - из Kids последнего обновления файла (порядок и номера объектов).
    const kids = [...text.matchAll(/\/Kids ?\[([^\]]*)\]/g)].pop()?.[1] ?? '';
    const objs = kids.split(' R').map((part) => Number(part.trim().split(' ')[0])).filter(Boolean);
    const pageNumbers = objs.length > 0 ? objs.map((obj) => (obj - 4) / 2 + 1) : [1];
    calls.push(pageNumbers);
    let n = 0;
    const lines: string[] = [];
    const images: CatalogParsed['images'][number][] = [];
    const warnings: string[] = [];
    for (const [position, page] of pageNumbers.entries()) {
      lines.push(`## Страница ${position + 1}`);
      for (let i = 0; i < imagesPerPage; i += 1) {
        if (images.length >= SERVICE_LIMIT) {
          warnings.push(`картинок отброшено по лимиту числа/размера: 1 (страницы ${position + 1})`);
          break;
        }
        n += 1;
        images.push({
          index: n,
          placeholder: `[[IMAGE:${n}]]`,
          mime: 'image/png',
          bytes: png(page * 10 + i),
          rendered: false,
        });
        lines.push(`[[IMAGE:${n}]]\n\nТовар ${page}-${i}`);
      }
    }
    return { document: { text: lines.join('\n'), warnings }, images };
  };
  return { parse, calls };
}

describe('readCatalogImages', () => {
  test('каталог больше предела сервиса читается группами страниц, номера сквозные', async () => {
    const service = fakeService(3);
    const bytes = classicPdf(12);
    const read = await readCatalogImages(service.parse, 'k.pdf', bytes);
    expect(read.images.length).toBe(36);
    expect(read.warnings).toEqual([]);
    expect(service.calls[0]?.length).toBe(12);
    expect(read.images.map((x) => x.index)).toEqual(Array.from({ length: 36 }, (_, i) => i + 1));
    expect(read.text).toContain('## Страница 12');
    expect(read.text).toContain('Товар 12-2');
    // Маркер картинки каждой группы указывает на её же картинку после склейки.
    const last = read.images[35];
    expect(read.text).toContain(`${last?.placeholder ?? ''}\n\nТовар 12-2`);
  });

  test('короткий файл и не PDF читаются одним вызовом без замечаний', async () => {
    const service = fakeService(1);
    const read = await readCatalogImages(service.parse, 'k.pdf', classicPdf(5));
    expect(service.calls.length).toBe(1);
    expect(read.images.length).toBe(5);
    const other = await readCatalogImages(service.parse, 'k.docx', new Uint8Array([1, 2, 3]));
    expect(other.warnings).toEqual([]);
  });

  test('файл не разбирается - прежнее чтение целиком и предупреждение', async () => {
    const service = fakeService(3);
    const encrypted = Buffer.from(classicPdf(12)).toString('latin1');
    const patched = encrypted.replace('/Root 1 0 R', '/Root 1 0 R/Encrypt<<>>');
    const broken = Buffer.from(patched, 'latin1');
    const read = await readCatalogImages(service.parse, 'k.pdf', new Uint8Array(broken));
    expect(read.images.length).toBe(SERVICE_LIMIT);
    expect(read.warnings.join(' ')).toContain('прочитан не полностью');
    expect(read.warnings.join(' ')).toContain('зашифрован');
  });

  test('группа вернула больше страниц, чем заказано - откат с предупреждением', async () => {
    const service = fakeService(3);
    let first = true;
    const parse = async (name: string, bytes: Uint8Array): Promise<CatalogParsed> => {
      const parsed = await service.parse(name, bytes);
      if (first) {
        first = false;
        return parsed;
      }
      const text = `${parsed.document.text}\n## Страница 99`;
      return { ...parsed, document: { ...parsed.document, text } };
    };
    const read = await readCatalogImages(parse, 'k.pdf', classicPdf(12));
    expect(read.images.length).toBe(SERVICE_LIMIT);
    expect(read.warnings.join(' ')).toContain('больше страниц');
  });

  test('страница с картинками сверх предела: предупреждение, остальное прочитано', async () => {
    const service = fakeService(25);
    const read = await readCatalogImages(service.parse, 'k.pdf', classicPdf(3));
    expect(read.images.length).toBe(SERVICE_LIMIT * 3);
    expect(read.warnings.length).toBe(3);
  });
});

describe('название без склеенного описания', () => {
  test('нумерованное описание, масса и перенос строки отрезаются', () => {
    expect(nameCoreOf('Подарочный набор «Нежность», 540 гр. 1. Десерт малина 2. Конфеты')).toBe(
      'Подарочный набор «Нежность»,',
    );
    expect(nameCoreOf('Шоколад молочный «Pecan» 100 г\nсостав: какао')).toBe(
      'Шоколад молочный «Pecan»',
    );
    expect(nameCoreOf('Кружка 2 шт')).toBe('Кружка');
  });

  test('набор с длинным описанием в прайсе находит картинку по названию набора', () => {
    const items = [
      { name: 'Подарочный набор «Нежность», 540 гр. 1. Десерт малина 2. Конфеты ассорти 3. Чай' },
      { name: 'Подарочный набор «Праздник», 300 гр. 1. Печенье 2. Мёд 3. Орех' },
    ];
    const text = '[[IMAGE:1]]\n\nПодарочный набор «Нежность» 540 гр\n\n' +
      '[[IMAGE:2]]\n\nПодарочный набор «Праздник» 300 гр\n\n';
    const { candidates } = matchCatalogImages(text, [image(1), image(2)], items);
    const got = candidates.map((c) => [c.bytes[c.bytes.length - 1], c.via, c.sku.slice(0, 24)]);
    expect(got).toEqual([
      [1, 'name', 'Подарочный набор «Нежнос'],
      [2, 'name', 'Подарочный набор «Праздн'],
    ]);
  });
});

describe('сгруппированные названия в каталоге', () => {
  const header = 'Шоколад молочный с начинкой';
  const items = [
    { name: `${header} «DUBAI PISTACHIO» 100 г` },
    { name: `${header} «DUBAI PECAN» 100 г` },
    { name: `${header} «CARAMEL SALT» 100 г` },
  ];

  test('общие слова группы не выбирают позицию, свои слова выбирают', () => {
    const text = `${header} «DUBAI PISTACHIO»( фисташка )\n\n[[IMAGE:1]]\n\n[[IMAGE:2]]\n\n`;
    const { candidates } = matchCatalogImages(text, [image(1), image(2)], items);
    // Рядом только PISTACHIO: достаётся ближней картинке, вторая - без привязки к другим.
    expect(candidates.every((c) => c.sku.includes('PISTACHIO'))).toBe(true);
  });

  test('два названия группы у одной картинки - без привязки, а не угадывание', () => {
    const text = `[[IMAGE:1]]\n\n«DUBAI PISTACHIO» «CARAMEL SALT»\n\n`;
    const { candidates, skipped } = matchCatalogImages(text, [image(1)], items);
    expect(candidates).toEqual([]);
    expect(skipped.ambiguous).toBe(1);
  });
});

describe('колонка названий по содержимому', () => {
  const TABLE = [
    ['ПРАЙС-ЛИСТ ноябрь'],
    ['', 'Шоколад молочный «Pecan» 100 г', '100 г', '12 мес', '150'],
    ['', 'Шоколад тёмный «Mint» 100 г', '100 г', '12 мес', '160'],
    ['', 'Подарочный набор «Нежность», 540 гр. 1. Десерт 2. Конфеты', '540 г', '6 мес', '900'],
    ['Раздел: наборы'],
  ];

  test('шапки нет - берутся самые длинные тексты, заголовки разделов не позиции', () => {
    expect(nameColumnByContent(TABLE)).toBe(1);
    expect(probeItemsOf([TABLE]).map((item) => item.name)).toEqual([
      'Шоколад молочный «Pecan» 100 г',
      'Шоколад тёмный «Mint» 100 г',
      'Подарочный набор «Нежность», 540 гр. 1. Десерт 2. Конфеты',
    ]);
  });

  test('таблица из одних чисел и коротких кодов позиций не даёт', () => {
    expect(probeItemsOf([[['1', '2'], ['3', '4'], ['5', '6']]])).toEqual([]);
  });

  test('флаг --samples принимается, прочие флаги нет', () => {
    expect(parseCatalogProbeArgs(['a.pdf', 'p.csv', '--samples=/tmp/x'])).toEqual({
      catalog: 'a.pdf',
      price: 'p.csv',
      samplesDir: '/tmp/x',
    });
    expect('error' in parseCatalogProbeArgs(['a.pdf', '--samples='])).toBe(true);
    expect('error' in parseCatalogProbeArgs(['a.pdf', '--apply'])).toBe(true);
  });
});
