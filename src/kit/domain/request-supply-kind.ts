import { z } from 'zod';
import type { RequestKind } from './request-forms';
import { technologiesOf } from './shortlist-profile';
import type { SupplierKind } from './supplier-card-full';

/**
 * Вид запроса для шорт-листа (решение владельца 08.12.2026): поставщики какого вида нужны.
 * Клиент запрос не размечает - вид определяет код по словам заявки и по форме 11.x:
 * - готовый товар без особых требований - складская продукция;
 * - «изготовить», «под заказ», «по ТЗ», своя форма или дизайн - контрактная;
 * - «нанести», «гравировка», «кто может сделать <технология>» без товара - услуги нанесения;
 * - товар + логотип (технология) - товар и нанесение вместе.
 * Модель только подсказывает: её вид берётся, лишь когда правило не нашло ни одного признака
 * (иначе решение кода не зависело бы от него самого). Здесь только чистые функции.
 */

/** Виды запроса: три вида поставщика и два сочетания «товар + нанесение». */
export const REQUEST_SUPPLY_KINDS = [
  'stock',
  'contract',
  'branding',
  'stock_branding',
  'contract_branding',
] as const;
export type RequestSupplyKind = (typeof REQUEST_SUPPLY_KINDS)[number];

/** Названия видов запроса для сотрудника. */
export const REQUEST_SUPPLY_KIND_LABELS: Readonly<Record<RequestSupplyKind, string>> = {
  stock: 'готовая складская продукция',
  contract: 'контрактная продукция',
  branding: 'услуги по нанесению',
  stock_branding: 'складская продукция с нанесением',
  contract_branding: 'контрактная продукция с нанесением',
};

/**
 * Кто решил: `rule` - слова заявки, `form` - форма 11.x (11.2 и 11.4 - изготовление, 11.3 -
 * нанесение на готовый товар), `model` - подсказка модели при молчании правила, `default` -
 * признаков нет: готовый товар без особых требований.
 */
export const REQUEST_SUPPLY_KIND_BASES = ['rule', 'form', 'model', 'default'] as const;
export type RequestSupplyKindBasis = (typeof REQUEST_SUPPLY_KIND_BASES)[number];

/** Сколько признаков хранится и показывается (остальные не нужны для объяснения). */
export const REQUEST_SUPPLY_MARKERS_MAX = 4;
/** Предел длины признака: это подпись из словаря, а не текст заявки. */
const MARKER_MAX_CHARS = 40;

/** Решение о виде запроса: вид, кто решил и признаки (подписи словаря, не текст заявки). */
export interface RequestSupplyKindDecision {
  kind: RequestSupplyKind;
  basis: RequestSupplyKindBasis;
  markers: string[];
}
export const requestSupplyKindDecisionSchema: z.ZodType<
  RequestSupplyKindDecision,
  z.ZodTypeDef,
  unknown
> = z.object({
  kind: z.enum(REQUEST_SUPPLY_KINDS),
  basis: z.enum(REQUEST_SUPPLY_KIND_BASES),
  markers: z.array(z.string().min(1).max(MARKER_MAX_CHARS)).max(REQUEST_SUPPLY_MARKERS_MAX),
});

/** Что известно о заявке: товары позиций, прочий текст (требования, поля формы) и форма. */
export interface RequestSupplyText {
  /** Названия позиций и поля формы «что нужно» (продукция, наименование изделия). */
  products: readonly string[];
  /** Требования позиций и остальные значения формы. */
  details: readonly string[];
  /** Форма 11.x, если проверка полноты была. */
  formKind?: RequestKind | undefined;
  /** Сотрудник просил найти изготовителя («кто делает ...»): признак хранится в заявке. */
  makerAsk?: boolean | undefined;
}

/** Признак: подпись для сотрудника и слова, по которым он узнаётся. */
type Marker = readonly [label: string, pattern: RegExp];

/**
 * Признаки контрактной продукции. «Срок изготовления» и «дата изготовления» - не признак: это
 * срок, а не просьба изготовить (их убирает `SERVICE_PHRASES`).
 */
const CONTRACT_MARKERS: readonly Marker[] = [
  ['изготовить', /(?<!\p{L})изготов\p{L}*/giu],
  ['под заказ', /(?<!\p{L})под\s+заказ(?!\p{L})/giu],
  [
    'по ТЗ',
    /(?<!\p{L})по\s+(?:нашему\s+)?(?:тз|т\.\s?з\.|техзадани\p{L}*|техническ\p{L}*\s+задани\p{L}*)(?!\p{L})/giu,
  ],
  [
    'своя форма или дизайн',
    /(?<!\p{L})(?:сво|наш|индивидуальн|нестандартн|уникальн|собствен)\p{L}*\s+(?:форм|дизайн|эскиз|чертеж|чертёж|лекал)\p{L}*/giu,
  ],
  ['пошив', /(?<!\p{L})(?:пошив|отшив|пошить|сшить)\p{L}*/giu],
  ['контрактная', /(?<!\p{L})контрактн\p{L}*/giu],
];

