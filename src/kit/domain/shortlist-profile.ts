import { z } from 'zod';
import {
  productQueryWithoutPackaging,
  significantProductTokens,
  wordStartShare,
} from './product-search';
import { OFFERING_KINDS, type OfferingKind, type SupplierOffering } from './supplier-card-extra';

/**
 * Что поставщик предлагает по запросу (список 01.12.2026, п.9): контрактная продукция по товару
 * заявки и нанесение нужной технологией - из `offerings` карточки. Подбирает код. Не подошло -
 * «нет данных»: другой товар или другая технология не подставляются. Чистые функции.
 */

/** Предел одного текста предложения в строке шорт-листа (в карточке он до 1000 знаков). */
export const OFFERING_SHOWN_MAX_CHARS = 500;
/** Сколько предложений одного вида хранится в строке шорт-листа. */
export const OFFERINGS_PER_KIND_MAX = 3;

/** Предложение карточки в строке шорт-листа: только то, что показывается по п.9. */
export interface ShortlistOffering {
  kind: OfferingKind;
  /** Тип продукции (контрактная) или технология (нанесение). */
  name: string;
  description?: string | undefined;
  terms?: string | undefined;
  prices?: string | undefined;
  /** На какую дату верны сведения, как записано в карточке. */
  date?: string | undefined;
}

export const shortlistOfferingSchema: z.ZodType<ShortlistOffering, z.ZodTypeDef, unknown> =
  z.object({
    kind: z.enum(OFFERING_KINDS),
    name: z.string().min(1),
    description: z.string().min(1).optional(),
    terms: z.string().min(1).optional(),
    prices: z.string().min(1).optional(),
    date: z.string().min(1).optional(),
  });

/** Что нужно сотруднику: товары заявки и технология нанесения словами (нет - пусто). */
export interface OfferingRequest {
  products: readonly string[];
  technology: string;
}

/**
 * Технологии нанесения и их названия. Порядок важен: частная технология стоит раньше общей, и
 * найденный текст вырезается. Поэтому «УФ DTF» - не «DTF», «лазерная гравировка» - не просто
 * «гравировка», а «тиснение фольгой» - не просто «тиснение». Общего слова «печать» здесь нет
 * намеренно: оно не называет технологию.
 */
const TECHNOLOGIES: ReadonlyArray<readonly [id: string, names: RegExp]> = [
  ['uv-dtf', /(?<![\p{L}\d])(?:уф|uv)[\s-]*(?:dtf|дтф)(?!\p{L})/giu],
  ['dtf', /(?<![\p{L}\d])(?:dtf|дтф)(?!\p{L})/giu],
  ['dtg', /(?<![\p{L}\d])(?:dtg|дтг)(?!\p{L})/giu],
  ['dtg', /прям\p{L}* печат\p{L}* (?:по|на) (?:ткан|текстил)\p{L}*/giu],
  ['uv', /(?<![\p{L}\d])(?:уф|uv)[\s-]*печат\p{L}*|ультрафиолетов\p{L}* печат\p{L}*/giu],
  ['silk', /ш[её]лкограф\p{L}*|трафаретн\p{L}* печат\p{L}*/giu],
  ['pad', /тампопечат\p{L}*|тампограф\p{L}*/giu],
  ['sublimation', /сублимац\p{L}*/giu],
  ['laser', /лазерн\p{L}* гравир\p{L}*|гравир\p{L}* лазер\p{L}*/giu],
  ['engraving', /гравир\p{L}*/giu],
  ['embroidery', /вышив\p{L}*/giu],
  ['foil', /тиснен\p{L}* (?:\p{L}+ )?фольг\p{L}*|фольгирован\p{L}*/giu],
  ['blind', /(?:блинтов|слеп)\p{L}* тиснен\p{L}*/giu],
  ['embossing', /тиснен\p{L}*/giu],
  ['thermo', /термотрансфер\p{L}*|термоперенос\p{L}*/giu],
  ['decal', /(?<!\p{L})деколь?\p{L}{0,2}(?!\p{L})/giu],
  ['flock', /(?<!\p{L})флок\p{L}*/giu],
  ['offset', /офсет\p{L}*/giu],
  ['digital', /цифров\p{L}* печат\p{L}*/giu],
];
/** Знаки метки, на которую заменяется найденная технология; из чужого текста они убираются. */
const MARK_CHARS = /[⟦⟧]/gu;
/** Метка технологии: номер строки словаря. */
const TECHNOLOGY_MARK = /⟦(\d+)⟧/gu;
/** Слово между отрицанием и технологией: «без цветной вышивки», «не нужна вышивка». */
const QUALIFIER =
  String.raw`(?:(?:\p{L}+(?:ой|ей|ых|их|ого|его)|нужн\p{L}*|надо|требу\p{L}*)\s+)?`;
