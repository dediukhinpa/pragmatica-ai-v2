import { CONTACT_ROLE_LABELS } from '../../kit/domain/supplier-card';
import { LOCATION_KIND_LABELS, OFFERING_KIND_LABELS } from '../../kit/domain/supplier-card-extra';
import { EVALUATION_BLOCK_TITLE, isEvaluationColumn, normalizeHeader } from './supplier-template';
import {
  FORM_CARDS_SHEET,
  FORM_ERASE_WORD,
  FORM_EXAMPLE_MARK,
  FORM_RECORD_LAYOUTS,
  FORM_REMOVE_HEADER,
  FORM_YES_WORD,
  FORM_SUPPLIER_HEADER,
  formCardExample,
  type FormCardColumn,
  type FormRecordCells,
  type FormRecordSheet,
} from './update-form-layout';
import type { FormCell, FormCellStyle, FormColumn, FormSheet } from './update-form-workbook';
import { FORM_CARRIER_KEY } from './update-form-addresses';
import { joinCarrier } from '../../kit/domain/location-carrier';

/**
 * Листы-пояснения анкеты поставщиков (patch-141, решение владельца 08.12.2026 по п.13): первый
 * лист «Как заполнить» (крупный заголовок, шаги 1-2-3, листы файла и примеры правильно
 * заполненных строк) и последний «Справочник колонок» (что писать в каждой колонке, по листам).
 * При загрузке оба листа не читаются: их узнаёт `isFormGuideTable` по заголовку в первой строке.
 * Колонки примеров начинаются с «Пример (не заполнять)», а не с id карточки, поэтому лист с
 * примерами не похож на лист анкеты, даже если заголовок стёрт.
 */

export const FORM_GUIDE_SHEET = 'Как заполнить';
export const FORM_GUIDE_TITLE = 'Анкета поставщиков: как заполнить';
export const FORM_REFERENCE_SHEET = 'Справочник колонок';
export const FORM_REFERENCE_TITLE = 'Справочник колонок анкеты поставщиков';
/** Первая колонка таблиц-примеров: вместо id карточки - пометка, что строку не заполняют. */
export const FORM_EXAMPLE_HEADER = 'Пример (не заполнять)';

/** Ширина колонок листа «Как заполнить»: подписи, примеры значений, колонки листов записей. */
const GUIDE_LABEL_WIDTH = 34;
const GUIDE_VALUE_WIDTH = 40;
const GUIDE_RECORD_WIDTH = 24;
/** Ширина колонок справочника: название колонки и пояснение (перенос по ширине). */
const REFERENCE_WIDTHS = [36, 100] as const;

/** Пример листа «Контакты»: три обязательные по инструкции роли, формат телефона. */
const CONTACT_EXAMPLES: readonly FormRecordCells[] = [
  {
    roles: CONTACT_ROLE_LABELS.director,
    fullName: 'Иванов Иван Иванович',
    position: 'генеральный директор',
    phone: '+7 900 000-00-01',
    email: 'director@romashka.example.ru',
  },
  {
    roles: CONTACT_ROLE_LABELS.owner,
    fullName: 'Петров Пётр Петрович',
    position: 'учредитель',
    phone: '+7 900 000-00-02',
    source: 'выписка из реестра на 01.12.2026',
  },
  {
    roles: CONTACT_ROLE_LABELS.pragmatika_manager,
    fullName: 'Сидорова Анна Сергеевна',
    position: 'менеджер по работе с агентствами',
    phone: '+7 900 000-00-03',
    email: 'sales@romashka.example.ru',
  },
];

/** Пример листа «Адреса»: вид места из списка, данные для транспортной компании. */
const LOCATION_EXAMPLES: readonly FormRecordCells[] = [
  {
    kind: LOCATION_KIND_LABELS.warehouse,
    city: 'Казань',
    address: 'ул. Складская, д. 5',
    // «Для перевозчика» (patch-148): части с подписями в одной ячейке.
    [FORM_CARRIER_KEY]: joinCarrier({
      schedule: 'пн-пт 9:00-18:00',
      contact: 'кладовщик, +7 900 000-00-04',
      entry: 'пропуск на КПП, машины до 10 т',
      loading: 'рампа, погрузчик',
    }),
  },
  {
    kind: LOCATION_KIND_LABELS.office,
    city: 'Москва',
    address: 'ул. Примерная, д. 1, офис 10',
    [FORM_CARRIER_KEY]: joinCarrier({ schedule: 'пн-пт 10:00-19:00' }),
  },
];

