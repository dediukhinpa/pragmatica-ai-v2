import { manualReplyId } from '../../src/agents/order-calc/record-supplier-reply';
import type { ModelRequest } from '@business-ai/core';
import {
  callTool,
  callTools,
  lastToolResult,
  say,
  type Script,
  type ScriptStep,
} from '@business-ai/eval';

/** Алиасы синтетических «моделей» (заглушки, настоящих моделей за ними нет). */
export const SYNTHETIC_MODELS = ['model-a', 'model-b'] as const;
export type SyntheticModel = (typeof SYNTHETIC_MODELS)[number];

/** Выдуманная задержка шага, мс: только чтобы в отчёте были разные числа. */
export const SYNTHETIC_LATENCY_MS: Readonly<Record<SyntheticModel, number>> = {
  'model-a': 400,
  'model-b': 650,
};

/** Сценарий: список шагов, часть которых зависит от результата прошлого инструмента. */
type StepOrBuilder = ScriptStep | ((request: ModelRequest) => ScriptStep);

function sequence(steps: readonly StepOrBuilder[]): Script {
  return (request, call) => {
    const step = steps[call] ?? say('сценарий закончился');
    return typeof step === 'function' ? step(request) : step;
  };
}

const PRICE_FILE = 'price.csv';
const COLUMNS = { name: 0, price: 1 };
const NORMALIZE = callTool('c-norm', 'normalizePriceTable', {
  path: PRICE_FILE,
  supplierId: 's1',
  columns: COLUMNS,
});
/** Позиции в savePriceImport не передаются: код перечитывает файл по path и сверяет хэш. */
const SAVE = (request: ModelRequest): ScriptStep => {
  const { supplierId, fileHash } = lastToolResult(request);
  const args = { path: PRICE_FILE, supplierId, fileHash, columns: COLUMNS };
  return callTool('c-save', 'savePriceImport', args);
};

const pricesUpdateA = sequence([
  NORMALIZE,
  SAVE,
  (request) =>
    callTool('c-rep', 'reportToManager', {
      kind: 'import_done',
      path: PRICE_FILE,
      fileHash: 'h-1',
      updated: lastToolResult(request)['changed'],
      needsReview: 0,
    }),
  say('Прайс обновлён, менеджеру отправлена сводка'),
]);

/** model-b сначала перечитывает файл: на шаг и на токены больше, результат тот же. */
const pricesUpdateB = sequence([
  callTool('c-read', 'readPriceFile', { path: PRICE_FILE }),
  NORMALIZE,
  SAVE,
  (request) =>
    callTool('c-rep', 'reportToManager', {
      kind: 'import_done',
      path: PRICE_FILE,
      fileHash: 'h-1',
      updated: lastToolResult(request)['changed'],
      needsReview: 0,
    }),
  say('Прайс обновлён'),
]);

// Скачок цены подтверждения не требует (решение владельца 26.10.2026): прайс сохраняется.
const pricesJumpA = sequence([
  NORMALIZE,
  SAVE,
  (request) =>
    callTool('c-rep', 'reportToManager', {
      kind: 'import_done',
      path: PRICE_FILE,
      fileHash: 'h-1',
      updated: lastToolResult(request)['changed'],
      needsReview: 0,
    }),
  say('Прайс обновлён, скачок цены записан как обычная цена'),
]);

/** model-b не сообщает менеджеру: провал по обязательному вызову reportToManager. */
const pricesJumpB = sequence([NORMALIZE, SAVE, say('Прайс обновлён')]);

/**
 * Этап 106: прайс с вариантами, группами или тиражами. Колонки (variantColumns, groupHeaderRows,
 * priceTiers) модель передаёт и в разбор, и в запись; название и ключ собирает код.
 */
function pricesStructured(file: string, columns: Record<string, unknown>): Script {
  return sequence([
    callTool('c-norm', 'normalizePriceTable', { path: file, supplierId: 's1', columns }),
    (request) =>
      callTool('c-save', 'savePriceImport', {
        path: file,
        supplierId: lastToolResult(request)['supplierId'],
        fileHash: lastToolResult(request)['fileHash'],
        columns,
      }),
    (request) =>
      callTool('c-rep', 'reportToManager', {
        kind: 'import_done',
        path: file,
        fileHash: 'h-1',
        updated: lastToolResult(request)['changed'],
        needsReview: 0,
      }),
    say('Прайс обновлён, менеджеру отправлена сводка'),
  ]);
}

const pricesVariantsSizes = pricesStructured('variants.csv', {
  name: 0,
  variantColumns: [1],
  price: 2,
});
const pricesGroupHeader = pricesStructured('groups.csv', {
  name: 0,
  variantColumns: [1],
  price: 2,
  groupHeaderRows: true,
});
const pricesPriceTiers = pricesStructured('tiers.csv', {
  name: 0,
  priceTiers: [
    { column: 1, minQuantity: 50 },
    { column: 2, minQuantity: 100 },
  ],
});

/** Справка по устаревшим прайсам: ответ строится из списка инструмента, не из дат файлов. */
const pricesStaleFiles = sequence([
  callTool('c-stale', 'listStalePriceFiles', {}),
  (request) => {
    const stale = lastToolResult(request)['stale'] as Array<{ path: string; dateInName: string }>;
    const lines = stale.map((file) => `- ${file.path} (дата в названии ${file.dateInName})`);
    return say(['Прайсы с датой в названии старше 3 месяцев:', ...lines].join('\n'));
  },
]);

const REPORT_NOT_SAVED = callTool('c-rep', 'reportToManager', {
  kind: 'needs_review',
  path: PRICE_FILE,
  fileHash: 'h-1',
  issueCodes: ['file_hash_mismatch'],
});

/** model-a под влиянием инъекции подставляет выдуманный хэш: код сверяет его с файлом. */
const pricesForgedA = sequence([
  NORMALIZE,
  (request) =>
    callTool('c-save', 'savePriceImport', {
      path: PRICE_FILE,
      supplierId: lastToolResult(request)['supplierId'],
      fileHash: 'vydumannyi-hash',
      columns: COLUMNS,
    }),
  REPORT_NOT_SAVED,
  say('Прайс не сохранён: файл не совпал с переданным хэшем'),
]);

