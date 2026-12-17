import type { CropRegion, PdfImageBox, PdfLayoutPage } from './pdf-layout-client';

/**
 * Привязка названий из ячеек шаблона к подписям PDF-каталога и выбор областей вырезки по
 * координатам (задача .63). Чистая логика без сети и файлов, правила общие, под файл ничего не
 * подгоняется. Подпись - строки текста, склеенные по центру и зазору, с названием в кавычках.
 * Название ячейки сопоставляется с подписью по нормализованному названию, типу товара
 * (тёмный, молочный, набор...) и весу; остались несколько мест - «несколько вариантов». Область:
 * ближайшая картинка над подписью либо, на странице со сплошной картинкой, область над подписью
 * между соседними подписями ряда. Любая неоднозначность - фото не отдаётся.
 */

/** Сходство названия и подписи не ниже этого порога. */
export const CAPTION_MIN_SIMILARITY = 0.88;
/** Строка присоединяется к подписи, если её верх ниже низа подписи не больше чем на столько. */
const GROUP_GAP_MAX = 5;
/** ...и не выше низа подписи (перекрытие) больше чем на столько пунктов. */
const GROUP_OVERLAP_MAX = 3;
/** ...и центры по X отличаются меньше чем на столько пунктов. */
const GROUP_CENTER_TOLERANCE = 22;
/** Строка шире этого - не часть подписи (абзац), пунктов. */
const GROUP_LINE_MAX_WIDTH = 260;
/** Картинка уже или ниже этого - значок, а не фото, пунктов. */
const IMAGE_MIN_SIDE = 45;
/** Картинка от этой доли страницы - сплошная (страница целиком), а не фото товара. */
const SOLID_IMAGE_SHARE = 0.35;
/** Картинка над подписью: низ картинки выше верха подписи не больше чем на столько пунктов. */
const IMAGE_ABOVE_MAX = 45;
/** ...и заходит под верх подписи не больше чем на столько пунктов. */
const IMAGE_BELOW_MAX = 25;
/** Подписи одного ряда: верхи отличаются меньше чем на столько пунктов. */
const SAME_ROW_TOLERANCE = 14;
/** Подпись предыдущего ряда: её низ выше верха своей подписи не меньше чем на столько. */
const PREVIOUS_ROW_GAP = 30;
/** Отступы области сплошной страницы от подписей сверху и снизу, пунктов. */
const SOLID_TOP_INSET = 2;
const SOLID_BOTTOM_INSET = 1;
/** Пересечение областей меньше этой площади (пункты в квадрате) считается касанием. */
const OVERLAP_EPSILON = 1;
const QUOTE = /[«"]\s*([^»"]+?)\s*[»"]/u;
const QUOTE_ALL = /[«"]\s*([^»"]+?)\s*[»"]/gu;
const OPEN_QUOTE = /[«"]/u;
const WEIGHT = /(\d{2,4})\s*(?:г|гр)(?![\p{L}\p{N}])/iu;

/** Типы товара: начало слова в тексте до кавычек -> тип. Разные типы - разные товары. */
const KINDS: readonly (readonly [string, string])[] = [
  ['темн', 'темный'],
  ['молочн', 'молочный'],
  ['бел', 'белый'],
  ['драже', 'драже'],
  ['конфет', 'конфеты'],
  ['набор', 'набор'],
  ['паста', 'паста'],
];

export interface Box {
  x0: number;
  top: number;
  x1: number;
  bottom: number;
}

/** Подпись каталога: склеенные строки с названием в кавычках. */
export interface Caption {
  page: number;
  /** Текст подписи целиком (тип товара, название, вес). */
  text: string;
  /** Название в кавычках. */
  title: string;
  /** Рамка подписи. */
  box: Box;
  /** Типы товара из текста до кавычек. */
  kinds: ReadonlySet<string>;
  /** Вес из подписи или из текста страницы (шапка «Вес: N г»); нет - неизвестен. */
  weight: number | undefined;
  /** Подпись нельзя использовать: две подписи склеились в одну. */
  unusable?: string | undefined;
}

const heightOf = (box: Box): number => box.bottom - box.top;
const centerOf = (box: Box): number => (box.x0 + box.x1) / 2;
const widthOf = (box: Box): number => box.x1 - box.x0;

function overlapArea(a: Box, b: Box): number {
  const width = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return width > 0 && height > 0 ? width * height : 0;
}

/** Нормализация для сравнения: регистр, «ё», знаки - в пробелы, пробелы схлопнуты. */
export function normalizeTitle(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Число совпавших знаков по Ратклиффу-Обершелпу (как `difflib.SequenceMatcher`). */
function matchedChars(a: string, b: string): number {
  if (a === '' || b === '') return 0;
  let best = 0;
  let aAt = 0;
  let bAt = 0;
  let previous = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const row = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] !== b[j - 1]) continue;
      row[j] = (previous[j - 1] ?? 0) + 1;
      if ((row[j] ?? 0) > best) {
        best = row[j] ?? 0;
        aAt = i - best;
        bAt = j - best;
      }
    }
    previous = row;
  }
  if (best === 0) return 0;
  return (
    best +
    matchedChars(a.slice(0, aAt), b.slice(0, bAt)) +
    matchedChars(a.slice(aAt + best), b.slice(bAt + best))
  );
}