/**
 * «Без вышивки», «кроме вышивки и тампопечати»: технология названа, чтобы исключить, нужной не
 * считается. Отрицание относится только к самой технологии: в «без упаковки, вышивка» и «без
 * упаковки вышивка» вышивка нужна.
 */
const EXCLUDED_BEFORE = new RegExp(
  String.raw`(?<!\p{L})(?:без|кроме|не)\s+${QUALIFIER}⟦\d+⟧` +
    String.raw`(?:\s+(?:и|или)\s+${QUALIFIER}⟦\d+⟧)*`,
  'giu',
);
/** «Вышивка не нужна»: то же, но отрицание после технологии. */
const EXCLUDED_AFTER = /⟦\d+⟧\s+не\s+(?:нужн|надо|требу|дела)\p{L}*/giu;

/** Технологии, названные в тексте (id словаря); общих слов и исключённых среди них нет. */
export function technologiesOf(text: string): Set<string> {
  let marked = text.replace(MARK_CHARS, ' ');
  TECHNOLOGIES.forEach(([, names], index) => {
    marked = marked.replace(names, `⟦${index}⟧`);
  });
  const wanted = marked.replace(EXCLUDED_BEFORE, ' ').replace(EXCLUDED_AFTER, ' ');
  const found = new Set<string>();
  for (const [, index] of wanted.matchAll(TECHNOLOGY_MARK)) {
    const id = TECHNOLOGIES[Number(index)]?.[0];
    if (id !== undefined) found.add(id);
  }
  return found;
}

/** Место названия технологии в тексте. */
export interface TechnologyMention {
  id: string;
  start: number;
  end: number;
}

/**
 * Где в тексте названы технологии. Общая технология внутри частной не считается («DTF» в
 * «УФ DTF»). Исключённые («без вышивки») здесь тоже есть: нужна ли технология, решает
 * `technologiesOf`.
 */
export function technologyMentions(text: string): TechnologyMention[] {
  const found: TechnologyMention[] = [];
  for (const [id, names] of TECHNOLOGIES) {
    for (const match of text.matchAll(names)) {
      const start = match.index;
      const end = start + match[0].length;
      const taken = found.some((other) => start < other.end && end > other.start);
      if (!taken) found.push({ id, start, end });
    }
  }
  return found;
}

/**
 * Предложение по нужной технологии: в его названии только технологии из заявки. Название с двумя
 * технологиями, из которых нужна одна, не подходит: неизвестно, к какой из них относится прайс.
 */
function matchesTechnology(offering: SupplierOffering, wanted: ReadonlySet<string>): boolean {
  const own = [...technologiesOf(offering.name)];
  return own.length > 0 && own.every((id) => wanted.has(id));
}

/**
 * Контрактная продукция по товару: все значимые слова товара есть в названии и описании
 * предложения либо все слова типа продукции («Кружки») есть в товаре заявки. Прежнее правило:
 * без подбора по виду (patch-145) оно единственное, с подбором - решает без модели.
 */
