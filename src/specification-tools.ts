import { z } from 'zod';
import {
  assertEmployeeChatTurn,
  defineTool,
  joinKey,
  requirePort,
  sha256HexSync,
  toStoredJson,
  turnPredecessor,
} from '@business-ai/core';
import type { ToolContext } from '@business-ai/core';
import { applyOwnSignatory } from './agents/documents/own-signatory';
import { applySellerNoSeal } from './agents/documents/seller-seal';
import { assertDocumentBuildable, documentWarnings } from './agents/documents/checks';
import { assertTemplateOwnSideMatches } from './agents/documents/own-requisites';
import { resolveRenderContext } from './agents/documents/contract-number';
import { AWAITING_REVIEW, REVIEW_NAMESPACE, type DocumentsDeps } from './agents/documents/deps';
import { disabledKindMessage } from './agents/documents/enabled-kinds';
import { documentFingerprint } from './agents/documents/fingerprint';
import {
  buildRenderData,
  isoDay,
  outputFileName,
  parseDocumentDate,
} from './agents/documents/render-data';
import { renderWithMarkers } from './agents/documents/render-with-markers';
import { assessSupplierDocument } from './agents/documents/supplier-checks';
import { readAllowedTemplate } from './agents/documents/template-access';
import {
  LINES_LIST_NAME,
  fillTemplateGaps,
  type TemplateGap,
} from './agents/documents/template-fields';
import { contractTemplateByPath } from './agents/documents/template-registry';
import { pickFormFile } from './chat-form-file';
import { convertedNote, ownTemplateRefusalText, refusalText } from './document-form-texts';
import { DocumentFormRefusedError } from './document-forms-client';
import type { RefilledSpecification, SpecificationLine } from './document-forms-client';
import { deliverWithReport, maskLongNumbers, reportInstruction } from './fill-report';
import type { FillReport } from './fill-report';
import { findEmptyPlaces } from './form-scan';
import {
  amountInWords,
  integerInWords,
  kopecksDigits,
  rublesInWords,
} from './kit/domain/amount-in-words';
import { formatPriceAmount } from './kit/domain/market-price';
import { dealDocumentSchema, type DealDocument } from './kit/domain/models';
import { fromMinorUnits, lineCents, sumLineCents, toMinorUnits } from './kit/domain/money';
import { vatIncludedInTotal, vatRateOn } from './kit/domain/vat';
import { templateFillReport } from './template-fill-report';
import { foundIn, isGrounded, readValueSources } from './value-sources';

/**
 * Спецификация отдельно от договора (п.11): по приложению № 1 нашего шаблона или по форме из
 * договора, присланного в чат. Отдельного вида документа у неё нет: это часть договора, поэтому
 * она доступна, только если включён вид `contract`, и других видов не включает.
 */

/** Спецификация - приложение № 1 всех наших договоров на поставку. */
const OWN_APPENDIX_NUMBER = 1;
const MAX_APPENDIX_NUMBER = 99;
/** Пределы сервиса документов. */
const MAX_LINES = 500;
const MAX_TEXT = 2000;
const KOPECKS_PER_RUBLE = 100;
/** Сколько несошедшихся значений называем модели. */
const MAX_LISTED = 20;
const CONTRACT_EXTENSIONS = ['.docx', '.doc', '.rtf'] as const;
const FILE_PREFIX = 'Спецификация_';
const ROUBLE = 'RUB';

const STATUSES = [
  'sent',
  'kind_disabled',
  'no_template',
  'no_file',
  'total_mismatch',
  'not_confirmed',
  'unsupported_currency',
  'refused',
] as const;

const outputSchema = z.object({
  status: z.enum(STATUSES),
  fileName: z.string().optional(),
  reason: z.string().optional(),
  /** Замечания проверок: цифры реквизитов скрыты. */
  warnings: z.array(z.string()).optional(),
  message: z.string(),
});
type SpecificationOutput = z.infer<typeof outputSchema>;