/** Подпись признака «просьба найти изготовителя» (идёт в шапку списка как объяснение вида). */
export const MAKER_ASK_LABEL = 'просьба найти изготовителя';

/**
 * Глаголы изготовителя после «кто»: делает, изготавливает, производит, шьёт, печатает и др.
 * «кто может сделать» не берётся: без товара это чаще нанесение («кто может сделать гравировку»).
 */
const MAKER_VERB =
  String.raw`(?:дела(?:ет|ют)|изготавлива(?:ет|ют)|изготовля(?:ет|ют)|производ(?:ит|ят)|` +
  String.raw`шь(?:ет|ют)|печата(?:ет|ют)|выпуска(?:ет|ют)|штампу(?:ет|ют))`;
/** «кто [в городе / у нас / ещё] делает <объект>»: между «кто» и глаголом до трёх слов. */
const MAKER_ASK = new RegExp(
  String.raw`(?<!\p{L})кто\s+(?:\p{L}+\s+){0,3}?${MAKER_VERB}(?!\p{L})\s+([^.,;:!?\n]+)`,
  'giu',
);
/** Слова после глагола, которые не называют товар: предлог («печатает на ...»), местоимение. */
const MAKER_NOT_OBJECT = new Set([
  'на', 'по', 'с', 'со', 'в', 'во', 'для', 'из', 'под', 'при', 'это', 'такое', 'такие', 'такой',
  'так', 'все', 'всё', 'их', 'его', 'ее', 'что', 'чего', 'они', 'он', 'она',
]);

/** Объект, начинающийся со слова нанесения, - просьба о нанесении, а не об изготовителе. */
const MAKER_NOT_OBJECT_START = /^(?:логотип|лого|нанес|нанос|персонал|персониф|брендир|гравир|печат|вышив|символик)/u;
/**
 * Первое слово объекта - услуга или условие, а не изделие: просьбой об изготовителе это не
 * является. Короткий перечень основ: запасной путь работает редко, большой словарь не нужен.
 * Эти слова услугой бывают всегда («делает доставку кружек», «делает скидку на ручки»).
 */
const MAKER_SERVICE_HEAD =
  /^(?:доставк|скидк|гаранти|ремонт|оплат|рассрочк|обслужив|монтаж|хранени|логистик|консультаци|акци|налич)/u;
/**
 * Эти слова бывают и товаром («упаковка для подарков», «поддержка для телефона»): услуга,
 * только если следом сразу то, что упаковывают или устанавливают («упаковку кружек»), без
 * предлога. Сомнение - товар.
 */
const MAKER_SERVICE_OR_PRODUCT = /^(?:упаковк|установк|поддержк)/u;
/** Предлоги после слова: за ними идёт описание изделия, а не объект услуги. */
const MAKER_PREPOSITION = /^(?:для|из|под|в|во|с|со|на|по|от|к|у|о|при|без|и)$/u;

/** Сколько первых слов объекта просматривается в поисках товара. */
const MAKER_OBJECT_WORDS = 3;

/** Инфинитивы изготовления после «кто может», «где»: сделать - только в «где» (см. ниже). */
const MAKER_INFINITIVE =
  String.raw`(?:изготовить|изготавливать|сшить|пошить|отшить|шить|напечатать|печатать|` +
  String.raw`произвести|производить|выпустить|выпускать)`;
