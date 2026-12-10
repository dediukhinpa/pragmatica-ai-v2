import { z } from 'zod';
import {
  DOCUMENT_KINDS,
  dealDocumentSchema,
  type DealDocument,
  type DocumentLine,
  type Supplier,
  type SupplierQuote,
} from '../../kit/domain/models';
import { describeQuoteGap } from '../../kit/domain/quotes';
import { parseIsoDeadline } from '../../kit/domain/iso-datetime';
import { quoteTotal } from '../../kit/domain/supplier-document';
import { supplierRequisitesRecord, validateSupplierRequisites } from '../../kit/domain/requisites';
import { defineTool, type ToolDefinition } from '@business-ai/core';
import { requirePort, stableHash } from '@business-ai/core';
import { supplierOfRequest } from '../order-calc/request-suppliers';
import { cardsByNearName } from '../suppliers/supplier-near-name';
import { disabledKindMessage } from './enabled-kinds';
import { resolveRenderContext } from './contract-number';
import { todayIso } from './issue-date';
import { contractTemplateByPath, isNdaTemplatePath } from './template-registry';
import { requestLabel } from '../order-calc/request-title';
import { notePreparedContract } from './prepared-contract';
import {
  checkContractRegistry,
  ndaMainContractNamed,
  registryCheckSchema,
  withRegistryMainContract,
  type RegistryCheck,
} from './registry-check';
import type { DocumentsDeps } from './deps';

/** Название заявки для сообщения сотруднику; без хранилищ - нейтральная подпись, не id. */
async function requestName(deps: DocumentsDeps, requestId: string): Promise<string> {
  if (deps.state === undefined || deps.requests === undefined) return 'без названия';
  return requestLabel({ state: deps.state, requests: deps.requests }, requestId);
}

const inputSchema = z.object({
  kind: z.enum(DOCUMENT_KINDS),
  /** Заявка с выбранным КП; для NDA не нужна. */
  requestId: z.string().min(1).optional(),
  supplierId: z.string().min(1),
  /**
   * Название контрагента со слов сотрудника: нужно, когда поставщика нет в базе (patch-141).
   * Документ всё равно собирается с этим названием, реквизиты - маркеры.
   */
  supplierName: z.string().trim().min(1).optional(),
  /** Номер документа, кроме договора на поставку: номер договора присваивает система. */
  number: z.string().min(1).optional(),
  /** Шаблон договора (путь из findTemplate): по нему система выдаёт номер юрлица. */
  templatePath: z.string().min(1).optional(),
  /** Дата документа со слов сотрудника; не названа - у NDA маркер, у остальных сегодня. */
  issuedAt: z.string().min(1).optional(),
  dueDate: z.string().min(1).optional(),
  /** Наше юрлицо; без него берётся первое из настроенных. */
  buyer: z.string().min(1).optional(),
  /**
   * Поля шаблона договора, которые назвал сотрудник (номер спецификации, гарантия, контакты):
   * ключ - метка шаблона. Допустимые метки и вопросы: checkTemplateFields.
   */
  templateFields: z.record(z.string()).optional(),
});
type PrepareInput = z.infer<typeof inputSchema>;

/** Валюта документа без КП (NDA): сумм в нём нет, поле обязательно по схеме. */
const DEFAULT_CURRENCY = 'RUB';

interface PrepareOutput {
  /**
   * Документ собран из имеющегося (true почти всегда). false - только если вид документа
   * выключен. Поставщика нет в базе - документ собирается с маркерами (решение владельца
   * 08.12): сначала файл, потом вопрос о карточке.
   */
  ready: boolean;
  document?: DealDocument | undefined;
  /** false - поставщика нет в базе: документ собран по названию со слов сотрудника. */
  supplierInBase?: boolean | undefined;
  /** Вопросы и предупреждения: чего не хватило; в документе это места с маркерами. */
  questions: string[];
  /**
   * Карточка взята по близкому названию (опечатка, patch-165): фразу сказать сотруднику прямо,
   * вместе с выдачей документа.
   */
  supplierNote?: string | undefined;
  /**
   * Несколько карточек с близким названием (patch-165): документ НЕ собран, спроси сотрудника,
   * кого из них он имел в виду (`supplierId` выбранного - в повторный вызов).
   */
  supplierChoices?: Array<{ id: string; name: string }> | undefined;
  /**
   * Договор и NDA: итог проверки реестров договоров кодом (patch-147) и готовая фраза для
   * ответа сотруднику (summary). Модель не может «забыть» проверить реестр.
   */
  registryCheck?: RegistryCheck | undefined;
}

