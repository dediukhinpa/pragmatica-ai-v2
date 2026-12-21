import { MastraAgentRuntime } from '@business-ai/adapters';
import type {
  AgentDeclaration,
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentRunSpec,
  AgentRuntime,
  AnyToolDefinition,
  SystemContextBlock,
} from '@business-ai/core';
import { isServiceRequestText } from '../agents/order-calc/digest-switch';
import { workbookOfThread } from './model-failure-salvage';
import { openDirectTurn, setExcuseMatcher } from './direct-tool-call';
import { clearDuplicateRetry, markDuplicateRetry } from '../shortlist-reshow';
import { lastSendOf, transferTallyOf } from './site-budget-guard';
import {
  REFINE_FAIL_TEXT,
  REFINE_FAMILY_ID,
  clearRefineRetry,
  markRefineRetry,
} from './refine-rebuild';

/**
 * Страховка от итога инструмента без вызова инструмента (patch-154), для всех агентов.
 *
 * Бой: «найди поставщиков по кружкам с логотипом, 300шт для базы» - модель за один шаг без
 * вызова `findSuppliersForBase` переписала концовку прошлого ответа из истории треда («Показала
 * 4 новых кандидата; 15 компаний уже есть в базе…») с выдуманными числами. Выбора инструмента
 * (`tool_choice`) в платформе нет, а node_modules не правим, поэтому:
 * 1. обёртки инструментов (`wrapDeclaration`) отмечают, какие инструменты звались в ходе треда;
 * 2. обёртка рантайма (прототип `MastraAgentRuntime`, как `empty-reply-guard.ts`) в конце хода
 *    сотрудника сверяет итог: текст похож на итог семейства инструментов, а ни один из них в
 *    ходе не звался - итог не отдаётся; ход повторяется ОДИН раз с системным блоком-принуждением
 *    («вызови инструмент, прошлые ответы не пересказывай»); повтор снова без вызова - сотруднику
 *    честное «не получилось», а не выдуманные числа.
 * patch-157: признаков по тексту мало (бой 05:57: «новых подходящих нет» прошло). Если реплика
 * сотрудника ПРОСИТ инструмент (`required`: «для базы», «повторно» по списку базы), а он не
 * звался - подделка при любом тексте; после повтора с принуждением без вызова - отказ всегда.
 * Признаки - утверждения с числами о сделанной работе («показала 4 новых кандидата», «из 21
 * сравнённого кандидата»), а не слова темы: справка «как завести поставщика» не срабатывает.
 * Не трогаются: дочерние ходы, плановые запуски, приостановка, ход, законченный инструментом.
 * Патч 73 (бой site/2508: модель копирует прошлый итог из истории): ход с вложениями или явной
 * просьбой про файл получает блок «прошлые итоги не относятся»; повторов до двух (если хватает
 * времени хода), каждый БЕЗ истории (`sessionStartTurn`) и с блоком фактов из кода (реплики
 * сотрудника, файлы, строка продолжения переноса). Отложено (решение владельца): чистка
 * отвергнутых ответов в хранилище треда - они остаются в истории следующих ходов.
 * Ограничение: повтор пишет в историю треда реплику сотрудника второй раз (платформа хранит
 * историю сама); первый, выдуманный ответ сотруднику не уходит.
 */

/** Событие журнала: итог без вызова инструмента пойман (семейство и попытка). */
export const TOOL_SUMMARY_FAKE_EVENT = 'tool_summary_without_call';

/** Событие журнала: не удалось прочитать признаки просьбы до хода (ход идёт без принуждения). */
export const REQUIRED_FAILED_EVENT = 'tool_summary_required_failed';

/** Семейство инструментов и признаки его итога в тексте модели. */
export interface ToolSummaryFamily {
  /** Короткое имя для журнала. */
  id: string;
  /**
   * Инструменты, вызов любого из которых оправдывает такой итог; `any` - любой инструмент хода
   * (общие утверждения «файл отправлен», «письмо ушло»: их дают разные инструменты).
   */
  tools: readonly string[] | 'any';
  /** Признаки итога (по тексту в нижнем регистре, «ё» -> «е»). */
  patterns: readonly RegExp[];
  /**
   * Свой признак вместо `patterns` (по тексту в нижнем регистре, «ё» -> «е»). Для семейства
   * `unconditional` вызовы хода итог не оправдывают: он подделка всегда, когда признак есть.
   */
  detect?: ((text: string) => boolean) | undefined;
  /** Итог не оправдывается никакими вызовами хода (обещание без действия). */
  unconditional?: boolean | undefined;
  /**
   * Семейство касается только агента, у которого есть хоть один из `tools`: у остальных такой
   * текст (например, «пришлите шаблон» у агента документов) законен.
   */
  onlyWithTools?: boolean | undefined;
  /** Системный блок повтора: что вызвать. */
  forceText: string;
  /** Сколько повторов даётся до честного отказа (нет поля - `RETRY_LIMIT`). */
  retryLimit?: number | undefined;
  /** Сотруднику, если и повтор без вызова. */
  failText: string;
  /**
   * Просит ли реплика сотрудника тему семейства (по тексту в нижнем регистре, «ё» -> «е»).
   * Бой 16.12: вопрос «есть ли у ИНН ещё юрлица» не про контакты, но в ответе мелькнули маски
   * контактов, и сотруднику ушло «Не получилось показать контакты». Если семейство задано, а
   * реплика его темы не просит, повтор без вызова допустим, когда признаков подделки в нём
   * больше нет (вызывать инструмент незачем), а отказ - `failTextOffTopic`.
   */
  asked?: ((request: string) => boolean) | undefined;
  /** Сотруднику, если реплика не по теме семейства, а повтор всё ещё с признаками подделки. */
  failTextOffTopic?: string | undefined;
  /**
   * Семейство ловится только на реплику, для которой признак истинен (по тексту реплики в нижнем
   * регистре, «ё» -> «е»): текст ответа сам по себе законен для других реплик («что с заявкой»).
   */
  whenAsked?: ((request: string) => boolean) | undefined;
}

/** Id семейства отговорки «список уже собран». */
const DUPLICATE_FAMILY_ID = 'shortlist_duplicate';

/** Реплика - самостоятельная просьба о подборе: глагол просьбы и тема, без «ещё» и отказов. */
const PICK_VERB_RE = /(?:собери|найди|подбери|сделай|составь|покажи|дай|нуж(?:ен|н[аоы]))/u;
const PICK_TOPIC_RE = /(?:шорт-?\s?лист|шортлист|подбор|поставщиков)/u;
const PICK_LEADING_TOPIC_RE = /^\s*(?:шорт-?\s?лист|шортлист|подбор)/u;
const PICK_EXCLUDE_RE = new RegExp(
  String.raw`(?:(?<!\p{L})ещ[её](?!\p{L})|не\s+подход|отклон|исключ|убер|берем|возьмем|` +
    String.raw`что\s+с\s+заявк|досье|контакт|письм|запрос\p{L}*\s+(?:поставщик|кп)|подготов|` +
    String.raw`карточк|презентац|завед|какой\s+(?:список|шорт)|почему|\?)`,
  'u',
);

