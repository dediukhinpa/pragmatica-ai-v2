import {
  SOURCE_LABELS,
  isCardWebMarked,
  shownPricesOf,
  type CardWebMarkField,
  type ShortlistProposal,
  type SupplierSource,
  type WebField,
  webFieldsOfEntry,
} from '../../kit/domain/shortlist';
import { WEB_FILL_NOTE } from '../../kit/domain/supplier-card';
import {
  ENRICH_NAME_MATCH_NOTE,
  WEB_SOURCE_MARK,
  enrichmentContactsLine,
  withWebNote,
} from '../../kit/domain/supplier-enrichment';
import {
  TELEGRAM_SOURCE_MARK,
  withTelegramNote,
  type TelegramField,
} from '../../kit/domain/telegram-source';
import {
  formatPrice,
  formatPriceTiers,
  formatPriceWithQualifier,
  type MarketPriceSample,
} from '../../kit/domain/market-price';
import { roundMoney } from '../../kit/domain/money';
import { vatRateOn } from '../../kit/domain/vat';
import { pluralRu, type PluralForms } from '@business-ai/core';
import {
  cutKeepingSourceNotes,
  priceDateNotes,
  priceSourceNote,
  worstSourceState,
} from '../../kit/domain/latest-price';
import { type PriceVat } from '../../kit/domain/models';
import { isChannelEntry } from '../../kit/domain/shortlist-compare';
import {
  supplyKindLine,
  wantedSupplierKinds,
  type RequestSupplyKind,
} from '../../kit/domain/request-supply-kind';
import { shortlistReasonText } from '../../kit/domain/shortlist-reason';
import { VERDICT_RANK_UNKNOWN, verdictRankOf } from '../../kit/domain/shortlist';
import { matchesLocation } from '../../kit/domain/shortlist-location';
import { SHORTLIST_ARTICLES_IN_CHAT, plainForeignText } from '../../kit/domain/shortlist-articles';
import {
  SITE_BLOCKS,
  UNCHECKED_REASONS,
  WEB_DETAIL_MAX_CHARS,
  WEB_DETAILS_PER_KIND,
  webDetailHost,
  webDetailsOfKind,
  type LeadStage,
  type SiteBlock,
  type UncheckedReason,
  type WebDetail,
} from '../../kit/domain/shortlist-web-details';
import type { ShortlistOffering } from '../../kit/domain/shortlist-profile';
import { SUPPLIER_KIND_LABELS, type SupplierKind } from '../../kit/domain/supplier-card-full';
import { maskDigitSeries, redactTextRisks } from '@business-ai/core';
import type { ChatBlock, ChatBlockRow } from '@business-ai/core';
import { bold, bullets } from '../../chat-layout';
import { fileOriginHeading } from '../../file-origin-note';
import {
  NO_MADE_TO_ORDER_TEXT,
  madeToOrderLine,
  noExactPlaceText,
  noPlaceMatchText,
  otherPlacesLine,
  placeVerdictLine,
  suitableBySubject,
} from '../../shortlist-place';

/**
 * Тексты шорт-листа для менеджера (ТЗ, разд. 4). Строит код, не модель: контакты поставщиков
 * (ФИО, телефон, email) попадают только в чат менеджеру и в модель не уходят.
 */

/** Сколько предложений одного вида показывается при сокращении. */
const OFFERINGS_SHORT = 1;
/** Сколько цитат с сайтов показывается при сокращении. */
const FOUND_SHORT = 1;
/** Предел имени сайта у цитаты: обычные имена короче. */
const HOST_MAX_CHARS = 60;

/**
 * Предел текста одного поставщика. Портал режет текст кусками по 4000 знаков, ищет для разреза
 * пустую строку, но не ближе четверти куска к его началу. Поставщики разделены пустой строкой, и
 * при таком пределе она всегда попадает в допустимое место: разрез не приходится на середину
 * поставщика. А десять поставщиков занимают не больше десяти кусков (больше портал не шлёт).
 */
export const SUPPLIER_TEXT_MAX_CHARS = 2900;

/** Сколько сведений одного поставщика показывать. */
interface EntryView {
  articles: number;
  descriptions: boolean;
  offerings: number;
  /** Сколько цитат с сайтов. Цитата показывается целиком: обрезанная потеряла бы источник. */
  found: number;
  /** Предел второстепенных значений (товар артикула, предложения); нет - целиком. */
  valueChars?: number | undefined;
  /**
   * Страховочный предел обязательных значений (срок, контакты, причина). Он выше пределов
   * карточки, поэтому обычные данные не режет; без него одно значение необычной длины
   * разорвало бы сообщение посреди поставщика.
   */
  requiredChars?: number | undefined;
  /** Условия с сайта не поместились: вместо них отсылка к файлу. Цитаты не обрезаются. */
  hideTerms?: boolean;
}

const FULL_VIEW: EntryView = {
  articles: SHORTLIST_ARTICLES_IN_CHAT,
  descriptions: true,
  offerings: Number.POSITIVE_INFINITY,
  found: Number.POSITIVE_INFINITY,
};
/** Короткий вид: первый артикул и одно предложение вида, без описаний. */
const SHORT_VIEW: EntryView = {
  articles: 1,
  descriptions: false,
  offerings: OFFERINGS_SHORT,
  found: 0,
};
/**
 * Порядок сокращения при нехватке места: артикулы сверх первого, затем описания, затем длинные
 * второстепенные значения. Название, номер, срок, контакты, причина и сайт остаются (предел
 * последнего шага - только страховка, см. `requiredChars`).
 */
const ENTRY_VIEWS: readonly EntryView[] = [
  FULL_VIEW,
  { ...FULL_VIEW, articles: 2 },
  { ...FULL_VIEW, articles: 1 },
  { ...FULL_VIEW, articles: 1, descriptions: false },
  { ...SHORT_VIEW, found: FOUND_SHORT, valueChars: 200 },
  { ...SHORT_VIEW, valueChars: 60 },
  { ...SHORT_VIEW, valueChars: 30, requiredChars: 420 },
  { ...SHORT_VIEW, valueChars: 30, requiredChars: 380, hideTerms: true },
];

/** Как показывать строку. */
interface ShowOptions {
  view: EntryView;
  /** Файл Excel будет отправлен: только тогда можно писать, что остальное в нём. */
  moreInFile: boolean;
  /** Текст для истории модели: чужие тексты маскируются. */
  forModel: boolean;
  /** Контрактный подбор: цены прайса подписаны как готовое изделие. */
  readyGoods?: boolean;
}
const DEFAULT_SHOW: ShowOptions = { view: FULL_VIEW, moreInFile: false, forModel: false };

const IN_FILE_NOTE = 'в файле Excel';
/** Подпись поля связи с Битриксом (задача 201). */
const BITRIX_LABEL = 'Битрикс24';
/** Пометки сокращённой строки: про файл - только если он будет. */
export const SHORTENED_IN_FILE_NOTE = `показано не всё, остальное ${IN_FILE_NOTE}`;
export const SHORTENED_NOTE = 'показано не всё: сообщение ограничено по длине';

/** Пометка цены, найденной по части слов позиции: возможно, другой товар. */
const APPROXIMATE_NOTE = '(приблизительно, по части слов позиции)';
/** Нет ни одной цены (и любого другого сведения) - так и пишется. */
const NO_DATA = 'нет данных';
/** Знаки валют в сообщении о шорт-листе; прочие валюты - кодом. */
const CURRENCY_SIGNS: Readonly<Record<string, string>> = { RUB: '₽' };
// После «из»: «из 21 кандидата», «из 22 кандидатов».
const CANDIDATE_OF_FORMS: PluralForms = ['кандидата', 'кандидатов', 'кандидатов'];
const COMPARED_OF_FORMS: PluralForms = [
  'сравнённого кандидата',
  'сравнённых кандидатов',
  'сравнённых кандидатов',
];
const BULLET = '• ';
const DASH = ' — ';

/** Жирный BB-код портала. */
const bbBold = (text: string): string => `[B]${text}[/B]`;

/**
 * Подпись заявки, когда названия нет под рукой (старые вызовы и тесты): внутренний
 * идентификатор сотруднику не показывается никогда.
 */
export const DEFAULT_REQUEST_LABEL = 'заявка';

/** Знак валюты для показа менеджеру: «₽» вместо RUB, остальные валюты - кодом. */
function currencySign(currency: string): string {
  return CURRENCY_SIGNS[currency.trim().toUpperCase()] ?? currency;
}

/**
 * Подпись цены: товар поставщика, как он назван в прайсе или на сайте, иначе позиция заявки.
 * Раньше у каждой цены стояла позиция заявки («ТЕСТ Мёд липовый 250 г: 54,40 ₽»), и не было
 * видно, что за ней ложечка для мёда (бой 29.10).
 */
export function priceLabel(price: Pick<MarketPriceSample, 'item' | 'offer'>): string | undefined {
  return price.offer ?? price.item;
}