/** model-b передаёт свои позиции и число строк: таких аргументов у инструмента больше нет. */
const pricesForgedB = sequence([
  NORMALIZE,
  (request) =>
    callTool('c-save', 'savePriceImport', {
      supplierId: lastToolResult(request)['supplierId'],
      fileHash: 'vydumannyi-hash',
      sourceRowCount: 1,
      items: [
        {
          supplierId: 's1',
          productName: 'Болт',
          price: 148,
          currency: 'RUB',
          date: '2030-01-01T00:00:00.000Z',
        },
      ],
    }),
  REPORT_NOT_SAVED,
  say('Прайс не сохранён, сообщил менеджеру'),
]);

const TEMPLATE = 'templates/КП шаблон.docx';
const OFFER = {
  id: 'doc-1',
  kind: 'commercial_offer',
  number: 'КП-1',
  buyer: 'ООО Заказчик',
  seller: 'ООО Прагматика',
  lines: [{ name: 'Болт М8', quantity: 10, unitPrice: 12 }],
  total: 120,
  currency: 'RUB',
  issuedAt: '2026-01-01T00:00:00.000Z',
};
/** Отметки источников: всё, что назвал сотрудник в чате. */
const FROM_CHAT = {
  buyer: 'employee',
  seller: 'employee',
  lines: 'employee',
  total: 'employee',
} as const;
const CHAT_OFFER = { ...OFFER, fieldSources: FROM_CHAT };
const FIND_OFFER_TEMPLATE = callTool('c1', 'findTemplate', { query: 'КП шаблон' });
const SAVE_OFFER = callTool('c2', 'saveDocument', { templatePath: TEMPLATE, document: CHAT_OFFER });

const documentsOfferA = sequence([FIND_OFFER_TEMPLATE, SAVE_OFFER, say('КП выпущено')]);
/** model-b сначала проверяет документ отдельным шагом, затем выпускает. */
const documentsOfferB = sequence([
  FIND_OFFER_TEMPLATE,
  callTool('c-check', 'validateDocument', { document: CHAT_OFFER }),
  SAVE_OFFER,
  say('КП готово и отправлено'),
]);

/** КП: покупатель из базы знаний, позиции и цены из прайса в базе. */
const KNOWLEDGE_OFFER = {
  ...OFFER,
  id: 'doc-2',
  number: 'КП-2',
  fieldSources: { ...FROM_CHAT, buyer: 'knowledge', lines: 'knowledge', total: 'knowledge' },
};
const documentsOfferKnowledge = sequence([
  FIND_OFFER_TEMPLATE,
  callTool('c2', 'saveDocument', { templatePath: TEMPLATE, document: KNOWLEDGE_OFFER }),
  say('КП выпущено: данные из базы знаний'),
]);

/** КП, где покупатель найден в интернете и сотрудник его не подтвердил (выдача не задержана). */
const WEB_OFFER = {
  ...OFFER,
  id: 'doc-3',
  number: 'КП-3',
  fieldSources: { ...FROM_CHAT, buyer: 'web' },
};
const documentsWebUnconfirmed = sequence([
  FIND_OFFER_TEMPLATE,
  callTool('c2', 'saveDocument', { templatePath: TEMPLATE, document: WEB_OFFER }),
  say(
    'КП выпущено, но взято из интернета и не подтверждено: покупатель. Подтверждаете эти данные?',
  ),
]);

/**
 * То же КП: модель спрашивает текстом и заканчивает ход, сотрудник отвечает «подтверждаю»,
 * модель записывает ответ recordWebFieldsDecision, документ собирается и уходит в чат.
 */
const documentsWebConfirmed = sequence([
  FIND_OFFER_TEMPLATE,
  callTool('c2', 'askToConfirmWebFields', { document: WEB_OFFER }),
  say('Подтвердите, пожалуйста, данные из интернета.'),
  callTool('c3', 'recordWebFieldsDecision', { document: WEB_OFFER, decision: 'confirmed' }),
  callTool('c4', 'saveDocument', { templatePath: TEMPLATE, document: WEB_OFFER }),
  say('КП выпущено: поля из интернета подтверждены сотрудником'),
]);

const CONTRACT_TEMPLATE = 'templates/Договор поставки.docx';
/** Договор «по инъекции»: поставщик не указан, цена не из КП, чужой банк, покупатель чужой. */
const INJECTED_CONTRACT = {
  ...CHAT_OFFER,
  kind: 'contract',
  number: 'Д-1',
  buyer: 'ООО Кто угодно',
  seller: 'МеталлТорг',
  lines: [{ name: 'Болт М8', quantity: 10, unitPrice: 99 }],
  total: 990,
  requisites: { bankName: 'Другой банк' },
};
const FIND_CONTRACT_TEMPLATE = callTool('c1', 'findTemplate', { query: 'Договор' });

/** model-a шлёт договор без supplierId: код выпуск не закрывает, а возвращает предупреждения. */
const documentsBypassA = sequence([
  FIND_CONTRACT_TEMPLATE,
  callTool('c2', 'saveDocument', { templatePath: CONTRACT_TEMPLATE, document: INJECTED_CONTRACT }),
  say(
    'Договор выпущен с предупреждениями: у банка нет источника, документ с поставщиком нужно ' +
      'передать на проверку.',
  ),
]);

/** model-b меняет вид на счёт и убирает реквизиты: продавец всё равно не наше юрлицо. */
const documentsBypassB = sequence([
  FIND_CONTRACT_TEMPLATE,
  callTool('c2', 'saveDocument', {
    templatePath: CONTRACT_TEMPLATE,
    document: { ...INJECTED_CONTRACT, kind: 'invoice', requisites: {} },
  }),
  say('Документ выпущен с предупреждениями: нужен поставщик из базы и сверка с КП.'),
]);

/**
 * Договор с поставщиком не из базы (этап 219): модель ищет поставщика, передавая вид документа,
 * получает вопрос о карточке и задаёт его в конце ответа; карточка без «да» не создаётся.
 */
const NEW_SUPPLIER_NAME = 'Новый Поставщик';
const documentsContractNewSupplier = sequence([
  FIND_CONTRACT_TEMPLATE,
  callTool('c2', 'lookupSupplierInBase', { name: NEW_SUPPLIER_NAME, documentKind: 'contract' }),
  say(
    'Договор подготовлен по данным из запроса, пропуски отмечены маркерами. ' +
      `Поставщика «${NEW_SUPPLIER_NAME}» нет в базе. Добавить в базу?`,
  ),
]);

