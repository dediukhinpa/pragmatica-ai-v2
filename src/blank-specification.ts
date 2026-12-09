import { z } from 'zod';
import {
  assertEmployeeChatTurn,
  defineTool,
  joinKey,
  requirePort,
  turnPredecessor,
} from '@business-ai/core';
import type { DocumentsDeps } from './agents/documents/deps';
import { readRecentEmployeeMessages } from './agents/documents/employee-messages';
import { disabledKindMessage } from './agents/documents/enabled-kinds';
import {
  isTemplatePathAllowed,
  normalizeTemplatePath,
  readAllowedTemplate,
} from './agents/documents/template-access';
import {
  CONTRACT_TEMPLATES,
  contractTemplateByPath,
  entityNamedIn,
  matchContractTemplate,
  templateBaseName,
  type ContractTemplate,
} from './agents/documents/template-registry';
import { ownTemplateRefusalText } from './document-form-texts';
import { DocumentFormRefusedError } from './document-forms-client';
import { SEND_TEMPLATE_TOOL } from './documents-template-sender';
import { buildBlankFile } from './template-blank';

/**
 * Пустая спецификация (patch-141): «выдай шаблон спецификации» - отдельный файл с приложением
 * № 1 нашего шаблона договора, без самого договора и без данных сделки. Раньше такой просьбе
 * подходил только sendTemplateFile, и сотрудник получал (или не получал) шаблон договора целиком.
 * Приложение вырезает та же ручка сервиса документов, что у sendSpecification; «пусто» значит,
 * что данных сделки нет. patch-147: меток `{{...}}` в файле нет - приложение прогоняется тем же
 * рендером, что сборка документа, на месте полей «[ЗАПОЛНИТЬ]» (`buildBlankFile`).
 */

/** Имя инструмента. */
export const SEND_BLANK_SPECIFICATION_TOOL = 'sendBlankSpecification';

/** Спецификация - приложение № 1 всех наших договоров на поставку. */
const OWN_APPENDIX_NUMBER = 1;
/** Сколько последних сообщений сотрудника смотрим: юрлицо и тип называют рядом с просьбой. */
const RECENT_EMPLOYEE_MESSAGES = 6;
/** Начало имени файла: по нему сотрудник отличит пустую спецификацию от шаблона договора. */
const FILE_PREFIX = 'Пустая_спецификация_к_';
/** Начало ключа отправки в канал. */
const CHANNEL_KEY_PREFIX = 'blank-specification';

type Entity = ContractTemplate['entity'];
/** Спецификация есть только у договоров поставки: у NDA приложения № 1 нет. */
type Variant = Exclude<ContractTemplate['variant'], 'nda'>;

const ENTITIES = ['pr', 'mg'] as const satisfies readonly Entity[];
const VARIANTS = ['ready', 'contract'] as const satisfies readonly Variant[];

const inputSchema = z.object({
  /** Наше юрлицо: pr - «Прагматика», mg - «Мастер Гифтс». Только если назвал сотрудник. */
  entity: z.enum(ENTITIES).optional(),
  /** Тип продукции: ready - готовая, contract - контрактная. Только если назвал сотрудник. */
  variant: z.enum(VARIANTS).optional(),
});
type BlankInput = z.infer<typeof inputSchema>;

const STATUSES = [
  'sent',
  'ask',
  'kind_disabled',
  'file_missing',
  'refused',
  'not_specification',
] as const;

const outputSchema = z.object({
  status: z.enum(STATUSES),
  fileName: z.string().optional(),
  /** Вопрос сотруднику при status=ask: один, короткий, его текст задаёт код. */
  question: z.string().optional(),
  message: z.string(),
});
type BlankOutput = z.infer<typeof outputSchema>;

/** Вопрос, когда не названо юрлицо, тип или оба (ключ - что не названо). */
const QUESTIONS = {
  entity: 'Спецификацию для какого юрлица: «Прагматика» или «Мастер Гифтс»?',
  variant: 'Спецификацию к какому договору: на готовую или на контрактную продукцию?',
  both:
    'Для какого юрлица («Прагматика» или «Мастер Гифтс») и к какому договору: на готовую ' +
    'или на контрактную продукцию?',
} as const;
type Missing = keyof typeof QUESTIONS;

/** Что именно не названо - для текста модели. */
const MISSING_TITLES: Readonly<Record<Missing, string>> = {
  entity: 'юрлицо',
  variant: 'тип продукции',
  both: 'юрлицо и тип продукции',
};