/** «кто может/умеет/сможет изготовить X»: «может сделать» без товара - нанесение, не берётся. */
const MAKER_CAN_ASK = new RegExp(
  String.raw`(?<!\p{L})кто\s+(?:\p{L}+\s+){0,2}?(?:может|сможет|умеет|возьмется|способен|готов)\s+` +
    String.raw`(?:\p{L}+\s+)?${MAKER_INFINITIVE}(?!\p{L})\s+([^.,;:!?\n]+)`,
  'giu',
);
/** «кто занимается пошивом X». */
const MAKER_OCCUPIED_ASK = new RegExp(
  String.raw`(?<!\p{L})кто\s+(?:\p{L}+\s+){0,2}?занима(?:ет|ют)ся\s+` +
    String.raw`(?:пошив|производств|изготовлен|выпуск)\p{L}*\s+([^.,;:!?\n]+)`,
  'giu',
);
/** «где заказать/изготовить/сделать/пошить X» (в том числе «где можно ...»). */
const MAKER_WHERE_ASK = new RegExp(
  String.raw`(?<!\p{L})где\s+(?:\p{L}+\s+){0,2}?` +
    String.raw`(?:заказать|изготовить|сделать|пошить|сшить|отшить|напечатать|произвести|выпустить)` +
    String.raw`(?!\p{L})\s+([^.,;:!?\n]+)`,
  'giu',
);
/** Слова просьбы: «найди», «ищу», «нужен», «подскажите», «есть ли». */
const MAKER_CUE =
  String.raw`(?:найти|найд\p{L}*|ищ(?:у|ем|ите|и)|искать|поищ\p{L}*|нуж\p{L}*|надо|необходим\p{L}*|` +
  String.raw`подбер\p{L}*|подобрать|подскаж\p{L}*|посоветуй\p{L}*|порекомендуй\p{L}*|есть\s+ли|` +
  String.raw`хотим|хочу|требу\p{L}*|интересу\p{L}*)`;
/** Исполнитель: производитель, изготовитель, фабрика, цех, мастерская, ателье, типография. */
const MAKER_NOUN =
  String.raw`(?:производител|изготовител|фабрик|цех(?:а|у|ом|е|ов|и)?(?!\p{L})|мастерск|ателье|` +
  String.raw`типограф|мануфактур|подрядчик|завод(?:а|у|ом|е|ы|ов|ам|ами|ах)?(?!\p{L}))\p{L}*`;
/** Процесс: пошив, производство, изготовление (после слова просьбы, «нужен пошив сумок»). */
const MAKER_PROCESS = String.raw`(?:пошив|производств|изготовлен)\p{L}*`;
/**
 * Начало «<просьба> [до двух слов] <исполнитель>». «От производителя» и «страна-производитель» -
 * описание товара, а не просьба: перед словом стоят «от» или «страна».
 */
const MAKER_NOUN_LEAD = String.raw`(?<!\p{L})${MAKER_CUE}\s+(?:\p{L}+\s+){0,2}?(?<!от\s)(?<!страна[\s-])(?<!\p{L})`;
/** «найти фабрики, которые шьют X», «ищем ателье, которое шьёт X». */
const MAKER_RELATIVE_ASK = new RegExp(
  String.raw`${MAKER_NOUN_LEAD}${MAKER_NOUN}\s*,?\s*(?:котор\p{L}*|что)\s+(?:\p{L}+\s+){0,2}?` +
    String.raw`${MAKER_VERB}(?!\p{L})\s+([^.,;:!?\n]+)`,
  'giu',
);
/** «нужен производитель X», «найти производителей X», «нужна мастерская по пошиву X». */
const MAKER_NOUN_ASK = new RegExp(
  String.raw`${MAKER_NOUN_LEAD}(?:${MAKER_NOUN}|${MAKER_PROCESS})\s+(?:(?:по|для|на)\s+)?([^.,;:!?\n]+)`,
  'giu',
);
/**
 * Глаголы изготовителя в будущем времени (после «ё» - «е»): сделает, изготовит, сошьёт,
 * напечатает, произведёт, выпустит, отольёт, выгравирует, вырежет, соберёт, упакует, нанесёт.
 */
const MAKER_VERB_FUTURE =
  String.raw`(?:сдела(?:ет|ют)|изготов(?:ит|ят)|сошь(?:ет|ют)|пошь(?:ет|ют)|отошь(?:ет|ют)|` +
  String.raw`(?:на|от)?печата(?:ет|ют)|произвед(?:ет|ут)|выпуст(?:ит|ят)|отол(?:ьет|ьют)|` +
  String.raw`выгравиру(?:ет|ют)|выреж(?:ет|ут)|собер(?:ет|ут)|упаку(?:ет|ют)|нанес(?:ет|ут)|` +
  String.raw`отштампу(?:ет|ют)|вышь(?:ет|ют))`;
/** Перед товаром: «нам», «для нас», число и «шт» («напечатает нам 500 блокнотов»). */
const MAKER_OBJECT_LEAD =
  String.raw`(?:(?:нам|мне|нас|для\s+нас|для\s+меня|под\s+нас|\d+(?:\s*шт\p{L}*)?)\s+)*`;