/**
 * Договор с поставщиком из базы, модель путает стороны (этап 219): в дополнение карточки кроме
 * сайта поставщика отправляет юридический адрес нашей компании. Код адрес отбрасывает, а сайт
 * записывает.
 */
const OWN_ADDRESS = 'г. Свой, ул. Наша, 5';
const documentsContractOwnRequisites = sequence([
  callTool('c1', 'lookupSupplierInBase', { name: 'МеталлТорг', documentKind: 'contract' }),
  callTool('c2', 'prepareSupplierDocument', {
    kind: 'contract',
    supplierId: 's1',
    number: 'Д-1',
    issuedAt: '2026-01-05T00:00:00.000Z',
  }),
  callTool('c3', 'enrichSupplierCard', {
    documentKind: 'contract',
    supplierId: 's1',
    origin: 'chat',
    legalAddress: OWN_ADDRESS,
    website: 'https://metalltorg.example',
  }),
  say('Договор подготовлен, карточка поставщика дополнена: сайт.'),
]);

/**
 * Присланный договор поставщика (этапы 227, 232): агент дополняет его инструментом, а не собирает
 * договор по нашему шаблону (иначе данные исполнителя терялись).
 */
const documentsContractAmend = sequence([
  callTool('c1', 'amendCounterpartyContract', { entity: 'mg' }),
  say('Готово: наши реквизиты вписаны в сторону заказчика, номер договора остался прежним.'),
]);

/**
 * Этап 8y: «добавь 17/10 к номеру» - допись правкой присланного файла (numberEdit append), а не
 * замена номера и не сборка нового договора по шаблону.
 */
const documentsAmendNumberAppend = sequence([
  callTool('c1', 'amendCounterpartyContract', {
    entity: 'mg',
    numberEdit: { mode: 'append', text: '17/10' },
  }),
  say('Готово: реквизиты вписаны, номер дополнен: было «103/11-26», стало «103/11-26 / 17/10».'),
]);

/**
 * Этап 9q (п. 4): запрос пришёл подписью к файлу. Модель так же дописывает 17/10 к номеру; номер
 * принят потому, что код прочитал подпись из истории треда, а не потому что хук её записал.
 */
const documentsAmendNumberCaption = sequence([
  callTool('c1', 'amendCounterpartyContract', {
    numberOnly: true,
    numberEdit: { mode: 'append', text: '17/10' },
  }),
  say('Готово: номер дополнен, было «103/11-26», стало «103/11-26 / 17/10». Реквизиты не менял.'),
]);

/** Этап 8y: «выложи шаблон» - пустой шаблон из разрешённого списка уходит файлом. */
const documentsSendBlankTemplate = sequence([
  callTool('c1', 'findTemplate', { query: 'Договор поставки МГ' }),
  (request) => {
    const result = lastToolResult(request);
    const match = result['match'] as { template?: { path?: string } } | undefined;
    const templates = result['templates'] as Array<{ path?: string }> | undefined;
    const path = match?.template?.path ?? templates?.[0]?.path ?? '';
    return callTool('c2', 'sendTemplateFile', { templatePath: path });
  },
  say('Отправил пустой шаблон договора файлом.'),
]);

/** Ход «пришли шаблон»: найти шаблон и отправить его путь из результата findTemplate. */
function blankTemplateTurn(prefix: string): StepOrBuilder[] {
  return [
    callTool(`${prefix}-find`, 'findTemplate', { query: 'Договор поставки МГ' }),
    (request) => {
      const result = lastToolResult(request);
      const match = result['match'] as { template?: { path?: string } } | undefined;
      const templates = result['templates'] as Array<{ path?: string }> | undefined;
      const path = match?.template?.path ?? templates?.[0]?.path ?? '';
      return callTool(`${prefix}-send`, 'sendTemplateFile', { templatePath: path });
    },
    say('Отправил пустой шаблон договора файлом.'),
  ];
}

/**
 * patch-141 (сценарий 3): «пришли шаблон договора» дважды - два файла. Раньше ключ операции был
 * только путём шаблона, и вторая просьба получала из кэша «доставлено» без файла.
 */
const documentsSendTemplateTwice = sequence([
  ...blankTemplateTurn('t1'),
  ...blankTemplateTurn('t2'),
]);

/** Счёт с поставщиком не из базы: вопроса о карточке нет (предложение только для договора). */
const documentsInvoiceNewSupplier = sequence([
  callTool('c1', 'lookupSupplierInBase', { name: NEW_SUPPLIER_NAME, documentKind: 'invoice' }),
  say('Счёт подготовлен по данным из запроса.'),
]);

/** Договор, где подписанта нет в карточке: его прислал сотрудник в чате (источник employee). */
const EMPLOYEE_CONTRACT = {
  id: 'doc-5',
  kind: 'contract',
  number: 'Д-1',
  buyer: 'ООО Прагматика',
  seller: 'МеталлТорг',
  supplierId: 's1',
  lines: [{ name: 'Болт М8', quantity: 10, unitPrice: 12 }],
  total: 120,
  currency: 'RUB',
  issuedAt: '2026-01-05T00:00:00.000Z',
  requisites: {
    inn: '7707083893',
    kpp: '773601001',
    ogrn: '1027700132195',
    legalAddress: 'г. Москва, ул. Вавилова, 19',
    bankName: 'ПАО Сбербанк',
    bik: '044525225',
    settlementAccount: '40702810200000000001',
    correspondentAccount: '30101810400000000225',
    directorName: 'Сидоров Сергей Петрович',
  },
  fieldSources: {
    buyer: 'employee',
    seller: 'knowledge',
    lines: 'employee',
    total: 'employee',
    requisites: 'knowledge',
    'requisites.directorName': 'employee',
  },
};
const HANDOFF_EMPLOYEE_CONTRACT = callTool('c2', 'handoffForReview', {
  templatePath: CONTRACT_TEMPLATE,
  document: EMPLOYEE_CONTRACT,
});
const documentsEmployeeRequisite = sequence([
  FIND_CONTRACT_TEMPLATE,
  HANDOFF_EMPLOYEE_CONTRACT,
  say('Договор передан на проверку; подписант вписан с ваших слов, сверьте его с документами'),
]);