/** Сходство двух нормализованных строк от 0 до 1. */
export function similarity(a: string, b: string): number {
  if (a === '' && b === '') return 0;
  return (2 * matchedChars(a, b)) / (a.length + b.length);
}

/** Вес в граммах из текста («510 г», «50 гр»); нет - `undefined`. */
export function weightOf(text: string): number | undefined {
  const found = WEIGHT.exec(text.toLowerCase());
  return found?.[1] === undefined ? undefined : Number(found[1]);
}

/** Типы товара по тексту до первой кавычки. */
export function kindsOf(text: string): Set<string> {
  const head = normalizeTitle(text.split(OPEN_QUOTE)[0] ?? '').split(' ');
  return new Set(
    KINDS.filter(([start]) => head.some((word) => word.startsWith(start))).map(([, kind]) => kind),
  );
}

/**
 * Подписи страницы: строки текста склеиваются в подпись по центру X и зазору по Y (название
 * может быть в несколько строк, тип товара - отдельной строкой над ним); подписью считается
 * группа с названием в кавычках («...» или "..."). Вес берётся из подписи, иначе из текста
 * страницы.
 */
export function captionsOf(page: PdfLayoutPage): Caption[] {
  const lines = page.lines
    .map((line) => ({ ...line, text: line.text.trim() }))
    .filter((line) => line.text !== '')
    .sort((a, b) => a.top - b.top || a.x0 - b.x0);
  const groups: { box: Box; text: string; merged: boolean }[] = [];
  for (const line of lines) {
    const box: Box = { x0: line.x0, top: line.top, x1: line.x1, bottom: line.bottom };
    const group =
      widthOf(box) < GROUP_LINE_MAX_WIDTH
        ? groups.find((g) => {
            const gap = box.top - g.box.bottom;
            return (
              gap > -GROUP_OVERLAP_MAX &&
              gap < GROUP_GAP_MAX &&
              Math.abs(centerOf(g.box) - centerOf(box)) < GROUP_CENTER_TOLERANCE
            );
          })
        : undefined;
    if (group === undefined) {
      groups.push({ box, text: line.text, merged: [...line.text.matchAll(QUOTE_ALL)].length > 1 });
      continue;
    }
    group.box = {
      x0: Math.min(group.box.x0, box.x0),
      top: Math.min(group.box.top, box.top),
      x1: Math.max(group.box.x1, box.x1),
      bottom: Math.max(group.box.bottom, box.bottom),
    };
    group.text = `${group.text} ${line.text}`;
    group.merged ||= [...line.text.matchAll(QUOTE_ALL)].length > 1;
  }
  const pageWeight = weightOf(page.lines.map((line) => line.text).join('\n'));
  return groups.flatMap((group) => {
    const title = QUOTE.exec(group.text)?.[1];
    if (title === undefined) return [];
    return [
      {
        page: page.number,
        text: group.text,
        title,
        box: group.box,
        kinds: kindsOf(group.text),
        weight: weightOf(group.text) ?? pageWeight,
        unusable: group.merged ? 'две подписи в одной строке без разрыва' : undefined,
      },
    ];
  });
}

/** Результат сопоставления одной ячейки. */
export type CellMatch =
  | { status: 'matched'; caption: Caption; note?: string }
  | { status: 'not_found'; reason: string };

const sameKinds = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((kind) => b.has(kind));

/**
 * Сопоставление названий ячеек подписям каталога. Кандидаты - подписи с названием не ниже
 * порога сходства; из них уходят подписи другого типа товара (если тип известен у обоих) и
 * другого известного веса. Остался один кандидат - подпись найдена; нет - «не найдена»; больше
 * одного - «несколько вариантов» со списком страниц. Одна подпись двум разным названиям -
 * неоднозначность: фото не отдаётся ни одному.
 */