const SENT_MESSAGE =
  'Спецификация отправлена отдельным файлом без подписи, статус «ожидает проверки». Договор ' +
  'не собирался и не менялся.';

const NO_TEMPLATE_MESSAGE =
  'Для этого шаблона спецификации нет: она есть только в договорах на готовую и на ' +
  'контрактную продукцию (Мастер Гифтс и Прагматика). Файл не отправлен. Уточни тип продукции ' +
  'и юрлицо и возьми шаблон из findTemplate. Если у сотрудника своя форма, попроси прислать ' +
  'договор с ней и используй sendSpecificationFromFile.';

/**
 * Отправить готовую спецификацию со списком и отметить, что она ждёт проверки. Возвращает
 * указание модели о списке (patch-147: в режиме reply в нём сам список для её ответа).
 */
async function deliver(
  deps: DocumentsDeps,
  context: ToolContext,
  key: string,
  file: { name: string; mimeType: string; content: Uint8Array },
  report: FillReport,
): Promise<string> {
  const threadId = deps.reviewerThreadId ?? context.threadId;
  const status = await deliverWithReport({
    chat: deps.chat,
    enabled: deps.fillReport,
    mode: deps.fillReportMode,
    log: deps.log,
    employeeThreadId: context.threadId,
    fileThreadId: threadId,
    file,
    // Получатель и ход сотрудника: новая реплика - новый файл, повтор хода - тот же ключ.
    key: joinKey(key, threadId, turnPredecessor(context.threadId, context.turnNumber)),
    report,
  });
  await deps.state?.put(
    REVIEW_NAMESPACE,
    joinKey('specification', sha256HexSync(key)),
    toStoredJson({
      status: AWAITING_REVIEW,
      kind: 'contract',
      mode: 'specification',
      fileName: file.name,
      handedAt: (deps.clock?.now() ?? new Date()).toISOString(),
    }),
    { done: true },
  );
  return reportInstruction(status, report);
}

/** Спецификации нет, если договоры выключены: это их часть. */
function disabled(deps: DocumentsDeps): SpecificationOutput | undefined {
  const message = disabledKindMessage(deps, 'contract');
  return message === undefined ? undefined : { status: 'kind_disabled', message };
}

const ownInput = z.object({
  /** Шаблон договора из findTemplate: из него берётся приложение № 1. */
  templatePath: z.string().min(1),
  /** Документ из prepareSupplierDocument с kind=contract. */
  document: dealDocumentSchema,
});
type OwnInput = { templatePath: string; document: DealDocument };

/**
 * Номер и дата спецификации только от сотрудника. Для приложения к новому договору код ставит
 * «№ 1» и дату договора, а отдельная спецификация обычно уже не первая: это была бы догадка.
 */
function withoutGuessedNumber(document: DealDocument, named: DealDocument): DealDocument {
  const { spec_number: _number, spec_date: _date, ...rest } = document.templateFields ?? {};
  const own = named.templateFields ?? {};
  const kept = Object.fromEntries(
    ['spec_number', 'spec_date'].flatMap((key) =>
      own[key] === undefined ? [] : [[key, own[key]] as const],
    ),
  );
  return { ...document, templateFields: { ...rest, ...kept } };
}

/** Пропуск относится к спецификации: метка или столбец таблицы есть в приложении. */
function belongsTo(labels: readonly string[], gap: TemplateGap): boolean {
  const hasItems = labels.some((label) => label.startsWith(`${LINES_LIST_NAME}.`));
  return labels.includes(gap.label) || (gap.label === LINES_LIST_NAME && hasItems);
}