function isStandalonePickRequest(request: string): boolean {
  // Без глагола тоже просьба, если реплика начинается с темы: «шорт-лист вязаных изделий».
  const asks = PICK_VERB_RE.test(request) || PICK_LEADING_TOPIC_RE.test(request);
  return asks && PICK_TOPIC_RE.test(request) && !PICK_EXCLUDE_RE.test(request);
}

/** Число словами не ловим: модель пишет итоги инструментов цифрами (как в их ответах). */
const COUNT = String.raw`\d+`;
/**
 * «Я отправила / отправлял»: первое лицо прошедшего времени. «Вы отправили / прислали» - действие
 * сотрудника, его не ловим (окончание «-ли» отсечено).
 */
const SENT_BY_ME = String.raw`(?:(?:отправ|высл|направ)ила?|(?:отправля|высыла)ла?)(?!\p{L})`;

/**
 * Обещание действия в конце хода (решение 15.12, бой: «проверю структуру заново» - и ход
 * кончился без вызова). Глаголы первого лица будущего времени и «сейчас <делаю>».
 */
const PROMISE_VERB =
  String.raw`(?:проверю|перепроверю|посмотрю|перечитаю|прочитаю|открою|заполню|сделаю|` +
  String.raw`подготовлю|соберу|найду|запишу|выполню|займусь|попробую|разберусь|пересоберу|` +
  String.raw`загляну|вызову|повторю|исправлю|уточню|сверю|продолжу|приступлю)`;
const PROMISE_PRESENT = String.raw`(?:сейчас|теперь|заново)\s+(?:\p{L}+\s+){0,2}?` +
  String.raw`(?:проверя|перепроверя|смотр|перечитыва|открыва|заполня|дела|пробу)ю`;
const PROMISE_RE = new RegExp(
  String.raw`(?<!\p{L})(?:${PROMISE_VERB}|приступаю|начинаю)(?!\p{L})|${PROMISE_PRESENT}`,
  'u',
);
/** Условие или просьба к сотруднику: обещание зависит от него, это не пустое обещание. */
const PROMISE_CONDITION_RE = new RegExp(
  String.raw`(?<!\p{L})(?:если|после|когда|как\s+только|пока|подтвердите|пришлите|напишите|` +
    String.raw`скажите|ответьте|уточните|дайте|жду)(?!\p{L})`,
  'u',
);

/** Последнее предложение текста (по знакам конца и переносам строки), без пробелов по краям. */
function lastSentence(text: string): { sentence: string; question: boolean } {
  const trimmed = text.trim();
  const parts = trimmed.split(/(?<=[.!?…])\s+|\n+/u).filter((part) => part.trim() !== '');
  const sentence = (parts[parts.length - 1] ?? '').trim();
  return { sentence, question: trimmed.endsWith('?') || sentence.endsWith('?') };
}

/**
 * Ход кончается обещанием действия без вопроса к сотруднику. Смотрим только последнее
 * предложение: промежуточное «проверю» в отчёте о сделанном - не обещание.
 */
export function endsWithPromise(text: string): boolean {
  const { sentence, question } = lastSentence(text);
  if (question || sentence === '') return false;
  if (PROMISE_CONDITION_RE.test(sentence)) return false;
  return PROMISE_RE.test(sentence);
}

/** Реплика просит контакты (почта, телефон, связаться): тогда их показывает инструмент. */
const CONTACTS_ASKED_RE =
  /контакт|телефон|(?<!\p{L})тел(?!\p{L})|почт|e-?mail|емейл|имейл|мейл|связат|связь|позвон|crm/u;

/** Спрашивает ли реплика (нижний регистр, «ё» -> «е») про контакты поставщика. */
export function asksContacts(request: string): boolean {
  return CONTACTS_ASKED_RE.test(request);
}

/** Глаголы продолжения работы в вопросе «загружать ли оставшиеся». */
const CONTINUE_VERB =
  String.raw`(?:загруж|загруз|догруж|догруз|продолж|перенес|перенос|заполн|записа|добав|довед)`;
const REMAINING_WORD = String.raw`(?:остав|остальн|оставш)\p{L}*`;
/** Предмет вопроса: позиции, строки, товары или число («~170»). */
const REMAINING_SUBJECT = String.raw`(?:позици|строк|товар|артикул|штук|\d)`;
const REMAINING_QUESTION_RE = new RegExp(
  String.raw`(?:${CONTINUE_VERB}\p{L}*[^.?!\n]{0,60}?${REMAINING_WORD}[^.?!\n]{0,40}?` +
    String.raw`${REMAINING_SUBJECT}|${REMAINING_WORD}[^.?!\n]{0,40}?${REMAINING_SUBJECT}` +
    String.raw`[^.?!\n]{0,60}?${CONTINUE_VERB})`,
  'u',
);

/**
 * Ход кончается вопросом «загружать ли оставшиеся позиции» (бой .51: заполнено 30 из ~200, модель
 * спросила про остальные ~170). Просьба заполнить шаблон из файла - это все позиции, без вопроса.
 * Смотрим вопросительные предложения: «остальные колонки оставить пустыми?» не срабатывает
 * (нет предмета «позиции, строки, число» рядом с глаголом продолжения).
 */
export function asksAboutRemaining(text: string): boolean {
  const sentences = text.split(/(?<=[.!?…])\s+|\n+/u);
  return sentences.some((part) => part.trim().endsWith('?') && REMAINING_QUESTION_RE.test(part));
}

/**
 * Отказ «пришлите шаблон» без попытки открыть книгу (бой site/1952, 16.12: «это не шаблон,
 * пришлите шаблон» через полчаса после отправки файла, в журнале ни одного вызова).
 */
const TEMPLATE_REFUSAL_PATTERNS: readonly RegExp[] = [
  /это\s+не\s+(?:тот\s+)?шаблон/iu,
  /(?:пришлит|отправьт|загрузит|скиньт|вышлит|приложит)\p{L}*[\s,]+(?:\p{L}+[\s,]+){0,3}?шаблон/iu,
  /не\s+вижу\s+(?:\p{L}+\s+){0,2}?(?:шаблон|файл)/iu,
];