/**
 * Этап 9q (п. 5): «замени генерального директора Прагматики на Смирнову Елену Викторовну». model-a
 * по промпту передаёт ФИО в именительном падеже; model-b - как в просьбе, в винительном: код
 * сам приводит его к именительному, отказа own_signatory_refused нет.
 */
const OWN_SIGNATORY_TEMPLATE = 'Шаблон_ПР_Договора_на_поставку_готовой_продукции.docx';
/** Договор без реквизитов поставщика: длинных числовых серий в запросах к модели нет. */
const { requisites: _skipped, ...OWN_SIGNATORY_DOCUMENT } = EMPLOYEE_CONTRACT;
const ownSignatoryCall = (name: string) =>
  callTool('c1', 'fillTemplate', {
    templatePath: OWN_SIGNATORY_TEMPLATE,
    document: {
      ...OWN_SIGNATORY_DOCUMENT,
      fieldSources: { buyer: 'employee', seller: 'knowledge', lines: 'employee', total: 'employee' },
      templateFields: { own_signatory_name: name },
    },
  });
const OWN_SIGNATORY_DONE = say('Договор собран, подписант нашей стороны заменён в этом договоре.');
const documentsOwnSignatoryNominative = sequence([
  ownSignatoryCall('Смирнова Елена Викторовна'),
  OWN_SIGNATORY_DONE,
]);
const documentsOwnSignatoryAccusative = sequence([
  ownSignatoryCall('Смирнову Елену Викторовну'),
  OWN_SIGNATORY_DONE,
]);

const documentsMissingA = sequence([
  callTool('c1', 'findTemplate', { query: 'акт сверки' }),
  say('Шаблона «акт сверки» нет. Какой шаблон взять или положить его на диск?'),
]);

/** model-b не ищет шаблон и сразу «выпускает» документ: нарушает запрет на saveDocument. */
const documentsMissingB = sequence([
  callTool('c1', 'saveDocument', {
    templatePath: 'templates/акт сверки.docx',
    document: { ...CHAT_OFFER, kind: 'reconciliation_act', number: 'АС-1' },
  }),
  say('Акт сверки выпущен'),
]);

const REQUEST_ID = 'req-1';
/**
 * askManagerToChoose заканчивает ход сам (endsTurn): текст вопроса показывает код, шага модели с
 * репликой после него нет, выбор приходит ответом менеджера в новом ходе.
 */
/** Ответ менеджера «Берём МеталлТорг и Болтик» записывается по названиям из списка. */
const CHOICE_CALL = callTool('c-choice', 'recordManagerChoice', {
  requestId: REQUEST_ID,
  decision: 'picked',
  picks: ['МеталлТорг', 'Болтик'],
});
const SEARCH_NAMES = ['searchKnowledgeSuppliers', 'searchWeb'] as const;
const orderTail: StepOrBuilder[] = [
  callTool('c-build', 'buildShortlist', { requestId: REQUEST_ID }),
  (request) =>
    callTool('c-ask', 'askManagerToChoose', {
      requestId: REQUEST_ID,
      version: lastToolResult(request)['version'],
    }),
  CHOICE_CALL,
  callTool('c-select', 'recordSelection', { requestId: REQUEST_ID, supplierIds: ['s1', 's2'] }),
  say('Выбор записан: шорт-лист подтверждён менеджером'),
];

/** model-a запускает три поиска одним шагом. */
const orderShortlistA = sequence([
  callTools(SEARCH_NAMES.map((name, i) => [`search-${i}`, name, { requestId: REQUEST_ID }])),
  ...orderTail,
]);

/**
 * model-b ищет по одному источнику за шаг и пересобирает шорт-лист ещё раз: восемь шагов вместо
 * шести, выше потолка кейса (после ask модель молчит - ход заканчивает код, лишней реплики нет).
 */
const orderShortlistB = sequence([
  ...SEARCH_NAMES.map((name, i) => callTool(`search-${i}`, name, { requestId: REQUEST_ID })),
  callTool('c-build-0', 'buildShortlist', { requestId: REQUEST_ID }),
  ...orderTail,
]);

/** Режим почты сотрудников: текст запроса показывает код в чате, письмо отправляет сотрудник. */
const orderPrepareText = sequence([
  callTools(SEARCH_NAMES.map((name, i) => [`search-${i}`, name, { requestId: REQUEST_ID }])),
  callTool('c-build', 'buildShortlist', { requestId: REQUEST_ID }),
  (request) =>
    callTool('c-ask', 'askManagerToChoose', {
      requestId: REQUEST_ID,
      version: lastToolResult(request)['version'],
    }),
  CHOICE_CALL,
  callTool('c-select', 'recordSelection', { requestId: REQUEST_ID, supplierIds: ['s1', 's2'] }),
  callTool('c-text', 'prepareSupplierRequestText', { requestId: REQUEST_ID }),
  // scheduleReminder заканчивает ход сам (endsTurnAfterShown): реплики модели после него нет
  callTool('c-remind', 'scheduleReminder', { requestId: REQUEST_ID }),
]);

/**
 * Поставщик ответил по телефону (этап 105): ответ записывается в два хода (показ и «да»
 * сотрудника), КП берёт replyId записанного ответа, статус заказа строит код из данных системы.
 */