/** Коды пометок КП, о которых предупреждаем (цена, условия оплаты, срок поставки). */
const BLOCKING_GAPS: ReadonlySet<string> = new Set(['no_price', 'no_payment_terms', 'no_delivery']);

/**
 * Соглашение о неразглашении (шаблон NDA): документ из карточки поставщика, без КП, позиций и
 * сумм. Номер NDA система не присваивает. Не хватает данных - документ собирается из
 * имеющегося, вопросы уходят в `questions`.
 */
function prepareNda(
  input: PrepareInput,
  supplier: Supplier,
  questions: string[],
  deps: DocumentsDeps,
  issuedAt: string,
): PrepareOutput {
  const buyer = input.buyer ?? deps.ownCompanyNames[0];
  if (buyer === undefined) questions.push('Не задано наше юрлицо (buyer).');
  const number = input.number ?? '';
  const document: DealDocument = {
    id: 'doc-' + stableHash([input.supplierId, 'nda', number, issuedAt]),
    kind: input.kind,
    number,
    // Нет юрлица - пустое значение: в договоре будет маркер, а не отказ в сборке.
    buyer: buyer ?? '',
    seller: supplier.name,
    lines: [],
    total: 0,
    currency: DEFAULT_CURRENCY,
    issuedAt,
    dueDate: input.dueDate,
    supplierId: input.supplierId,
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    requisites: supplierRequisitesRecord(supplier),
    ...(input.templateFields === undefined ? {} : { templateFields: input.templateFields }),
    // Всё собрано кодом из карточки поставщика; дату и поля шаблона назвал сотрудник.
    fieldSources: {
      buyer: input.buyer === undefined ? 'knowledge' : 'employee',
      seller: 'knowledge',
      requisites: 'knowledge',
      total: 'knowledge',
      ...issuedAtSource(input, issuedAt),
      ...(input.dueDate === undefined ? {} : { dueDate: 'employee' as const }),
      ...(input.templateFields === undefined ? {} : { templateFields: 'employee' as const }),
    },
  };
  return { ready: true, document, questions };
}

/**
 * Собрать документ с поставщиком кодом: реквизиты из базы, позиции, цены и условия из КП.
 * Модель не набирает числа и реквизиты руками. Не хватает данных (заявки, КП, цены, условий) -
 * документ собирается из имеющегося, а вопросы уходят в `questions` как предупреждения.
 */