/** «кто/где [нам] сделает / напечатает / сошьёт X»: исполнитель не назван, глагол будущего. */
const MAKER_ASK_FUTURE = new RegExp(
  String.raw`(?<!\p{L})(?:кто|где)\s+(?:\p{L}+\s+){0,3}?${MAKER_VERB_FUTURE}(?!\p{L})\s+` +
    String.raw`${MAKER_OBJECT_LEAD}([^.,;:!?\n]+)`,
  'giu',
);
/** «какая типография / какой цех / какие фабрики напечатает / сошьёт X». */
const MAKER_PERFORMER_ASK = new RegExp(
  String.raw`(?<!\p{L})(?:какая|какой|какие|какое|что\s+за|кто)\s+(?:\p{L}+\s+){0,2}?` +
    String.raw`${MAKER_NOUN}\s+(?:\p{L}+\s+){0,2}?${MAKER_VERB_FUTURE}(?!\p{L})\s+` +
    String.raw`${MAKER_OBJECT_LEAD}([^.,;:!?\n]+)`,
  'giu',
);
/** Процессы, по которым ищут исполнителя: «цех по нанесению / печати / литью / резке». */
const MAKER_PROCESS_DATIVE =
  String.raw`(?:нанесен|печат|пошив|отшив|лить|литью|гравиров|резк|сборк|упаковк|штамповк|` +
  String.raw`вышивк|тиснен)\p{L}*`;
/** «ищу цех по нанесению логотипа на зонты»: товар - после процесса и слов о рисунке. */
const MAKER_PROCESS_ASK = new RegExp(
  String.raw`${MAKER_NOUN_LEAD}${MAKER_NOUN}\s+по\s+${MAKER_PROCESS_DATIVE}\s+` +
    String.raw`(?:(?:логотип|лого|принт|рисунк|надпис|эмблем)\p{L}*\s+)?(?:(?:на|для)\s+)?` +
    String.raw`([^.,;:!?\n]+)`,
  'giu',
);
/** Объект начинается с процесса («пошив шопперов»): процесс не товар, товар - дальше. */
const MAKER_OBJECT_PROCESS = /^(?:пошив|производств|изготовлен|выпуск)/u;
/** Объект - услуга или заказ самого сотрудника, а не изделие: «делает заказ», «делает расчёт». */
const MAKER_NOT_OBJECT_ORDER = /^(?:заказ|расч|рассч|просч|услуг|работ|подбор|поиск)/u;
/** Общие слова, которые в просьбе изготовителя всё же называют товар: «кто делает сувениры». */
const MAKER_GENERIC_PRODUCT = /^(?:сувенир|издели|продукц|подарк)/u;

/**
 * Объекты просьбы найти изготовителя: что именно просят сделать. Формы: «кто делает/шьёт/
 * печатает X», «кто может изготовить X», «кто занимается пошивом X», «где заказать/изготовить/
 * сделать X», «найти производителей/изготовителей/фабрики/цех/мастерскую X», «фабрики, которые
 * шьют X», «нужен пошив/производство X». Просьба о нанесении («делает нанесение», «делает
 * гравировку»), предлог или местоимение вместо товара, «от производителя», «страна-
 * производитель», «кто продаёт», «сделай подборку» и «что делать» - не просьба.
 */
export function makerAskObjects(text: string): string[] {
  const lowered = text.toLowerCase().replaceAll('ё', 'е').replace(SERVICE_PHRASES, ' ');
  const found: string[] = [];
  const patterns = [
    MAKER_ASK,
    MAKER_CAN_ASK,
    MAKER_OCCUPIED_ASK,
    MAKER_WHERE_ASK,
    MAKER_RELATIVE_ASK,
    MAKER_NOUN_ASK,
    MAKER_ASK_FUTURE,
    MAKER_PERFORMER_ASK,
    MAKER_PROCESS_ASK,
  ];
  for (const pattern of patterns) {
    for (const match of lowered.matchAll(pattern)) {
      const object = (match[1] ?? '').trim();
      const words = object.match(WORD) ?? [];
      const first = words[0] ?? '';
      // Нанесение вместо товара («делает нанесение», «печатает на ...») - не просьба об изготовителе.
      if (first === '' || MAKER_NOT_OBJECT.has(first) || MAKER_NOT_OBJECT_START.test(first)) continue;
      if (MAKER_NOT_OBJECT_ORDER.test(first)) continue;
      // Услуга или условие вместо изделия («делает доставку кружек», «делает скидку на ручки»).
      // «Нужен пошив и упаковка шопперов» (просьба о процессе) под это правило не попадает.
      const at = MAKER_OBJECT_PROCESS.test(first) ? 1 : 0;
      const lead = words[at] ?? '';
      const next = words[at + 1] ?? '';
      const service =
        MAKER_SERVICE_HEAD.test(lead) ||
        (MAKER_SERVICE_OR_PRODUCT.test(lead) && next !== '' && !MAKER_PREPOSITION.test(next));
      if (pattern !== MAKER_NOUN_ASK && service) continue;
      // Товар - в первых словах объекта: «деревянные пеналы» (прилагательное не товар, пеналы - да).
      const head = words.slice(0, MAKER_OBJECT_WORDS);
      const body = MAKER_OBJECT_PROCESS.test(first) ? words.slice(1, 1 + MAKER_OBJECT_WORDS) : head;
      if (!body.some((word) => namesProduct(word) || MAKER_GENERIC_PRODUCT.test(word))) continue;
      found.push(object);
    }
  }
  return found;
}