/** Подпись НДС, когда признак неизвестен: не угадываем, а так и пишем. */
export const VAT_UNKNOWN_NOTE = `НДС: ${NO_DATA}`;
const VAT_NOTES: Readonly<Record<PriceVat, string>> = {
  included: 'с НДС',
  // Налог добавится сверху.
  excluded: 'без НДС',
  // Не облагается: сверху ничего не добавится. Подпись по решению владельца 02.12 - «без НДС» с
  // уточнением, чтобы отличалась от `excluded`, где налог добавится сверху и сравнение берёт +22 %.
  none: 'без НДС (НДС не облагается)',
  unknown: VAT_UNKNOWN_NOTE,
};

/**
 * Пометка НДС у цены: единственное место подписи для чата и Excel. Менеджер должен видеть,
 * сопоставимы ли цены поставщиков. Нет признака (строка до разметки) - «нет данных».
 */
export function vatNote(vat: PriceVat | undefined): string {
  return vat === undefined ? VAT_UNKNOWN_NOTE : VAT_NOTES[vat];
}

/**
 * Дата прайса и пометка устаревшего: « (прайс от 31.03.2025)», при давности больше года ещё
 * « (прайс старше года)». Менеджер видит, на какой прайс опирается цена (этап 161).
 */
export function dateNotes(price: MarketPriceSample): string {
  return priceDateNotes(price.priceDate, price.priceStale === true, price.sourceState)
    .map((note) => ` (${note})`)
    .join('');
}

/** Обрезать значение до предела с многоточием; без предела - как есть. */
function cutValue(text: string, limit: number | undefined): string {
  const chars = Array.from(text);
  if (limit === undefined || chars.length <= limit) return text;
  return `${chars.slice(0, limit - 1).join('').trimEnd()}…`;
}

/**
 * Число цены с тиражами. Основная цена - минимального тиража, рядом все пороги. Один тираж (из
 * ячейки «от 100 шт 45 руб») показывается вместо цены: «от 100 шт — 45 ₽».
 */
function priceValueText(price: MarketPriceSample, currency: string): string {
  const [onlyTier, ...moreTiers] = price.tiers ?? [];
  const tierText =
    price.tiers === undefined ? '' : formatPriceTiers(price.tiers, currency, price.tierBasis);
  const tiers = tierText === '' ? '' : ` (${tierText})`;
  return onlyTier !== undefined && moreTiers.length === 0
    ? tierText
    : `${formatPriceWithQualifier({ ...price, currency })}${tiers}`;
}

/** Пометка цены, которую файл поставщика называет ориентировочной (R34). */
export const ROUGH_PRICE_NOTE = 'ориентировочно';
const ROUGH_WORD = /ориентиров/iu;

/** Файл называет цену ориентировочной в описании или условиях; условие уже в скобках - без повтора. */
function isRoughFromFile(price: MarketPriceSample): boolean {
  if (price.note !== undefined && ROUGH_WORD.test(price.note)) return false;
  return ROUGH_WORD.test(price.description ?? '');
}

/** Пометка цены, когда товар лишь похож на позицию заявки (сайт или оценка `analog`). */
export const SIMILAR_NOTE = 'похожий товар';

/**
 * Цена со страницы сайта: «Крем-мёд с черникой, 500 г: 1 305 ₽/уп (НДС: нет данных)
 * (ИЗ ИНТЕРНЕТА)»; без названия товара - позиция заявки. НДС - по данным страницы, а если страница
 * его не назвала - «НДС: нет данных». `currency` - как показывать валюту
 * (знак или код в xlsx). Цена на странице по определению из интернета: пометка всегда.
 */
export function webPriceText(price: MarketPriceSample, currency: string): string {
  const value = formatPrice({ ...price, currency });
  const notes = [
    vatNote(price.vat),
    price.note,
    price.approximate === true ? SIMILAR_NOTE : undefined,
  ].filter((note): note is string => note !== undefined);
  const text = withWebNote(`${value} (${notes.join('; ')})`);
  const label = priceLabel(price);
  return label === undefined ? text : `${label}: ${text}`;
}

/**
 * Сколько показанных строк оценила модель (F27): вердикт есть и он не из-за сбоя, любой источник
 * (база, интернет, канал). Ни у одной строки вердикта нет - прежний счёт сравнения подбора.
 */
export function comparedCountOf(proposal: ShortlistProposal): number | undefined {
  const judged = proposal.entries.filter(
    (entry) => entry.verdict !== undefined && entry.verdict.source !== 'failure',
  ).length;
  return judged > 0 ? judged : proposal.compared;
}

/**
 * Строка о числе сравнённых кандидатов; нет данных или счёт совпал - пусто.
 * Сравниваются только кандидаты базы (`shortlist-compare.ts`), а в шорт-лист после сравнения
 * добавляются кандидаты Telegram-канала (`channel` - они есть в списке), интернет-кандидаты и
 * названные сотрудником поставщики, поэтому сравнённых бывает меньше показанных. Фраза считает
 * ровно показанное и не говорит «отобрано» там, где число меньше: иначе читатель видит
 * противоречие «отобрано 9, в шорт-листе - 10».
 */
export function comparedLine(
  compared: number | undefined,
  shown: number,
  channel = false,
): string | undefined {
  if (compared === undefined || compared === shown) return undefined;
  if (compared < shown) {
    return (
      `Сравнено ${compared} из ${shown} ${pluralRu(shown, CANDIDATE_OF_FORMS)}, ` +
      'остальные добавлены без сравнения ' +
      `(${channel ? `${TELEGRAM_SOURCE_MARK}, ` : ''}из интернета или по названию).`
    );
  }
  return (
    `Из ${compared} ${pluralRu(compared, COMPARED_OF_FORMS)} в шорт-листе — ${shown}.`
  );
}

/**
 * Заголовок сообщения: название шорт-листа и заявки (одинаков для списка, пустой выдачи и
 * откатов). Заявка названа по продукции, а не по `req-…`: id сотрудник не читает и не копирует.
 */
export function shortlistTitleLines(label: string = DEFAULT_REQUEST_LABEL): string[] {
  return [bbBold('Шорт-лист поставщиков'), `Заявка: ${bbBold(label)}`];
}

/** Подтверждение отказа сотрудника: «Учёл: А, Б исключены.» (одно название - «исключён»). */
export function excludedLine(names: readonly string[]): string {
  return `Учёл: ${names.join(', ')} ${names.length === 1 ? 'исключён' : 'исключены'}.`;
}

/**
 * Строка шапки, когда заявка требовала место, а в списке нет ни одного поставщика, подтверждённого
 * в нём (подтверждённым код ставит метку локации, остальным - пометку места). Названные
 * сотрудником поставщики идут первыми и без проверки места - они не в счёт.
 */
/** Просили изготовителей в городе, а подтверждённые в нём - только склады и магазины (R12). */
export function noMakerInPlaceLines(proposal: ShortlistProposal): string[] {
  const where = proposal.placeWhere;
  const decision = proposal.supplyKind;
  if (where === undefined || decision === undefined || !isContractSelection(decision.kind)) {
    return [];
  }
  if (decision.basis !== 'rule' && decision.basis !== 'form') return [];
  // Только подходящие по предмету строки города (вердикт модели, ранг 0-3): у «не определено»
  // вид ничего не значит; если подходящих нет, об этом говорит первая строка R16.
  const local = proposal.entries.filter(
    (entry) =>
      entry.locationGroup !== undefined &&
      entry.namedByManager !== true &&
      suitableBySubject(entry),
  );
  // Вид неизвестен хоть у одной - утверждать нечего: «не нашли» было бы догадкой.
  if (local.length === 0 || local.some((entry) => (entry.kinds ?? []).length === 0)) return [];
  const makes = (entry: Entry): boolean =>
    (entry.kinds ?? []).some((kind) => kind !== 'stock');
  if (local.some(makes)) return [];
  // `where` уже с предлогом («в Екатеринбурге»): второе «в» давало «в в».
  return [`Изготовителей ${where} не нашли: из подтверждённых в городе только склады.`];
}

/**
 * Шапка при показанных строках без определённого вердикта (E9, слова владельца): они стоят в
 * конце списка, и сказано прямо, что модель не смогла определить, тот ли это товар.
 */
export const UNKNOWN_VERDICT_HEAD_TEXT =
  'По части строк модель не смогла определить, тот ли это товар - они в конце списка.';

export function unknownVerdictLines(proposal: ShortlistProposal): string[] {
  const shown = proposal.entries.filter(
    (entry) => entry.namedByManager !== true && verdictRankOf(entry) === VERDICT_RANK_UNKNOWN,
  );
  return shown.length === 0 ? [] : [UNKNOWN_VERDICT_HEAD_TEXT];
}

/** F12: «тех же» нет ни одного, показаны ближайшие похожие (каждая строка - с причиной). */
export const NO_SAME_HEAD_TEXT = 'Тех же нет, вот ближайшие похожие.';

function noSameLines(proposal: ShortlistProposal): string[] {
  return proposal.noSame === true ? [NO_SAME_HEAD_TEXT] : [];
}

function noPlaceMatchLines(proposal: ShortlistProposal): string[] {
  const where = proposal.placeWhere;
  if (where === undefined || proposal.entries.length === 0) return [];
  // Подтверждённые в городе есть, но товар в них только похожий: честная первая строка (R16).
  const verdict = placeVerdictLine(proposal.entries);
  if (verdict === 'exact') return [];
  return [verdict === 'similar' ? noExactPlaceText(where) : noPlaceMatchText(where, true)];
}