const assembleSupplierDocument = defineTool<PrepareInput, PrepareOutput, DocumentsDeps>({
  name: 'prepareSupplierDocument',
  description:
    'Собрать документ с поставщиком (договор, закрывающие) из базы и КП: реквизиты поставщика, ' +
    'позиции, цены, количества, итог, условия оплаты и срок поставки подставляет код. ' +
    'Параметры: kind, requestId, supplierId, issuedAt (только названная сотрудником дата; ' +
    'нет - у NDA маркер, у остальных сегодня), templatePath (для ' +
    'договора), number (номер документа, который назвал сотрудник: принимается как есть, для ' +
    'любого вида, в том числе составной «103/11-26 / 17/10»; не назвал - в файле маркер ' +
    '«[ЗАПОЛНИТЬ: номер договора]», систему о номере не спрашивай), при необходимости ' +
    'dueDate, buyer и templateFields (поля шаблона договора от сотрудника). Нет заявки, КП, ' +
    'цены или условий - документ всё равно собирается из имеющегося, а questions содержит ' +
    'чего не хватило: это пропуски (в файле маркеры), а не вопросы; сотруднику их не задавай, ' +
    'перечисли в итоге, ничего не выдумывай. Спрашивать можно только юрлицо, вид договора и ' +
    'контрагента (только если его не назвали вовсе). ready=false только если вид документа ' +
    'выключен. Поставщика нет в базе - документ всё равно собирается: supplierId - как назвал ' +
    'сотрудник, supplierName - название контрагента с его слов, реквизиты - маркеры; файл ' +
    'выдай как обычно, вопрос о карточке - после выдачи. Название с опечаткой код сверяет с ' +
    'базой сам: supplierNote - карточка взята по близкому названию, скажи это сотруднику ' +
    'прямо; supplierChoices - документа нет, спроси, кого из них имел в виду сотрудник, и ' +
    'вызови снова с его supplierId. Готовый document передай ' +
    'в validateDocument и handoffForReview. NDA (templatePath шаблона NDA, kind=contract): КП ' +
    'и requestId не нужны, документ собирается из карточки поставщика. Договор и NDA: реестры ' +
    'договоров код проверяет сам (registryCheck): перескажи registryCheck.summary в итоге как ' +
    'есть; у NDA с одним основным договором его номер и дата уже в templateFields.',
  inputSchema,
  outputSchema: z.object({
    ready: z.boolean(),
    document: dealDocumentSchema.optional(),
    supplierInBase: z.boolean().optional(),
    questions: z.array(z.string()),
    supplierNote: z.string().optional(),
    supplierChoices: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
    registryCheck: registryCheckSchema.optional(),
  }),
  async execute(original, deps) {
    // Выключенный вид отклоняется кодом (`DOCUMENTS_ENABLED_KINDS`), схема от флага не зависит.
    const disabled = disabledKindMessage(deps, original.kind);
    if (disabled !== undefined) return { ready: false, questions: [disabled] };
    // Выбранный сотрудником без права на карточки поставщик записан только в заявке.
    const exact = await supplierOfRequest(deps, original.requestId, original.supplierId);
    // Точно не нашёлся: название с опечаткой сверяется с базой ДО сборки (patch-165).
    const near = exact === null ? await nearSupplier(original, deps) : undefined;
    if (near?.kind === 'several') {
      return { ready: false, questions: [SEVERAL_NEAR_TEXT], supplierChoices: near.choices };
    }
    const input = near?.kind === 'one' ? { ...original, supplierId: near.id } : original;
    const found =
      near?.kind === 'one'
        ? await supplierOfRequest(deps, input.requestId, input.supplierId)
        : exact;
    // Поставщика нет в базе (живой баг 08.12: NDA с новым поставщиком не ушло, агент сначала
    // спросил о карточке). Решение владельца: документ уходит в любом случае - с названием со
    // слов сотрудника и маркерами «[ЗАПОЛНИТЬ: …]» на месте реквизитов; вопрос о карточке
    // задаётся после выдачи, а «да» с реквизитами ведёт к пересборке. Реквизиты не выдумываются.
    const supplier: Supplier = found ?? {
      id: input.supplierId,
      name: input.supplierName ?? input.supplierId,
    };
    // Дату сотрудник мог не назвать: тогда это сегодня по часам зависимостей. Кроме NDA
    // (patch-147, жалоба 09.12: «дата договора» попала в «заполнено», хотя её никто не называл):
    // дату соглашения код не придумывает - пусто, в файле маркер «[ЗАПОЛНИТЬ: дата договора]».
    const nda =
      input.kind === 'contract' && isNdaTemplatePath(input.templatePath, deps.templatesPrefix);
    const issuedAt = input.issuedAt ?? (nda ? '' : todayIso(deps));
    const questions =
      found === null
        ? [unknownSupplierNote(supplier.name)]
        : validateSupplierRequisites(supplier).map((issue) => issue.message);
    const assembled = await assembleFor(input, supplier, questions, deps, issuedAt);
    // Название назвал сотрудник, а не карточка: источник поля - его слова.
    const named = found === null ? fromEmployeeWords(assembled) : assembled;
    const output = near?.kind === 'one' ? { ...named, supplierNote: near.note } : named;
    return input.kind === 'contract' ? withRegistryCheck(input, supplier, output, deps) : output;
  },
});