/** Семейства итогов проекта. Признаки сняты с реальных итогов (сообщения кода и ответы модели). */
export const TOOL_SUMMARY_FAMILIES: readonly ToolSummaryFamily[] = [
  {
    id: 'discovery',
    // patch-155: «ещё в интернете» (showMoreSuppliers, source='web') честно отвечает «нашла N
    // новых поставщиков» тем же оборотом - это итог инструмента, а не подделка.
    tools: ['findSuppliersForBase', 'prepareDiscoveredSupplierCards', 'showMoreSuppliers'],
    patterns: [
      // «Показала 4 новых кандидата», «нашёл 6 кандидатов для базы», «найдено 3 поставщика».
      new RegExp(
        String.raw`(?:показал|нашел|нашла|нашли|найден)\p{L}*\s+${COUNT}\s+(?:нов\p{L}*\s+)?` +
          String.raw`(?:кандидат|поставщик|компани)`,
        'u',
      ),
      // patch-166 (H): признаки «уже есть в базе», «новых нет», «уже показал» и «все в базе»
      // сняты. Это обычные честные ответы и вне поиска («все позиции прайса уже есть в базе»,
      // «новых компаний в договоре нет»), и страховка брала их за подделку. Выдумку «новых нет»
      // в ответ на просьбу «для базы» / «повторно» ловит `required` при любом тексте (patch-157);
      // здесь остаётся только итог с выдуманным числом найденных.
    ],
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём итог поиска для базы без вызова ' +
      'findSuppliersForBase. Кандидатов, числа и «заведи N» даёт только инструмент. Сейчас ' +
      'вызови findSuppliersForBase по реплике сотрудника; ответы из истории не пересказывай.',
    failText:
      'Не получилось выполнить поиск поставщиков для базы. Повторите, пожалуйста, запрос.',
  },
  {
    // .82 (S6.3): код прочитал реплику как уточнение текущей заявки (справка «пересобери
    // подбор»), а модель позвала посторонний инструмент и пересказала старый список. Признаков
    // по тексту нет: обязательность задаёт `required` (свежее уточнение). Повтор один: первым
    // ход отдаётся коду (пересбор вызовами инструментов), без прямого вызова - принуждением.
    id: REFINE_FAMILY_ID,
    tools: ['buildShortlist'],
    patterns: [],
    retryLimit: 1,
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: сотрудник уточнил ТЕКУЩУЮ заявку, а ' +
      'подбор не пересобран (buildShortlist не вызывался). Поиск файлов диска пересбор не ' +
      'заменяет. Сейчас вызови поиск по заявке из справки и buildShortlist по её requestId, ' +
      'покажи НОВЫЙ список; прежний список не пересказывай.',
    failText: REFINE_FAIL_TEXT,
  },
  {
    id: 'shortlist',
    tools: ['buildShortlist', 'askManagerToChoose', 'showMoreSuppliers'],
    patterns: [
      // «из 21 сравнённого кандидата», «из 12 сравненных».
      new RegExp(String.raw`из\s+${COUNT}\s+сравненн`, 'u'),
      // «собрала шорт-лист из 5 поставщиков», «подготовил шорт-лист: 4 поставщика».
      new RegExp(
        String.raw`(?:собрал|подготовил|составил)\p{L}*\s+шорт-лист[^.\n]{0,40}?${COUNT}`,
        'u',
      ),
    ],
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём шорт-лист без вызова ' +
      'buildShortlist. Шорт-лист, числа и цены даёт только инструмент. Сейчас вызови нужные ' +
      'инструменты заявки (поиск, buildShortlist); ответы из истории не пересказывай.',
    failText: 'Не получилось собрать шорт-лист. Повторите, пожалуйста, запрос.',
  },
  {
    // Бой 15.12 12:44 и 17.12 18:39 (order/60, order/2508): тот же запрос второй раз - «у вас уже
    // есть активная заявка» / «шорт-лист уже собран и показан выше» без единого вызова.
    // Каждая просьба о подборе - новая заявка (промпт заказов).
    id: DUPLICATE_FAMILY_ID,
    tools: ['buildShortlist', 'askManagerToChoose', 'showMoreSuppliers'],
    patterns: [
      /(?:шорт-?\s?лист|список|подбор)[^.\n]{0,40}?уже\s+(?:собран|показан|готов)/u,
      new RegExp(
        String.raw`(?:шорт-?\s?лист|список|подбор|заявк)\p{L}*[^.\n]{0,60}?` +
          String.raw`(?:собран|показан|есть)\p{L}*[^.\n]{0,40}?выше`,
        'u',
      ),
      // «Я уже собрала шорт-лист по этому запросу, он выше».
      /уже\s+(?:собрал|показал)\p{L}*\s+(?:шорт-?\s?лист|список|подбор)/u,
      /уже\s+есть\s+активн\p{L}*\s+заявк/u,
      /активн\p{L}*\s+заявк\p{L}*[^.\n]{0,20}?уже/u,
    ],
    whenAsked: isStandalonePickRequest,
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём сказано, что список уже собран или ' +
      'есть активная заявка, но инструменты не вызывались. Каждая просьба о подборе - НОВАЯ ' +
      'заявка: сохрани её (saveIntakeRequest) и собери список (buildShortlist) либо вызови ' +
      'askManagerToChoose с сохранённой версией. Ссылаться на список выше нельзя.',
    failText: 'Не получилось собрать шорт-лист. Повторите, пожалуйста, запрос.',
  },
  {
    // Бой 04:26:57: «отправь повторно» -> «Анкета по всей базе отправлена повторно: 1093
    // поставщика, 3 файла…» за один шаг, выгрузка не вызывалась. Итог инструмента:
    // «Анкета поставщиков отправлена: …» (`formSentText`).
    id: 'supplier_form',
    tools: ['issueSupplierUpdateForm'],
    patterns: [
      new RegExp(String.raw`анкет\p{L}*[^.\n]{0,60}?(?:отправлен|выслан|${SENT_BY_ME})`, 'u'),
      new RegExp(String.raw`${SENT_BY_ME}\s+(?:\p{L}+\s+){0,3}?анкет`, 'u'),
    ],
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём сказано, что анкета отправлена, ' +
      'но issueSupplierUpdateForm в этом ходе не вызывался - файла у сотрудника нет. Если ' +
      'сотрудник просит анкету (в том числе повторно) - вызови issueSupplierUpdateForm сейчас; ' +
      'что отправлялось раньше, не важно.',
    failText: 'Не получилось отправить анкету. Повторите, пожалуйста, запрос.',
  },
  {
    // patch-163, бой 05:22: контакты поставщика пересказаны масками из карточки для модели
    // («z***@домен (скрыт)», «***2328») и «видны только в CRM» - показывает их только код.
    id: 'contacts',
    tools: ['showSupplierContacts'],
    patterns: [
      // Маска почты «z***@домен» и телефона «тел. ***2328» (ИНН «***1234» сюда не входит).
      /[\p{L}\p{N}]\*{3}@/u,
      /(?:тел|моб|phone)\p{L}*[^\n]{0,20}?\*{3}\d{2,}/u,
      /\(скрыт\p{L}*\)/u,
      /(?:видн|доступн)\p{L}*\s+только\s+в\s+crm/u,
    ],
    asked: asksContacts,
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём маски контактов из карточки для ' +
      'модели. Если сотрудник просит контакты - настоящие показывает только ' +
      'showSupplierContacts: вызови его с id карточки; маски не пересказывай и не пиши, что ' +
      'контакты скрыты. Если вопрос не про контакты (юрлица, ИНН, реквизиты, состав базы) - ' +
      'ответь на него по карточкам и их данным БЕЗ почт, телефонов и масок, инструмент контактов ' +
      'не зови.',
    failText: 'Не получилось показать контакты поставщика. Повторите, пожалуйста, запрос.',
    failTextOffTopic:
      'Не получилось ответить: в ответ попали скрытые контакты, а вы о них не спрашивали. ' +
      'Повторите вопрос, пожалуйста; для контактов напишите «покажи контакты» и название или ' +
      'ИНН поставщика.',
  },
  {
    // Бой order/1952: «не отправляй мне эти планы каждый день» -> «Утренняя сводка больше
    // приходить не будет» без вызова setDigestEnabled; рассылка не менялась. Обещание
    // отключения или включения сводки без успешного вызова - подделка. Касается только
    // агента заказов (у него есть инструмент); вопрос о состоянии («сводка приходит?») без
    // просьбы не требует вызова: на нём достаточно, чтобы в ответе не было обещания.
    id: 'digest_switch',
    tools: ['setDigestEnabled'],
    onlyWithTools: true,
    patterns: [
      /(?:отключил|выключил|включил)\p{L}*[^.\n]{0,40}?сводк/u,
      /сводк\p{L}*[^.\n]{0,30}?(?:отключен|выключен|приходить\s+не\s+будет|присылать\s+не\s+буд)/u,
      /(?:больше|теперь)\s+(?:не\s+буду\s+присылать|приходить\s+не\s+будет)/u,
      /отключил\p{L}*,?\s+вернуть/u,
      // Жалоба 15: «запомнил, не буду присылать сводку» и «сводка приходить не будет» без вызова.
      /запомнил\p{L}*[^.\n]{0,60}?сводк/u,
      /не\s+буду\s+присылать[^.\n]{0,30}?сводк/u,
      /сводк\p{L}*[^.\n]{0,30}?больше\s+не\s+присыла\p{L}*/u,
      /принято[^.\n]{0,40}?сводк\p{L}*[^.\n]{0,30}?приходить\s+не\s+будет/u,
    ],
    asked: isServiceRequestText,
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём сказано, что сводка отключена или ' +
      'включена, но setDigestEnabled в этом ходе не вызывался - рассылка не изменилась. Если ' +
      'сотрудник просит не присылать сводку - вызови setDigestEnabled (enabled=false), если ' +
      'просит включить - enabled=true, и ответь полем message. Если он просто спрашивал, ' +
      'ответь без обещаний отключить или включить.',
    failText:
      'Не получилось изменить настройку сводки. Повторите, пожалуйста: «не присылай сводку» ' +
      'или «включи сводку».',
    failTextOffTopic: 'Не получилось ответить про сводку. Повторите вопрос, пожалуйста.',
  },
  {
    // Общие утверждения о сделанном действии без единого вызова инструмента в ходе.
    id: 'action',
    tools: 'any',
    patterns: [
      /(?:файл|письм|документ|запрос)\p{L}*\s+(?:\p{L}+\s+){0,3}?(?:отправлен|выслан|ушл)/u,
      // «отправила вам файл», «выслал письмо»; «вы отправили файл» - действие сотрудника, не ловим.
      new RegExp(String.raw`${SENT_BY_ME}\s+(?:\p{L}+\s+){0,3}?(?:файл|письм|документ)`, 'u'),
    ],
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём сказано, что действие выполнено ' +
      '(файл, письмо, документ отправлены), но ни один инструмент в этом ходе не вызывался. ' +
      'Если сотрудник просит это действие - вызови нужный инструмент сейчас; иначе ответь, не ' +
      'утверждая, что что-то отправлено.',
    failText:
      'Не получилось выполнить действие: ответ был собран без него. Повторите, пожалуйста, ' +
      'запрос.',
  },
  {
    // Бой .51 (прайс чайных пар ~200 строк): заполнено 30, затем «загружать ли оставшиеся ~170?».
    // Просьба «заполни шаблон данными из файла» - все позиции; вопрос про остальные не нужен.
    id: 'remaining_question',
    tools: 'any',
    unconditional: true,
    patterns: [],
    detect: asksAboutRemaining,
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: он кончается вопросом, загружать ли ' +
      'оставшиеся позиции. Просьба заполнить шаблон данными из файла или прайса означает ВСЕ ' +
      'позиции, вопрос про остальные запрещён. Продолжи сам сейчас: transferTemplateRows с ' +
      'firstRow=nextRow из прошлого ответа (или fillTemplateRows следующей порцией) до конца ' +
      'файла, затем один итог с цифрами: сколько позиций в файле, сколько перенесено, сколько нет.',
    failText:
      'Не получилось перенести все позиции за один заход. Напишите «продолжи», и перенос ' +
      'пойдёт с того места, где остановился.',
  },
  {
    // Книга правится в новом ходе: открыть её можно тремя инструментами, и отказ без попытки
    // открыть любой из них - подделка. Вызвал и получил not_found - отказ честный.
    id: 'template_refusal',
    tools: ['openChatTemplate', 'prepareCleanTemplate', 'reopenLastWorkbook'],
    onlyWithTools: true,
    patterns: TEMPLATE_REFUSAL_PATTERNS,
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: в нём «это не шаблон» или просьба ' +
      'прислать шаблон, но книгу ты не пытался открыть. Сейчас вызови reopenLastWorkbook ' +
      '(правка к файлу, который ты уже отправлял); not_found - openChatTemplate, если ' +
      'сотрудник прислал xlsx, либо prepareCleanTemplate. Просить шаблон можно только после ' +
      'их отказа.',
    failText:
      'Не получилось открыть рабочую книгу. Пришлите, пожалуйста, файл ещё раз или напишите, ' +
      'что нужно сделать.',
  },
  {
    // Решение 15.12 (общее правило для всех агентов): ход не кончается обещанием «проверю»,
    // «сейчас сделаю». Либо вызов инструмента, либо вопрос сотруднику. Вызовы хода не
    // оправдывают: обещание в последнем предложении после любых вызовов остаётся пустым.
    id: 'promise',
    tools: 'any',
    unconditional: true,
    patterns: [],
    detect: endsWithPromise,
    forceText:
      'Прошлый ответ этого хода НЕ показан сотруднику: он закончился обещанием («проверю», ' +
      '«сейчас сделаю») без действия, а после обещания ход заканчивается. Сделай это действие ' +
      'сейчас в этом же ходе: вызови нужный инструмент. Не можешь продолжить - задай ' +
      'сотруднику один конкретный вопрос, чего не хватает. Обещаний без вызова не пиши.',
    failText:
      'Не получилось довести работу до действия: ответ остановился на обещании. Напишите ' +
      '«продолжи» или уточните, что именно сделать.',
  },
];