/** Пример листа «Продукция и услуги»: вид предложения из списка, дата сведений. */
const OFFERING_EXAMPLES: readonly FormRecordCells[] = [
  {
    kind: OFFERING_KIND_LABELS.contract,
    name: 'ежедневники',
    description: 'ежедневники из экокожи, блок 160 листов',
    terms: 'от 100 шт., 10 рабочих дней, макет в векторе',
    prices: 'от 450 руб./шт.',
    cases: 'ежедневники для банка, 2025 год',
    salesPoints: 'своё производство, короткие сроки',
    source: 'romashka.example.ru/catalog',
    date: '01.12.2026',
  },
  {
    kind: OFFERING_KIND_LABELS.branding,
    name: 'тампопечать',
    description: 'до 4 цветов, пластик и металл',
    terms: 'от 50 шт., 3 рабочих дня',
    prices: 'от 15 руб. за цвет',
    date: '01.12.2026',
  },
];

/** Примеры строк листов записей: правильно заполненные, их проверяет тест разбором. */
export const FORM_RECORD_EXAMPLES: Readonly<
  Record<FormRecordSheet, readonly FormRecordCells[]>
> = {
  contacts: CONTACT_EXAMPLES,
  locations: LOCATION_EXAMPLES,
  offerings: OFFERING_EXAMPLES,
};

/** Что лежит на листе: строка раздела «Листы файла» и сообщения после отправки анкеты. */
export const FORM_SHEET_PURPOSES: Readonly<Record<FormRecordSheet | 'cards', string>> = {
  cards:
    'одна строка - один поставщик: название, реквизиты, условия работы и остальные поля ' +
    'карточки.',
  contacts:
    'все контакты поставщика, по строке на человека, с ролями: генеральный директор, ' +
    'владелец, ответственный за работу с Прагматикой.',
  locations: 'офисы, склады и производства, по строке на место.',
  offerings: 'контрактная продукция и нанесение, по строке на предложение.',
};

const cell = (text: string, style: FormCellStyle): FormCell => ({ text, style });
/** Строка пояснения: подпись в первой колонке, текст со второй (продолжается вправо). */
const noteRow = (label: FormCell | string, text: string): FormCell[] => [
  typeof label === 'string' ? cell(label, label === '' ? 'note' : 'text') : label,
  cell(text, 'note'),
];

/** Шаги 1-2-3: что заполнять, что значат ячейки, куда прислать файл и что будет дальше. */
function stepRows(): FormCell[][] {
  return [
    [cell('Шаг 1. Заполните ячейки, выделенные цветом', 'section')],
    noteRow(
      cell('цветная ячейка', 'empty'),
      'Цветом выделены пустые поля, которые нужно заполнить. Заполненные ячейки тоже можно ' +
        'поправить.',
    ),
    noteRow(
      '',
      'Новое значение заменяет прежнее целиком, в том числе в списках: несколько значений ' +
        'пишите через точку с запятой.',
    ),
    noteRow(
      '',
      'Виды и типы - только значения из «Справочника колонок»; телефон и даты - как в примерах ' +
        'ниже.',
    ),
    [],
    [cell('Шаг 2. Пустая ячейка, «удалить», колонки «не менять»', 'section')],
    noteRow('пусто', 'Пустая ячейка - без изменений: прежнее значение в базе остаётся.'),
    noteRow(FORM_ERASE_WORD, `Слово «${FORM_ERASE_WORD}» в ячейке стирает значение.`),
    noteRow(
      FORM_YES_WORD,
      `«${FORM_YES_WORD}» в колонке «${FORM_REMOVE_HEADER}» на листах «Контакты», «Адреса» и ` +
        '«Продукция и услуги» убирает эту строку - контакт, адрес или предложение - из ' +
        'карточки целиком.',
    ),
    noteRow(
      cell('не менять', 'service'),
      'Серые колонки с пометкой «(не менять)» и заголовки не трогайте: по ним бот находит ' +
        'карточку. Сортируйте только весь лист целиком.',
    ),
    noteRow(
      'новая строка',
      'Новый контакт, адрес или предложение: добавьте строку внизу листа, скопируйте в неё ID ' +
        'карточки, код записи оставьте пустым.',
    ),
    // .12, п.1: новые поставщики строками анкеты.
    noteRow(
      'новый поставщик',
      `Строка внизу листа «${FORM_CARDS_SHEET}» без номера (ID): заполните название и что ` +
        'известно. Его контакты, адреса и продукцию добавьте строками на своих листах: ID ' +
        `пустой, в колонке «${FORM_SUPPLIER_HEADER}» - его название или ИНН, как на ` +
        'основном листе.',
    ),
    [],
    [cell('Шаг 3. Пришлите файл в этот же чат', 'section')],
    noteRow(
      'куда',
      'Заполненный файл пришлите боту в тот чат, где получили анкету. Файлов несколько - ' +
        'пришлите каждый.',
    ),
    noteRow(
      'что дальше',
      'Бот покажет, что изменится («было - станет»), и спросит подтверждение. В базу ' +
        'запишется только после вашего ответа «да, сохраняй».',
    ),
  ];
}