/** Признаки нанесения словами (технологии узнаёт `technologiesOf`). */
const BRANDING_MARKERS: readonly Marker[] = [
  ['нанесение', /(?<!\p{L})(?:нанес|нанос)\p{L}*/giu],
  ['логотип', /(?<!\p{L})(?:логотип\p{L}*|лого)(?!\p{L})/giu],
  ['персонализация', /(?<!\p{L})(?:персонал|персониф)\p{L}*/giu],
  ['брендирование', /(?<!\p{L})брендир\p{L}*/giu],
  ['символика', /(?<!\p{L})символик\p{L}*/giu],
  ['печать на изделии', /(?<!\p{L})печат\p{L}*\s+(?:на|по)\s/giu],
];

/** Основы слов нанесения: в «без логотипа» и «нанесение не нужно» нанесение не нужно. */
const BRANDING_STEMS =
  String.raw`(?:логотип|лого|нанес|нанос|персонал|персониф|брендир|гравир|печат|вышив|символик)`;
/** Подряд идущие слова нанесения: «нанесения логотипа», «персонализации и логотипа». */
const BRANDING_CHAIN = String.raw`${BRANDING_STEMS}\p{L}*(?:\s+(?:(?:и|или)\s+)?${BRANDING_STEMS}\p{L}*)*`;
const NEGATED_BEFORE = new RegExp(
  String.raw`(?<!\p{L})(?:без|кроме)\s+(?:\p{L}+\s+)?${BRANDING_CHAIN}`,
  'giu',
);
const NEGATED_AFTER = new RegExp(
  String.raw`(?<!\p{L})${BRANDING_CHAIN}\s+не\s+(?:нужн|надо|требу)\p{L}*`,
  'giu',
);

/** Сроки «изготовления» и «производства» - не просьба изготовить. */
const SERVICE_PHRASES = /(?<!\p{L})(?:срок|дат)\p{L}*\s+(?:изготовлени|производств)\p{L}*/giu;

/** Значение поля формы, которое означает «не нужно»: «нет», «не требуется», прочерк. */
const NOTHING_VALUE = /^\s*(?:нет|не\s+нужн\p{L}*|не\s+требуется|без\s+нанесения|[-–—])\s*\.?\s*$/iu;

/**
 * Слова, которые не называют товар: просьба («кто может сделать»), нанесение и технологии,
 * изготовление, количество, материалы («на стекле») и общие слова («продукция», «изделие»).
 * Сравниваются по началу слова. Короткие основы, которые могли бы съесть товар («форм» -
 * «формочки», «цен» - «ценники»), заданы целыми словами в `NOT_PRODUCT_WORDS`.
 */