/** Нормализация итога для признаков: регистр и «ё». */
function normalized(text: string): string {
  return text.toLowerCase().replaceAll('ё', 'е');
}

/** Семейство, итог которого в тексте есть, а инструментов этого семейства в ходе не было. */
export function fakeSummaryFamily(
  output: string,
  called: ReadonlySet<string>,
  families: readonly ToolSummaryFamily[] = TOOL_SUMMARY_FAMILIES,
  /** Инструменты агента: семейства с `onlyWithTools` без них не применяются. */
  agentTools?: ReadonlySet<string>,
  /** Реплика сотрудника: семейства с `whenAsked` ловятся только по ней (без неё - не ловятся). */
  request?: string,
): ToolSummaryFamily | undefined {
  const text = normalized(output);
  const asked = request === undefined ? undefined : normalized(request);
  return families.find(
    (family) =>
      appliesTo(family, agentTools) &&
      (family.whenAsked === undefined || (asked !== undefined && family.whenAsked(asked))) &&
      !justified(family, called) &&
      matches(family, text),
  );
}

/** Касается ли семейство агента: `onlyWithTools` требует его инструмента у агента. */
function appliesTo(
  family: ToolSummaryFamily,
  agentTools: ReadonlySet<string> | undefined,
): boolean {
  if (family.onlyWithTools !== true) return true;
  if (agentTools === undefined || family.tools === 'any') return false;
  return family.tools.some((tool) => agentTools.has(tool));
}