/** Раздел «Листы файла»: только листы и блоки, которые есть в этом файле. */
function sheetRows(
  columns: readonly FormCardColumn[],
  sheets: readonly FormRecordSheet[],
): FormCell[][] {
  const withEvaluation = splitEvaluation(columns).evaluation.length > 0;
  return [
    [cell('Листы файла', 'section')],
    noteRow(FORM_GUIDE_SHEET, 'этот лист: шаги и примеры. При загрузке не читается.'),
    ...(columns.length > 0 ? [noteRow(FORM_CARDS_SHEET, FORM_SHEET_PURPOSES.cards)] : []),
    ...(withEvaluation
      ? [noteRow('', `в конце листа - блок «${EVALUATION_BLOCK_TITLE}» (раздел 9 инструкции).`)]
      : []),
    ...sheets.map((sheet) =>
      noteRow(FORM_RECORD_LAYOUTS[sheet].title, FORM_SHEET_PURPOSES[sheet]),
    ),
    noteRow(FORM_REFERENCE_SHEET, 'что писать в каждой колонке, по листам.'),
  ];
}

/** Пример листа записей: строки как на самом листе, первая колонка - пометка примера. */
function recordExampleRows(sheet: FormRecordSheet): FormCell[][] {
  const { title, columns } = FORM_RECORD_LAYOUTS[sheet];
  return [
    [],
    [cell(`Лист «${title}»: пример (не заполнять)`, 'section')],
    [FORM_EXAMPLE_HEADER, ...columns.map((column) => column.header)].map((text) =>
      cell(text, 'header'),
    ),
    ...FORM_RECORD_EXAMPLES[sheet].map((example) => [
      cell(FORM_EXAMPLE_MARK, 'service'),
      ...columns.map((column) => cell(example[column.key] ?? '', 'example')),
    ]),
  ];
}

/** Заголовок блока «Оценка поставщика» листа «Карточки» в справочнике колонок. */
export const FORM_EVALUATION_SECTION = `Лист «${FORM_CARDS_SHEET}», блок «${EVALUATION_BLOCK_TITLE}»`;
/** Пояснение к блоку «Оценка поставщика» (patch-145): что в нём и что делать без данных. */
const EVALUATION_NOTE =
  'Раздел 9 инструкции: колонки блока стоят на листе подряд, после остальных полей карточки. ' +
  'Оборот, ОКВЭД и численность - если знаете; нет данных - оставьте ячейку пустой.';

/** Колонки листа «Карточки» без блока «Оценка поставщика» и колонки блока. */
function splitEvaluation(columns: readonly FormCardColumn[]): {
  main: FormCardColumn[];
  evaluation: FormCardColumn[];
} {
  return {
    main: columns.filter((column) => !isEvaluationColumn(column.key)),
    evaluation: columns.filter((column) => isEvaluationColumn(column.key)),
  };
}

/** Таблица примера «колонка - значение» для колонок листа «Карточки». */
function columnExampleRows(columns: readonly FormCardColumn[]): FormCell[][] {
  return [
    [cell('Колонка', 'header'), cell(FORM_EXAMPLE_HEADER, 'header')],
    ...columns.map((column) => [
      cell(column.header, 'text'),
      cell(formCardExample(column.key), 'example'),
    ]),
  ];
}

/**
 * Пример листа «Карточки» по колонкам: строка листа слишком широка, чтобы показать её целиком.
 * Блок «Оценка поставщика» (раздел 9 инструкции, patch-145) - отдельным примером после остальных
 * колонок, как и на самом листе.
 */
function cardExampleRows(columns: readonly FormCardColumn[]): FormCell[][] {
  const { main, evaluation } = splitEvaluation(columns);
  return [
    [],
    [cell(`Лист «${FORM_CARDS_SHEET}»: пример строки по колонкам (не заполнять)`, 'section')],
    ...columnExampleRows(main),
    ...(evaluation.length === 0
      ? []
      : [
          [],
          [cell(`${FORM_EVALUATION_SECTION}: пример (не заполнять)`, 'section')],
          noteRow('', EVALUATION_NOTE),
          ...columnExampleRows(evaluation),
        ]),
  ];
}