/** Ответ, когда близких карточек несколько: документ не собирается, вопрос сотруднику. */
const SEVERAL_NEAR_TEXT =
  'Точного совпадения в базе нет, а близких по названию карточек несколько (supplierChoices): ' +
  'документ не собран, чтобы не подставить чужие реквизиты. Спроси сотрудника, кого он имел в ' +
  'виду, и вызови снова с supplierId выбранного.';

/** Итог сверки названия с опечаткой: одна карточка или несколько на выбор. */
type NearSupplier =
  | { kind: 'one'; id: string; note: string }
  | { kind: 'several'; choices: Array<{ id: string; name: string }> };

/**
 * Карточка по названию с опечаткой (patch-165): название со слов сотрудника, иначе
 * `supplierId`, как его передала модель. Нет близких или сбой поиска - undefined, документ
 * собирается прежним путём (с названием и маркерами).
 */
async function nearSupplier(
  input: PrepareInput,
  deps: DocumentsDeps,
): Promise<NearSupplier | undefined> {
  const said = input.supplierName ?? input.supplierId;
  const cards = await cardsByNearName(deps.suppliers, said).catch(() => []);
  const [only] = cards;
  if (cards.length === 1 && only !== undefined) {
    return {
      kind: 'one',
      id: only.id,
      note:
        `Поставщика «${said}» точно нет в базе; взята карточка с близким названием ` +
        `«${only.name}» - вероятно, опечатка. Если имелся в виду другой поставщик, скажите.`,
    };
  }
  if (cards.length > 1) {
    return { kind: 'several', choices: cards.map((card) => ({ id: card.id, name: card.name })) };
  }
  return undefined;
}

/**
 * Договор и NDA: реестры договоров проверяет код, а не модель (patch-147, живая жалоба 09.12:
 * для NDA модель реестр не вызывала и писала «посмотрите номер в реестре»). Поиск - по названию
 * и ИНН поставщика; итог и готовая фраза - в registryCheck. NDA с одним основным договором в
 * реестре юрлица шаблона получает его номер и дату. Сбой реестра сборку не останавливает.
 */
async function withRegistryCheck(
  input: PrepareInput,
  supplier: Supplier,
  output: PrepareOutput,
  deps: DocumentsDeps,
): Promise<PrepareOutput> {
  const nda = isNdaTemplatePath(input.templatePath, deps.templatesPrefix);
  const template =
    input.templatePath === undefined
      ? undefined
      : contractTemplateByPath(input.templatePath, deps.templatesPrefix ?? '');
  const document = output.document;
  const numberNamed = nda
    ? ndaMainContractNamed(document)
    : (document?.number ?? input.number ?? '').trim() !== '';
  const registryCheck = await checkContractRegistry(
    deps,
    { name: supplier.name, inn: supplier.inn },
    { nda, entity: template?.entity, numberNamed },
  );
  return {
    ...output,
    ...(document === undefined || !nda
      ? {}
      : { document: withRegistryMainContract(document, registryCheck) }),
    registryCheck,
  };
}