const NOT_PRODUCT_STEMS: readonly string[] = [
  // нанесение и технологии
  'нанес', 'нанос', 'логотип', 'персонал', 'персониф', 'брендир', 'гравир', 'гравюр',
  'пескостру', 'печат', 'тиснен', 'вышив', 'шелкограф', 'тампо', 'сублимац', 'декол', 'флок',
  'термотрансф', 'термопечат', 'термоперенос', 'фольг', 'лазер', 'трафарет', 'офсет', 'цифров', 'полноцвет', 'принт',
  'изображ', 'надпис', 'символик', 'клише', 'ультрафиолет',
  // просьба и исполнитель
  'кто', 'мож', 'сдела', 'дела', 'нуж', 'надо', 'треб', 'найт', 'ищ', 'подобр', 'поставщ',
  'исполнит', 'подрядч', 'услуг', 'работ', 'расч', 'рассч', 'просч', 'стоимост', 'тираж',
  'штук', 'экземпляр', 'единиц', 'парти',
  // изготовление
  'заказ', 'изготов', 'производ', 'пошив', 'отшив', 'сшить', 'пошить', 'контракт', 'техзадан',
  'задани', 'дизайн', 'эскиз', 'чертеж', 'чертёж', 'лекал', 'индивидуальн', 'нестандартн',
  'уникальн', 'собствен', 'макет', 'образ',
  // общие слова и материалы
  'продукц', 'издели', 'товар', 'сувенир', 'компан', 'фирмен', 'клиент', 'заказчик', 'стекл',
  'фарфор', 'керамик', 'металл', 'дерев', 'кож', 'ткан', 'текстил', 'пластик', 'акрил',
  'бумаг', 'картон', 'фанер', 'камн', 'камен',
];
const NOT_PRODUCT_WORDS: ReadonlySet<string> = new Set([
  'на', 'по', 'с', 'со', 'в', 'во', 'и', 'или', 'для', 'от', 'до', 'из', 'без', 'а', 'но', 'же',
  'ли', 'мы', 'нам', 'нас', 'вы', 'вас', 'у', 'к', 'о', 'об', 'при', 'под', 'над', 'за', 'это',
  'как', 'что', 'где', 'еще', 'тоже', 'также', 'сразу', 'любой', 'любая', 'любые', 'лого', 'шт',
  'тз', 'уф', 'uv', 'dtf', 'дтф', 'dtg', 'дтг', 'свой', 'своя', 'свое', 'свои', 'своей', 'своим',
  'своему', 'наш', 'наша', 'наше', 'наши', 'нашей', 'нашим', 'нашему', 'форма', 'формы', 'форме',
  'форму', 'формой', 'цена', 'цены', 'цену', 'ценой', 'срок', 'сроки', 'срока', 'сроков',
  'цвет', 'цвета', 'цветов', 'цветом', 'цветная', 'цветной', 'цветную', 'цветные', 'цветных',
]);
/** Слово короче этого товаром не считается (предлоги, единицы). */
const PRODUCT_WORD_MIN_LENGTH = 3;
const WORD = /[\p{L}]+/gu;

/** Текст в нижнем регистре, «ё» как «е»; отрицаемое нанесение и сроки изготовления убраны. */
function cleanText(text: string): string {
  return text
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(NEGATED_BEFORE, ' ')
    .replace(NEGATED_AFTER, ' ')
    .replace(SERVICE_PHRASES, ' ');
}

/** Подписи признаков, найденных в тексте, в порядке словаря и без повторов. */
function markersIn(text: string, markers: readonly Marker[]): string[] {
  return markers.filter(([, pattern]) => text.search(pattern) >= 0).map(([label]) => label);
}

/** Подписи технологий словаря `technologiesOf` (признак - подпись, а не слово из заявки). */
const TECHNOLOGY_LABELS: Readonly<Record<string, string>> = {
  'uv-dtf': 'УФ DTF',
  dtf: 'DTF',
  dtg: 'DTG',
  uv: 'УФ-печать',
  silk: 'шелкография',
  pad: 'тампопечать',
  sublimation: 'сублимация',
  laser: 'лазерная гравировка',
  engraving: 'гравировка',
  embroidery: 'вышивка',
  foil: 'тиснение фольгой',
  blind: 'блинтовое тиснение',
  embossing: 'тиснение',
  thermo: 'термотрансфер',
  decal: 'деколь',
  flock: 'флок',
  offset: 'офсет',
  digital: 'цифровая печать',
};

/** Технологии нанесения, названные в тексте (кроме исключённых: «без вышивки»), - подписями. */
function technologyLabels(text: string): string[] {
  return [...technologiesOf(text)].map((id) => TECHNOLOGY_LABELS[id] ?? 'технология нанесения');
}

/** Есть ли в позиции товар: хоть одно слово, которое не просьба, не нанесение и не материал. */
function namesProduct(text: string): boolean {
  return (cleanText(text).match(WORD) ?? []).some(
    (word) =>
      Array.from(word).length >= PRODUCT_WORD_MIN_LENGTH &&
      !NOT_PRODUCT_WORDS.has(word) &&
      !NOT_PRODUCT_STEMS.some((stem) => word.startsWith(stem)),
  );
}

/** Семейство признаков вида запроса: изготовление под заказ или нанесение. */
export type KindMarkerFamily = 'contract' | 'branding';

/**
 * Семейства признаков вида, названные в тексте: контрактное (изготовить, под заказ, по ТЗ...) и
 * нанесение (логотип, нанесение, гравировка, технологии). Нужны коду, чтобы проверить, что
 * признак есть в словах сотрудника, а не дописан моделью (жалоба 1, 18.12). Сравнение по
 * семействам, а не по подписям: «с логотипом» подтверждает и «нанесение логотипа». Отрицаемое
 * нанесение («без логотипа») не признак.
 */
export function kindMarkerFamilies(text: string): Set<KindMarkerFamily> {
  const clean = cleanText(text);
  const found = new Set<KindMarkerFamily>();
  if (markersIn(clean, CONTRACT_MARKERS).length > 0) found.add('contract');
  if (markersIn(clean, BRANDING_MARKERS).length > 0 || technologyLabels(clean).length > 0) {
    found.add('branding');
  }
  return found;
}