/**
 * Первый лист анкеты «Как заполнить». Примеры листов записей идут раньше примера карточки: они
 * короткие, а пример карточки - по строке на каждую колонку.
 */
export function buildFormGuideSheet(
  columns: readonly FormCardColumn[],
  sheets: readonly FormRecordSheet[],
): FormSheet {
  const recordColumns = Math.max(
    0,
    ...sheets.map((sheet) => FORM_RECORD_LAYOUTS[sheet].columns.length),
  );
  // Первая колонка - подписи и пометки, вторая - значения примеров, дальше колонки записей.
  const widths = [
    GUIDE_LABEL_WIDTH,
    GUIDE_VALUE_WIDTH,
    ...Array.from({ length: Math.max(0, recordColumns - 1) }, () => GUIDE_RECORD_WIDTH),
  ];
  const withCards = columns.length > 0;
  return {
    name: FORM_GUIDE_SHEET,
    frozenColumns: 0,
    columns: widths.map((width): FormColumn => ({ width, style: 'note' })),
    rows: [
      [cell(FORM_GUIDE_TITLE, 'title')],
      noteRow(
        '',
        'Анкета обновляет карточки поставщиков, которые уже есть в базе, и добавляет новых: ' +
          'новый поставщик - строка внизу основного листа без номера (ID).',
      ),
      [],
      ...stepRows(),
      [],
      ...sheetRows(columns, sheets),
      [],
      [cell('Примеры правильно заполненных строк', 'section')],
      noteRow(
        '',
        'Это пример, не заполнять: при загрузке файла этот лист не читается. Свои данные ' +
          'пишите на листах анкеты.',
      ),
      ...sheets.flatMap(recordExampleRows),
      ...(withCards ? cardExampleRows(columns) : []),
    ],
  };
}

/** Последний лист анкеты: что писать в каждой колонке, по листам, с переносом текста. */
export function buildFormReferenceSheet(
  columns: readonly FormCardColumn[],
  sheets: readonly FormRecordSheet[],
): FormSheet {
  const block = (title: string, items: ReadonlyArray<readonly [string, string]>): FormCell[][] => [
    [],
    [cell(title, 'section')],
    [cell('Колонка', 'header'), cell('Что писать', 'header')],
    ...items.map(([header, hint]) => [cell(header, 'text'), cell(hint, 'text')]),
  ];
  const removeHint = `«${FORM_YES_WORD}» - убрать строку из карточки целиком.`;
  const { main, evaluation } = splitEvaluation(columns);
  return {
    name: FORM_REFERENCE_SHEET,
    frozenColumns: 0,
    columns: REFERENCE_WIDTHS.map((width): FormColumn => ({ width, style: 'note' })),
    rows: [
      [cell(FORM_REFERENCE_TITLE, 'title')],
      noteRow(
        '',
        'Что писать в каждой колонке. Шаги и примеры - на первом листе «Как заполнить».',
      ),
      noteRow(
        '',
        'Серые колонки с пометкой «(не менять)» служебные: по ним бот находит карточку и запись.',
      ),
      ...(columns.length === 0
        ? []
        : block(
            `Лист «${FORM_CARDS_SHEET}»`,
            main.map((column) => [column.header, column.hint] as const),
          )),
      // Блок «Оценка поставщика» (patch-145) - своим разделом справочника, как и на листе.
      ...(evaluation.length === 0
        ? []
        : block(
            FORM_EVALUATION_SECTION,
            evaluation.map((column) => [column.header, column.hint] as const),
          )),
      ...sheets.flatMap((sheet) => {
        const layout = FORM_RECORD_LAYOUTS[sheet];
        return block(`Лист «${layout.title}»`, [
          ...layout.columns.map((column) => [column.header, column.hint] as const),
          [FORM_REMOVE_HEADER, removeHint] as const,
        ]);
      }),
    ],
  };
}

const GUIDE_TITLES: ReadonlySet<string> = new Set(
  [FORM_GUIDE_TITLE, FORM_REFERENCE_TITLE].map(normalizeHeader),
);

/**
 * Таблица разбора - лист-пояснение анкеты (по заголовку в первой непустой ячейке первой
 * строки): такой лист при загрузке не читается вовсе, примеры на нём ничего не меняют.
 */
export function isFormGuideTable(table: readonly (readonly string[])[]): boolean {
  const first = (table[0] ?? []).find((text) => text.trim() !== '');
  return first !== undefined && GUIDE_TITLES.has(normalizeHeader(first));
}