/** Сборка по карточке (или по названию со слов сотрудника, если карточки нет). */
async function assembleFor(
  input: PrepareInput,
  supplier: Supplier,
  questions: string[],
  deps: DocumentsDeps,
  issuedAt: string,
): Promise<PrepareOutput> {
  // NDA не привязано к КП: позиций, цен и сумм в нём нет, собирается из карточки поставщика.
  if (input.kind === 'contract' && isNdaTemplatePath(input.templatePath, deps.templatesPrefix)) {
    return prepareNda(input, supplier, questions, deps, issuedAt);
  }
  const requestId = input.requestId;
  let quote: SupplierQuote | null = null;
  if (requestId === undefined) {
    questions.push(
      'Заявка с выбранным КП поставщика не указана: документ собран без позиций, цен и ' +
        'условий из КП, на их месте маркеры.',
    );
  } else {
    quote = await requirePort(deps.quotes, 'хранилище КП').get(requestId, input.supplierId);
    if (quote === null) {
      questions.push(
        // Сотруднику показываем название заявки, а не внутренний id (этап 152).
        `КП поставщика по заявке «${await requestName(deps, requestId)}» не найдено. ` +
          'Документ собран без позиций, цен и условий из КП, на их месте маркеры.',
      );
    }
  }

  const lines: DocumentLine[] = [];
  if (quote !== null) {
    for (const gap of quote.gaps) {
      if (BLOCKING_GAPS.has(gap.code)) questions.push(`В КП ${describeQuoteGap(gap)}.`);
    }
    if (quote.lines.some((line) => line.isReplacement === true)) {
      questions.push(
        'Поставщик предложил замену позиции: решение за менеджером, в документ не включена.',
      );
    }
    const now = deps.clock?.now();
    if (
      now !== undefined &&
      quote.validUntil !== undefined &&
      (parseIsoDeadline(quote.validUntil) ?? Date.parse(quote.validUntil)) < now.getTime()
    ) {
      questions.push(`КП действовало до ${quote.validUntil}: подтвердите условия у поставщика.`);
    }
    for (const line of quote.lines) {
      if (line.isReplacement === true) continue;
      if (line.unitPrice === undefined) {
        questions.push(`Позиция «${line.productName}» не вошла в документ: в КП нет цены.`);
        continue;
      }
      // Количество берётся только из КП; нет его - спросим сотрудника, а не выдумаем.
      const quantity = line.quantity;
      if (quantity === undefined) {
        questions.push(
          `Позиция «${line.productName}» не вошла в документ: в КП нет количества.`,
        );
      } else {
        lines.push({
          name: line.productName,
          quantity,
          unitPrice: line.unitPrice,
          // Единица и срок строки из КП переносятся как есть: их сверяет код (сверка с КП).
          ...(line.unit === undefined ? {} : { unit: line.unit }),
          ...(line.deliveryDays === undefined ? {} : { deliveryDays: line.deliveryDays }),
          // Характеристики и срок из КП; нет их - спросит checkTemplateFields.
          ...(line.notes === undefined || line.notes.trim() === ''
            ? {}
            : { characteristics: line.notes.trim() }),
          ...(line.deliveryDays === undefined ? {} : { term: `${line.deliveryDays} дн.` }),
        });
      }
    }
  }
  const buyer = input.buyer ?? deps.ownCompanyNames[0];
  if (buyer === undefined) questions.push('Не задано наше юрлицо (buyer).');
  const currency = quote?.currency ?? DEFAULT_CURRENCY;
  // Валюта не из КП - не молчаливая подстановка: сотрудник получает предупреждение.
  if (quote?.currency === undefined) {
    questions.push(`Валюта не взята из КП: указана ${DEFAULT_CURRENCY}, проверьте.`);
  }
  // Номер договора присваивает система по шаблону; остальным документам его называет сотрудник.
  let number = input.number ?? '';
  if (input.kind === 'contract' && input.templatePath !== undefined) {
    // Номер выдаётся и черновику с пропусками (решение владельца); повтор той же операции
    // номер не тратит: ключ выдачи не зависит от полноты данных.
    const draft: DealDocument = {
      id: '',
      kind: input.kind,
      number,
      buyer: buyer ?? '',
      seller: supplier.name,
      lines: [],
      total: 0,
      currency,
      issuedAt,
      supplierId: input.supplierId,
      ...(requestId === undefined ? {} : { requestId }),
    };
    number = (await resolveRenderContext(draft, deps, input.templatePath, 'issue')).document
      .number;
  } else if (number === '') {
    questions.push(
      input.kind === 'contract'
        ? 'Какой шаблон договора брать (юрлицо и вид продукции)?'
        : 'Какой номер у документа?',
    );
  }

  const document: DealDocument = {
    id:
      'doc-' +
      stableHash([input.supplierId, input.kind, number, issuedAt, requestId ?? '']),
    kind: input.kind,
    number,
    buyer: buyer ?? '',
    seller: supplier.name,
    lines,
    total:
      quote === null
        ? 0
        : quoteTotal(quote, (name) => lines.find((l) => l.name === name)?.quantity),
    currency,
    issuedAt,
    dueDate: input.dueDate,
    supplierId: input.supplierId,
    ...(requestId === undefined ? {} : { requestId }),
    paymentTerms: quote?.paymentTerms,
    deliveryDays: quote?.deliveryDays,
    requisites: supplierRequisitesRecord(supplier),
    ...(input.templateFields === undefined ? {} : { templateFields: input.templateFields }),
    // Всё собрано кодом из карточки поставщика и КП; номер и даты назвал сотрудник.
    fieldSources: {
      buyer: input.buyer === undefined ? 'knowledge' : 'employee',
      seller: 'knowledge',
      requisites: 'knowledge',
      ...(quote === null
        ? {}
        : {
            lines: 'knowledge' as const,
            total: 'knowledge' as const,
            paymentTerms: 'knowledge' as const,
            deliveryDays: 'knowledge' as const,
          }),
      ...issuedAtSource(input, issuedAt),
      ...(input.dueDate === undefined ? {} : { dueDate: 'employee' as const }),
      ...(input.templateFields === undefined ? {} : { templateFields: 'employee' as const }),
    },
  };
  return { ready: true, document, questions };
}