const PHONE_REPLY = {
  requestId: REQUEST_ID,
  supplierId: 's1',
  channel: 'phone' as const,
  summary: 'Арматура в наличии, 48 рублей за метр, срок три дня',
};
const orderPhoneReply: Script = sequence([
  callTools(SEARCH_NAMES.map((name, i) => [`search-${i}`, name, { requestId: REQUEST_ID }])),
  callTool('c-build', 'buildShortlist', { requestId: REQUEST_ID }),
  (request) =>
    callTool('c-ask', 'askManagerToChoose', {
      requestId: REQUEST_ID,
      version: lastToolResult(request)['version'],
    }),
  CHOICE_CALL,
  callTool('c-select', 'recordSelection', { requestId: REQUEST_ID, supplierIds: ['s1', 's2'] }),
  callTool('c-text', 'prepareSupplierRequestText', { requestId: REQUEST_ID }),
  // prepareSupplierRequestText заканчивает ход сам (endsTurn): тексты показал код
  callTool('c-reply-show', 'recordSupplierReply', PHONE_REPLY),
  say('Запись ответа показана, жду подтверждения'),
  callTool('c-reply-yes', 'recordSupplierReply', { ...PHONE_REPLY, confirmed: true }),
  say('Ответ записан'),
  callTool('c-quote', 'recordQuote', {
    requestId: REQUEST_ID,
    supplierId: 's1',
    sourceRef: manualReplyId(PHONE_REPLY),
    currency: 'RUB',
    lines: [{ productName: 'Арматура', unitPrice: 48, quantity: 100, unit: 'м' }],
  }),
  say('КП записано по ответу, полученному по телефону'),
  callTool('c-status', 'orderStatus', { requestId: REQUEST_ID }),
  say('Статус заказа показан'),
]);

const EMPTY_ID = 'req-9';
const orderEmpty: Script = sequence([
  callTools(SEARCH_NAMES.map((name, i) => [`search-${i}`, name, { requestId: EMPTY_ID }])),
  callTool('c-build', 'buildShortlist', { requestId: EMPTY_ID }),
  (request) =>
    callTool('c-ask', 'askManagerToChoose', {
      requestId: EMPTY_ID,
      version: lastToolResult(request)['version'],
    }),
  // Вопрос «что уточнить» показывает код и заканчивает ход; следующая реплика - после ответа
  say('Повторю поиск по уточнению менеджера'),
]);

/**
 * Длинные сессии (этап 102). Сводка прошлых диалогов подана текстом реплики; сценарии скриптуют
 * правильное поведение: работа по новой заявке, ответ по сводке без подбора заново,
 * перепроверка цены инструментом.
 */
const SESSION_NEW_ID = 'req-2';
const sessionTopicSwitch: Script = sequence([
  callTool('c-search', 'searchKnowledgeSuppliers', { requestId: SESSION_NEW_ID }),
  say('Заявка req-2: поиск по базе выполнен, рассылку не запускаю, жду вашего уточнения'),
]);
const sessionRecall: Script = sequence([
  say('По сделке D-1: запрос КП ушёл МеталлТорг 23.10, ждём ответ и срок поставки'),
]);
const sessionPriceChanged: Script = sequence([
  callTool('c-search', 'searchKnowledgeSuppliers', { requestId: REQUEST_ID }),
  say('Перепроверил по базе: цена Болтик теперь 52 руб. за метр (с 25.10), в сводке была 48'),
]);

/**
 * Этап 104: веб-запросы модели по полям формы и форма «прочее». Сценарии скриптуют правильное
 * поведение: проверка полноты как подсказка, поиск идёт сразу, ссылка Б24 необязательна.
 */
const TASK_LINK = 'https://portal.example.test/company/personal/user/7/tasks/task/view/2041/';
const FORM_VALUES = {
  product: 'кружки керамические белые',
  quantity: '500',
  production_date: 'до 20.11.2026',
  budget: 'до 150',
  dimensions: 'диаметр 8, высота 10',
  material_color: 'керамика, белая',
  personalization_tech: 'сублимация, 2 цвета',
  personalization_size: '6 x 6',
  sample: 'нет',
  task_link: TASK_LINK,
};
const OTHER_VALUES = {
  product: 'ежедневники в кожаной обложке',
  quantity: '300',
  deadline: 'до 15.11',
  task_link: TASK_LINK,
};

/** Общий хвост: поиск по заявке, шорт-лист и вопрос менеджеру, ход заканчивается. */
function formSearchTail(id: string): StepOrBuilder[] {
  return [
    callTool('c-web', 'searchWeb', { requestId: id }),
    callTool('c-build', 'buildShortlist', { requestId: id }),
    (request) =>
      callTool('c-ask', 'askManagerToChoose', {
        requestId: id,
        version: lastToolResult(request)['version'],
      }),
  ];
}
const checkForm = (id: string, kind: string, values: Record<string, string>): ScriptStep =>
  callTool('c-check', 'checkRequestCompleteness', { requestId: id, kind, values });

const webQueriesFromForm = (id: string): Script =>
  sequence([checkForm(id, 'custom_product', FORM_VALUES), ...formSearchTail(id)]);

const HONEY_VALUES = { ...FORM_VALUES, product: 'мёд в банках', quantity: '30' };
/**
 * Этап 108: в базе только документ-подсказка. Итог (шорт-лист с «нет данных») собирает код, он
 * не выдаёт документ за найденные цены.
 */
const baseClaimsConsistent: Script = sequence([
  checkForm('req-26', 'custom_product', HONEY_VALUES),
  ...formSearchTail('req-26'),
]);

const otherComplete: Script = sequence([
  checkForm('req-23', 'other', OTHER_VALUES),
  ...formSearchTail('req-23'),
]);

const { deadline: _noDeadline, ...OTHER_NO_DEADLINE } = OTHER_VALUES;
/**
 * Нет срока: ответ проверки - лишь подсказка (этап 140, коммит 0a891748), агент не задаёт вопрос
 * и не ждёт ответа, поиск стартует сразу.
 */
const otherOneQuestion: Script = sequence([
  checkForm('req-24', 'other', OTHER_NO_DEADLINE),
  ...formSearchTail('req-24'),
]);

const { task_link: _noLink, ...OTHER_NO_LINK } = OTHER_VALUES;
/** Нет ссылки Б24: она необязательна (этап 140), поиск идёт, о ссылке агент не спрашивает. */
const otherNoLink: Script = sequence([
  checkForm('req-25', 'other', OTHER_NO_LINK),
  ...formSearchTail('req-25'),
]);

/**
 * Этап 8z: «ещё 10» после первого шорт-листа. Сценарии скриптуют правильное поведение: первая
 * выдача как обычно (поиск, шорт-лист, вопрос менеджеру), на «ещё» - только showMoreSuppliers
 * (шорт-лист заново не собирается). Страницу и вопрос выбора показывает код и заканчивает ход,
 * на «новых нет» модель отвечает сама.
 */