/** Спецификация по нашему шаблону: одно приложение № 1, без самого договора. */
export const sendSpecification = defineTool<OwnInput, SpecificationOutput, DocumentsDeps>({
  name: 'sendSpecification',
  description:
    'Отправить ОТДЕЛЬНУЮ спецификацию без договора, по приложению № 1 нашего шаблона. ' +
    'templatePath - шаблон договора из findTemplate для нужного юрлица и типа продукции, ' +
    'document - из prepareSupplierDocument (kind=contract). Номер и дату договора бери со слов ' +
    'сотрудника; spec_number и spec_date передавай, только если он их назвал. Нет значения - ' +
    'в файле будет маркер. Суммы, НДС и пропись считает код; ставка НДС - на spec_date, без неё ' +
    'на месте НДС маркер. Договор не собирается. Если status не sent, перескажи message. ' +
    'Пустой бланк без сделки («шаблон спецификации») - sendBlankSpecification.',
  sideEffect: true,
  replay: 'confirm',
  inputSchema: ownInput,
  outputSchema,
  idempotencyKey: ({ templatePath, document }) =>
    joinKey(
      'specification',
      document.supplierId ?? document.seller,
      templatePath,
      document.number,
      document.issuedAt,
      document.requestId ?? '',
      documentFingerprint(document),
    ),
  // Ключ «на ход» (тред и реплика сотрудника): повтор хода (ретрай, возобновление) не шлёт файл
  // дважды, новая просьба - новая отправка. Без хода ключ жил в общем хранилище весь срок
  // хранения: та же спецификация уходила один раз, дальше кэш молча отвечал «отправлено».
  // Тред проверяющего (получатель) входит в ключ канала.
  idempotencyPredecessor: async (_input, _deps, threadId, turnNumber) =>
    turnPredecessor(threadId, turnNumber),
  async execute(input, deps, context) {
    assertEmployeeChatTurn(context);
    const off = disabled(deps);
    if (off !== undefined) return off;
    await assertDocumentBuildable(input.document, deps);
    const registered = contractTemplateByPath(input.templatePath, deps.templatesPrefix ?? '');
    if (
      registered === undefined ||
      registered.variant === 'nda' ||
      input.document.kind !== 'contract'
    ) {
      return { status: 'no_template', message: NO_TEMPLATE_MESSAGE };
    }
    const forms = requirePort(deps.documentForms, 'спецификации и формы');
    const printed = await readAllowedTemplate(deps, input.templatePath);
    // Нашу сторону и подписанта сверяет и подставляет код, и для этого нужен шаблон целиком.
    await assertTemplateOwnSideMatches(deps, printed, context.signal);
    const signed = await applyOwnSignatory(deps, printed, context.signal, input.document);
    // «М.П.» поставщика - только по просьбе сотрудника (флаг seller_no_seal), до вырезки
    // приложения.
    const template = await applySellerNoSeal(
      deps,
      signed,
      context.signal,
      input.document,
      context.threadId,
    );
    const resolved = await resolveRenderContext(input.document, deps, template.path, 'issue', {
      initiator: context.initiator,
      parties: true,
    });
    const doc = withoutGuessedNumber(resolved.document, input.document);
    // Ставка НДС - на дату спецификации со слов сотрудника, а не на дату договора: у договора
    // 2025 года и спецификации 2026 года она 22 %. Нет даты - маркер, ставку договора не берём.
    const data = buildRenderData(doc, {
      ...resolved.options,
      vatDate: doc.templateFields?.['spec_date'] ?? '',
    });
    const filled = fillTemplateGaps(template.path, data, doc, deps.templatesPrefix);
    const issues = [
      ...(await documentWarnings(doc, deps, context.threadId, template.path)),
      ...(await assessSupplierDocument(doc, deps, context.threadId, template.path)).issues,
      ...filled.warnings,
    ];
    try {
      const appendix = await forms.extractAppendix({
        fileName: template.path.split('/').pop() ?? template.path,
        bytes: template.content,
        number: OWN_APPENDIX_NUMBER,
        signal: context.signal,
      });
      const rendered = await renderWithMarkers(
        deps.renderer,
        {
          template: { kind: 'bytes', content: appendix.bytes },
          templatePath: template.path,
          outputName: `${FILE_PREFIX}${outputFileName(doc)}`,
        },
        filled,
      );
      const { file } = rendered;
      const reported = await deliver(
        deps,
        context,
        joinKey('specification', template.path, doc.number, documentFingerprint(input.document)),
        file,
        templateFillReport({
          fileName: file.name,
          data: filled.data,
          gaps: rendered.gaps.filter((gap) => belongsTo(appendix.placeholders, gap)),
          labels: appendix.placeholders,
          notes: ['номер и дата договора: к нему относится спецификация'],
        }),
      );
      return {
        status: 'sent',
        fileName: file.name,
        warnings: [...new Set(issues.map((issue) => maskLongNumbers(issue.message)))],
        message: `${SENT_MESSAGE}${reported}`,
      };
    } catch (error) {
      if (!(error instanceof DocumentFormRefusedError)) throw error;
      const { reason } = error;
      return { status: 'refused', reason, message: ownTemplateRefusalText(reason) };
    }
  },
});