/** Есть ли в нормализованном тексте признак итога семейства. */
function matches(family: ToolSummaryFamily, text: string): boolean {
  return family.detect === undefined
    ? family.patterns.some((p) => p.test(text))
    : family.detect(text);
}

/** Оправдан ли итог семейства вызовами хода. */
function justified(family: ToolSummaryFamily, called: ReadonlySet<string>): boolean {
  if (family.unconditional === true) return false;
  if (family.tools === 'any') return called.size > 0;
  return family.tools.some((tool) => called.has(tool));
}

/**
 * Агенты, чьи инструменты отмечают вызовы (`withToolCallNotes`): ключ - id и промпт спецификации.
 * Страховка проверяет только их ходы: у агента без отметок любой итог выглядел бы «без вызова».
 */
const notedSpecs = new Set<string>();
/** Сколько спецификаций помним (сборки в тестах повторяются). */
const MAX_NOTED_SPECS = 200;

function specKey(spec: Pick<AgentRunSpec, 'id' | 'prompt'>): string {
  return `${spec.id}\u0000${spec.prompt}`;
}

/** Проверяет ли страховка ходы этого агента (его инструменты отмечают вызовы). */
export function summaryGuardCovers(spec: Pick<AgentRunSpec, 'id' | 'prompt'>): boolean {
  return notedSpecs.has(specKey(spec));
}

/** Инструменты, вызванные в текущем ходе треда (ход открывает обёртка рантайма). */
const calledByThread = new Map<string, Set<string>>();
/** Сколько тредов помним: старые вытесняются первыми. */
const MAX_TRACKED_THREADS = 1_000;

/** Отметить вызов инструмента в треде. */
export function noteToolCalled(threadId: string, toolName: string): void {
  let called = calledByThread.get(threadId);
  if (called === undefined) {
    called = new Set<string>();
    calledByThread.set(threadId, called);
    if (calledByThread.size > MAX_TRACKED_THREADS) {
      const oldest = calledByThread.keys().next().value;
      if (oldest !== undefined) calledByThread.delete(oldest);
    }
  }
  called.add(toolName);
}

/** Начать ход треда: прежние отметки не считаются. */
function openTurn(threadId: string): void {
  calledByThread.delete(threadId);
}

/** Инструменты, отмеченные в текущем ходе треда (для проверки итога и тестов сборки). */
export function toolsCalledInTurn(threadId: string): ReadonlySet<string> {
  return calledByThread.get(threadId) ?? new Set<string>();
}

const calledIn = toolsCalledInTurn;

/**
 * Обернуть инструменты декларации: вызов отмечается в `execute` и в `idempotencyPredecessor`
 * (его зовут и для ответа из хранилища ключей). Разметка инструментов (какие поля заданы) не
 * меняется: её сверяет эталон прежней сборки. Поведение инструмента не меняется.
 */
export function withToolCallNotes(declaration: AgentDeclaration): AgentDeclaration {
  notedSpecs.add(specKey(declaration));
  if (notedSpecs.size > MAX_NOTED_SPECS) {
    const oldest = notedSpecs.values().next().value;
    if (oldest !== undefined) notedSpecs.delete(oldest);
  }
  return {
    ...declaration,
    tools: declaration.tools.map((tool): AnyToolDefinition => {
      const predecessor = tool.idempotencyPredecessor;
      const wrapped: AnyToolDefinition = {
        ...tool,
        execute: (input, deps, context) => {
          noteToolCalled(context.threadId, tool.name);
          return tool.execute(input, deps, context);
        },
      };
      if (predecessor !== undefined) {
        wrapped.idempotencyPredecessor = (input, deps, threadId, turnNumber) => {
          noteToolCalled(threadId, tool.name);
          return predecessor.call(tool, input, deps, threadId, turnNumber);
        };
      }
      return wrapped;
    }),
  };
}

/** Журнал: только коды. */
type GuardLog = (event: string, fields?: Record<string, string | number>) => void;

/**
 * Семейство, инструмент которого ход ОБЯЗАН позвать по просьбе сотрудника (patch-157), или
 * undefined. Зовётся до хода: признаки реплики пишет хук входящих.
 */
export type RequiredFamilyOf = (threadId: string) => Promise<string | undefined>;

interface GuardOptions {
  enabled: boolean;
  log?: GuardLog | undefined;
  required?: RequiredFamilyOf | undefined;
}

const current: GuardOptions = { enabled: false, log: undefined, required: undefined };

/** Ход сотрудника (то же правило, что у защиты от пустого ответа). */
function isEmployeeTurn(options: AgentRunOptions | undefined): boolean {
  const context = options?.context;
  if (context === undefined) return true;
  if (context.mode === 'call') return false;
  if ((context.depth ?? 0) > 0) return false;
  return context.initiator?.kind !== 'scheduler';
}