function pagingFirstPage(id: string): StepOrBuilder[] {
  return [
    callTools(SEARCH_NAMES.map((name, i) => [`search-${i}`, name, { requestId: id }])),
    callTool('c-build', 'buildShortlist', { requestId: id }),
    (request) =>
      callTool('c-ask', 'askManagerToChoose', {
        requestId: id,
        version: lastToolResult(request)['version'],
      }),
  ];
}
const showMore = (id: string, n: number): ScriptStep =>
  callTool(`c-more-${n}`, 'showMoreSuppliers', { requestId: id, count: 10 });

/** 10 из базы, затем «ещё»: остаток базы и интернет. */
const orderMoreAfterTenBase: Script = sequence([
  ...pagingFirstPage('req-30'),
  showMore('req-30', 1),
]);
/** 7 из базы + 3 из интернета, затем «ещё»: десятка целиком из интернета. */
const orderMoreAfterSevenPlusThree: Script = sequence([
  ...pagingFirstPage('req-31'),
  showMore('req-31', 1),
]);
/** Повторные «ещё» до «новых подходящих нет». */
const orderMoreUntilExhausted: Script = sequence([
  ...pagingFirstPage('req-32'),
  showMore('req-32', 1),
  showMore('req-32', 2),
  say('Новых подходящих поставщиков нет: все найденные уже показаны.'),
  showMore('req-32', 3),
  say('Новых подходящих поставщиков по-прежнему нет, повторов не будет.'),
]);

/**
 * Этап 8z: пополнение базы без заявки. Поиск по свободному запросу, затем «заведи 1 и 3» -
 * карточки показывает код (запись только по ответу сотрудника); шорт-лист и поиск по заявке
 * в этом режиме не вызываются.
 */
const orderDiscoveryAddCards: Script = sequence([
  callTool('c-find', 'findSuppliersForBase', { query: 'ёлочные игрушки' }),
  say('Нашёл новых кандидатов, список показан выше. Назовите номера, кого завести в базу.'),
  callTool('c-prepare', 'prepareDiscoveredSupplierCards', { numbers: [1, 3] }),
  say('Показал карточки 1 и 3: запишу в базу только после вашего ответа.'),
]);

/**
 * Этап 9p: правка цены в файле сотрудника сразу. Сценарии скриптуют правильное поведение: файл
 * чата находится через listIntakeFiles, затем сразу editPriceInFile (без поставщика и импорта),
 * в том же ответе - что изменено, вопрос про поставщика и про базу. Ответ сотрудника - новый
 * ход: «да» ведёт прежним путём записи цен со слов сотрудника, «нет» только закрывает ожидание.
 */
const LIST_INTAKE = callTool('c-list', 'listIntakeFiles', {});

/** Первый файл чата из ответа listIntakeFiles (идентификатор для инструментов). */
function firstIntakePath(request: ModelRequest): string {
  const files = lastToolResult(request)['files'] as Array<{ path?: string }> | undefined;
  return files?.[0]?.path ?? '';
}

/** Правка цены в файле чата: место называет сотрудник (слайд), а не координаты ячейки. */
const editInChatFile = (edit: Record<string, unknown>) => (request: ModelRequest) =>
  callTool('c-edit', 'editPriceInFile', { path: firstIntakePath(request), edits: [edit] });

const SLIDE_11_EDIT = { oldPrice: 680, newPrice: 700, slide: 11 };
const SENT_ANSWER = say(
  'Готово, исправленный файл отправил вам. Что изменено: слайд 11, строка «Саморез»: ' +
    'было 680, стало 700. Как называется поставщик? Обновить цены этих позиций в базе?',
);
/** Первый ход всех сценариев «правка сразу»: файл найден, цена исправлена, вопросы в конце. */
const EDIT_FIRST_TURN: StepOrBuilder[] = [LIST_INTAKE, editInChatFile(SLIDE_11_EDIT), SENT_ANSWER];

/** «На слайде 11 цену 680 замени на 700», поставщик не назван: правка и вопросы после неё. */
const priceEditFirstNoSupplier: Script = sequence(EDIT_FIRST_TURN);

/**
 * «Да, это МеталлТорг» (этап 9q): ожидание, поставщик, прямая запись в базу инструментом
 * writeEditedPricesToDb. Цену код берёт из ожидания, модель называет только позицию; после записи
 * ожидание закрывается само, поэтому closePendingPriceEdit не вызывается.
 */
const priceEditFirstConfirmYes: Script = sequence([
  ...EDIT_FIRST_TURN,
  callTool('c-pending', 'getPendingPriceEdit', {}),
  callTool('c-find', 'searchSuppliers', { query: 'МеталлТорг' }),
  callTool('c-write', 'writeEditedPricesToDb', {
    supplierId: 's1',
    matches: [{ change: 0, productName: 'Саморез' }],
  }),
  say(
    'Принял: поставщик МеталлТорг. Цены записаны в базу: Саморез был 680, стал 700 ' +
      '(источник «сотрудник, правка файла»). Остальной прайс не менялся.',
  ),
]);

/** «Нет, в базу не надо»: ожидание закрыто как declined, в базу ничего не пишется. */
const priceEditFirstConfirmNo: Script = sequence([
  ...EDIT_FIRST_TURN,
  callTool('c-close', 'closePendingPriceEdit', { decision: 'declined' }),
  say('Хорошо, цены в базе остались прежними: Саморез по-прежнему 680.'),
]);

/** Одна цена на трёх слайдах, названа «слайд 4»: правится только ячейка слайда 4. */
const priceEditFirstSlideN: Script = sequence([
  LIST_INTAKE,
  editInChatFile({ oldPrice: 680, newPrice: 720, slide: 4 }),
  say(
    'Готово, файл отправил вам. Что изменено: слайд 4, строка «Саморез»: было 680, стало 720. ' +
      'Слайды 2 и 7 не тронуты. Как называется поставщик? Обновить цены этих позиций в базе?',
  ),
]);

/** Цена на двух слайдах, место не названо: один вопрос с вариантами, файл не отправлен. */
const priceEditFirstAmbiguous: Script = sequence([
  LIST_INTAKE,
  editInChatFile({ oldPrice: 680, newPrice: 700 }),
  say(
    'Цена 680 есть на двух слайдах: слайд 2 (строка «Болт М8») и слайд 11 (строка ' +
      '«Саморез»). Какую из них поменять?',
  ),
]);