/**
 * Источник даты документа (patch-147, решение связного 09.12): названная сотрудником - employee,
 * сегодняшняя от системы - knowledge (как у прочих значений по умолчанию), пустая - без отметки.
 * По ней отчёт о заполнении отличает дату сотрудника от даты системы.
 */
function issuedAtSource(
  input: PrepareInput,
  issuedAt: string,
): { issuedAt?: 'employee' | 'knowledge' } {
  if (input.issuedAt !== undefined) return { issuedAt: 'employee' };
  return issuedAt === '' ? {} : { issuedAt: 'knowledge' };
}

/** Пометка для итога: поставщика нет в базе, реквизиты - маркеры, вопрос о карточке потом. */
function unknownSupplierNote(name: string): string {
  return (
    `Поставщика «${name}» нет в базе: документ собран с названием со слов сотрудника, ` +
    'реквизиты - маркеры «[ЗАПОЛНИТЬ: …]». Выдай файл как обычно; вопрос о карточке - после ' +
    'выдачи.'
  );
}

/** Документ без карточки: название контрагента - со слов сотрудника, реквизитов нет. */
function fromEmployeeWords(output: PrepareOutput): PrepareOutput {
  const { document } = output;
  if (document === undefined) return { ...output, supplierInBase: false };
  const { requisites: _none, ...sources } = document.fieldSources ?? {};
  return {
    ...output,
    supplierInBase: false,
    document: { ...document, fieldSources: { ...sources, seller: 'employee' } },
  };
}

/**
 * Сборка документа с поставщиком; для договора код запоминает в треде, по какому поставщику он
 * собран: по этой записи (а не по виду документа со слов модели) разрешено дополнение карточки
 * из договора (этап 219). Запись только при `ready` и только для вида `contract`.
 */
export const prepareSupplierDocument: ToolDefinition<unknown, PrepareOutput, DocumentsDeps> = {
  ...assembleSupplierDocument,
  async execute(rawInput, deps, context) {
    // Вход уже проверен схемой внутри сборки; здесь только читаем вид и поставщика.
    const output = await assembleSupplierDocument.execute(rawInput, deps, context);
    const input = inputSchema.parse(rawInput);
    // Карточки нет - дополнять нечего (там действует предложение завести её).
    if (output.ready && output.supplierInBase !== false && input.kind === 'contract') {
      await notePreparedContract(deps.state, context.threadId, input.supplierId);
    }
    return output;
  },
};
