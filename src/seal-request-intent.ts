/**
 * Просьба сотрудника убрать «М.П.» на стороне поставщика (у части ИП печати нет). Отметку
 * убирает код по флагу документа `seller_no_seal`, который ставит модель; код же проверяет, что
 * сотрудник в этом чате действительно об этом просил: модель могла бы поставить флаг сама.
 *
 * Правило общее: ни поставщиков, ни товаров, ни фраз из жалоб - только грамматика просьбы
 * (глагол удаления в повелительном наклонении или инфинитиве с «нужно/прошу», «без М.П./печати»
 * с глаголом подготовки документа), отрицание перед глаголом, вопрос, сторона (поставщик или
 * наша). Решает последняя реплика сотрудника про М.П.: «верни М.П.» после «убери» отменяет.
 */

/**
 * Отметка «М.П.» в любом написании и «печать» в любой форме -> служебные слова. После числа
 * «м.п.» - метр погонный («10 м.п. кабеля»), это не отметка.
 */
const SEAL_MARK = /(?<![\p{L}]|\d\s*)м\s?\.?\s?п(?![\p{L}])\.?/gu;
const SEAL_WORD = /(?<![\p{L}])печат\p{L}*/gu;
const SEAL_TOKEN = 'мп';
const STAMP_TOKEN = 'печать';
/** Конец предложения: точка, восклицательный и вопросительный знаки, точка с запятой. */
const SENTENCE_END = /[.!?;]+/u;

/** Глаголы удаления: повелительное наклонение и инфинитив (прошедшее время - не просьба). */
const REMOVE_VERBS: ReadonlySet<string> = new Set([
  'убери', 'уберите', 'убрать', 'убирай', 'убирайте', 'убирать', 'удали', 'удалите', 'удалить',
  'удаляй', 'удаляйте', 'удалять', 'сотри', 'сотрите', 'стереть', 'вычеркни', 'вычеркните',
  'вычеркнуть', 'исключи', 'исключите', 'исключить', 'сними', 'снимите', 'снять', 'уберешь',
  'уберете', 'удалишь',
]);
/** Глаголы подготовки документа и слова нужды: с «без М.П.» дают просьбу. */
const MAKE_WORDS: ReadonlySet<string> = new Set([
  'сделай', 'сделайте', 'сделать', 'подготовь', 'подготовьте', 'подготовить', 'собери',
  'соберите', 'собрать', 'пересобери', 'пересоберите', 'пересобрать', 'оформи', 'оформите',
  'оформить', 'сформируй', 'сформируйте', 'сформировать', 'переделай', 'переделайте',
  'переделать', 'пришли', 'пришлите', 'нужен', 'нужна', 'нужно', 'нужны', 'надо', 'давай',
  'давайте', 'прошу', 'пусть', 'будет',
]);
/** Обратная просьба: вернуть или оставить отметку. */
const KEEP_VERBS: ReadonlySet<string> = new Set([
  'верни', 'верните', 'вернуть', 'оставь', 'оставьте', 'оставить', 'восстанови', 'восстановите',
  'восстановить',
]);
/** Отрицание перед глаголом («не убирай», «не надо убирать»). */
const NEGATIONS: ReadonlySet<string> = new Set(['не', 'нельзя', 'никогда']);
/** Вопрос и без знака «?»: «почему убрал», «нужно ли убирать», «разве надо». */
const QUESTION_WORDS: ReadonlySet<string> = new Set([
  'почему', 'зачем', 'отчего', 'ли', 'разве', 'неужели',
]);
/**
 * Вопросительные слова, которые бывают и союзами («убери, как договаривались»): вопрос, только
 * если предложение с них начинается («как убрать М.П.»).
 */
const LEADING_QUESTION_WORDS: ReadonlySet<string> = new Set([
  'как', 'что', 'где', 'когда', 'кто', 'какой', 'какая', 'какие',
]);
/** Вежливая просьба вопросом: «можешь убрать М.П.?», «уберёшь?». */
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
/** Части предложения: «убери у поставщика, а у нас оставь» - две просьбы о разных сторонах. */
const CLAUSE_SPLIT = /,|\s(?:а|но|однако|зато)\s/u;
/** Сколько слов перед глаголом смотрим на отрицание: «не надо убирать», «не нужно его убирать». */
const NEGATION_WINDOW = 3;