export function matchesProductWords(offering: SupplierOffering, product: string): boolean {
  const wanted = significantProductTokens(productQueryWithoutPackaging(product));
  const own = significantProductTokens(offering.name);
  const text = `${offering.name} ${offering.description ?? ''}`;
  return (
    (wanted.length > 0 && wordStartShare(wanted, text) === 1) ||
    (own.length > 0 && wordStartShare(own, product) === 1)
  );
}

/** Текст предложения в пределах строки; обрезанный - с многоточием. */
function cut(text: string | undefined): string | undefined {
  const clean = (text ?? '').replace(/\s+/gu, ' ').trim();
  if (clean === '') return undefined;
  const chars = Array.from(clean);
  if (chars.length <= OFFERING_SHOWN_MAX_CHARS) return clean;
  return `${chars.slice(0, OFFERING_SHOWN_MAX_CHARS - 1).join('').trimEnd()}…`;
}

/**
 * Основные технологии нанесения поставщика, когда в заявке технология не названа (п.9,
 * patch-142: «не названа - основные технологии поставщика с ценами»): технологии с прайсом
 * раньше технологий без него, внутри - в порядке карточки. Вместо «нет данных (технология не
 * названа)» сотрудник видит, чем и почём поставщик наносит. Технологии, исключённые в заявке
 * («кроме вышивки»), не показываются.
 */
function mainTechnologies(
  offerings: readonly SupplierOffering[],
  excluded: ReadonlySet<string>,
): SupplierOffering[] {
  const branding = offerings.filter(
    (offering) =>
      offering.kind === 'branding' &&
      ![...technologiesOf(offering.name)].some((id) => excluded.has(id)),
  );
  const priced = (offering: SupplierOffering): boolean => cut(offering.prices) !== undefined;
  return [...branding.filter(priced), ...branding.filter((offering) => !priced(offering))];
}

/**
 * Подбор контрактного предложения к товару по виду (patch-145, `CONTRACT_OFFER_KIND_MATCH`):
 * «кружки керамические» для «кружка с логотипом» - да, «обложки для блокнотов» для «блокнот» -
 * нет. Решает модель вне этого модуля (и пары, подошедшие по словам); здесь - готовый ответ.
 */
export type OfferingKindFit = (offering: SupplierOffering, product: string) => boolean;

/**
 * Предложения карточки, подходящие запросу, в порядке карточки; у каждого вида свой предел.
 * Нанесение: названа технология - только она; не названа - основные технологии поставщика.
 * Контрактная продукция: есть `kindFit` - решает он (в нём и подтверждение пар слов); нет -
 * прежнее правило слов, как до patch-145.
 */
export function matchOfferings(
  offerings: readonly SupplierOffering[],
  request: OfferingRequest,
  kindFit?: OfferingKindFit,
): ShortlistOffering[] {
  const wanted = technologiesOf(request.technology);
  // Названы, чтобы исключить («без вышивки»): среди основных технологий их нет.
  const excluded = new Set(
    technologyMentions(request.technology)
      .map(({ id }) => id)
      .filter((id) => !wanted.has(id)),
  );
  const matched: ShortlistOffering[] = [];
  for (const kind of OFFERING_KINDS) {
    const fit =
      kind === 'branding' && wanted.size === 0
        ? mainTechnologies(offerings, excluded)
        : offerings.filter(
            (offering) =>
              offering.kind === kind &&
              (kind === 'branding'
                ? matchesTechnology(offering, wanted)
                : request.products.some((product) =>
                    kindFit === undefined
                      ? matchesProductWords(offering, product)
                      : kindFit(offering, product),
                  )),
          );
    for (const offering of fit.slice(0, OFFERINGS_PER_KIND_MAX)) {
      const description = cut(offering.description);
      const terms = cut(offering.terms);
      const prices = cut(offering.prices);
      const date = cut(offering.date);
      matched.push({
        kind,
        name: offering.name,
        ...(description === undefined ? {} : { description }),
        ...(terms === undefined ? {} : { terms }),
        ...(prices === undefined ? {} : { prices }),
        ...(date === undefined ? {} : { date }),
      });
    }
  }
  return matched;
}