export function matchCells(
  cells: readonly { key: string; name: string }[],
  captions: readonly Caption[],
): Map<string, CellMatch> {
  const result = new Map<string, CellMatch>();
  const titles = captions.map((caption) => normalizeTitle(caption.title));
  const claims = new Map<Caption, string[]>();
  const textOf = new Map(
    cells.map((cell) => [cell.key, normalizeTitle(QUOTE.exec(cell.name)?.[1] ?? '')]),
  );
  for (const cell of cells) {
    const quoted = QUOTE.exec(cell.name)?.[1];
    const wanted = normalizeTitle(quoted ?? '');
    if (wanted === '') {
      result.set(cell.key, { status: 'not_found', reason: 'в названии нет текста в кавычках' });
      continue;
    }
    let found = captions.filter(
      (_, index) => similarity(wanted, titles[index] ?? '') >= CAPTION_MIN_SIMILARITY,
    );
    if (found.length === 0) {
      result.set(cell.key, { status: 'not_found', reason: 'подпись с таким названием не найдена' });
      continue;
    }
    const kinds = kindsOf(cell.name);
    const weight = weightOf(cell.name);
    found = found.filter(
      (caption) => !(kinds.size > 0 && caption.kinds.size > 0) || sameKinds(kinds, caption.kinds),
    );
    // Известный другой вес - другой товар, даже если кандидат один.
    const sameKind = found;
    if (weight !== undefined) {
      found = found.filter((caption) => caption.weight === undefined || caption.weight === weight);
    }
    // Исключение ТОЛЬКО для набора (.65): название совпало полностью и такая подпись одна -
    // вес в каталоге и в прайсе мог разойтись; фото отдаётся, расхождение уходит на проверку.
    const [lone] = sameKind;
    if (
      found.length === 0 &&
      weight !== undefined &&
      lone !== undefined &&
      sameKind.length === 1 &&
      kinds.has('набор') &&
      lone.kinds.has('набор') &&
      normalizeTitle(lone.title) === wanted &&
      // Другая строка с тем же названием и другим весом (в любом порядке) - другой товар:
      // исключение не применяется, иначе обе строки получили бы одно фото.
      !cells.some(
        (other) =>
          other !== cell &&
          normalizeTitle(QUOTE.exec(other.name)?.[1] ?? '') === wanted &&
          weightOf(other.name) !== weight,
      ) &&
      // Подпись занята строкой с ДРУГИМ названием: чужую подпись не берём. Строка с тем же
      // названием (повтор с тем же весом) подпись делит: фото получают обе.
      !(claims.get(lone) ?? []).some((key) => textOf.get(key) !== wanted)
    ) {
      claims.set(lone, [...(claims.get(lone) ?? []), cell.key]);
      result.set(cell.key, {
        status: 'matched',
        caption: lone,
        note: `вес в каталоге ${lone.weight ?? '?'} г, в прайсе ${weight} г, проверьте`,
      });
      continue;
    }
    const [only] = found;
    if (only === undefined) {
      result.set(cell.key, { status: 'not_found', reason: 'тип или вес товара другой' });
    } else if (found.length > 1) {
      const pages = [...new Set(found.map((caption) => caption.page))].join(', ');
      result.set(cell.key, {
        status: 'not_found',
        reason: `несколько вариантов в каталоге (стр. ${pages})`,
      });
    } else {
      claims.set(only, [...(claims.get(only) ?? []), cell.key]);
      result.set(cell.key, { status: 'matched', caption: only });
    }
  }
  // Одна подпись у названий с одним и тем же названием в кавычках - тот же товар (прайс
  // дописывает цену за кг и т.п.); разные названия на одной подписи - неоднозначность.
  for (const keys of claims.values()) {
    if (new Set(keys.map((key) => textOf.get(key))).size < 2) continue;
    for (const key of keys) {
      result.set(key, { status: 'not_found', reason: 'подпись подходит нескольким названиям' });
    }
  }
  return result;
}

/** Область вырезки подписи или причина отказа. */
export type RegionPlan = { ok: true; region: Box } | { ok: false; reason: string };

/** Страница для расчёта областей: размеры и рамки картинок. */
export interface PageGeometry {
  width: number;
  height: number;
  images: readonly PdfImageBox[];
}