const shortText = z.string().trim().min(1).max(MAX_TEXT);
const lineSchema = z.object({
  name: shortText,
  quantity: z.number().positive().finite(),
  unitPrice: z.number().positive().finite(),
  /** Сумма строки, если её назвал источник: код сверяет её со своим расчётом. */
  sum: z.number().nonnegative().finite().optional(),
  characteristics: shortText.optional(),
  term: shortText.optional(),
});

const fileInput = z.object({
  fileName: z.string().trim().min(1).optional(),
  appendixNumber: z.number().int().min(1).max(MAX_APPENDIX_NUMBER).optional(),
  lines: z.array(lineSchema).min(1).max(MAX_LINES),
  /** Итог, который назвал сотрудник или КП: код сверяет его с суммой позиций. */
  total: z.number().nonnegative().finite().optional(),
  specNumber: shortText.optional(),
  specDate: shortText.optional(),
  contractNumber: shortText.optional(),
  contractDate: shortText.optional(),
  supplierId: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
});
type FileInput = z.infer<typeof fileInput>;

/** Рубли с копейками: «5 000,00». */
function moneyText(cents: number): string {
  const rubles = formatPriceAmount(Math.trunc(cents / KOPECKS_PER_RUBLE));
  return `${rubles},${kopecksDigits(cents % KOPECKS_PER_RUBLE)}`;
}

/** Цена как в расчёте: округлять её для показа нельзя, иначе строка не сойдётся с суммой. */
function priceText(price: number): string {
  const cents = toMinorUnits(price);
  return fromMinorUnits(cents) === price ? moneyText(cents) : String(price).replace('.', ',');
}

const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Итог цифрами и прописью; слишком большой для прописи суммы нет. */
function totalTexts(cents: number): { text: string; words: string } | undefined {
  const rubles = Math.trunc(cents / KOPECKS_PER_RUBLE);
  const words = integerInWords(rubles);
  const unit = rublesInWords(rubles)?.split(' ').pop();
  const full = amountInWords(cents);
  if (words === undefined || unit === undefined || full === undefined) return undefined;
  const kopecks = kopecksDigits(cents % KOPECKS_PER_RUBLE);
  const amount = formatPriceAmount(rubles);
  return {
    text: `${amount} (${capitalized(words)}) ${unit} ${kopecks} копеек`,
    words: capitalized(full),
  };
}

/** Где суммы источника не сошлись с расчётом кода. */
function sumMismatches(input: FileInput): string[] {
  const rows = input.lines.flatMap((line, index) => {
    const counted = lineCents(line.quantity, line.unitPrice);
    return line.sum === undefined || toMinorUnits(line.sum) === counted
      ? []
      : [`строка ${index + 1}: ${moneyText(counted)}, а указано ${priceText(line.sum)}`];
  });
  const total = sumLineCents(input.lines);
  return input.total === undefined || toMinorUnits(input.total) === total
    ? rows
    : [...rows, `итог позиций ${moneyText(total)}, а указано ${priceText(input.total)}`];
}