/** Формы полиграфии (11.4): изделие печатается по макету - контрактная продукция. */
const PRINT_FORMS: ReadonlySet<RequestKind> = new Set([
  'print_leaflet',
  'print_bag',
  'print_multipage',
  'print_wall_calendar',
  'print_desk_calendar',
]);
/** Подписи формы как признаки. */
const FORM_MARKERS: Readonly<Partial<Record<RequestKind, string>>> = {
  apparel: 'форма 11.2 (отшив)',
  personalization: 'форма 11.3 (нанесение)',
  print_leaflet: 'форма 11.4 (полиграфия)',
  print_bag: 'форма 11.4 (полиграфия)',
  print_multipage: 'форма 11.4 (полиграфия)',
  print_wall_calendar: 'форма 11.4 (полиграфия)',
  print_desk_calendar: 'форма 11.4 (полиграфия)',
};

/** Решение с признаками в пределах `REQUEST_SUPPLY_MARKERS_MAX`, без повторов. */
function decision(
  kind: RequestSupplyKind,
  basis: RequestSupplyKindBasis,
  markers: readonly string[],
): RequestSupplyKindDecision {
  return { kind, basis, markers: [...new Set(markers)].slice(0, REQUEST_SUPPLY_MARKERS_MAX) };
}

/**
 * Вид запроса по правилу кода. Порядок решения:
 * 1. Полиграфия (11.4) - контрактная: тиснение и лак там часть изделия, а не нанесение.
 * 2. Нанесение на готовый товар (11.3) без признаков изготовления - услуги нанесения.
 * 3. Признаки изготовления или отшив (11.2) - контрактная, с нанесением - если оно названо.
 * 4. Нанесение без товара - услуги нанесения; с товаром - складская с нанесением.
 * 5. Признаков нет - складская (`default`): готовый товар без особых требований.
 * `hint` - вид от модели: применяется только в случае 5 и отмечается `model`.
 */
export function decideRequestSupplyKind(
  request: RequestSupplyText,
  hint?: RequestSupplyKind | undefined,
): RequestSupplyKindDecision {
  const details = request.details.filter((value) => !NOTHING_VALUE.test(value));
  const text = cleanText([...request.products, ...details].join('\n'));
  const formMarker = request.formKind === undefined ? undefined : FORM_MARKERS[request.formKind];
  const makerAsk = request.makerAsk === true || makerAskObjects(text).length > 0;
  const contract = [...markersIn(text, CONTRACT_MARKERS), ...(makerAsk ? [MAKER_ASK_LABEL] : [])];
  const branding = [...markersIn(text, BRANDING_MARKERS), ...technologyLabels(text)];
  if (request.formKind !== undefined && PRINT_FORMS.has(request.formKind)) {
    return decision('contract', 'form', [formMarker ?? '', ...contract].filter(Boolean));
  }
  if (request.formKind === 'personalization' && contract.length === 0) {
    return decision('branding', 'form', [formMarker ?? '', ...branding].filter(Boolean));
  }
  if (contract.length > 0 || request.formKind === 'apparel') {
    const basis = contract.length > 0 ? 'rule' : 'form';
    const markers = [...(basis === 'form' ? [formMarker ?? ''] : []), ...contract, ...branding];
    const kind = branding.length > 0 ? 'contract_branding' : 'contract';
    return decision(kind, basis, markers.filter(Boolean));
  }
  if (branding.length > 0) {
    const product = request.products.some(namesProduct);
    return decision(product ? 'stock_branding' : 'branding', 'rule', branding);
  }
  if (hint !== undefined) return decision(hint, 'model', []);
  return decision('stock', 'default', []);
}

/** Какие виды поставщика нужны: вид товара (если товар нужен) и нужно ли нанесение. */
export interface WantedSupplierKinds {
  product: Extract<SupplierKind, 'stock' | 'contract'> | undefined;
  branding: boolean;
}

/** Виды поставщика, которые нужны запросу этого вида. */
export function wantedSupplierKinds(kind: RequestSupplyKind): WantedSupplierKinds {
  switch (kind) {
    case 'stock':
      return { product: 'stock', branding: false };
    case 'contract':
      return { product: 'contract', branding: false };
    case 'branding':
      return { product: undefined, branding: true };
    case 'stock_branding':
      return { product: 'stock', branding: true };
    case 'contract_branding':
      return { product: 'contract', branding: true };
  }
}