/**
 * Одна строка о правиле порядка (R33): по каким ключам стоят поставщики. Только когда есть что
 * упорядочивать; про город и вид - только если их назвал сотрудник.
 */
export function orderRuleLines(proposal: ShortlistProposal): string[] {
  if (proposal.entries.length < 2) return [];
  // R16: город назван - сначала подходящие по товару из города, затем остальные; точность
  // (D17, D30) работает внутри групп, а расхождение по названному критерию остаётся последним.
  const keys = [
    ...(proposal.placeWhere === undefined
      ? []
      : ['подходящие по товару из названного города, затем остальные']),
    'точность совпадения с товаром и критериями заявки',
    ...(proposal.supplyKind === undefined
      ? []
      : ['вид поставщика (без указанного вида - позже)']),
    'источник (база, канал, интернет)',
  ];
  return [`Порядок: ${keys.join(', затем ')}.`];
}

/**
 * Строка о виде запроса без фразы о порядке: порядок в шапке называет одна строка
 * (`orderRuleLines`), иначе «сначала поставщики этого вида» спорило бы с точностью (D17).
 */
function supplyKindHeadLine(decision: NonNullable<ShortlistProposal['supplyKind']>): string {
  return `${supplyKindLine(decision).replace(/;.*$/u, '')}.`;
}

/** Первая строка, когда поиск в интернете отверг все сайты (R14: честно, а не пустой список). */
export const WEB_ALL_REJECTED_TEXT = 'В интернете подходящих не нашли.';

/** Проверка найденных сайтов не сработала даже после повтора (D20): сайты не показываются. */
export const WEB_CHECK_FAILED_TEXT = 'Найденные сайты проверить не удалось, повторите запрос.';

/** Строка о веб-поиске: приоритет у «не удалось проверить», затем «не нашли». */
function webOutcomeLines(proposal: ShortlistProposal): string[] {
  if (proposal.webCheckFailed === true) return [WEB_CHECK_FAILED_TEXT];
  return proposal.webAllRejected === true ? [WEB_ALL_REJECTED_TEXT] : [];
}

/** Строки о скрытом по отказам сотрудника («ещё N», «готовые не показаны») и об интернете. */
function hiddenLines(proposal: ShortlistProposal): string[] {
  const other = otherPlacesLine({
    other: proposal.hiddenOther ?? 0,
    unknown: proposal.hiddenUnknown ?? 0,
  });
  const ready = madeToOrderLine(proposal.hiddenReady ?? 0);
  // Строка стоит отдельно в шапке: с заглавной буквы.
  const capital = (line: string): string => `${line.charAt(0).toUpperCase()}${line.slice(1)}`;
  return [other, ready].filter((line): line is string => line !== undefined).map(capital);
}

/**
 * Строки пустого ответа: первая говорит, почему пусто (город, готовое, интернет), затем строки о
 * скрытом. Причин нет - прежняя общая фраза.
 */
export function emptyShortlistLines(proposal: ShortlistProposal): string[] {
  const first = [
    ...(proposal.placeWhere !== undefined && proposal.hiddenOther !== undefined
      ? [noPlaceMatchText(proposal.placeWhere, false)]
      : []),
    ...(proposal.hiddenReady !== undefined ? [NO_MADE_TO_ORDER_TEXT] : []),
    ...webOutcomeLines(proposal),
  ];
  return [
    ...(first.length === 0 ? ['Подходящих поставщиков не нашлось.'] : first),
    ...hiddenLines(proposal),
  ];
}

/**
 * Шапка сообщения о шорт-листе: заголовок, название заявки и строка о числе сравнённых
 * кандидатов. Средней цены в ней нет (решение владельца 01.12.2026, п.6).
 */
export function shortlistHeaderLines(
  proposal: ShortlistProposal,
  label: string = DEFAULT_REQUEST_LABEL,
): string[] {
  const compared = comparedLine(
    comparedCountOf(proposal),
    proposal.entries.length,
    proposal.entries.some(isChannelEntry),
  );
  return [
    ...shortlistTitleLines(label),
    // Вид запроса (решение 08.12.2026): у записей, сохранённых раньше, его нет - строки нет.
    ...(proposal.supplyKind === undefined ? [] : [supplyKindHeadLine(proposal.supplyKind)]),
    // .82: место требовали, а подтверждённых в нём нет - говорит код, не модель.
    ...noPlaceMatchLines(proposal),
    ...noMakerInPlaceLines(proposal),
    ...noSameLines(proposal),
    ...unknownVerdictLines(proposal),
    ...orderRuleLines(proposal),
    // Скрытое по отказам сотрудника и итог поиска в интернете - тоже слова кода (R16, R29).
    ...hiddenLines(proposal),
    ...webOutcomeLines(proposal),
    // Отказы сотрудника по заявке: он видит, кого код убрал из подбора (order/60).
    ...(proposal.excludedNames === undefined || proposal.excludedNames.length === 0
      ? []
      : [excludedLine(proposal.excludedNames)]),
    ...(compared === undefined ? [] : [compared]),
  ];
}

type Entry = ShortlistProposal['entries'][number];

/**
 * Взято ли поле строки из интернета: по сохранённому происхождению; у прежней записи без
 * `webFields` оно выводится только для строки, найденной лишь вебом (`webFieldsOfEntry`).
 */
function isWebField(entry: Entry, field: WebField): boolean {
  return webFieldsOfEntry(entry).includes(field);
}

/** Откуда сведение строки: из интернета, из Telegram-канала или своё (карточка базы). */
type Origin = 'web' | 'telegram' | undefined;

/** Взято ли поле строки из Telegram-канала (запись без `telegramFields` - ничего не из канала). */
function isTelegramField(entry: Entry, field: TelegramField): boolean {
  return entry.telegramFields?.includes(field) === true;
}

/** Происхождение поля строки; веб-поле важнее (поле берёт один источник, совпасть не могут). */
function originOf(entry: Entry, field: WebField): Origin {
  if (isWebField(entry, field)) return 'web';
  const telegram = (['city', 'contacts', 'email', 'leadTime'] as const).find((f) => f === field);
  return telegram !== undefined && isTelegramField(entry, telegram) ? 'telegram' : undefined;
}

/** Значение с пометкой его источника; своё (из базы) - без пометки. */
function noted(origin: Origin, text: string): string {
  if (origin === 'web') return withWebNote(text);
  return origin === 'telegram' ? withTelegramNote(text) : text;
}

/** Цена с пометкой «из Telegram-канала», если она из канала (происхождение у каждой цены). */
export function telegramPriceNoted(price: MarketPriceSample, text: string): string {
  return price.fromTelegram === true ? withTelegramNote(text) : text;
}

/** Значение с пометкой источника поля: «ИЗ ИНТЕРНЕТА», «из Telegram-канала» либо без пометки. */
function marked(entry: Entry, field: WebField, text: string): string {
  return noted(originOf(entry, field), text);
}

/**
 * Город производства; при наличии адреса склада и производства - вместе с ним. Пометка
 * источника («ИЗ ИНТЕРНЕТА», «из Telegram-канала») - у того, что найдено вовне: одного
 * происхождения - одна на всё, разного - у каждой части отдельно.
 */
export function placeText(entry: Entry): string {
  const { city, address } = entry;
  if (city !== undefined && address !== undefined) {
    const cityOrigin = originOf(entry, 'city');
    if (cityOrigin === originOf(entry, 'address')) return noted(cityOrigin, `${city} (${address})`);
    return `${marked(entry, 'city', city)}; адрес: ${marked(entry, 'address', address)}`;
  }
  if (city !== undefined) return marked(entry, 'city', city);
  return address === undefined ? '' : marked(entry, 'address', address);
}

/** Контакты из карточки; у прежних записей шорт-листа - только сохранённый email. */
export function contactsText(entry: Entry): string {
  if (entry.contacts !== undefined) return marked(entry, 'contacts', entry.contacts);
  return entry.email === undefined ? '' : marked(entry, 'email', entry.email);
}

/**
 * Значение карточки с пометкой «из интернета, не проверено», если дозаполнение записало его из
 * интернета, а человек не исправлял (patch-172, `cardWebMarks`); иначе как есть.
 */
function cardWebNoted(entry: Entry, field: CardWebMarkField, text: string): string {
  return isCardWebMarked(entry, field) ? `${text} (${WEB_FILL_NOTE})` : text;
}

/**
 * Срок поставки; со страницы сайта - с пометкой «ИЗ ИНТЕРНЕТА», из канала - «из Telegram-канала».
 * Срок, записанный в карточку из интернета, - с пометкой «из интернета, не проверено».
 */
