import { normalizeEmployeeText } from './kit/domain/employee-text';

/**
 * Просьба сотрудника убрать «М.П.» на стороне поставщика (у части ИП печати нет). Отметку
 * убирает код по флагу документа `seller_no_seal`, который ставит модель; код же проверяет, что
 * сотрудник в этом чате действительно об этом просил: модель могла бы поставить флаг сама.
 *
 * Правило общее: ни поставщиков, ни товаров, ни фраз из жалоб - только грамматика просьбы
 * (глагол удаления в повелительном наклонении или инфинитиве, «без М.П.» с глаголом подготовки
 * документа, «М.П. не нужна», «не ставь М.П.»), отрицание, вопрос, сторона (поставщик или наша).
 *
 * Сомнение - не убирать: часть предложения с отметкой засчитывается, только если ВСЕ её слова
 * из словаря просьбы (глаголы, сторона, документ, служебные слова). Любое другое слово («убери
 * дату под М.П.», «убери печать этикеток», «удали КП без М.П.») значит, что объект глагола не
 * отметка или смысл не ясен: такая реплика просьбой не считается и сбрасывает прежнюю просьбу,
 * модель переспрашивает. Ответ «да»/«убирай» на вопрос агента об М.П. засчитывается через
 * `sealProposal` и `sealConfirmation` (реплики агента читает seal-confirmations.ts) - только
 * та реплика, что была ответом на вопрос, а не любая с тем же текстом.
 *
 * Названная по имени сторона («у ИП <фамилия>», «с ООО <название>») не говорит, чья это отметка:
 * поставщик может быть ИП, а может быть ИП и наша сторона в этом договоре. Такая реплика - не
 * просьба убрать, а неясность: модель переспрашивает.
 */

/** Отметка «М.П.» в любом написании (М.П., М. П., МП, М П). */
const SEAL_MARK = /(?<![\p{L}\d])м\s?\.?\s?п(?![\p{L}])\.?/gu;
/**
 * Число рядом с «МП» - не отметка: «10 м.п. кабеля» (метр погонный), «камера 2 МП»
 * (мегапиксели), «МП-100», «МП 12» (модель, номер). Кавычки после - название организации
 * («МП «Горсвет»» - муниципальное предприятие).
 */