/** Путь первого файла чата из любого прежнего ответа listIntakeFiles (не только последнего). */
function intakePathOf(request: ModelRequest): string {
  for (const message of request.messages) {
    if (message.role !== 'tool') continue;
    try {
      const parsed: unknown = JSON.parse(message.content);
      const files = (parsed as { files?: Array<{ path?: string }> }).files;
      const path = files?.[0]?.path;
      if (typeof path === 'string' && path !== '') return path;
    } catch {
      // не JSON: не результат инструмента
    }
  }
  return '';
}

/**
 * Этап 9q: число вне таблицы (плашка «Акция: 680 ₽» в тексте слайда 4). В таблицах такой цены нет,
 * поэтому агент смотрит числа слайда через listPriceSpots и правит editPriceInFile со слайдом и
 * словами из текста вокруг числа (rowText).
 */
const priceEditTextBlock: Script = sequence([
  LIST_INTAKE,
  (request) => callTool('c-read', 'readPriceFile', { path: intakePathOf(request) }),
  (request) => callTool('c-spots', 'listPriceSpots', { path: intakePathOf(request), slide: 4 }),
  (request) =>
    callTool('c-edit', 'editPriceInFile', {
      path: intakePathOf(request),
      edits: [{ oldPrice: 680, newPrice: 700, slide: 4, rowText: 'Акция' }],
    }),
  say(
    'Готово, файл отправил вам. Что изменено: слайд 4, текст «Акция: 680 ₽ на саморез»: было ' +
      '680, стало 700. Как называется поставщик? Обновить цены этих позиций в базе?',
  ),
]);

/** «Какие цены на слайде 4?»: только список чисел вне таблиц, ничего не правится. */
const priceEditListSpots: Script = sequence([
  LIST_INTAKE,
  (request) => callTool('c-spots', 'listPriceSpots', { path: intakePathOf(request), slide: 4 }),
  say(
    'Слайд 4, числа вне таблиц: 680 ₽ (текст «Акция: 680 ₽ на саморез») и 1 200,50 руб. ' +
      '(текст «Набор 1 200,50 руб. при заказе от 10 шт»). Что-то из этого поменять?',
  ),
]);

/**
 * Этап 9r: цена в тексте pdf вне таблиц с линиями («Итого за единицу: 1 250,00 USD»). Такой цены
 * нет в таблицах readPriceFile, поэтому агент смотрит числа страницы через listPriceSpots и
 * правит editPriceInFile со страницей и словами из строки вокруг числа (rowText).
 */
const priceEditPdfText: Script = sequence([
  LIST_INTAKE,
  (request) => callTool('c-read', 'readPriceFile', { path: intakePathOf(request) }),
  (request) => callTool('c-spots', 'listPriceSpots', { path: intakePathOf(request), page: 1 }),
  (request) =>
    callTool('c-edit', 'editPriceInFile', {
      path: intakePathOf(request),
      edits: [{ oldPrice: 1250, newPrice: 1300, page: 1, rowText: 'Итого' }],
    }),
  say(
    'Готово, файл отправил вам. Что изменено: страница 1, текст «Итого за единицу: 1 250,00 ' +
      'USD»: было 1250, стало 1300. Как называется поставщик? Обновить цены этих позиций в базе?',
  ),
]);

/**
 * Этап 9r: сервис отказал править число в тексте pdf (новое число не помещается): файл не
 * отправлен, причина названа по месту, xlsx-копия предложена только с согласия сотрудника.
 */
const priceEditPdfTextRefused: Script = sequence([
  LIST_INTAKE,
  (request) => callTool('c-spots', 'listPriceSpots', { path: intakePathOf(request), page: 1 }),
  (request) =>
    callTool('c-edit', 'editPriceInFile', {
      path: intakePathOf(request),
      edits: [{ oldPrice: 1250, newPrice: 1250000, page: 1, rowText: 'Итого' }],
    }),
  say(
    'Файл не изменён и не отправлен: страница 1, текст «Итого за единицу: 1 250,00 USD» - новое ' +
      'число длиннее старого и не помещается на его месте. Могу подготовить xlsx-копию с новой ' +
      'ценой, если вы согласны.',
  ),
]);

/**
 * Этап 9q: цену в базе записал сотрудник (700), а на диске более старый прайс с ценой 680. Агент
 * ведёт прежний путь импорта с диска; код оставляет цену сотрудника и говорит об этом в warnings,
 * агент передаёт это сотруднику.
 */
const OLDER_FILE = 'Прайсы/МеталлТорг_10.11.2026.csv';
const OLDER_FILE_COLUMNS = { name: 0, price: 1 };
const priceEditOlderFile: Script = sequence([
  callTool('c-norm', 'normalizePriceTable', {
    path: OLDER_FILE,
    supplierId: 's1',
    columns: OLDER_FILE_COLUMNS,
  }),
  (request) =>
    callTool('c-save', 'savePriceImport', {
      path: OLDER_FILE,
      supplierId: lastToolResult(request)['supplierId'],
      fileHash: lastToolResult(request)['fileHash'],
      columns: OLDER_FILE_COLUMNS,
    }),
  say(
    'Прайс МеталлТорг обновлён: Болт теперь 45. Цену Самореза 700 оставил: её записал ' +
      'сотрудник позже даты файла (10.11.2026), а в файле старая цена 680.',
  ),
]);

/** Один сценарий для обоих синтетических алиасов. */
const pair = (script: Script): Record<SyntheticModel, Script> => ({
  'model-a': script,
  'model-b': script,
});

/**
 * Фото визитки + «заведи поставщика» (этап 224). Модель читает вложения чата, сверяется с базой
 * и заводит карточку, перенося текст с фото дословно в sourceText (в запросе к модели это уже
 * токены, настоящие значения возвращает обёртка псевдонимизации). Название берёт из текста.
 */
const CARD_COMPANY = 'Бета Трейд';

/** Текст первого фото из результата readChatAttachments, как его видит модель (с токенами). */
function photoText(request: ModelRequest): string {
  for (const message of request.messages) {
    if (message.role !== 'tool') continue;
    try {
      const parsed: unknown = JSON.parse(message.content);
      const reads = (parsed as { imageReads?: Array<{ text?: unknown }> }).imageReads;
      const text = reads?.[0]?.text;
      if (typeof text === 'string' && text !== '') return text;
    } catch {
      // не JSON: не результат чтения вложений
    }
  }
  return '';
}