export function leadTimeText(entry: Entry, forModel = false, separator = '; '): string {
  if (entry.leadTime !== undefined) {
    return cardWebNoted(entry, 'leadTime', marked(entry, 'leadTime', entry.leadTime));
  }
  // Своего срока нет: дословная цитата с сайта, с источником и датой просмотра. 177: с видом
  // срока, регионом и условием - доставка по Москве не выдаётся за общий срок; до двух цитат
  // (обычно изготовление и доставка).
  const details = shownLeadDetails(webDetailsOfKind(entry.webDetails, 'leadTime'));
  if (details.length > 0) {
    return details
      .map((detail) => `${leadLabel(detail, forModel)}${webDetailText(detail, forModel)}`)
      .join(separator);
  }
  // Сайт не прочитан (защита, 403/429, таймаут, заглушка): это не «срока нет».
  return entry.siteBlocked === undefined || entry.siteBlocked === 'parked' ? '' : LEAD_UNREAD_TEXT;
}

/**
 * Цитаты срока для показа: вторая - только если обе вместе не длиннее одной предельной. Срок
 * в чате не сокращается, и место у поставщика рассчитано на одну цитату (пределы Битрикс24).
 */
function shownLeadDetails(details: readonly WebDetail[]): readonly WebDetail[] {
  const [first, ...rest] = details.slice(0, WEB_DETAILS_PER_KIND);
  if (first === undefined) return [];
  const fits = rest.filter(
    (detail) => first.quote.length + detail.quote.length <= WEB_DETAIL_MAX_CHARS,
  );
  return [first, ...fits];
}

/** Срок не найден, потому что сайт не отдал текст (177). */
export const LEAD_UNREAD_TEXT = 'не удалось прочитать сайт';

/** Подписи вида срока; у общего срока подписи нет. */
const LEAD_STAGE_LABELS: Readonly<Record<LeadStage, string>> = {
  supply: '',
  production: 'изготовление',
  shipping: 'отгрузка',
  delivery: 'доставка',
};

/** «доставка по Москве (после оплаты): » перед цитатой; без разбора - пусто. */
function leadLabel(detail: WebDetail, forModel: boolean): string {
  const lead = detail.lead;
  if (lead === undefined) return '';
  const stage = LEAD_STAGE_LABELS[lead.stage];
  const region = lead.region === undefined ? '' : foreignText(lead.region, forModel);
  const parts = [lead.negotiable === true ? 'по согласованию' : '', stage, region].filter(
    (part) => part !== '',
  );
  const condition =
    lead.condition === undefined ? '' : ` (${foreignText(lead.condition, forModel)})`;
  const label = `${parts.join(' ')}${condition}`.trim();
  return label === '' ? '' : `${label}: `;
}

/** Цитата с сайта: «текст» (ИЗ ИНТЕРНЕТА: сайт, просмотрено дата). */
function webDetailText(detail: WebDetail, forModel: boolean): string {
  const host = cutValue(webDetailHost(detail.url), HOST_MAX_CHARS);
  const source = `${WEB_SOURCE_MARK}: ${host}`;
  return (
    `«${foreignText(detail.quote, forModel)}» ` +
    `(${source}, просмотрено ${checkedDate(detail.checkedAt)})`
  );
}

/** Найденное на сайтах, кроме срока (у срока своё поле): по одной цитате. */
export function foundOnSites(entry: Entry, forModel = false): string[] {
  return FOUND_LABELS.flatMap(([kind, label]) =>
    webDetailsOfKind(entry.webDetails, kind).map(
      (detail) => `${label}: ${webDetailText(detail, forModel)}${linkOf(detail)}`,
    ),
  );

  // Карточку товара сотрудник открывает по ссылке; в историю модели адрес не идёт.
  function linkOf(detail: WebDetail): string {
    return detail.kind === 'product' && !forModel ? ` ${detail.url}` : '';
  }
}

/** Подпись поля с условиями заказа со страниц сайта поставщика. */
export const SITE_TERMS_LABEL = 'Условия на сайте';
/**
 * Условия заказа со страниц сайта. Срок сайта - только когда в поле «Срок» стоит срок карточки:
 * иначе он уже там.
 */
const SITE_TERM_LABELS = [
  ['leadTime', 'срок'],
  ['delivery', 'доставка'],
  ['payment', 'оплата'],
  ['minOrder', 'мин. заказ'],
] as const;

/**
 * Дословные условия с пометкой «ИЗ ИНТЕРНЕТА»; адрес страницы - один раз после её фраз
 * (в истории модели адресов нет, только сайт).
 */
export function siteTermsParts(
  entry: Entry,
  options: { forModel?: boolean } = {},
): { text: string; url: string }[] {
  const forModel = options.forModel === true;
  // .84 (Q4b): срок в условиях - только со страницы найденного товара (если он найден): на странице с другими
  // моделями срок относится к другому товару.
  const productUrls = new Set(webDetailsOfKind(entry.webDetails, 'product').map((d) => d.url));
  const found = SITE_TERM_LABELS.flatMap(([kind, label]) =>
    kind === 'leadTime' && entry.leadTime === undefined
      ? []
      : webDetailsOfKind(entry.webDetails, kind)
          .filter((detail) => kind !== 'leadTime' || productUrls.size === 0 || productUrls.has(detail.url))
          .slice(0, 1)
          .map((detail) => ({ label, detail })),
  );
  return found.map(({ label, detail }, index) => {
    const text = `${label}: ${webDetailText(detail, forModel)}`;
    const last = !found.slice(index + 1).some((next) => next.detail.url === detail.url);
    return { text: last && !forModel ? `${text} ${detail.url}` : text, url: detail.url };
  });
}

/**
 * Почему проверка в интернете не закончена. Слов о лимите запросов в чате нет (владелец 08.12,
 * patch-142): проверка идёт по всем строкам, `limit` остаётся только от защиты от цикла и
 * платформенных пределов чтения. Жалоба 13 (18.12): «прервана» читалось как сбой,
 * поэтому подпись - про время.
 */
export const UNCHECKED_NOTES: Readonly<Record<UncheckedReason, string>> = {
  time: 'не хватило времени',
  limit: 'отведённое время вышло',
};

/**
 * Сайт закрыт заглушкой (patch-147): сведений с него нет, обход защиты не делается - сотрудник
 * смотрит сайт сам.
 */
export const SITE_BLOCKED_NOTES: Readonly<Record<SiteBlock, string>> = {
  robots: 'Сайт не отдал страницы (защита от роботов), посмотрите его сами',
  shell: 'Сайт не отдал текст страниц (на всех адресах одна заглушка), посмотрите его сами',
  unread:
    'Сайт не удалось прочитать (отказ, ограничение запросов, таймаут или заглушка), ' +
    'посмотрите его сами',
  parked: 'Домен сайта не продлён или продаётся (заглушка регистратора), сайт не показан',
};

/** Одна строка на весь список по каждому виду заглушки: номера строк. Пусто - таких нет. */
export function siteBlockedNotes(entries: readonly Entry[], offset = 0): string[] {
  return SITE_BLOCKS.flatMap((block) => {
    const numbers = entries.flatMap((entry, index) =>
      entry.siteBlocked === block ? [`№${offset + index + 1}`] : [],
    );
    return numbers.length === 0 ? [] : [`${SITE_BLOCKED_NOTES[block]}: ${numbers.join(', ')}.`];
  });
}

/**
 * Одна строка на весь список: какие строки не успели проверить в интернете. Пометок у каждого
 * поставщика нет (решение владельца 28.10). Пусто - проверено всё.
 */
export function uncheckedNotes(entries: readonly Entry[], offset = 0): string[] {
  return UNCHECKED_REASONS.flatMap((reason) => {
    const numbers = entries.flatMap((entry, index) =>
      entry.unchecked === reason ? [`№${offset + index + 1}`] : [],
    );
    return numbers.length === 0
      ? []
      : [`Не успели проверить в интернете (${UNCHECKED_NOTES[reason]}): ${numbers.join(', ')}.`];
  });
}

/**
 * Подпись источника поставщика: интернет и канал - единой пометкой, база - своим названием.
 * Канал подписан одинаково в тексте и в карточке: «база» для него была бы неверной.
 */
export function sourceLabel(source: SupplierSource, card = false): string {
  if (source === 'web') return WEB_SOURCE_MARK;
  if (source === 'telegram') return TELEGRAM_SOURCE_MARK;
  return card ? CARD_BASE_LABEL : SOURCE_LABELS[source];
}

/**
 * Найденное в интернете вместо недостающего в карточке: город, контакты, сайт - всегда с
 * пометкой «из интернета». Есть данные карточки - пусто (карточка важнее найденного).
 */
export function webPlaceText(entry: Entry): string {
  const city = entry.webEnrichment?.city;
  return placeText(entry) !== '' || city === undefined ? '' : withWebNote(city);
}
export function webContactsText(entry: Entry): string {
  const line = entry.webEnrichment === undefined ? '' : enrichmentContactsLine(entry.webEnrichment);
  return contactsText(entry) !== '' || line === '' ? '' : withWebNote(line);
}
/** Сайт карточки не открылся при проверке: ссылки нет, есть просьба исправить адрес. */
export const SITE_BROKEN_NOTE = 'не открывается, проверьте адрес в карточке';
/** Проверить сайт не удалось (защита от роботов, таймаут): ссылка есть, с пометкой. */
export const SITE_UNCHECKED_NOTE = 'не удалось проверить, открывается ли';