const NUMBER_BEFORE = /\d\s*["”″']?\s*$/u;
const NUMBER_OR_NAME_AFTER = /^\s*-?\s*[\d«"“„]/u;
/** Только формы существительного «печать»: «печатную плату», «печатающая» - не отметка. */
const SEAL_WORD = /(?<![\p{L}])печат(?:ь|и|ью|ей|ям|ями|ях)(?![\p{L}])/gu;
/** Вежливое слово с запятыми вокруг не делит предложение на части. */
const POLITE_FILLER = /(?:,\s*)?(?<![\p{L}])(?:пожалуйста|плиз|пжл|пж)(?![\p{L}])(?:\s*,)?/gu;
/** Служебное слово отметки после нормализации: «мп» рядом с числом им не станет. */
const SEAL_TOKEN = 'мпотметка';
const STAMP_TOKEN = 'печать';
/** Конец предложения: точка, ! ? ;, перевод строки (сообщения в тексте треда - строки). */
const SENTENCE_END = /[.!?;\n]+/u;
/** Части предложения: «убери у поставщика, а у нас оставь» - две просьбы о разных сторонах. */
const CLAUSE_SPLIT = /[,:]|\s[-–—]\s|\s(?:а|но|однако|зато|и)\s/u;
/** Сколько слов перед глаголом смотрим на отрицание: «не надо убирать», «не нужно его убирать». */
const NEGATION_WINDOW = 3;

/** Глаголы удаления: повелительное наклонение и инфинитив (прошедшее время - не просьба). */
const REMOVE_VERBS: ReadonlySet<string> = new Set([
  'убери', 'уберите', 'убрать', 'убирай', 'убирайте', 'убирать', 'удали', 'удалите', 'удалить',
  'удаляй', 'удаляйте', 'удалять', 'сотри', 'сотрите', 'стереть', 'вычеркни', 'вычеркните',
  'вычеркнуть', 'исключи', 'исключите', 'исключить', 'сними', 'снимите', 'снять', 'уберешь',
  'уберете', 'удалишь',
]);
/** Глаголы подготовки документа: с «без М.П.» дают просьбу, с «с М.П.» - обратную. */
const MAKE_WORDS: ReadonlySet<string> = new Set([
  'сделай', 'сделайте', 'сделать', 'подготовь', 'подготовьте', 'подготовить', 'собери',
  'соберите', 'собрать', 'пересобери', 'пересоберите', 'пересобрать', 'оформи', 'оформите',
  'оформить', 'сформируй', 'сформируйте', 'сформировать', 'переделай', 'переделайте',
  'переделать', 'пришли', 'пришлите', 'давай', 'давайте', 'прошу', 'пусть', 'будет',
]);
/** Нужда: «нужно убрать», «М.П. не нужна» (просьба), «М.П. нужна» (обратная). */
const NEED_WORDS: ReadonlySet<string> = new Set([
  'нужен', 'нужна', 'нужно', 'нужны', 'надо', 'необходимо', 'требуется', 'должна', 'должен',
  'должно', 'должны',
]);
/** Обратная просьба: вернуть или оставить отметку. */
const KEEP_VERBS: ReadonlySet<string> = new Set([
  'верни', 'верните', 'вернуть', 'оставь', 'оставьте', 'оставить', 'восстанови', 'восстановите',
  'восстановить',
]);
/** Поставить отметку: обратная просьба; «не ставь М.П. поставщику» - просьба убрать. */
const PUT_VERBS: ReadonlySet<string> = new Set([
  'поставь', 'поставьте', 'поставить', 'ставь', 'ставьте', 'ставить', 'добавь', 'добавьте',
  'добавить', 'проставь', 'проставьте', 'проставить',
]);
/** Отрицание перед глаголом («не убирай», «не надо убирать»). */
const NEGATIONS: ReadonlySet<string> = new Set(['не', 'никогда']);
/** Запрет в любом месте части: «убрать М.П. нельзя». */
const FORBID_WORD = 'нельзя';
/** Вопрос и без знака «?»: «почему убрал», «нужно ли убирать», «разве надо». */
const QUESTION_WORDS: ReadonlySet<string> = new Set([
  'почему', 'зачем', 'отчего', 'ли', 'разве', 'неужели',
]);
/** Вопрос о причине: в вопросе агента это не предложение действия. */
const WHY_WORDS: ReadonlySet<string> = new Set(['почему', 'зачем', 'отчего']);
/**
 * Вопросительные слова, которые бывают и союзами («убери, как договаривались»): вопрос, только
 * если предложение с них начинается («как убрать М.П.»).
 */
const LEADING_QUESTION_WORDS: ReadonlySet<string> = new Set([
  'как', 'что', 'где', 'когда', 'кто', 'какой', 'какая', 'какие',
]);
/** Вежливая просьба вопросом: «можешь убрать М.П.?», «можно без М.П. у поставщика?». */
const POLITE_WORDS: ReadonlySet<string> = new Set([
  'можешь', 'можете', 'можно', 'сможешь', 'сможете', 'уберешь', 'уберете', 'удалишь',
]);
/** Сторона: поставщик (контрагент) и наша (заказчик). Слова, а не названия компаний. */
const SUPPLIER_STEMS = ['поставщик', 'исполнител', 'продав', 'подрядчик', 'контрагент'];
const SUPPLIER_WORDS: ReadonlySet<string> = new Set([
  'ип', 'их', 'них', 'его', 'него', 'ее', 'нее',
]);
const CUSTOMER_STEMS = ['заказчик', 'покупател', 'наш'];
const CUSTOMER_WORDS: ReadonlySet<string> = new Set(['нас', 'мы', 'нам', 'себя']);
/** Документ и место в нём: «в договоре», «в NDA», «в подписи», «в уже собранном». */
const DOCUMENT_STEMS = [
  'договор', 'спецификац', 'нда', 'nda', 'соглашени', 'документ', 'шаблон', 'файл', 'приложени',
  'подпис', 'собранн', 'готов',
];
/** Вид договора после «договор»: «договор поставки», «NDA о неразглашении». */
const DOCUMENT_KIND_WORDS: ReadonlySet<string> = new Set([
  'поставки', 'услуг', 'подряда', 'оказания', 'купли', 'продажи', 'конфиденциальности',
  'неразглашении',
]);
/** Слова между «без» и отметкой: «без места печати», «без отметки М.П.». */
const SEAL_LEAD_WORDS: ReadonlySet<string> = new Set(['место', 'места', 'отметки']);
/**
 * Служебные слова части-просьбы: предлоги стороны и места, «отметку», «место (печати)», частицы
 * и наречия, согласие. Знаменательных слов (что убрать, кроме отметки) здесь нет намеренно.
 */
const FILLER_WORDS: ReadonlySet<string> = new Set([
  'у', 'в', 'во', 'из', 'со', 'с', 'от', 'для', 'на', 'по', 'без', 'стороны', 'сторону',
  'сторона', 'место', 'места', 'отметку', 'отметка', 'отметки', 'тоже', 'также', 'везде', 'все',
  'там', 'тут', 'здесь', 'сейчас', 'теперь', 'уже', 'это', 'этом', 'эту', 'этой', 'этого', 'а',
  'и', 'же', 'еще', 'только', 'вообще', 'совсем', 'сразу', 'обязательно', 'срочно', 'таки',
  'тогда', 'просто', 'да', 'ага', 'ок', 'окей', 'хорошо', 'конечно',
]);
/** Слова «да» в ответе на вопрос агента. */
const YES_WORDS: ReadonlySet<string> = new Set([
  'да', 'ага', 'угу', 'конечно', 'давай', 'давайте', 'ок', 'окей', 'хорошо', 'верно', 'точно',
  'согласен', 'согласна', 'именно', 'ладно', 'можно',
]);
/** Слова «нет» в ответе на вопрос агента. */
const NO_WORDS: ReadonlySet<string> = new Set(['нет', 'неа']);
/** В вопросе агента: удаление и обратное (любые формы - вопрос пишет модель, не сотрудник). */
const PROPOSAL_REMOVE = /^(?:убра|убер|убир|удал|сня|сним|исключ|вычерк)/u;
const PROPOSAL_KEEP = /^(?:остав|верн|возвр|восстан|постав(?!щик)|став|добав)/u;
/** Вопрос агента с выбором («убрать или оставить?») - не предложение одного действия. */
const ALTERNATIVE_WORD = 'или';

/**
 * Решение: убрать, вернуть, неясно (отметка названа, но просьба не уверенная - прежнюю просьбу
 * сбрасывает) или реплика не про М.П. поставщика.
 */
export type SealRequestDecision = 'remove' | 'keep' | 'unclear' | undefined;
type Side = 'supplier' | 'customer' | 'both' | undefined;

function wordsOf(text: string): string[] {
  return text.split(/[^\p{L}]+/u).filter((word) => word !== '');
}

function isSealWord(word: string | undefined): boolean {
  return word === SEAL_TOKEN || word === STAMP_TOKEN;
}

function startsWithAny(word: string, stems: readonly string[]): boolean {
  return stems.some((stem) => word.startsWith(stem));
}

function sideOf(words: readonly string[]): Side {
  const supplier = words.some((w) => SUPPLIER_WORDS.has(w) || startsWithAny(w, SUPPLIER_STEMS));
  const customer = words.some((w) => CUSTOMER_WORDS.has(w) || startsWithAny(w, CUSTOMER_STEMS));
  if (supplier && customer) return 'both';
  if (supplier) return 'supplier';
  return customer ? 'customer' : undefined;
}

const REQUEST_VOCABULARY: readonly ReadonlySet<string>[] = [
  REMOVE_VERBS, MAKE_WORDS, NEED_WORDS, KEEP_VERBS, PUT_VERBS, NEGATIONS, POLITE_WORDS,
  SUPPLIER_WORDS, CUSTOMER_WORDS, FILLER_WORDS, DOCUMENT_KIND_WORDS,
];
const KNOWN_STEMS = [...SUPPLIER_STEMS, ...CUSTOMER_STEMS, ...DOCUMENT_STEMS];

/** Слово из словаря просьбы (иначе часть с ним не засчитывается). */
function knownWord(word: string): boolean {
  return (
    isSealWord(word) ||
    word === FORBID_WORD ||
    REQUEST_VOCABULARY.some((set) => set.has(word)) ||
    startsWithAny(word, KNOWN_STEMS)
  );
}

/** Есть ли отрицание в `NEGATION_WINDOW` словах перед словом `index`. */
function negatedAt(words: readonly string[], index: number): boolean {
  return words.slice(Math.max(0, index - NEGATION_WINDOW), index).some((w) => NEGATIONS.has(w));
}

/** Есть ли слово из набора с отрицанием (`negated`) или без. */
function hasWord(words: readonly string[], set: ReadonlySet<string>, negated: boolean): boolean {
  return words.some((word, index) => set.has(word) && negatedAt(words, index) === negated);
}

/** «без М.П.», «без места печати», «с М.П.». */
function sealAfter(words: readonly string[], preposition: string): boolean {
  return words.some((word, index) => {
    if (word !== preposition) return false;
    return isSealWord(words.slice(index + 1).find((next) => !SEAL_LEAD_WORDS.has(next)));
  });
}

/** Организационно-правовые формы: за ними - название стороны, а не её роль в договоре. */
const LEGAL_FORMS: ReadonlySet<string> = new Set([
  'ип', 'ооо', 'ао', 'зао', 'пао', 'оао', 'нао', 'ано', 'тоо', 'чп',
]);
/**
 * Не имена после формы или «у»: местоимения («у меня», «у вас») и сказуемые («у ИП нет печати»,
 * «ИП работает без печати»).
 */
const NOT_NAMES: ReadonlySet<string> = new Set([
  'меня', 'тебя', 'вас', 'нее', 'него', 'нет', 'есть', 'был', 'была', 'было', 'были', 'будет',
  'работает', 'работают', 'может', 'могут', 'ставит', 'ставят', 'имеет', 'не', 'что', 'где',
  'который', 'которая', 'которое', 'которые',
]);

/**
 * Сторона названа именем, а не ролью: форма с названием («ип <фамилия>», «ооо <название>»)
 * или «у <имя>». Чья тогда отметка - не ясно (ИП бывает и наша сторона).
 */
function namedParty(words: readonly string[]): boolean {
  return words.some((word, index) => {
    const next = words[index + 1];
    if (next === undefined || knownWord(next) || NOT_NAMES.has(next)) return false;
    return LEGAL_FORMS.has(word) || word === 'у';
  });
}

/** Предлоги места стороны: «у поставщика», «со стороны ИП», «для ИП». */
const PLACEMENT_WORDS: ReadonlySet<string> = new Set(['у', 'стороны', 'для']);

/**
 * Сторона поставщика названа как место отметки («без М.П. у поставщика»), а не подлежащим
 * («ИП без печати» - рассказ о поставщике, не просьба).
 */
function supplierPlacement(words: readonly string[]): boolean {
  return words.some(
    (word, index) =>
      sideOf([word]) === 'supplier' && PLACEMENT_WORDS.has(words[index - 1] ?? ''),
  );
}

/** Решение по глаголам части; `explicitSupplier` - сторона поставщика названа. */
function verbDecision(words: readonly string[], explicitSupplier: boolean): SealRequestDecision {
  const removing = hasWord(words, REMOVE_VERBS, false);
  const notRemoving = hasWord(words, REMOVE_VERBS, true);
  if (words.includes(FORBID_WORD)) return removing || notRemoving ? 'keep' : 'unclear';
  if (removing || notRemoving) return removing && !notRemoving ? 'remove' : 'keep';
  if (hasWord(words, KEEP_VERBS, false) || hasWord(words, PUT_VERBS, false)) return 'keep';
  if (hasWord(words, PUT_VERBS, true)) return 'remove';
  const without = sealAfter(words, 'без');
  const withSeal = sealAfter(words, 'с');
  // «можно без печати?» само по себе - вопрос, не просьба: нужна сторона или глагол подготовки.
  const asking = hasWord(words, MAKE_WORDS, false) || hasWord(words, NEED_WORDS, false);
  if (without && !withSeal && (asking || supplierPlacement(words))) return 'remove';
  if (withSeal && !without && asking) return 'keep';
  // «М.П. не нужна» - просьба; «печать не нужна» без стороны бывает и про печать как услугу.
  if (hasWord(words, NEED_WORDS, true)) {
    return words.includes(SEAL_TOKEN) || explicitSupplier ? 'remove' : 'unclear';
  }
  return hasWord(words, NEED_WORDS, false) ? 'keep' : 'unclear';
}

/**
 * Решение части предложения про М.П. Часть без отметки решает, только если отметка названа в
 * предложении и в части есть глагол удаления или возврата («не убирай М.П. у заказчика, убери
 * только у поставщика»).
 */
function clauseDecision(words: readonly string[], sentenceSide: Side): SealRequestDecision {
  const sealNamed = words.some(isSealWord);
  if (!words.every(knownWord)) return sealNamed ? 'unclear' : undefined;
  const ownSide = sideOf(words);
  const side = ownSide ?? sentenceSide;
  // Только про нашу сторону: эта операция её не трогает. «both» в части - «у нашего поставщика».
  if (side === 'customer') return undefined;
  if (ownSide === undefined && side === 'both') return sealNamed ? 'unclear' : undefined;
  if (!sealNamed) {
    const verbs = [REMOVE_VERBS, KEEP_VERBS, PUT_VERBS];
    if (!verbs.some((set) => words.some((word) => set.has(word)))) return undefined;
  }
  return verbDecision(words, side === 'supplier' || side === 'both');
}

/** Последнее решение из списка: определённое важнее «неясно». */
function lastDecision(decisions: readonly SealRequestDecision[]): SealRequestDecision {
  const decided = decisions.filter((d) => d === 'remove' || d === 'keep');
  if (decided.length > 0) return decided[decided.length - 1];
  return decisions.includes('unclear') ? 'unclear' : undefined;
}

/** Решение одного предложения про М.П.; `question` - стоял ли после него «?». */
function sentenceDecision(sentence: string, question: boolean): SealRequestDecision {
  const words = wordsOf(sentence);
  if (!words.some(isSealWord)) return undefined;
  const polite = words.some((word) => POLITE_WORDS.has(word));
  const first = words.find((word) => word !== 'а' && word !== 'и') ?? '';
  const asking =
    words.some((word) => QUESTION_WORDS.has(word)) || LEADING_QUESTION_WORDS.has(first);
  if (asking || (question && !polite)) return 'unclear';
  const side = sideOf(words);
  return lastDecision(
    sentence.split(CLAUSE_SPLIT).map((clause) => clauseDecision(wordsOf(clause), side)),
  );
}

/** Отметка и печать -> служебные слова; «МП» рядом с числом или названием остаётся как есть. */
function normalizeSeal(message: string): string {
  return normalizeEmployeeText(message)
    .replace(POLITE_FILLER, ' ')
    .replace(SEAL_MARK, (mark: string, offset: number, whole: string) => {
      const before = whole.slice(0, offset);
      const after = whole.slice(offset + mark.length);
      if (NUMBER_BEFORE.test(before) || NUMBER_OR_NAME_AFTER.test(after)) return mark;
      return ` ${SEAL_TOKEN} `;
    })
    .replace(SEAL_WORD, ` ${STAMP_TOKEN} `);
}

interface Sentence {
  sentence: string;
  /** После предложения стоял «?». */
  question: boolean;
}

function sentencesOf(text: string): Sentence[] {
  const sentences: Sentence[] = [];
  let rest = text;
  while (rest !== '') {
    const end = SENTENCE_END.exec(rest);
    sentences.push({
      sentence: end === null ? rest : rest.slice(0, end.index),
      question: end !== null && end[0].includes('?'),
    });
    rest = end === null ? '' : rest.slice(end.index + end[0].length);
  }
  return sentences;
}

/**
 * Решение реплики сотрудника: последнее решающее предложение. Реплика без отметки, но с «верни»
 * / «оставь» («верни как было» после «убери М.П.») - неясно: может быть и про отметку.
 */
export function sealRequestDecision(message: string): SealRequestDecision {
  const sentences = sentencesOf(normalizeSeal(message));
  const decision = lastDecision(
    sentences.map(({ sentence, question }) => sentenceDecision(sentence, question)),
  );
  const words = sentences.flatMap(({ sentence }) => wordsOf(sentence));
  // Сторона названа именем где угодно в реплике («убери М.П., это для ИП <фамилия>»): не
  // убирать молча - модель переспросит, чья отметка.
  if (decision === 'remove' && namedParty(words)) return 'unclear';
  if (decision !== undefined) return decision;
  return hasWord(words, KEEP_VERBS, false) ? 'unclear' : undefined;
}

/**
 * Что предлагает вопрос агента про М.П. поставщика: «Убрать «М.П.» у поставщика?» - `remove`,
 * «Оставить М.П.?» - `keep`; выбор («убрать или оставить?»), наша сторона, не вопрос -
 * `undefined`. Берётся последний такой вопрос в реплике.
 */
export function sealProposal(agentText: string): SealRequestDecision {
  let proposal: SealRequestDecision;
  for (const { sentence, question } of sentencesOf(normalizeSeal(agentText))) {
    const words = wordsOf(sentence);
    if (!question || !words.some(isSealWord)) continue;
    if (sideOf(words) === 'customer' || words.includes(ALTERNATIVE_WORD)) continue;
    if (words.some((word) => WHY_WORDS.has(word))) continue;
    const removing = words.some((word) => PROPOSAL_REMOVE.test(word) || word === 'без');
    const keeping = words.some((word) => PROPOSAL_KEEP.test(word));
    if (removing !== keeping) proposal = removing ? 'remove' : 'keep';
  }
  return proposal;
}

/**
 * Ответ сотрудника на вопрос агента `proposal`: «да», «да, убери», «убирай», «убери её» -
 * согласие; «нет» на «убрать?» - оставить. Ответ с любым другим словом («да, но сначала цену
 * поменяй») не засчитывается: сомнение - не убирать. Ответ, где М.П. названа, решает сам.
 */
export function sealConfirmation(
  reply: string,
  proposal: SealRequestDecision,
): SealRequestDecision {
  if (proposal !== 'remove' && proposal !== 'keep') return undefined;
  const words = wordsOf(normalizeSeal(reply));
  if (words.length === 0 || words.some(isSealWord)) return undefined;
  const known = (word: string): boolean =>
    YES_WORDS.has(word) || NO_WORDS.has(word) || knownWord(word);
  if (!words.every(known) || sideOf(words) === 'customer') return undefined;
  if (words.some((word) => NO_WORDS.has(word)) || hasWord(words, REMOVE_VERBS, true)) {
    return proposal === 'remove' ? 'keep' : undefined;
  }
  if (hasWord(words, REMOVE_VERBS, false)) return 'remove';
  if (hasWord(words, KEEP_VERBS, false) || hasWord(words, PUT_VERBS, false)) return 'keep';
  return words.some((word) => YES_WORDS.has(word)) ? proposal : undefined;
}

/** Ключ ответа сотрудника: та же нормализация, что у текста треда (`normalizeEmployeeText`). */
export function sealReplyKey(reply: string): string {
  return normalizeEmployeeText(reply);
}

/**
 * Ответ сотрудника на вопрос агента об М.П. и место этого ответа среди реплик сотрудника.
 * Текст ответа («да») сам по себе не уникален, поэтому ответ привязан к соседней реплике.
 */
export interface SealConfirmation {
  /** Ответ сотрудника (`sealReplyKey`). */
  reply: string;
  /**
   * Реплика сотрудника перед вопросом агента (`sealReplyKey`): ответ - та строка, что идёт
   * сразу за ней. Нет (история её не отдала) - ответ засчитывается, только если он последняя
   * реплика сотрудника.
   */
  previous: string | undefined;
  /** Решение по ответу. */
  decision: 'remove' | 'keep';
}

/** Ответ на вопрос агента, которым была реплика `index` (последний подходящий), если был. */
function confirmationAt(
  keys: readonly string[],
  index: number,
  confirmations: readonly SealConfirmation[],
): SealConfirmation | undefined {
  let found: SealConfirmation | undefined;
  for (const confirmation of confirmations) {
    if (confirmation.reply !== keys[index]) continue;
    const placed =
      confirmation.previous === undefined
        ? index === keys.length - 1
        : index > 0 && keys[index - 1] === confirmation.previous;
    if (placed) found = confirmation;
  }
  return found;
}

/**
 * Просил ли сотрудник убрать «М.П.» поставщика: по репликам треда от старых к новым решает
 * последняя реплика про М.П. («верни М.П.» отменяет прежнее «убери», неясная - сбрасывает).
 * `confirmations` - ответы сотрудника на вопросы агента об М.П.: реплика без отметки («да»)
 * решает по ним, только если именно она была ответом (по месту среди реплик, не по тексту).
 */
export function sellerSealRemovalRequested(
  messages: readonly string[],
  confirmations: readonly SealConfirmation[] = [],
): boolean {
  const keys = messages.map(sealReplyKey);
  let decision: SealRequestDecision;
  for (const [index, message] of messages.entries()) {
    // Ответ на вопрос агента об М.П. («да», «верни») решает по вопросу, а не сам по себе; такое
    // же «да» на другой вопрос - обычная реплика (про М.П. ничего не говорит).
    const own =
      confirmationAt(keys, index, confirmations)?.decision ?? sealRequestDecision(message);
    if (own === 'remove' || own === 'keep') decision = own;
    // Неясная реплика про М.П. сбрасывает прежнюю просьбу: сомнение - спросить, не убирать.
    if (own === 'unclear') decision = undefined;
  }
  return decision === 'remove';
}