/** Какие значения не подтверждены: названия мест, самих значений в ответе нет. */
function unconfirmed(
  input: FileInput,
  sources: Awaited<ReturnType<typeof readValueSources>>,
): string[] {
  const rows = input.lines.flatMap((line, index) =>
    (
      [
        ['наименование', line.name],
        ['количество', String(line.quantity)],
        ['цена', String(line.unitPrice)],
        ['характеристики', line.characteristics],
        ['срок', line.term],
      ] as const
    ).flatMap(([title, value]) =>
      value === undefined || isGrounded(value, sources) ? [] : [`строка ${index + 1}: ${title}`],
    ),
  );
  // Номера и даты - только слова сотрудника: в файлах они могут быть от прежней сделки.
  const header = (
    [
      ['номер спецификации', input.specNumber],
      ['дата спецификации', input.specDate],
      ['номер договора', input.contractNumber],
      ['дата договора', input.contractDate],
    ] as const
  ).flatMap(([title, value]) =>
    value === undefined || foundIn(value, sources.employee) ? [] : [title],
  );
  return [...header, ...rows];
}

/** Что проверить в спецификации по присланной форме: остатки прежнего договора называет код. */
function refillNotes(result: RefilledSpecification): string[] {
  const more = result.keptTotal - result.kept.length;
  const amount = (label: string, value: number): string[] =>
    value > 0 ? [`${label}: ${value}`] : [];
  return [
    'стороны, реквизиты и остальной текст взяты из присланного файла без изменений, сверьте их',
    ...result.kept.map((line) => `осталось из присланного файла: «${line}»`),
    ...(more > 0 ? [`и ещё таких строк из присланного файла: ${more}`] : []),
    ...amount('прежних наименований в тексте условий', result.oldNamesLeft),
    ...result.notPlaced.map((title) => `в форме нет места для: ${title}`),
    ...amount('удалено картинок (печати, подписи, фото)', result.imagesRemoved),
    ...amount('осталось картинок (логотип или надпись)', result.imagesKept),
    ...amount('удалено скрытых фрагментов', result.hiddenRemoved),
    ...amount('осталось прежних отметок и списков выбора', result.choicesKept),
    'ставка НДС выбрана по дате спецификации: сверьте её, особенно если поставщик без НДС',
    ...convertedNote(result.convertedFrom),
  ];
}

const NOT_CONFIRMED_MESSAGE =
  'Не подтверждены (нет в сообщениях сотрудника, КП по заявке и других присланных файлах; ' +
  'номера и даты - только слова сотрудника): {list}. Файл не отправлен. Позиции самого ' +
  'договора-формы источником не считаются: это прежняя сделка. Уточни значения у сотрудника, ' +
  'не придумывай их.';

/** Спецификация по форме из присланного договора: остатки прежней сделки убирает сервис. */
export const sendSpecificationFromFile = defineTool<
  FileInput,
  SpecificationOutput,
  DocumentsDeps