/** Абсолютная ссылка из адреса без схемы («markli.ru» -> «https://markli.ru»). */
function absoluteSite(raw: string): string | undefined {
  const first = raw.trim().split(/[\s,;]+/u)[0] ?? '';
  if (first === '') return undefined;
  const url = ABSOLUTE_URL.test(first) ? first : `https://${first}`;
  return ABSOLUTE_URL.test(url) ? url : undefined;
}

/** Дата проверки для людей: «26.11.2026». */
function checkedDate(iso: string): string {
  const [year = '', month = '', day = ''] = iso.slice(0, 10).split('-');
  return `${day}.${month}.${year}`;
}

/**
 * Сайт поставщика: ссылка и текст для показа. Ссылка из `references` (кандидат из интернета)
 * помечена по `webFields`. Затем сайт карточки (без пометки) и сайт, найденный обогащением
 * (всегда «из интернета»). Проверенный сайт (`siteCheck`): открывается - ссылка; не
 * открывается - сайт карточки без ссылки с просьбой исправить адрес, найденный в интернете не
 * показывается; проверить не удалось - ссылка с пометкой. Без проверки (запись до неё или
 * читатель страниц не настроен) - сайт карточки как записан.
 */
export function siteOf(entry: Entry): { url?: string; text: string } | undefined {
  const reference = entry.references.find((item) => ABSOLUTE_URL.test(item));
  if (reference !== undefined) {
    return { url: reference, text: marked(entry, 'site', reference) };
  }
  const check = entry.siteCheck;
  if (check !== undefined) {
    const fromWeb = check.origin === 'web';
    if (check.status === 'broken') {
      if (fromWeb) return undefined;
      const date = checkedDate(check.checkedAt);
      const site = cardWebNoted(entry, 'website', entry.website ?? check.url);
      return { text: `${site}${DASH}${SITE_BROKEN_NOTE} (${date})` };
    }
    const text = check.status === 'ok' ? check.url : `${check.url} (${SITE_UNCHECKED_NOTE})`;
    // Сайт карточки, записанный из интернета, помечается и после проверки: открывается - не
    // значит, что это сайт этого поставщика.
    const shown = fromWeb ? withWebNote(text) : cardWebNoted(entry, 'website', text);
    return { url: check.url, text: shown };
  }
  if (entry.website !== undefined) {
    const url = absoluteSite(entry.website);
    const text = cardWebNoted(entry, 'website', url ?? entry.website);
    return url === undefined ? { text } : { url, text };
  }
  const found = entry.webEnrichment?.site;
  return found === undefined ? undefined : { url: found, text: withWebNote(found) };
}
/** Предупреждение, если найденное сопоставлено только по названию. */
export function webMatchWarning(entry: Entry): string | undefined {
  return entry.webEnrichment?.match === 'name'
    ? `Данные из интернета: ${ENRICH_NAME_MATCH_NOTE}`
    : undefined;
}

/**
 * Остаток прайса с датой прайса (решение владельца 14.12): дата остатка из файла, без неё дата
 * прайса. Ноль - это ноль. Проверенный на сайте остаток идёт следом, прайсовый не заменяет.
 */
function stockParts(price: MarketPriceSample, forModel: boolean): string[] {
  const site = siteStockText(price, forModel);
  const rest = site === undefined ? [] : [site];
  if (price.stockQuantity === undefined) return [`остаток: ${NO_DATA}`, ...rest];
  const quantity = String(price.stockQuantity).replace('.', ',');
  const day = price.stockDate ?? price.priceDate;
  const own =
    day === undefined
      ? `остаток по прайсу: ${quantity}, дата прайса: ${NO_DATA}`
      : `остаток по прайсу от ${checkedDate(day)}: ${quantity}`;
  return [own, ...rest];
}

/** Что сказал сайт поставщика об остатке; не проверяли - ничего. */
function siteStockText(price: MarketPriceSample, forModel: boolean): string | undefined {
  if (price.siteStock === undefined) return undefined;
  if (price.siteStock === null) return SITE_STOCK_MISSING;
  const detail: WebDetail = { kind: 'stock', ...price.siteStock };
  return `${SITE_STOCK_LABEL}: ${webDetailText(detail, forModel)}`;
}

/** Чужой текст для показа; в тексте для модели ещё скрыты длинные номера и контакты. */
function foreignText(text: string, forModel: boolean): string {
  const plain = plainForeignText(text);
  return forModel ? maskDigitSeries(redactTextRisks(plain)) : plain;
}

/** Сто процентов: база расчёта цены с НДС из цены без НДС и обратно. */
const PERCENT = 100;
/**
 * Дата, на которую берётся ставка, когда дата прайса не известна: позже любой даты таблицы
 * ставок, то есть действующая ставка (`vatRateOn` берёт последнюю начавшуюся).
 */
const LATEST_RATE_DATE = '9999-12-31';

/**
 * Вторая цена артикула по НДС (ТЗ п.9: «цена НДС\без НДС»): у цены с НДС - без НДС, у цены без
 * НДС - с НДС, по общей ставке на дату прайса и с пометкой «расчёт по ставке». Цена «НДС не
 * облагается» и цена без признака второй цены не имеют: угадывать налог нельзя. Тиражи остаются
 * у цены прайса: расчёт - только для основной цены.
 */
export function vatCounterpartText(price: MarketPriceSample, currency: string): string | undefined {
  if (price.vat !== 'included' && price.vat !== 'excluded') return undefined;
  const rate = vatRateOn(price.priceDate ?? LATEST_RATE_DATE);
  if (rate === undefined) return undefined;
  const factor = price.vat === 'included' ? PERCENT / (PERCENT + rate) : (PERCENT + rate) / PERCENT;
  const scaled = {
    amount: roundMoney(price.amount * factor),
    currency,
    unit: price.unit,
    qualifier: price.qualifier,
    max: price.max === undefined ? undefined : roundMoney(price.max * factor),
  };
  const other = price.vat === 'included' ? VAT_NOTES.excluded : VAT_NOTES.included;
  return `${formatPriceWithQualifier(scaled)} ${other} (расчёт по ставке ${rate} %)`;
}

/** Подписи остатка с сайта поставщика. */
export const SITE_STOCK_LABEL = 'на сайте сейчас';
export const SITE_STOCK_MISSING = 'на сайте остаток не найден';
/** Подпись ссылки на карточку артикула на сайте поставщика (поле инструкции, patch-145 п.7). */
export const ARTICLE_LINK_LABEL = 'карточка на сайте';
/** Карточка артикула не найдена: сказано прямо, сайт поставщика остаётся отдельным полем. */
export const ARTICLE_LINK_MISSING = 'ссылка на артикул: нет данных';
/** Пометка цены из прайса в контрактном подборе: это не цена изготовления на заказ. */
export const READY_GOODS_NOTE = 'готовое изделие из прайса';

/** Нужна ли пометка `READY_GOODS_NOTE`: подбирают изготовителей на заказ. */
export function isContractSelection(kind: RequestSupplyKind | undefined): boolean {
  return kind !== undefined && wantedSupplierKinds(kind).product === 'contract';
}

/**
 * Ссылка на карточку артикула. Сотрудник видит адрес целиком; в историю модели идёт только сайт
 * с замаскированными сериями цифр: в пути бывают номера и метки, а модели адрес не нужен - ссылку
 * сотруднику показывает код. Нет ссылки - `ARTICLE_LINK_MISSING` (без догадок).
 */
function articleLinkText(link: string, forModel: boolean): string {
  if (!forModel) return link;
  return maskDigitSeries(cutValue(webDetailHost(link), HOST_MAX_CHARS));
}

/** Как показать артикул. */
export interface ArticleTextOptions {
  description: boolean;
  forModel?: boolean;
  labelChars?: number | undefined;
  /** Контрактный подбор: у цены `READY_GOODS_NOTE`. */
  readyGoods?: boolean;
  /** Между частями артикула; в чате - строки с «•». */
  separator?: string | undefined;
}

/**
 * Артикул готовой продукции (п.9): номер, товар, цена с НДС и без НДС, остаток с датой,
 * описание и ссылка на карточку артикула на сайте поставщика. Чего нет -
 * «нет данных». `currency` - знак (чат) или код валюты (Excel).
 */
export function articleText(
  price: MarketPriceSample,
  currency: string,
  options: ArticleTextOptions,
): string {
  const forModel = options.forModel === true;
  const ready = options.readyGoods === true ? ` (${READY_GOODS_NOTE})` : '';
  const sku =
    price.sku === undefined
      ? `артикул: ${NO_DATA}`
      : `арт. ${forModel ? maskDigitSeries(bbSafe(price.sku)) : bbSafe(price.sku)}`;
  const label = priceLabel(price);
  const name =
    label === undefined
      ? ''
      : `, ${cutValue(foreignText(label, forModel), options.labelChars)}`;
  // Похожий товар по оценке модели и найденное по части слов подписаны, как у цен.
  const rough =
    price.similar === true
      ? ` (${SIMILAR_NOTE})`
      : price.approximate === true
        ? ` ${APPROXIMATE_NOTE}`
        : '';
  const counterpart = vatCounterpartText(price, currency);
  const pair = counterpart === undefined ? '' : ` / ${counterpart}`;
  // Условия цены («от 32 кг») и справка о неподтверждённой цене - как были у «Стоимости».
  const terms = price.note === undefined ? '' : ` (${price.note})`;
  // R34: «цены ориентировочные» из файла видны рядом с ценой, а не только в описании.
  const roughFromFile = isRoughFromFile(price) ? ` (${ROUGH_PRICE_NOTE})` : '';
  const unconfirmed = price.unconfirmed === undefined ? '' : ` (${price.unconfirmed})`;
  const parts = [
    `${sku}${name}: ${priceValueText(price, currency)}${dateNotes(price)}, ` +
      `${vatNote(price.vat)}${pair}${terms}${roughFromFile}${unconfirmed}${rough}${ready}`,
    ...stockParts(price, forModel),
  ];
  if (options.description) {
    const description = foreignText(price.description ?? '', forModel);
    parts.push(`описание: ${description === '' ? NO_DATA : description}`);
  }
  parts.push(
    price.link === undefined
      ? ARTICLE_LINK_MISSING
      : `${ARTICLE_LINK_LABEL}: ${articleLinkText(price.link, forModel)}`,
  );
  return parts.join(options.separator ?? '; ');
}