/** Итог, который надо проверить: законченный моделью ход сотрудника. */
function checked(result: AgentRunResult): boolean {
  return result.status === 'completed' && result.turnEndedByTool !== true;
}

/**
 * Подделка первого прохода: итог похож на итог семейства без его вызова, либо просьба
 * сотрудника требовала инструмент семейства, а он не звался - при любом тексте (patch-157).
 */
function fakeOf(
  result: AgentRunResult,
  threadId: string,
  required: ToolSummaryFamily | undefined,
  agentTools: ReadonlySet<string>,
  request: string,
): ToolSummaryFamily | undefined {
  if (!checked(result)) return undefined;
  const called = calledIn(threadId);
  if (required !== undefined && !justified(required, called)) return required;
  return fakeSummaryFamily(result.output, called, TOOL_SUMMARY_FAMILIES, agentTools, request);
}

/**
 * Повтор с принуждением так и не позвал инструмент семейства - честный отказ ВСЕГДА, какими бы
 * словами ни был ответ (patch-157: «новых нет» прошло мимо шаблонов).
 */
function retryFailed(
  result: AgentRunResult,
  threadId: string,
  family: ToolSummaryFamily,
  askedTopic: boolean,
): boolean {
  // Отговорка «список уже собран» (.74): повтор, после которого сотрудник не увидел ничего
  // (показ кодом не отправил текст), не принят - следующий повтор идёт через модель.
  if (family.id === DUPLICATE_FAMILY_ID) {
    if (result.output.trim() === '') return true;
    // Инструмент вызван, но ход не закончен им, а модель всё равно пишет «уже собран».
    if (result.turnEndedByTool !== true && matches(family, normalized(result.output))) return true;
  }
  if (!checked(result)) return false;
  // Обещание: повтор прошёл, если больше не кончается обещанием (вызов или вопрос).
  if (family.unconditional === true) return matches(family, normalized(result.output));
  // Реплика не по теме семейства: инструмент не нужен, важно лишь, что подделки в ответе нет.
  if (!askedTopic) return matches(family, normalized(result.output));
  return !justified(family, calledIn(threadId));
}

/** Реплика сотрудника по теме семейства (без признака темы - всегда да). */
function askedTopic(
  family: ToolSummaryFamily,
  request: string,
  required: ToolSummaryFamily | undefined,
): boolean {
  if (family.asked === undefined || required?.id === family.id) return true;
  return family.asked(normalized(request));
}

/** Текст отказа после повтора: по теме семейства или честный «не по теме». */
function failTextOf(family: ToolSummaryFamily, askedOnTopic: boolean): string {
  return askedOnTopic ? family.failText : (family.failTextOffTopic ?? family.failText);
}

/** Обязательное семейство хода по просьбе сотрудника; сбой чтения - без принуждения. */
async function requiredFamily(
  spec: AgentRunSpec,
  threadId: string,
): Promise<ToolSummaryFamily | undefined> {
  const of = current.required;
  if (of === undefined) return undefined;
  let id: string | undefined;
  try {
    id = await of(threadId);
  } catch {
    current.log?.(REQUIRED_FAILED_EVENT, {});
    return undefined;
  }
  const family = TOOL_SUMMARY_FAMILIES.find((f) => f.id === id);
  // Принуждать можно только агента, у которого инструмент семейства есть.
  if (family === undefined || family.tools === 'any') return undefined;
  const names = new Set(spec.tools.map((tool) => tool.name));
  return family.tools.some((tool) => names.has(tool)) ? family : undefined;
}

/** Имена инструментов агента хода. */
function toolNamesOf(spec: AgentRunSpec): ReadonlySet<string> {
  return new Set(spec.tools.map((tool) => tool.name));
}

/** Сколько повторов с принуждением даём перед честным отказом (патч 73: два, а не один). */
const RETRY_LIMIT = 2;

/** Граница сессии «после всей истории»: повтор видит только текущий запрос (в БД история цела). */
export const NO_HISTORY_TURN = Number.MAX_SAFE_INTEGER;

/**
 * Признаки по фактам хода: вложение этого хода («Сотрудник прислал … файл») либо явная просьба
 * заполнить/показать/отправить файл. На «спасибо» и вопросы блок не ставится.
 */
const ATTACHED_RE = /(?:прислал\p{L}*|загрузил\p{L}*|приложил\p{L}*)[^.\n]{0,40}файл|вложен/u;
const FILE_ASK_RE =
  /(?:заполн|покаж|отправ|пришл|вышл|выдай|дай)\p{L}*[^.?!\n]{0,40}(?:файл|шаблон|таблиц|книг)/u;

const FRESH_PREFIX =
  'Прошлые итоги в истории чата («файл отправлен», числа позиций, готовые сводки) к ЭТОМУ ' +
  'запросу не относятся';
const FRESH_WITH_FILES: SystemContextBlock = {
  id: 'fresh_request',
  text:
    `${FRESH_PREFIX}: запрос и файлы этого хода новые. Начни с вызова инструмента; ` +
    'пересказывать и копировать прошлые итоги нельзя.',
};
const FRESH_NO_FILES: SystemContextBlock = {
  id: 'fresh_request',
  text:
    `${FRESH_PREFIX}: сотрудник просит снова показать, отправить или заполнить файл. Начни с ` +
    'вызова инструмента; пересказывать и копировать прошлые итоги нельзя.',
};

/** Ход файловый: вложение, просьба про файл или открытый перенос («продолжай»). */
function isFileTurn(input: string, threadId: string): boolean {
  const text = normalized(input);
  if (ATTACHED_RE.test(text) || FILE_ASK_RE.test(text)) return true;
  const bookId = workbookOfThread(threadId);
  return bookId !== undefined && transferTallyOf(bookId)?.nextRow !== undefined;
}

/**
 * Только эти семейства повторяются без истории (копирование прошлого итога «файл отправлен»,
 * «шаблон не заполнен»); остальные (вопрос об остатке, контакты, поиск) зависят от контекста.
 */
/** Id системного блока сводки сессии платформы (в повторе без истории снимается). */
const SESSION_SUMMARY_BLOCK_ID = 'session-summary';
const NO_HISTORY_FAMILIES = new Set(['action', 'template_refusal']);

/**
 * Повтор без истории только если: семейство action или template_refusal, в ходе не звался ни
 * один инструмент и ход файловый. Иначе повтор с историей, как до патча 73.
 */
function dropHistoryOnRetry(
  family: ToolSummaryFamily,
  threadId: string,
  input: string,
): boolean {
  // Отговорка «список уже собран» (.74): прошлые ответы и сводка сессии её и подпитывают.
  if (family.id === DUPLICATE_FAMILY_ID) return true;
  if (!NO_HISTORY_FAMILIES.has(family.id)) return false;
  if (calledIn(threadId).size > 0) return false;
  return isFileTurn(input, threadId);
}