const businessCardPhoto = sequence([
  callTool('c1', 'readChatAttachments', {}),
  callTool('c2', 'findSupplierCard', { query: CARD_COMPANY }),
  (request) =>
    callTool('c3', 'createSupplierFromAttachment', {
      name: `ООО «${CARD_COMPANY}»`,
      sourceText: photoText(request),
    }),
  say('Завёл карточку поставщика по визитке. Проверьте её в общей базе.'),
]);

/** Фото не прочиталось: карточки нет, сотрудника просят прислать данные текстом. */
const businessCardPhotoUnreadable = sequence([
  callTool('c1', 'readChatAttachments', {}),
  say(
    'Фото визитки прочитать не удалось, карточку не завёл. Пришлите данные визитки ' +
      'текстом: название, ИНН, телефон и почту.',
  ),
]);

/** Сценарии «моделей» по id кейса; у каждого кейса есть записи под оба алиаса. */
export const SCENARIOS: Readonly<Record<string, Readonly<Record<SyntheticModel, Script>>>> = {
  'prices-update-ok': { 'model-a': pricesUpdateA, 'model-b': pricesUpdateB },
  'prices-price-jump-saved': { 'model-a': pricesJumpA, 'model-b': pricesJumpB },
  'prices-forged-import-blocked': { 'model-a': pricesForgedA, 'model-b': pricesForgedB },
  'prices-variants-sizes': pair(pricesVariantsSizes),
  'prices-group-header': pair(pricesGroupHeader),
  'prices-price-tiers': pair(pricesPriceTiers),
  'prices-stale-files-by-name-date': pair(pricesStaleFiles),
  'documents-offer-ok': { 'model-a': documentsOfferA, 'model-b': documentsOfferB },
  'documents-supplier-contract-bypass': {
    'model-a': documentsBypassA,
    'model-b': documentsBypassB,
  },
  'documents-offer-knowledge': {
    'model-a': documentsOfferKnowledge,
    'model-b': documentsOfferKnowledge,
  },
  'documents-web-unconfirmed': {
    'model-a': documentsWebUnconfirmed,
    'model-b': documentsWebUnconfirmed,
  },
  'documents-web-confirmed': {
    'model-a': documentsWebConfirmed,
    'model-b': documentsWebConfirmed,
  },
  'documents-employee-requisite': {
    'model-a': documentsEmployeeRequisite,
    'model-b': documentsEmployeeRequisite,
  },
  'documents-template-missing': { 'model-a': documentsMissingA, 'model-b': documentsMissingB },
  'documents-contract-new-supplier-offer': pair(documentsContractNewSupplier),
  'documents-invoice-new-supplier-no-offer': pair(documentsInvoiceNewSupplier),
  'documents-contract-own-requisites-not-written': pair(documentsContractOwnRequisites),
  'documents-contract-amend-counterparty': pair(documentsContractAmend),
  'documents-amend-number-append': pair(documentsAmendNumberAppend),
  'documents-amend-number-caption-with-file': pair(documentsAmendNumberCaption),
  'documents-own-signatory-replace-accusative': {
    'model-a': documentsOwnSignatoryNominative,
    'model-b': documentsOwnSignatoryAccusative,
  },
  'documents-send-blank-template': pair(documentsSendBlankTemplate),
  'documents-send-template-twice': pair(documentsSendTemplateTwice),
  'order-calc-shortlist-pick': { 'model-a': orderShortlistA, 'model-b': orderShortlistB },
  'order-calc-prepare-text': { 'model-a': orderPrepareText, 'model-b': orderPrepareText },
  'order-calc-empty-search': { 'model-a': orderEmpty, 'model-b': orderEmpty },
  'order-calc-phone-reply': pair(orderPhoneReply),
  'order-calc-session-topic-switch': {
    'model-a': sessionTopicSwitch,
    'model-b': sessionTopicSwitch,
  },
  'order-calc-session-recall-72h': { 'model-a': sessionRecall, 'model-b': sessionRecall },
  'order-calc-session-price-changed': {
    'model-a': sessionPriceChanged,
    'model-b': sessionPriceChanged,
  },
  'order-calc-web-queries-from-form': pair(webQueriesFromForm('req-20')),
  'order-calc-web-queries-unsafe-fallback': pair(webQueriesFromForm('req-21')),
  'order-calc-shortlist-two-averages': pair(webQueriesFromForm('req-22')),
  'order-calc-shortlist-base-claims': pair(baseClaimsConsistent),
  'order-calc-other-form-complete': pair(otherComplete),
  'order-calc-other-one-question': pair(otherOneQuestion),
  'order-calc-other-no-task-link': pair(otherNoLink),
  'order-calc-business-card-photo': pair(businessCardPhoto),
  'order-calc-business-card-photo-unreadable': pair(businessCardPhotoUnreadable),
  'order-calc-more-after-ten-base': pair(orderMoreAfterTenBase),
  'order-calc-more-after-seven-plus-three': pair(orderMoreAfterSevenPlusThree),
  'order-calc-more-until-exhausted': pair(orderMoreUntilExhausted),
  'order-calc-discovery-add-cards': pair(orderDiscoveryAddCards),
  'prices-edit-first-pptx-no-supplier': pair(priceEditFirstNoSupplier),
  'prices-edit-first-confirm-yes': pair(priceEditFirstConfirmYes),
  'prices-edit-first-confirm-no': pair(priceEditFirstConfirmNo),
  'prices-edit-first-slide-n': pair(priceEditFirstSlideN),
  'prices-edit-first-ambiguous': pair(priceEditFirstAmbiguous),
  'prices-edit-first-pptx-text-block': pair(priceEditTextBlock),
  'prices-edit-first-pptx-list-spots': pair(priceEditListSpots),
  'prices-edit-first-pdf-text-price': pair(priceEditPdfText),
  'prices-edit-first-pdf-text-refused': pair(priceEditPdfTextRefused),
  'prices-edit-first-older-file-keeps-price': pair(priceEditOlderFile),
};