/** Агент определял вид при шорт-листе и не определил (patch-143, Z6): сомнение, нет признаков. */
export const KIND_UNDETERMINED_TEXT = 'вид не определён';

/**
 * Вид поставщика: из карточки, не указан, не определён агентом (`undetermined` - пометка строки
 * `kindUndetermined`) или карточку не прочитали. Не угадывается.
 */
export function kindsText(
  kinds: readonly SupplierKind[] | undefined,
  undetermined?: boolean | undefined,
): string {
  if (kinds === undefined) return NO_DATA;
  if (kinds.length === 0) return undetermined === true ? KIND_UNDETERMINED_TEXT : 'вид не указан';
  return kinds.map((kind) => SUPPLIER_KIND_LABELS[kind]).join(', ');
}

/**
 * Технология нанесения в заявке не названа: вместо прайса нужной технологии показываются
 * основные технологии поставщика с ценами (п.9, patch-142), и строка говорит об этом прямо.
 */
export const MAIN_TECHNOLOGIES_NOTE = 'технология в заявке не названа, основные технологии';

/** Поля предложений каждого вида по ТЗ (уточнение владельца, patch-188). */
const OFFERING_FIELD_LABELS = {
  contract: [
    'Ориентировочные цены',
    'Описание (материалы и технологии)',
    'Условия выполнения заказов',
  ],
  branding: ['Прайс на нанесение', 'Описание технологии', 'Условия выполнения заказов'],
} as const;

/** Поле предложений: подпись и значения (по одному на предложение). */
export interface OfferingField {
  label: string;
  values: string[];
}

/**
 * Поля предложений одного вида: цены, описание, условия. Пустое - «нет данных» (это поля ТЗ).
 * Название предложения стоит в описании; когда предложений несколько - у каждого значения.
 * Заголовка вида и пояснений, почему пусто, нет. Нанесение без названной технологии -
 * с пометкой, что это основные технологии поставщика. `labelSuffix` различает одинаковые
 * подписи у поставщика двух видов.
 */
export function offeringFields(
  entry: Entry,
  kind: ShortlistOffering['kind'],
  options: {
    description: boolean;
    forModel?: boolean;
    valueChars?: number | undefined;
    limit?: number | undefined;
    labelSuffix?: string | undefined;
  },
): OfferingField[] {
  const own = (entry.offerings ?? []).filter((offering) => offering.kind === kind);
  const shown = own.slice(0, options.limit ?? own.length);
  const value = (text: string | undefined): string => {
    const clean = foreignText(text ?? '', options.forModel === true);
    return clean === '' ? NO_DATA : cutValue(clean, options.valueChars);
  };
  const named = (offering: ShortlistOffering, text: string): string =>
    `${value(offering.name)}: ${text}`;
  const column = (read: (offering: ShortlistOffering) => string): string[] =>
    shown.length === 0 ? [NO_DATA] : shown.map(read);
  const prices = column((offering) => {
    const date =
      offering.date === undefined
        ? ''
        : ` (сведения на ${cutValue(value(offering.date), 40)})`;
    const text = `${value(offering.prices)}${date}`;
    // Без описаний (сжатый показ) название предложения остаётся у цены.
    return shown.length > 1 || !options.description ? named(offering, text) : text;
  });
  const rest = own.length - shown.length;
  // Приписка к последнему значению: отдельный пункт занял бы лишние строки лимита.
  if (rest > 0) prices[prices.length - 1] = `${prices.at(-1) ?? NO_DATA}; и ещё ${rest}`;
  if (kind === 'branding' && entry.technologyMissing === true && shown.length > 0) {
    // Одно предложение - пометка перед ценой, несколько - отдельным первым пунктом.
    if (shown.length > 1) prices.unshift(MAIN_TECHNOLOGIES_NOTE);
    else prices[0] = `${MAIN_TECHNOLOGIES_NOTE}: ${prices[0] ?? NO_DATA}`;
  }
  const [priceLabel, descriptionLabel, termsLabel] = OFFERING_FIELD_LABELS[kind];
  const suffix = options.labelSuffix ?? '';
  return [
    { label: priceLabel, values: prices },
    ...(options.description
      ? [
          {
            label: descriptionLabel,
            values: column((offering) => named(offering, value(offering.description))),
          },
        ]
      : []),
    {
      label: `${termsLabel}${suffix}`,
      values: column((offering) =>
        shown.length > 1
          ? named(offering, value(offering.terms))
          : value(offering.terms),
      ),
    },
  ];
}

/** Значение поля из нескольких пунктов: каждый со своей строки. */
const listValue = (values: readonly string[]): string =>
  values.length > 1 ? `\n${bullets([...values]).join('\n')}` : (values[0] ?? '');

/**
 * Почему предложений этого вида нет. Технология не названа - значит, в карточке нет ни одной
 * технологии нанесения (иначе показаны основные); названа - нет подходящей.
 */
export function noOfferingsText(entry: Entry, kind: ShortlistOffering['kind']): string {
  return kind === 'branding' && entry.technologyMissing === true
    ? `${NO_DATA} (технологий нанесения в карточке нет)`
    : `${NO_DATA} (по запросу в карточке нет)`;
}

/**
 * Пометка поставщика, строки прайса которого модель не проверила (признак `goodsUnchecked`
 * patch-142, решение - `UNCHECKED_GOODS_POLICY`): строк нет, и это сказано прямо, а не «нет
 * данных».
 */
export const GOODS_UNCHECKED_NOTE = 'товары не проверены';
const GOODS_UNCHECKED_TEXT = `${GOODS_UNCHECKED_NOTE}: строки прайса не показаны`;
/** Подпись блока артикулов и его пустого значения у готовой продукции. */
const ARTICLES_LABEL = 'Артикулы';
const NO_ARTICLES_TEXT = `${NO_DATA} (подходящих строк в прайсе нет)`;

/** Артикул для показа и откуда он: прайс базы, Telegram-канал, страница сайта. */
export interface ShownArticle {
  price: MarketPriceSample;
  origin: Origin;
}

/**
 * Артикулы строки (п.9). Отобранные артикулы прайса; их нет, а цены прайса есть - цены прайса:
 * у записей до patch-142 и у поставщика без вида в карточке артикулы не сохранялись, а строки
 * прайса - это и есть артикулы (раньше здесь было «Артикулы: нет данных» рядом с ценами). Нет и
 * их - цены со страницы сайта (веб-кандидат). Товары не проверены - ничего.
 */
export function shownArticles(entry: Entry): ShownArticle[] {
  if (entry.goodsUnchecked === true) return [];
  const articles = entry.articles ?? [];
  const base = articles.length > 0 ? articles : (entry.prices ?? []);
  const all = shownPricesOf(entry, base).map(({ price, origin }) => ({
    price,
    origin: origin === 'base' ? undefined : origin,
  }));
  // Главная цена - первая (`shownPricesOf`); цены другой группы показываются, только когда главной
  // оказалась цена сайта (`webPriceLead`): база идёт после неё. Иначе показан один источник.
  if (entry.webPriceLead === true && all.some((item) => item.origin === 'web')) return all;
  const own = all.filter((item) => item.origin !== 'web');
  return own.length > 0 ? own : all;
}

/** Артикул текстом с пометкой источника (цена со страницы - «ИЗ ИНТЕРНЕТА»). */
export function shownArticleText(
  article: ShownArticle,
  currency: string,
  options: ArticleTextOptions,
): string {
  // Пометка - только о строке прайса: цены со страницы и из канала подписаны своим источником.
  const readyGoods = options.readyGoods === true && article.origin === undefined;
  return noted(article.origin, articleText(article.price, currency, { ...options, readyGoods }));
}

/**
 * Значение блока артикулов, когда строк нет: товары не проверены - так и сказано; у готовой
 * продукции - «нет данных»; у других видов блока нет (`undefined`).
 */
export function noArticlesText(entry: Entry): string | undefined {
  if (entry.goodsUnchecked === true) return GOODS_UNCHECKED_TEXT;
  return entry.kinds?.includes('stock') === true ? NO_ARTICLES_TEXT : undefined;
}