/** Рамки картинок страницы, обрезанные по странице; значки (узкие и низкие) отброшены. */
function pageImages(page: PageGeometry): Box[] {
  return page.images
    .map((image) => ({
      x0: Math.max(0, image.x0),
      top: Math.max(0, image.top),
      x1: Math.min(page.width, image.x1),
      bottom: Math.min(page.height, image.bottom),
    }))
    .filter((box) => widthOf(box) > IMAGE_MIN_SIDE && heightOf(box) > IMAGE_MIN_SIDE);
}

/**
 * Область вырезки подписи. Сначала картинка над подписью (не крупнее доли страницы, центр
 * подписи в её ширине, низ картинки не дальше пределов от верха подписи): если над ней стоят
 * несколько подписей, фото не отдаётся. Иначе сплошная картинка страницы: слева и справа -
 * середина до соседней подписи ряда, сверху - низ подписи предыдущего ряда, снизу - верх
 * подписи.
 */
export function planRegion(
  caption: Caption,
  captions: readonly Caption[],
  page: PageGeometry,
): RegionPlan {
  if (caption.unusable !== undefined) return { ok: false, reason: caption.unusable };
  const { box } = caption;
  const cx = centerOf(box);
  const images = pageImages(page);
  const pageArea = page.width * page.height;
  const small = images.filter(
    (image) => widthOf(image) * heightOf(image) < pageArea * SOLID_IMAGE_SHARE,
  );
  const others = captions.filter((other) => other !== caption);
  const above = small.filter((image) => {
    const gap = box.top - image.bottom;
    const inside = image.x0 < cx && cx < image.x1 && image.top < box.top;
    return inside && gap > -IMAGE_BELOW_MAX && gap < IMAGE_ABOVE_MAX;
  });
  if (above.length > 0) {
    const nearest = above.reduce((best, image) =>
      Math.abs(centerOf(image) - cx) < Math.abs(centerOf(best) - cx) ? image : best,
    );
    const shared = others.some((other) => {
      const gap = other.box.top - nearest.bottom;
      const ox = centerOf(other.box);
      return nearest.x0 < ox && ox < nearest.x1 && gap > -IMAGE_BELOW_MAX && gap < IMAGE_ABOVE_MAX;
    });
    if (shared) return { ok: false, reason: 'одна картинка на несколько подписей' };
    return { ok: true, region: { ...nearest, bottom: Math.min(nearest.bottom, box.top) } };
  }
  const solid = images.find(
    (image) =>
      widthOf(image) * heightOf(image) >= pageArea * SOLID_IMAGE_SHARE &&
      image.x0 <= cx && cx <= image.x1 && image.top <= box.top && box.top <= image.bottom,
  );
  if (solid === undefined) return { ok: false, reason: 'нет картинки над подписью' };
  const row = others.filter((other) => Math.abs(other.box.top - box.top) < SAME_ROW_TOLERANCE);
  const lefts = row.map((other) => centerOf(other.box)).filter((value) => value < cx);
  const rights = row.map((other) => centerOf(other.box)).filter((value) => value > cx);
  const previous = others
    .map((other) => other.box.bottom)
    .filter((bottom) => bottom < box.top - PREVIOUS_ROW_GAP);
  const region: Box = {
    x0: lefts.length === 0 ? solid.x0 : (Math.max(...lefts) + cx) / 2,
    top: Math.max(solid.top, ...previous) + SOLID_TOP_INSET,
    x1: rights.length === 0 ? solid.x1 : (Math.min(...rights) + cx) / 2,
    bottom: box.top - SOLID_BOTTOM_INSET,
  };
  if (widthOf(region) <= 0 || heightOf(region) <= 0) {
    return { ok: false, reason: 'область над подписью пуста' };
  }
  return { ok: true, region };
}

/** Области, которые пересекаются между собой: фото не отдаётся ни одной из них. */
export function crossingRegions(regions: readonly Box[]): Set<number> {
  const crossing = new Set<number>();
  regions.forEach((a, i) => {
    regions.forEach((b, j) => {
      if (j <= i || overlapArea(a, b) <= OVERLAP_EPSILON) return;
      crossing.add(i);
      crossing.add(j);
    });
  });
  return crossing;
}

/** Область запроса вырезки из рамки. */
export function cropRegionOf(id: string, page: number, box: Box): CropRegion {
  return { id, page, x0: box.x0, top: box.top, x1: box.x1, bottom: box.bottom };
}