>({
  name: 'sendSpecificationFromFile',
  description:
    'Отправить ОТДЕЛЬНУЮ спецификацию по форме из договора, присланного в этот чат (docx, .doc, ' +
    'RTF): договора поставщика или нашего прежнего. lines - позиции НОВОЙ сделки из слов ' +
    'сотрудника, КП по заявке (supplierId и requestId) или другого файла чата, но не из ' +
    'самого договора. total и lines[].sum передавай, только если их назвал источник: код сверит ' +
    'расчёт. Номера и даты - только те, что назвал сотрудник; нет значения - в файле ' +
    'маркер. appendixNumber - если сотрудник указал номер приложения. Суммы, НДС и пропись ' +
    'считает код. Если status не sent, перескажи message.',
  readsFile: true,
  sideEffect: true,
  replay: 'confirm',
  inputSchema: fileInput,
  outputSchema,
  // Новый присланный файл - новая операция (id файлов чата), и так же новая реплика сотрудника.
  idempotencyPredecessor: async (_input, deps, threadId, turnNumber) =>
    joinKey(
      (deps.botFiles?.recent(threadId) ?? []).map((file) => file.fileId).join(','),
      turnPredecessor(threadId, turnNumber),
    ),
  async execute(input, deps, context) {
    assertEmployeeChatTurn(context);
    const off = disabled(deps);
    if (off !== undefined) return off;
    const forms = requirePort(deps.documentForms, 'спецификации и формы');
    const mismatches = sumMismatches(input);
    const cents = sumLineCents(input.lines);
    const total = totalTexts(cents);
    if (mismatches.length > 0 || total === undefined) {
      const list = mismatches.slice(0, MAX_LISTED).join('; ');
      return {
        status: 'total_mismatch',
        message:
          (mismatches.length > 0
            ? `Суммы не сошлись: ${list}.`
            : 'Итог слишком большой, пропись посчитать нельзя.') +
          ' Файл не отправлен. Уточни у сотрудника количество, цены и итог.',
      };
    }
    const { supplierId, requestId } = input;
    if (supplierId !== undefined && requestId !== undefined) {
      const quote = await deps.quotes?.get(requestId, supplierId);
      if (quote != null && quote.currency !== ROUBLE) {
        return {
          status: 'unsupported_currency',
          message:
            `КП в валюте ${quote.currency}, а спецификация считается в рублях. Файл не ` +
            'отправлен. Попроси у сотрудника цены в рублях.',
        };
      }
    }
    const picked = await pickFormFile(deps, context, input.fileName, CONTRACT_EXTENSIONS);
    if (picked.kind !== 'file') return { status: 'no_file', message: picked.message };
    const sources = await readValueSources(deps, context, input, picked.sameNames);
    const doubtful = unconfirmed(input, sources);
    if (doubtful.length > 0) {
      const list = doubtful.slice(0, MAX_LISTED).join('; ');
      const message = NOT_CONFIRMED_MESSAGE.replace('{list}', () => list);
      return { status: 'not_confirmed', message };
    }
    const date = parseDocumentDate(input.specDate ?? '');
    const vatRate = date === undefined ? undefined : vatRateOn(isoDay(date));
    const vat =
      vatRate === undefined ? undefined : vatIncludedInTotal(fromMinorUnits(cents), vatRate);
    const lines: SpecificationLine[] = input.lines.map((line) => ({
      name: line.name,
      quantity: String(line.quantity).replace('.', ','),
      unitPrice: priceText(line.unitPrice),
      lineSum: moneyText(lineCents(line.quantity, line.unitPrice)),
      characteristics: line.characteristics,
      term: line.term,
    }));
    try {
      const result = await forms.refillSpecification({
        fileName: picked.file.name,
        bytes: picked.file.bytes,
        signal: context.signal,
        appendixNumber: input.appendixNumber,
        lines,
        total: moneyText(cents),
        totalText: total.text,
        totalWords: total.words,
        vatRate: vatRate === undefined ? undefined : String(vatRate),
        vatSum: vat === undefined ? undefined : moneyText(toMinorUnits(vat)),
        specNumber: input.specNumber,
        specDate: input.specDate,
        contractNumber: input.contractNumber,
        contractDate: input.contractDate,
      });
      const places = await findEmptyPlaces(forms, result, context.signal);
      const name = `${FILE_PREFIX}${result.fileName}`;
      const reported = await deliver(
        deps,
        context,
        joinKey('specification-file', picked.hash, sha256HexSync(JSON.stringify(input))),
        { name, mimeType: result.mimeType, content: result.bytes },
        {
          fileName: name,
          filled: result.filled,
          // Маркеры сервиса видит и проверка готового файла: одно место не считаем дважды.
          remaining: [
            ...new Set(result.gaps.filter((gap) => !places.labels.includes(gap))),
            ...places.labels,
          ],
          incomplete: places.incomplete,
          notes: refillNotes(result),
        },
      );
      return {
        status: 'sent',
        fileName: name,
        message:
          `${SENT_MESSAGE} Стороны, реквизиты и условия взяты из присланного файла: попроси ` +
          `их сверить.${reported}`,
      };
    } catch (error) {
      if (!(error instanceof DocumentFormRefusedError)) throw error;
      return { status: 'refused', reason: error.reason, message: refusalText(error.reason) };
    }
  },
});