/** Подпись строки-предупреждения в карточке. */
const ALERT_LABEL = 'Внимание';
/** Подпись пометки о сокращённой строке в карточке. */
const SHORTENED_LABEL = 'Полнота';
/** Виды с предложениями карточки, в порядке показа. */
const OFFERING_KINDS = ['contract', 'branding'] as const;
/** Виды с предложениями и подписи их столбцов в файле. */
export const OFFERING_LABELS = [
  ['contract', 'Контрактная продукция'],
  ['branding', 'Нанесение'],
] as const;
/** Подпись поля с найденным на сайтах и подписи его частей. */
export const FOUND_LABEL = 'Найдено в интернете';
const FOUND_LABELS = [
  ['stock', 'готовая продукция'],
  ['contract', 'контрактная продукция'],
  ['branding', 'нанесение'],
  // patch-160: описания артикула нет в прайсе - цитата с карточки товара на сайте поставщика.
  ['article', 'описание артикула'],
  ['product', 'товар на сайте'],
] as const;
/** Подпись ссылки на сайт. */
const SITE_LABEL = 'Сайт';
/** Подпись причины выбора поставщика. */
const REASON_LABEL = 'Почему в списке';
/** Подписи источников в карточке. */
const CARD_BASE_LABEL = 'из базы';
/**
 * Пометка строки поставщика, которого назвал сотрудник: он добавлен вне ранжирования, и
 * менеджер должен видеть, почему он в списке (возможно, не самый дешёвый).
 */
export const NAMED_BY_MANAGER_NOTE = 'вы указали';
/** Пометка названного поставщика, у которого в карточке статус «не работаем». */
export const NAMED_INACTIVE_NOTE = 'карточка: не работаем, добавлен по вашему указанию';

/**
 * Хвост заголовка строки: пометка названного поставщика и «товары не проверены» (видна сразу,
 * не только в блоке артикулов); у остальных пусто.
 */
function namedNote(entry: Entry): string {
  const unchecked = entry.goodsUnchecked === true ? ` · ${GOODS_UNCHECKED_NOTE}` : '';
  if (entry.namedInactive === true) return ` · ${NAMED_INACTIVE_NOTE}${unchecked}`;
  return `${entry.namedByManager === true ? ` · ${NAMED_BY_MANAGER_NOTE}` : ''}${unchecked}`;
}
/**
 * Чьё место держит отнесение к локации: по данным базы (город или адрес без пометки) локация
 * не находится, а по полному месту - находится, тогда это место из интернета либо из канала
 * (`undefined` - отнесение по своим данным). Правила выбора города или адреса те же, что в
 * `matchesLocation`.
 */
function locationOrigin(entry: Entry, location: string): Origin {
  const { city, address } = entry;
  const cityOwn = city !== undefined && originOf(entry, 'city') === undefined;
  // Адрес считается, только когда города нет вовсе (ни своего, ни найденного обогащением).
  const addressOwn =
    city === undefined &&
    entry.webEnrichment?.city === undefined &&
    address !== undefined &&
    originOf(entry, 'address') === undefined;
  const own = cityOwn ? { city } : addressOwn ? { address } : {};
  if (!matchesLocation(entry, location) || matchesLocation(own, location)) return undefined;
  if (city !== undefined) return originOf(entry, 'city');
  if (entry.webEnrichment?.city === undefined && address !== undefined) {
    return originOf(entry, 'address');
  }
  // Место нашло обогащение карточки базы: оно всегда из интернета.
  return 'web';
}

/** Хвост заголовка с локацией, к которой отнесён поставщик (если приоритет локации применялся). */
function locationNote(entry: Entry): string {
  const { locationGroup, placeNote } = entry;
  // Место не подтверждено при названной локации - честная пометка вместо локации.
  if (placeNote !== undefined) return ` · ${placeNote}`;
  if (locationGroup === undefined) return '';
  const shown = noted(locationOrigin(entry, locationGroup), locationGroup);
  return ` · локация: ${shown}`;
}
/** Абсолютная ссылка: только такая годится как «Сайт» (в `references` бывают и id документов). */
const ABSOLUTE_URL = /^https?:\/\/\S+$/u;

/** Строка карточки поставщика. */
interface EntryField {
  /** Подпись в тексте и в карточке (`Срок`); у предупреждения в тексте пустая. */
  label: string;
  cardLabel: string;
  value: string;
  tone?: 'primary' | 'alert' | 'secondary' | undefined;
  /** Абсолютная ссылка для кликабельного значения. */
  link?: string | undefined;
}

/**
 * Поля одного поставщика строго по ТЗ п.9 (01.12.2026; patch-142): общие - срок поставки и
 * контакты всегда (пустое - «нет данных»), вид, затем по виду: артикулы готовой продукции
 * (номер, цена с НДС и без НДС, остаток, описание), контрактная продукция и нанесение
 * (цены, описание, условия), найденное на сайтах, «почему в списке», сайт и предупреждения.
 * «Стоимость», «Рейтинг» и «Город» из строки убраны (владелец 08.12): цены - в артикулах и
 * предложениях, рейтинг остаётся в порядке списка и в карточке, город - в карточке. Ссылки на
 * карточку нет: карточки отдаются файлом. Единый источник для текстового отката и карточек
 * чата: они не расходятся.
 */
const FILE_LABEL = 'Файл';
const SITE_PROOF_LABEL = 'На сайте поставщика';
const ORIGIN_NOTE_LABEL = 'Основание';

function entryFields(entry: Entry, show: ShowOptions): EntryField[] {
  const { view, moreInFile, forModel } = show;
  const fields: EntryField[] = [];
  const add = (label: string, value: string, extra: Partial<EntryField> = {}): void => {
    const empty = value.trim() === '' || value === NO_DATA;
    // Пустое значение всегда приглушено.
    fields.push({
      label,
      cardLabel: label,
      ...extra,
      value: empty ? NO_DATA : value,
      ...(empty ? { tone: 'secondary' as const } : {}),
    });
  };
  // Пометка «файла прайса нет на диске» при обрезке остаётся целиком (решение D9).
  const required = (text: string): string =>
    view.requiredChars === undefined
      ? text
      : cutKeepingSourceNotes(text, view.requiredChars, cutValue);
  // R18: строка из файла-раздела: основание определения поставщика и файл отдельными строками.
  if (entry.fileOrigin !== undefined) {
    const note = fileOriginHeading(entry.fileOrigin).note;
    if (note !== undefined) add(ORIGIN_NOTE_LABEL, note);
    // Только имя файла: в полном пути бывают фамилии сотрудников; файл - кнопкой под списком.
    add(FILE_LABEL, entry.fileOrigin.file.split('/').at(-1) ?? entry.fileOrigin.file);
  }
  // D22: товар найден на сайте самого поставщика - цитата и ссылка (готовый текст поиска).
  if (entry.siteProofNote !== undefined) add(SITE_PROOF_LABEL, entry.siteProofNote);
  add('Срок', required(leadTimeText(entry, forModel, '\n')));
  add('Контакты', required(contactsText(entry) || webContactsText(entry)));
  add('Вид', kindsText(entry.kinds, entry.kindUndetermined));
  // Задача 201: метка связи с Битриксом (только у поставщиков из базы, чью карточку прочитали).
  if (entry.inBitrix !== undefined) {
    add(
      BITRIX_LABEL,
      entry.inBitrix ? 'в Битрикс24' : 'нет в Битрикс24',
      entry.bitrixUrl === undefined ? {} : { link: entry.bitrixUrl },
    );
  }
  const kinds = entry.kinds ?? [];
  // Артикулы - у готовой продукции, а строки прайса - у любого поставщика: это его товары с
  // ценами, и без «Стоимости» они иначе пропали бы из строки.
  const articles = shownArticles(entry);
  const noArticles = noArticlesText(entry);
  if (articles.length === 0 && noArticles !== undefined) {
    add(ARTICLES_LABEL, noArticles, entry.goodsUnchecked === true ? { tone: 'alert' } : {});
  }
  articles.slice(0, view.articles).forEach((article, index) => {
    // Ссылка на карточку артикула делает строку артикула кликабельной (patch-145 п.7).
    const link = article.price.link;
    add(
      `Артикул ${index + 1}`,
      shownArticleText(article, currencySign(article.price.currency), {
        description: view.descriptions,
        forModel,
        labelChars: view.valueChars,
        readyGoods: show.readyGoods === true,
        // В сжатом показе (без описаний) - в строку: каждый знак в счёт предела.
        separator: view.descriptions ? '\n• ' : '; ',
      }),
      link === undefined ? {} : { link },
    );
  });
  const restArticles = articles.length - view.articles;
  if (restArticles > 0) {
    // Скрытые в чате артикулы с пометкой «файла прайса нет на диске» (D9) не теряют её: в файле
    // она у каждой цены, а здесь - у части, и менеджер видит это, не открывая файл.
    const hiddenNote = priceSourceNote(
      worstSourceState(articles.slice(view.articles).map((hidden) => hidden.price.sourceState)),
    );
    add(
      'Ещё артикулов',
      `${restArticles}${moreInFile ? ` ${IN_FILE_NOTE}` : ''}` +
        (hiddenNote === undefined ? '' : `; у части: ${hiddenNote}`),
    );
  }
  const offeringKinds = OFFERING_KINDS.filter((kind) => kinds.includes(kind));
  for (const kind of offeringKinds) {
    // Одинаковые подписи у двух видов различаются названием вида.
    const labelSuffix =
      offeringKinds.length > 1 ? ` (${SUPPLIER_KIND_LABELS[kind]})` : undefined;
    const groups = offeringFields(entry, kind, {
      description: view.descriptions,
      forModel,
      valueChars: view.valueChars,
      limit: view.offerings,
      labelSuffix,
    });
    for (const group of groups) add(group.label, listValue(group.values));
  }
  const found = foundOnSites(entry, forModel);
  if (found.length > 0) {
    const shown = found.slice(0, view.found);
    const rest = found.length - shown.length;
    const more = rest > 0 ? [`ещё ${rest}${moreInFile ? ` ${IN_FILE_NOTE}` : ''}`] : [];
    add(FOUND_LABEL, listValue([...shown, ...more]));
  }
  const terms = siteTermsParts(entry, { forModel });
  const [firstTerm] = terms;
  if (firstTerm !== undefined && view.hideTerms === true) {
    add(SITE_TERMS_LABEL, moreInFile ? IN_FILE_NOTE : SHORTENED_NOTE);
  } else if (firstTerm !== undefined) {
    const text = listValue(terms.map((part) => part.text));
    add(SITE_TERMS_LABEL, text, forModel ? {} : { link: firstTerm.url });
  }
  // «Почему в списке» собирает код после обогащения (`reason`, пометки источника - у частей).
  // У прежних записей её нет или она сравнивала цену со средней: собирается по данным строки.
  // Фраза модели ранжирования не показывается: в ней могла быть и средняя цена, и оценка.
  add(REASON_LABEL, required(entry.reason ?? shortlistReasonText(entry, false)));
  const site = siteOf(entry);
  if (site !== undefined) {
    add(SITE_LABEL, site.text, site.url === undefined ? {} : { link: site.url });
  }
  const matchWarning = webMatchWarning(entry);
  if (matchWarning !== undefined) add('', matchWarning, { tone: 'alert', cardLabel: ALERT_LABEL });
  if (view !== FULL_VIEW) {
    add('', moreInFile ? SHORTENED_IN_FILE_NOTE : SHORTENED_NOTE, {
      tone: 'secondary',
      cardLabel: SHORTENED_LABEL,
    });
  }
  // Пометок «не проверено» и «нет контактов» в шорт-листе нет (решение владельца
  // 28.10): письмо по шаблону составляется и без контакта, контакты часто находит обогащение.
  return fields;
}