/** Решение реплики: убрать, вернуть или не про это. */
export type SealRequestDecision = 'remove' | 'keep' | undefined;

function wordsOf(text: string): string[] {
  return text.split(/[^\p{L}]+/u).filter((word) => word !== '');
}

/** Есть ли отрицание в `NEGATION_WINDOW` словах перед словом `index`. */
function negatedAt(words: readonly string[], index: number): boolean {
  return words.slice(Math.max(0, index - NEGATION_WINDOW), index).some((w) => NEGATIONS.has(w));
}

function mentions(
  words: readonly string[],
  stems: readonly string[],
  set: ReadonlySet<string>,
): boolean {
  return words.some((word) => set.has(word) || stems.some((stem) => word.startsWith(stem)));
}

function isSealWord(word: string | undefined): boolean {
  return word === SEAL_TOKEN || word === STAMP_TOKEN;
}

/**
 * Решение части предложения про М.П. (отметка названа где-то в предложении: «убери М.П. у
 * поставщика, а у нас оставь»).
 */
function clauseDecision(clause: string): SealRequestDecision {
  const words = wordsOf(clause);
  const supplier = mentions(words, SUPPLIER_STEMS, SUPPLIER_WORDS);
  const customer = mentions(words, CUSTOMER_STEMS, CUSTOMER_WORDS);
  // Только про нашу сторону: эта операция её не трогает.
  if (customer && !supplier) return undefined;
  const positive = (set: ReadonlySet<string>): boolean =>
    words.some((word, index) => set.has(word) && !negatedAt(words, index));
  const negative = (set: ReadonlySet<string>): boolean =>
    words.some((word, index) => set.has(word) && negatedAt(words, index));
  const removing = positive(REMOVE_VERBS);
  const keeping = positive(KEEP_VERBS) || negative(REMOVE_VERBS);
  if (removing !== keeping) return removing ? 'remove' : 'keep';
  if (removing) return undefined;
  // «Без М.П.» / «с печатью» и глагол подготовки в той же части: «сделай без М.П.».
  const make = positive(MAKE_WORDS);
  const without = words.some((word, index) => word === 'без' && isSealWord(words[index + 1]));
  const withSeal = words.some((word, index) => word === 'с' && isSealWord(words[index + 1]));
  if (make && without && !withSeal) return 'remove';
  if (make && withSeal && !without) return 'keep';
  return undefined;
}

/** Решение одного предложения про М.П.; `question` - стоял ли после него «?». */
function sentenceDecision(sentence: string, question: boolean): SealRequestDecision {
  const words = wordsOf(sentence);
  if (!words.some(isSealWord)) return undefined;
  const polite = words.some((word) => POLITE_WORDS.has(word));
  const first = words.find((word) => word !== 'а' && word !== 'и') ?? '';
  const asking =
    words.some((word) => QUESTION_WORDS.has(word)) || LEADING_QUESTION_WORDS.has(first);
  if (asking || (question && !polite)) return undefined;
  let decision: SealRequestDecision;
  for (const clause of sentence.split(CLAUSE_SPLIT)) {
    decision = clauseDecision(clause) ?? decision;
  }
  return decision;
}

/** Решение реплики: последнее решающее предложение. */
export function sealRequestDecision(message: string): SealRequestDecision {
  const normalized = message
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(SEAL_MARK, ` ${SEAL_TOKEN} `)
    .replace(SEAL_WORD, ` ${STAMP_TOKEN} `);
  let decision: SealRequestDecision;
  let rest = normalized;
  while (rest !== '') {
    const end = SENTENCE_END.exec(rest);
    const sentence = end === null ? rest : rest.slice(0, end.index);
    const question = end !== null && end[0].includes('?');
    decision = sentenceDecision(sentence, question) ?? decision;
    rest = end === null ? '' : rest.slice(end.index + end[0].length);
  }
  return decision;
}

/**
 * Просил ли сотрудник убрать «М.П.» поставщика: по репликам треда от старых к новым решает
 * последняя реплика про М.П. («верни М.П.» отменяет прежнее «убери»).
 */
export function sellerSealRemovalRequested(messages: readonly string[]): boolean {
  let decision: SealRequestDecision;
  for (const message of messages) decision = sealRequestDecision(message) ?? decision;
  return decision === 'remove';
}