/** Первая попытка просьбы про файлы: системный блок «прошлые итоги не относятся». */
function firstOptions(
  options: AgentRunOptions | undefined,
  input: string,
): AgentRunOptions | undefined {
  const text = normalized(input);
  if (!ATTACHED_RE.test(text) && !FILE_ASK_RE.test(text)) return options;
  const block = ATTACHED_RE.test(text) ? FRESH_WITH_FILES : FRESH_NO_FILES;
  const context = options?.context ?? {};
  return {
    ...options,
    context: {
      ...context,
      systemContext: [...(context.systemContext ?? []), block],
    },
  };
}

/** Хранилище тредов рантайма (закрытое поле платформы: читается через `Reflect`, как в сборке). */
interface ThreadsLike {
  load(threadId: string): Promise<{
    state: { messages: Array<{ role: string; text: string }> };
  } | null>;
  save(thread: unknown): Promise<void>;
}

function threadsOf(runtime: unknown): ThreadsLike | undefined {
  const threads: unknown = Reflect.get(Object(runtime), 'threads');
  if (typeof threads !== 'object' || threads === null) return undefined;
  return typeof Reflect.get(threads, 'load') === 'function' ? (threads as ThreadsLike) : undefined;
}

/** Сколько последних реплик сотрудника и вложений кладём в блок фактов повтора. */
const FACT_UTTERANCES = 5;
/** Предел одной реплики в блоке фактов, символов. */
const FACT_UTTERANCE_CHARS = 300;
/** Запас времени хода, без которого повтор не запускается, мс (предел хода не превышаем). */
const MIN_RETRY_MS = 30_000;

/**
 * Факты ИЗ КОДА для повтора без истории: последние реплики сотрудника и файлы из них, число
 * строк прайса, с которой продолжить перенос. Ответов бота в блоке нет. Блок проходит очистку
 * ПДн вместе с остальными системными блоками (она ставится самой внутренней обёрткой рантайма).
 */
async function factsBlock(
  runtime: unknown,
  threadId: string,
  input: string,
  noHistory: boolean,
): Promise<SystemContextBlock> {
  const lines: string[] = [];
  try {
    const stored = await threadsOf(runtime)?.load(threadId);
    const said = (stored?.state.messages ?? [])
      .filter((message) => message.role === 'user')
      .map((message) => message.text.trim().slice(0, FACT_UTTERANCE_CHARS))
      .filter((text) => text !== '' && text !== input.trim().slice(0, FACT_UTTERANCE_CHARS));
    const recent = said.slice(-FACT_UTTERANCES);
    if (recent.length > 0) lines.push(`Прошлые реплики сотрудника: ${recent.join(' | ')}`);
    const files = said.filter((text) => ATTACHED_RE.test(normalized(text))).slice(-FACT_UTTERANCES);
    if (files.length > 0) lines.push(`Файлы, присланные в чат раньше: ${files.join(' | ')}`);
  } catch {
    // Факты вторичны: без истории блок короче, повтор идёт.
  }
  const bookId = workbookOfThread(threadId);
  const tally = bookId === undefined ? undefined : transferTallyOf(bookId);
  const sent = bookId === undefined ? undefined : lastSendOf(bookId);
  if (sent !== undefined) {
    lines.push(
      'Последняя отправленная книга этого чата выдана сотруднику: открой её reopenLastWorkbook.',
    );
  }
  if (tally?.nextRow !== undefined) {
    lines.push(`Перенос прайса не закончен: продолжить со строки ${tally.nextRow} источника.`);
  }
  return {
    id: 'retry_facts',
    text:
      `${noHistory ? 'Повтор идёт без прошлых ответов бота (они могли быть неверны). ' : ''}` +
      'Факты из кода. ' +
      `Текущая просьба сотрудника: ${input.trim().slice(0, FACT_UTTERANCE_CHARS * 2)}. ` +
      `${lines.join(' ')} Выполни ТЕКУЩУЮ просьбу инструментами.`,
  };
}

/** Хватает ли времени хода на ещё один повтор (нет срока - хватает). */
function hasTimeForRetry(options: AgentRunOptions | undefined): boolean {
  const left = options?.context?.deadlineAt?.() ?? options?.context?.deadlineAtMs;
  return left === undefined || left - Date.now() > MIN_RETRY_MS;
}

/** Параметры повтора: системный блок-принуждение первым (важнейшим), без прошлой истории. */
function forcedOptions(
  options: AgentRunOptions | undefined,
  family: ToolSummaryFamily,
  facts?: SystemContextBlock,
  noHistory = false,
): AgentRunOptions {
  const block: SystemContextBlock = { id: `force_${family.id}`, text: family.forceText };
  const context = options?.context ?? {};
  return {
    ...options,
    context: {
      ...context,
      systemContext: [
        block,
        ...(facts === undefined ? [] : [facts]),
        ...(noHistory && family.id === DUPLICATE_FAMILY_ID
          ? (context.systemContext ?? []).filter((item) => item.id !== SESSION_SUMMARY_BLOCK_ID)
          : (context.systemContext ?? [])),
      ],
      ...(noHistory ? { sessionStartTurn: NO_HISTORY_TURN } : {}),
    },
  };
}

function emit(family: ToolSummaryFamily, attempt: number): void {
  try {
    current.log?.(TOOL_SUMMARY_FAKE_EVENT, { family: family.id, attempt });
  } catch {
    // Журнал вторичен.
  }
}

type WrappedMethods = Pick<AgentRuntime, 'run' | 'stream'>;
const INSTALLED = Symbol.for('pragmatika.toolSummaryGuard.installed');