/** Падежи прилагательного «готовая»; краткое «готов(а)» - это «готов подписать», не тип. */
const READY_WORD = /^готов(?:ая|ой|ую|ое|ые|ых|ым|ыми|ого|ому|ом)$/u;
/** «Контрактная продукция» в любом падеже; голое «контракт» - это договор, а не тип. */
const CONTRACT_STEM = 'контрактн';

/** Слова сообщения в нижнем регистре, «ё» → «е». */
function wordsOf(text: string): string[] {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/** Назван ли тип продукции в сообщении: краткий ответ «готовая» на вопрос тоже считается. */
function variantNamedIn(text: string, variant: Variant): boolean {
  const words = wordsOf(text);
  return variant === 'ready'
    ? words.some((word) => READY_WORD.test(word))
    : words.some((word) => word.startsWith(CONTRACT_STEM));
}

/**
 * Значение по словам сотрудника. Модель выбрала из названного сотрудником - берём его; иначе,
 * если сотрудник назвал ровно один вариант, - этот вариант. Не назвал ничего или назвал оба, а
 * модель не выбрала из них - undefined (спросить): угаданное юрлицо и есть ошибка живого бага,
 * когда вместо вопроса ушёл договор «Прагматики».
 */
function confirmed<T extends string>(
  given: T | undefined,
  options: readonly T[],
  said: readonly string[],
  namedIn: (text: string, option: T) => boolean,
): T | undefined {
  const named = options.filter((option) => said.some((text) => namedIn(text, option)));
  if (given !== undefined && named.includes(given)) return given;
  const [only] = named;
  return named.length === 1 ? only : undefined;
}

/** Основа слова «спецификация»: просьба про спецификацию NDA не отменяет. */
const SPECIFICATION_STEM = 'спецификац';

/**
 * Последняя реплика сотрудника просит NDA, а не спецификацию (patch-147: «пришли пустой шаблон
 * NDA» ушло в этот инструмент). У NDA приложения № 1 нет: такой просьбе нужен sendTemplateFile.
 * Выбор NDA - тот же разбор фразы, что у findTemplate.
 */
function asksForNda(said: readonly string[]): boolean {
  const last = said[said.length - 1] ?? '';
  if (wordsOf(last).some((word) => word.startsWith(SPECIFICATION_STEM))) return false;
  const match = matchContractTemplate(last);
  if (match.status === 'unique') return match.template.variant === 'nda';
  return (
    match.status === 'ambiguous' && match.candidates.every((item) => item.variant === 'nda')
  );
}

/** Ответ модели на просьбу NDA: файл не отправлен, нужен другой инструмент. */
const NOT_SPECIFICATION: BlankOutput = {
  status: 'not_specification',
  message:
    'Сотрудник просит NDA, а не спецификацию: у NDA приложения № 1 нет, файл не отправлен. ' +
    `Вызови findTemplate (query - фраза сотрудника) и ${SEND_TEMPLATE_TOOL} с путём шаблона ` +
    'NDA: уйдёт пустой шаблон NDA с «[ЗАПОЛНИТЬ]» на месте полей.',
};

/** Путь файла шаблона на диске: точный путь из разрешённого перечня, иначе undefined. */
async function diskPathOf(
  deps: DocumentsDeps,
  template: ContractTemplate,
): Promise<string | undefined> {
  const prefix = deps.templatesPrefix ?? '';
  const entries = await deps.files.list();
  const found = entries.find(
    (entry) =>
      isTemplatePathAllowed(deps, entry.path) &&
      contractTemplateByPath(entry.path, prefix)?.id === template.id,
  );
  return found === undefined ? undefined : normalizeTemplatePath(found.path);
}

/** Что сказать модели, когда юрлицо или тип не названы: один вопрос, без догадок. */
function askOutput(missing: Missing): BlankOutput {
  const question = QUESTIONS[missing];
  return {
    status: 'ask',
    question,
    message:
      `Файл не отправлен: сотрудник не назвал ${MISSING_TITLES[missing]}. ` +
      `Задай ОДИН короткий вопрос: «${question}» - и после ответа вызови ` +
      `${SEND_BLANK_SPECIFICATION_TOOL} снова. Не угадывай и не отправляй вместо спецификации ` +
      'шаблон договора.',
  };
}

/**
 * Отправить сотруднику пустую спецификацию к нашему договору поставки. Юрлицо и тип продукции
 * код сверяет со словами сотрудника; файл шаблона берётся только из разрешённого перечня.
 */
export const sendBlankSpecification = defineTool<BlankInput, BlankOutput, DocumentsDeps>({
  name: SEND_BLANK_SPECIFICATION_TOOL,
  description:
    'Отправить ПУСТУЮ спецификацию файлом: приложение № 1 нашего шаблона договора поставки, ' +
    'без договора и без данных сделки. Вызывай на «шаблон спецификации», «пустую/чистую ' +
    'спецификацию», «бланк спецификации». Шаблон договора целиком и шаблон NDA (у NDA ' +
    'спецификации нет) - sendTemplateFile, ' +
    'заполненная спецификация по сделке - sendSpecification. findTemplate не нужен. entity: pr ' +
    '(Прагматика) или mg (Мастер Гифтс), variant: ready (готовая продукция) или contract ' +
    '(контрактная) - передавай только названное сотрудником, не угадывай. status=ask - задай ' +
    'сотруднику question и жди ответа; sent - скажи одной строкой, что ушло; ' +
    'not_specification - сделай, что сказано в message; иначе перескажи message.',
  sideEffect: true,
  // Пустой шаблон без данных: повтор хода с другими аргументами необратимого дубля не даёт.
  replay: 'safe',
  inputSchema,
  outputSchema,
  idempotencyKey: (input) => joinKey(CHANNEL_KEY_PREFIX, input.entity ?? '', input.variant ?? ''),
  // Ключ «на ход»: повтор того же хода (ретрай, возобновление) файл не задваивает, а та же
  // просьба в новой реплике или другом треде - новая отправка, а не «доставлено» из кэша.
  idempotencyPredecessor: async (_input, _deps, threadId, turnNumber) =>
    turnPredecessor(threadId, turnNumber),
  async execute(input, deps, context) {
    assertEmployeeChatTurn(context);
    // Спецификация - часть договора: без вида contract её нет, как и у sendSpecification.
    const disabled = disabledKindMessage(deps, 'contract');
    if (disabled !== undefined) return { status: 'kind_disabled', message: disabled };
    const said = await readRecentEmployeeMessages(
      deps.state,
      context.threadId,
      RECENT_EMPLOYEE_MESSAGES,
    );
    if (asksForNda(said)) return NOT_SPECIFICATION;
    const entity = confirmed(input.entity, ENTITIES, said, entityNamedIn);
    const variant = confirmed(input.variant, VARIANTS, said, variantNamedIn);
    if (entity === undefined && variant === undefined) return askOutput('both');
    if (entity === undefined) return askOutput('entity');
    if (variant === undefined) return askOutput('variant');
    const template = CONTRACT_TEMPLATES.find(
      (item) => item.entity === entity && item.variant === variant,
    );
    const path = template === undefined ? undefined : await diskPathOf(deps, template);
    if (template === undefined || path === undefined) {
      return {
        status: 'file_missing',
        message:
          'Файла шаблона этого договора нет среди разрешённых шаблонов: спецификацию взять ' +
          'неоткуда. Файл не отправлен. Скажи об этом прямо, другой шаблон не подставляй.',
      };
    }
    const forms = requirePort(deps.documentForms, 'спецификации и формы');
    const source = await readAllowedTemplate(deps, path);
    try {
      const appendix = await forms.extractAppendix({
        fileName: templateBaseName(source.path),
        bytes: source.content,
        number: OWN_APPENDIX_NUMBER,
        signal: context.signal,
      });
      // Тот же рендер, что у сборки документа: поля - «[ЗАПОЛНИТЬ]», проверка перед отправкой.
      const file = await buildBlankFile(
        deps.renderer,
        {
          path: source.path,
          content: appendix.bytes,
          fileName: `${FILE_PREFIX}${templateBaseName(source.path)}`,
        },
        'specification',
        deps.log,
      );
      // Ключ канала: путь шаблона, тред и номер реплики - как ключ операции, но и для канала.
      await deps.chat.sendFile(
        context.threadId,
        file,
        joinKey(CHANNEL_KEY_PREFIX, source.path, context.threadId, context.turnNumber),
      );
      return {
        status: 'sent',
        fileName: file.name,
        message:
          `Пустая спецификация к шаблону «${template.title}» отправлена файлом: только ` +
          'приложение № 1, без договора и без данных сделки. «[ЗАПОЛНИТЬ]» в файле - места ' +
          'для заполнения.',
      };
    } catch (error) {
      if (!(error instanceof DocumentFormRefusedError)) throw error;
      return { status: 'refused', message: ownTemplateRefusalText(error.reason) };
    }
  },
});