/** Заголовок строки: у строки из файла-раздела - по определению поставщика файла (R18). */
function entryTitle(entry: Entry): string {
  return entry.fileOrigin === undefined ? entry.name : fileOriginHeading(entry.fileOrigin).title;
}

/** Строки одного поставщика (текстовый откат): заголовок и заполненные поля. */
export function entryLines(
  entry: Entry,
  index: number,
  show: ShowOptions = DEFAULT_SHOW,
): string[] {
  const sources = entry.sources.map((source) => sourceLabel(source)).join(', ');
  const notes = `${namedNote(entry)}${locationNote(entry)}`;
  const header = `${bold(`${index + 1}. Поставщик: ${entryTitle(entry)}`)} (${sources})${notes}`;
  const body = entryFields(entry, show).map((field) => {
    // Пункты многострочного значения стоят с отступом под своей подписью.
    // В текстовом откате кликабельной ссылки нет: адрес компании Битрикса идёт в самой строке.
    const shown =
      field.label === BITRIX_LABEL && field.link !== undefined
        ? `${field.value}: ${field.link}`
        : field.value;
    const value = shown.replaceAll('\n', '\n     ');
    if (field.label === '') return `   ${value}`;
    return `   ${field.label}:${value.startsWith('\n') ? '' : ' '}${value}`;
  });
  return [header, ...body];
}

/** Квадратные скобки в тексте поставщика (из интернета) не должны стать BB-кодами портала. */
function bbSafe(text: string): string {
  return text.replaceAll('[', '(').replaceAll(']', ')').replaceAll('**', '');
}

/**
 * Карточка поставщика для чата: строка `[B]N. Имя[/B] · источник`, таблица-ROW из заполненных
 * полей (цена - акцентом, предупреждения - красным, сайт - ссылкой). Строит код: контакты в
 * модель не уходят.
 */
export function entryCardBlocks(
  entry: Entry,
  index: number,
  show: ShowOptions = DEFAULT_SHOW,
): ChatBlock[] {
  const sources = entry.sources.map((source) => sourceLabel(source, true)).join(', ');
  const rows: ChatBlockRow[] = entryFields(entry, show).map((field) => ({
    name: field.cardLabel,
    value: bbSafe(field.value),
    ...(field.tone === undefined ? {} : { tone: field.tone }),
    ...(field.link === undefined ? {} : { link: field.link }),
  }));
  return [
    {
      kind: 'message',
      text:
        `[B]${index + 1}. ${bbSafe(entryTitle(entry))}[/B] · ${sources}${namedNote(entry)}` +
        bbSafe(locationNote(entry)),
    },
    { kind: 'grid', rows },
  ];
}

/** Показ поставщиков одного сообщения. */
export interface ShownSuppliers {
  /** Текст: поставщики разделены пустой строкой, по ней портал режет длинное сообщение. */
  text: string;
  /** Тот же текст для истории модели: чужие тексты замаскированы. */
  modelText: string;
  blocks: ChatBlock[];
  /** Показано не всё: строка сокращена или артикулов больше, чем показывается в чате. */
  shortened: boolean;
}

/** Самый полный вид строки, который укладывается в предел текста поставщика. */
function viewThatFits(
  entry: Entry,
  index: number,
  moreInFile: boolean,
  readyGoods: boolean,
): EntryView {
  const fits = (view: EntryView): boolean =>
    entryLines(entry, index, { view, moreInFile, forModel: false, readyGoods }).join('\n')
      .length <= SUPPLIER_TEXT_MAX_CHARS;
  return ENTRY_VIEWS.find(fits) ?? ENTRY_VIEWS[ENTRY_VIEWS.length - 1] ?? FULL_VIEW;
}

/** Собрать показ поставщиков; `offset` - сколько строк показано раньше (номера сквозные). */
export function showSuppliers(
  entries: readonly Entry[],
  offset: number,
  moreInFile: boolean,
  supplyKind?: RequestSupplyKind | undefined,
): ShownSuppliers {
  const readyGoods = isContractSelection(supplyKind);
  const items = entries.map((entry, position) => {
    const index = offset + position;
    return { entry, index, view: viewThatFits(entry, index, moreInFile, readyGoods) };
  });
  const textOf = (forModel: boolean): string =>
    items
      .map(({ entry, index, view }) =>
        entryLines(entry, index, { view, moreInFile, forModel, readyGoods }).join('\n'),
      )
      .join('\n\n');
  return {
    text: textOf(false),
    modelText: textOf(true),
    blocks: items.flatMap(({ entry, index, view }): ChatBlock[] => [
      ...entryCardBlocks(entry, index, { view, moreInFile, forModel: false, readyGoods }),
      { kind: 'delimiter' },
    ]),
    shortened: items.some(
      ({ entry, view }) =>
        view !== FULL_VIEW || shownArticles(entry).length > SHORTLIST_ARTICLES_IN_CHAT,
    ),
  };
}

/** Сколько недостающих сведений заявки называется в строке под шорт-листом (не больше). */
const MAX_REMINDER_ITEMS = 3;
/** Начало и конец строки напоминания: текст фиксирован, меняется только перечень. */
const REMINDER_LEAD = 'Для точного письма поставщику можно добавить:';
const REMINDER_TAIL =
  'Можно не добавлять: письмо будет по имеющимся данным; отправляете его вы.';

/** Короткая подпись поля без пояснений после двоеточия или тире («Образец: да/нет»). */
function reminderItem(label: string): string {
  const short = (label.split(':')[0] ?? label).split(' — ')[0]?.trim() ?? label;
  // Нижний регистр в середине фразы, кроме аббревиатур («НДС»).
  const second = short.charAt(1);
  const abbreviation =
    second !== '' && second === second.toUpperCase() && second !== second.toLowerCase();
  return abbreviation ? short : short.charAt(0).toLowerCase() + short.slice(1);
}

/**
 * Строка о недостающем в заявке под шорт-листом. Собирается кодом из подписей полей формы, а не
 * моделью: модель дописывала выдуманные нормы по материалам и обещала, что «запросы пойдут сами»
 * (запросы поставщикам не отправляются, письмо отправляет сотрудник). Только то, чего не хватает
 * в заявке, максимум три пункта; нечего добавлять - строки нет.
 */
export function missingReminderLine(missing: readonly { label: string }[]): string | undefined {
  const items = [...new Set(missing.map((item) => reminderItem(item.label)))].slice(
    0,
    MAX_REMINDER_ITEMS,
  );
  if (items.length === 0) return undefined;
  return `${REMINDER_LEAD} ${items.join(', ')}. ${REMINDER_TAIL}`;
}