/** Поток с проверкой итога: при подделке - повторы с принуждением, затем честный отказ. */
async function* guardedStream(
  spec: AgentRunSpec,
  threadId: string,
  input: string,
  options: AgentRunOptions | undefined,
  open: (runOptions: AgentRunOptions | undefined) => AsyncIterable<AgentEvent>,
  facts: (noHistory: boolean) => Promise<SystemContextBlock | undefined> = async () => undefined,
  prepare: (runOptions: AgentRunOptions) => Promise<unknown> = async () => undefined,
): AsyncGenerator<AgentEvent> {
  openTurn(threadId);
  let family: ToolSummaryFamily | undefined;
  let required: ToolSummaryFamily | undefined;
  // Просьба о подборе: текст держится до первого вызова инструмента или `done`, чтобы черновик
  // отговорки (бой 17.12: «список выше» перед настоящим списком) не ушёл сотруднику дельтами.
  // Ход по уточнению заявки (S6.3): текст держится до вызова buildShortlist, чтобы пересказ
  // старого списка после постороннего инструмента не ушёл сотруднику дельтами.
  const refineTurn =
    current.enabled && (await requiredFamily(spec, threadId))?.id === REFINE_FAMILY_ID;
  let holding = current.enabled && (isStandalonePickRequest(normalized(input)) || refineTurn);
  let held: AgentEvent[] = [];
  for await (const event of open(firstOptions(options, input))) {
    if (holding && event.type === 'text_delta') {
      held.push(event);
      continue;
    }
    if (
      holding &&
      event.type === 'tool_start' &&
      (!refineTurn || event.name === 'buildShortlist')
    ) {
      holding = false;
      yield* held;
      held = [];
    }
    if (event.type === 'done' && current.enabled) {
      // Обязательность - после хода (patch-170): прямой вызов мог снять признаки реплики, когда
      // модель не подтвердила просьбу; тогда и принуждать нечего.
      required = await requiredFamily(spec, threadId);
      family = fakeOf(event.result, threadId, required, toolNamesOf(spec), input);
      // Итог-подделка сотруднику не отдаётся: `done` - последнее событие потока.
      if (family !== undefined) break;
    }
    if (event.type === 'done') {
      yield* held;
      held = [];
    }
    yield event;
  }
  if (family === undefined) return;
  emit(family, 1);
  const onTopic = askedTopic(family, input, required);
  const noHistory = dropHistoryOnRetry(family, threadId, input);
  const factBlock = await facts(noHistory);
  const holdOnRetry = isStandalonePickRequest(normalized(input));
  try {
    const limit = family.retryLimit ?? RETRY_LIMIT;
    for (let retry = 1; retry <= limit; retry += 1) {
      let failed = false;
      let retryHeld: AgentEvent[] = [];
      let retryHolding = holdOnRetry;
      const forced = forcedOptions(options, family, factBlock, noHistory);
      if (family.id === DUPLICATE_FAMILY_ID && retry === 1) {
        // Показ кодом - только первым повтором; следующий (если нет текста) идёт через модель.
        markDuplicateRetry(threadId);
        await prepare(forced);
      } else if (family.id === REFINE_FAMILY_ID && retry === 1) {
        // Пересбор кодом - единственным повтором; без прямого вызова ход идёт через модель.
        markRefineRetry(threadId);
        await prepare(forced);
      } else {
        clearDuplicateRetry(threadId);
      }
      for await (const event of open(forced)) {
        if (retryHolding && event.type === 'text_delta') {
          retryHeld.push(event);
          continue;
        }
        if (retryHolding && event.type === 'tool_start') {
          retryHolding = false;
          yield* retryHeld;
          retryHeld = [];
        }
        if (event.type === 'done' && retryFailed(event.result, threadId, family, onTopic)) {
          emit(family, retry + 1);
          failed = true;
          if (retry === limit || !hasTimeForRetry(options)) {
            const output = failTextOf(family, onTopic);
            yield { type: 'done', result: { ...event.result, output } };
            return;
          }
          break;
        }
        // События повтора идут сразу (признаки работы), придерживается только итог `done`.
        if (event.type === 'done') {
          yield* retryHeld;
          retryHeld = [];
        }
        yield event;
      }
      if (!failed) return;
    }
  } finally {
    clearDuplicateRetry(threadId);
    clearRefineRetry(threadId);
  }
}

/** Установить обёртки на прототип рантайма (один раз за процесс). */
function install(): void {
  const proto = MastraAgentRuntime.prototype as unknown as WrappedMethods &
    Record<symbol, boolean | undefined>;
  if (proto[INSTALLED] === true) return;
  const { run, stream } = proto;
  proto.run = async function summaryGuardedRun(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): Promise<AgentRunResult> {
    if (!current.enabled || !isEmployeeTurn(options) || !summaryGuardCovers(spec)) {
      return run.call(this, spec, threadId, input, options);
    }
    openTurn(threadId);
    const first = await run.call(this, spec, threadId, input, firstOptions(options, input));
    // Обязательность - после хода (patch-170, см. `guardedStream`).
    const required = await requiredFamily(spec, threadId);
    const family = fakeOf(first, threadId, required, toolNamesOf(spec), input);
    if (family === undefined) return first;
    emit(family, 1);
    const onTopic = askedTopic(family, input, required);
    let retry = first;
    const noHistory = dropHistoryOnRetry(family, threadId, input);
    const factBlock = await factsBlock(this, threadId, input, noHistory);
    try {
      for (let attempt = 1; attempt <= (family.retryLimit ?? RETRY_LIMIT); attempt += 1) {
        const forced = forcedOptions(options, family, factBlock, noHistory);
        if (family.id === DUPLICATE_FAMILY_ID && attempt === 1) {
          markDuplicateRetry(threadId);
          await openDirectTurn(this, spec, threadId, forced);
        } else if (family.id === REFINE_FAMILY_ID && attempt === 1) {
          markRefineRetry(threadId);
          await openDirectTurn(this, spec, threadId, forced);
        } else {
          clearDuplicateRetry(threadId);
        }
        retry = await run.call(this, spec, threadId, input, forced);
        if (!retryFailed(retry, threadId, family, onTopic)) return retry;
        emit(family, attempt + 1);
        if (!hasTimeForRetry(options)) break;
      }
    } finally {
      clearDuplicateRetry(threadId);
      clearRefineRetry(threadId);
    }
    return { ...retry, output: failTextOf(family, onTopic) };
  };
  proto.stream = function summaryGuardedStream(
    this: AgentRuntime,
    spec: AgentRunSpec,
    threadId: string,
    input: string,
    options?: AgentRunOptions,
  ): AsyncIterable<AgentEvent> {
    if (!current.enabled || !isEmployeeTurn(options) || !summaryGuardCovers(spec)) {
      return stream.call(this, spec, threadId, input, options);
    }
    return guardedStream(
      spec,
      threadId,
      input,
      options,
      (runOptions) => stream.call(this, spec, threadId, input, runOptions),
      (noHistory) => factsBlock(this, threadId, input, noHistory),
      (forced) => openDirectTurn(this, spec, threadId, forced),
    );
  };
  proto[INSTALLED] = true;
}

/** Настроить страховку (вызывает сборка агентов); выключатель действует сразу. */
export function configureToolSummaryGuard(options: GuardOptions): void {
  current.enabled = options.enabled;
  current.log = options.log;
  current.required = options.required;
  // Отговорки «список уже собран» из истории чата модели не отдаём (шлюз прямого вызова).
  const duplicate = TOOL_SUMMARY_FAMILIES.find((item) => item.id === DUPLICATE_FAMILY_ID);
  setExcuseMatcher(
    options.enabled && duplicate !== undefined
      ? (text) => {
          const lowered = text.toLowerCase().replaceAll('ё', 'е');
          return duplicate.patterns.some((pattern) => pattern.test(lowered));
        }
      : undefined,
  );
  install();
}