/** Нужны ли сразу товар и нанесение («кружки с логотипом»). */
export function isCombinedSupplyKind(kind: RequestSupplyKind | undefined): boolean {
  if (kind === undefined) return false;
  const wanted = wantedSupplierKinds(kind);
  return wanted.product !== undefined && wanted.branding;
}

/**
 * Группа поставщика по видам для запроса (меньше - выше в шорт-листе):
 * - `match` - нужный вид; для «товар + нанесение» - делает и товар, и нанесение;
 * - `product` и `branding` - только для «товар + нанесение»: только товар и только нанесение;
 * - `other` - вид указан, но другой;
 * - `unknown` - вид не указан (или карточки нет): всегда последним (решение 08.12).
 * Без вида запроса любой указанный вид - `match`.
 */
export const SUPPLIER_KIND_GROUPS = ['match', 'product', 'branding', 'other', 'unknown'] as const;
export type SupplierKindGroup = (typeof SUPPLIER_KIND_GROUPS)[number];

/** Группа поставщика с видами `kinds` для запроса вида `wanted`. */
export function supplierKindGroupOf(
  kinds: readonly SupplierKind[] | undefined,
  wanted: RequestSupplyKind | undefined,
): SupplierKindGroup {
  const own = kinds ?? [];
  if (own.length === 0) return 'unknown';
  if (wanted === undefined) return 'match';
  const need = wantedSupplierKinds(wanted);
  const makesProduct = need.product !== undefined && own.includes(need.product);
  const brands = own.includes('branding');
  if (need.product === undefined) return brands ? 'match' : 'other';
  if (!need.branding) return makesProduct ? 'match' : 'other';
  if (makesProduct && brands) return 'match';
  if (makesProduct) return 'product';
  return brands ? 'branding' : 'other';
}

/** Ранг группы для сортировки (меньше - выше). */
export function supplierKindRank(group: SupplierKindGroup): number {
  return SUPPLIER_KIND_GROUPS.indexOf(group);
}

/** Места «только товар» и «только нанесение» после поставщиков «и то и другое». */
export interface KindSlots {
  product: number;
  branding: number;
}

/**
 * Как делятся места шорт-листа для «товар + нанесение» (предложение 08.12, закреплено тестом):
 * поставщики «и то и другое» занимают сколько есть (до `limit`); оставшиеся места - поровну
 * между поставщиками товара и исполнителями нанесения, нечётное место - товару (без товара
 * нечего наносить); если одной группе не хватает кандидатов, её места добирает другая.
 * Пример для 10 мест: 2 «и то и другое» -> 4 товара + 4 нанесения; 3 -> 4 + 3; 0 «и то и
 * другое», 2 товара и 9 нанесения -> 2 + 8.
 */
export function splitKindSlots(free: number, productCount: number, brandingCount: number): KindSlots {
  const places = Math.max(0, free);
  const half = Math.floor(places / 2);
  const product = Math.min(productCount, places - Math.min(brandingCount, half));
  const branding = Math.min(brandingCount, places - product);
  return { product, branding };
}

/** Откуда вид запроса - словами для сотрудника. */
function basisText(decision: RequestSupplyKindDecision): string {
  switch (decision.basis) {
    case 'rule':
      return `по словам заявки: ${decision.markers.join(', ')}`;
    case 'form':
      return `по форме заявки: ${decision.markers.join(', ')}`;
    // Вид определён по смыслу разговора: утверждать, что слов нет, нельзя при любом основании.
    case 'model':
      return 'вид определён по смыслу разговора';
    case 'default':
      // Слов о виде нет: это не вывод из разговора, а порядок по умолчанию.
      return 'вид не назван, показываю складских первыми';
  }
}

/**
 * Строка шапки шорт-листа: какой вид поставщика нужен по запросу, откуда это известно и как по
 * нему упорядочен список. Сотрудник видит, почему наверху именно эти поставщики, и может
 * поправить заявку, если вид не тот. Слов «вид запроса» в строке нет: так агент называет вид
 * формы при проверке полноты, и сотрудник принял бы шапку за вопрос о форме (eval-кейс
 * order-calc-other-form-complete).
 */
export function supplyKindLine(decision: RequestSupplyKindDecision): string {
  const order = isCombinedSupplyKind(decision.kind)
    ? 'сначала поставщики, которые делают и товар, и нанесение, затем отдельно поставщики ' +
      'товара и исполнители нанесения'
    : 'сначала поставщики этого вида';
  return (
    `Подбор по виду поставщика: ${REQUEST_SUPPLY_KIND_LABELS[decision.kind]} ` +
    `(${basisText(decision)}); ${order}, поставщики без указанного вида — в конце.`
  );
}
