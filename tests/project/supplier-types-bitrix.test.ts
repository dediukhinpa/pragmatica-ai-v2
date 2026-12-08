import { describe, expect, test } from 'bun:test';
import { crc32, inflateRawSync } from 'node:zlib';
import type { Bitrix24PortalClient } from '@business-ai/adapters';
import { cardFromFields, type SupplierCardFields } from '../../src/agents/suppliers/card-fields';
import { SUPPLIER_CRM_SYNC_AUTHOR } from '../../src/agents/suppliers/crm-sync-apply';
import { Bitrix24CompanyTypes, fieldValues } from '../../src/adapters/bitrix24-company-types';
import { buildDocxReport } from '../../src/adapters/docx-report';
import {
  DEFAULT_OUT_DIR,
  EXIT_ERROR,
  EXIT_INCOMPLETE,
  EXIT_OK,
  parseSupplierTypesArgs,
  runSupplierTypesCommand,
  type SupplierTypesDeps,
} from '../../src/background-supplier-types';
import { MemoryCrmSuppliers } from '../../src/kit/adapters/memory/crm-suppliers';
import { MemorySupplierRepository } from '../../src/kit/adapters/memory/repositories.owned';
import type { CrmSupplierCompany } from '../../src/kit/ports/crm-suppliers';
import { normalizeSupplierCard, type SupplierCard } from '../../src/kit/domain/supplier-card';
import {
  SUPPLIER_TYPES_BITRIX_AUTHOR,
  parseValueMapping,
  planSupplierTypes,
  shownValueCounts,
  statusesOfValues,
  type BitrixCompany,
  type CompanyTypeField,
  type CompanyTypeReader,
} from '../../src/supplier-types-bitrix';

/**
 * Разовая разметка типов поставщиков по Bitrix24 и список «прочих» в Word (доработки 07.12.2026,
 * п.1, решения владельца 08.12). Только синтетика: названия и ИНН выдуманы.
 */

const NOW = '2026-12-08T10:00:00.000Z';
const LATER = '2026-12-08T11:00:00.000Z';
const CONTEXT = { userId: 'u1', nowIso: NOW, source: 'chat' as const };
const FIELD = 'UF_CRM_SUPPLIER_STATE';
const VALUE_ACTIVE = '101';
const VALUE_INACTIVE = '102';
const VALUE_OTHER = '103';
const VALUE_UNKNOWN = '104';
const TYPE_FIELD: CompanyTypeField = {
  code: FIELD,
  label: 'Статус поставщика',
  type: 'enumeration',
  values: [
    { id: VALUE_ACTIVE, label: 'Действующий' },
    { id: VALUE_INACTIVE, label: 'Не действующий' },
    { id: VALUE_OTHER, label: 'Прочий' },
    { id: VALUE_UNKNOWN, label: 'Архив' },
  ],
};
const MAPPING = ['Действующий=active', 'не действующий=inactive', `${VALUE_OTHER}=прочий`];
const ZIP_END_SIZE = 22;
const ZIP_END_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;

/** Синтетические ИНН с верной контрольной суммой. */
const INN = {
  alpha: '7707083893',
  beta: '7736050003',
  gamma: '7702070139',
  delta: '7728168971',
  epsilon: '7710140679',
};

function card(id: string, fields: SupplierCardFields, extra: Partial<SupplierCard> = {}) {
  return normalizeSupplierCard({ ...cardFromFields(fields, CONTEXT, id), ...extra });
}

function company(id: string, title: string, inn?: string): CrmSupplierCompany {
  return {
    id,
    title,
    modifiedAt: NOW,
    ...(inn === undefined ? {} : { inn }),
    websites: [],
    emails: [],
    phones: [],
    contacts: [],
  };
}

/** Чтение полей портала в памяти: значения - по id компании. */
class FakeTypes implements CompanyTypeReader {
  fieldCalls = 0;
  /** Id, которых нет в ответе на чтение значений: компанию удалили между чтениями. */
  readonly dropped = new Set<string>();
  constructor(private readonly values: ReadonlyMap<string, string[]>) {}

  async listTypeFields(): Promise<CompanyTypeField[]> {
    this.fieldCalls += 1;
    const companyType: CompanyTypeField = {
      code: 'COMPANY_TYPE',
      label: 'Тип компании',
      type: 'crm_status',
      values: [],
    };
    return [TYPE_FIELD, companyType];
  }

  async readFieldValues(ids: readonly string[], fields: readonly string[]) {
    return new Map(
      ids.filter((id) => !this.dropped.has(id)).map((id) => [
        id,
        Object.fromEntries(
          fields.map((code) => [code, code === FIELD ? (this.values.get(id) ?? []) : ['SUPPLIER']]),
        ),
      ]),
    );
  }
}

/** Мир команды: CRM, поля портала, карточки и записанные файлы. */
async function world() {
  const crm = new MemoryCrmSuppliers();
  // Совпадение по ИНН, тип «действующий».
  crm.set(company('1', 'ООО «Альфа Сувенир»', INN.alpha));
  // Совпадение по названию (у карточки ИНН нет), тип «не действующий».
  crm.set(company('2', 'Бета Пакет'));
  // Компания без значения поля: карточка станет «прочий».
  crm.set(company('3', 'Гамма Принт', INN.gamma));
  // Название совпадает, ИНН разный: спорно, не пишется.
  crm.set(company('4', 'Дельта Текстиль', INN.epsilon));
  // Две компании с одним ИНН и разными типами: спорно.
  crm.set(company('5', 'Эпсилон-1', INN.beta));
  crm.set(company('6', 'Эпсилон-2', INN.beta));
  // Компания с типом, которой нет в базе: раздел «несовпавшие».
  crm.set(company('7', 'Дзета Вне Базы'));
  const types = new FakeTypes(
    new Map([
      ['1', [VALUE_ACTIVE]],
      ['2', [VALUE_INACTIVE]],
      ['4', [VALUE_ACTIVE]],
      ['5', [VALUE_ACTIVE]],
      ['6', [VALUE_INACTIVE]],
      ['7', [VALUE_OTHER]],
    ]),
  );
  const suppliers = new MemorySupplierRepository(() => NOW);
  const cards = [
    card('c-alpha', { name: 'Альфа Сувенир', inn: INN.alpha, categories: ['кружки'] }),
    card('c-beta', { name: 'ООО "Бета пакет"', categories: ['пакеты'] }),
    card(
      'c-gamma',
      { name: 'Гамма Принт', inn: INN.gamma },
      { createdBy: SUPPLIER_CRM_SYNC_AUTHOR },
    ),
    card('c-delta', { name: 'Дельта Текстиль', inn: INN.delta }),
    card('c-eps', { name: 'Эпсилон', inn: INN.beta }),
    card('c-none', { name: 'Омега Без CRM', categories: ['ручки', 'блокноты'] }),
    // Тип назван вручную и расходится с Bitrix24: не трогается.
    card('c-manual', { name: 'Альфа Сувенир Регион', inn: INN.alpha, statuses: ['new'] }),
  ];
  for (const item of cards) await suppliers.saveCard(item);
  const files = new Map<string, Uint8Array>();
  let now = LATER;
  const deps: SupplierTypesDeps = {
    crm,
    types,
    suppliers,
    clock: { now: () => new Date(now) },
    writeFile: (path, bytes) => files.set(path, bytes),
  };
  const setNow = (iso: string): void => {
    now = iso;
  };
  return { crm, types, suppliers, deps, files, setNow };
}

async function run(deps: SupplierTypesDeps, argv: readonly string[]) {
  const args = parseSupplierTypesArgs(argv);
  if ('error' in args) throw new Error(args.error);
  const lines: string[] = [];
  const code = await runSupplierTypesCommand(args, deps, (line) => lines.push(line));
  return { code, lines, text: lines.join('\n') };
}

const RUN_ARGS = ['--field', FIELD, ...MAPPING.flatMap((pair) => ['--map', pair])];
const UNKNOWN_MAP = ['--map', 'Архив=other'];

/** Части docx по центральному каталогу, со сверкой контрольных сумм. */
function unzip(bytes: Uint8Array): Map<string, string> {
  const data = Buffer.from(bytes);
  const end = data.length - ZIP_END_SIZE;
  expect(data.readUInt32LE(end)).toBe(ZIP_END_SIGNATURE);
  const parts = new Map<string, string>();
  let at = data.readUInt32LE(end + 16);
  for (let left = data.readUInt16LE(end + 10); left > 0; left -= 1) {
    expect(data.readUInt32LE(at)).toBe(ZIP_CENTRAL_SIGNATURE);
    const crc = data.readUInt32LE(at + 16);
    const packedSize = data.readUInt32LE(at + 20);
    const nameLength = data.readUInt16LE(at + 28);
    const local = data.readUInt32LE(at + 42);
    const name = data.toString('utf8', at + 46, at + 46 + nameLength);
    const from = local + 30 + nameLength;
    const content = inflateRawSync(data.subarray(from, from + packedSize));
    expect(crc32(content)).toBe(crc);
    parts.set(name, content.toString('utf8'));
    at += 46 + nameLength;
  }
  return parts;
}

/** Текст документа без разметки: строки таблиц через « | ». */
function documentText(bytes: Uint8Array): string {
  const xml = unzip(bytes).get('word/document.xml') ?? '';
  return xml
    .replaceAll('</w:p></w:tc>', ' | ')
    .replaceAll('</w:tr>', '\n')
    .replaceAll('</w:p>', '\n')
    .replace(/<[^>]+>/g, '')
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

describe('аргументы', () => {
  test('по умолчанию пробный режим; запись только с --apply', () => {
    const dry = parseSupplierTypesArgs(RUN_ARGS);
    expect(dry).toMatchObject({ mode: 'run', apply: false, field: FIELD, outDir: DEFAULT_OUT_DIR });
    expect(parseSupplierTypesArgs([...RUN_ARGS, '--apply'])).toMatchObject({ apply: true });
    expect(parseSupplierTypesArgs(['--inspect'])).toEqual({ mode: 'inspect' });
  });

  test('ошибки: нет поля, нет сопоставления, неизвестный тип, осмотр с записью', () => {
    expect(parseSupplierTypesArgs(['--map', 'a=active'])).toHaveProperty('error');
    expect(parseSupplierTypesArgs(['--field', FIELD])).toHaveProperty('error');
    expect(parseSupplierTypesArgs(['--field', FIELD, '--map', 'a=важный'])).toHaveProperty('error');
    expect(parseSupplierTypesArgs(['--field', FIELD, '--map', '=active'])).toHaveProperty('error');
    expect(parseSupplierTypesArgs(['--inspect', '--apply'])).toHaveProperty('error');
    expect(parseSupplierTypesArgs(['--field'])).toHaveProperty('error');
    expect(parseSupplierTypesArgs(['--force'])).toHaveProperty('error');
  });

  test('сопоставление: код или подпись значения, тип кодом или словом', () => {
    const mapping = parseValueMapping(MAPPING);
    if ('error' in mapping) throw new Error(mapping.error);
    expect(statusesOfValues([VALUE_ACTIVE], TYPE_FIELD, mapping)).toEqual({
      statuses: ['active'],
      unmapped: false,
    });
    expect(statusesOfValues([VALUE_OTHER, VALUE_INACTIVE], TYPE_FIELD, mapping).statuses).toEqual([
      'other',
      'inactive',
    ]);
    expect(statusesOfValues([VALUE_UNKNOWN], TYPE_FIELD, mapping)).toEqual({
      statuses: [],
      unmapped: true,
    });
    expect(statusesOfValues([], TYPE_FIELD, mapping)).toEqual({ statuses: [], unmapped: false });
  });
});

describe('план: только карточки без типа, ИНН раньше названия, спорное не пишется', () => {
  const companyOf = (
    id: string,
    title: string,
    statuses: BitrixCompany['statuses'],
    inn?: string,
  ): BitrixCompany => ({
    id,
    title,
    statuses,
    unmapped: false,
    ...(inn === undefined ? {} : { inn }),
  });

  test('решения по каждому случаю', () => {
    const cards = [
      card('a', { name: 'Альфа', inn: INN.alpha }),
      card('b', { name: 'Бета' }),
      card('m', { name: 'Ручной', inn: INN.gamma, statuses: ['active'] }),
    ];
    const plan = planSupplierTypes(cards, [
      // ИНН совпал, название другое: ИНН главнее названия.
      companyOf('1', 'Совсем другое название', ['inactive'], INN.alpha),
      companyOf('2', 'Альфа', ['active'], INN.delta),
      companyOf('3', 'АО «Бета»', ['active']),
      companyOf('4', 'Ручной', ['inactive'], INN.gamma),
    ]);
    expect(plan.decisions.map((decision) => decision.kind)).toEqual([
      'set',
      'set',
      'manual_differs',
    ]);
    expect(plan.decisions[0]).toMatchObject({ statuses: ['inactive'], via: 'inn' });
    expect(plan.decisions[1]).toMatchObject({ statuses: ['active'], via: 'name' });
  });

  test('тип, проставленный вручную как «потенциальный», - тоже ручной', () => {
    const manual = card('p', { name: 'Альфа', inn: INN.alpha, statuses: ['new'] });
    const plan = planSupplierTypes([manual], [companyOf('1', 'Альфа', ['active'], INN.alpha)]);
    expect(plan.decisions[0]?.kind).toBe('manual_differs');
  });
});

describe('команда: пробный прогон, запись, повтор', () => {
  test('пробный прогон ничего не пишет, файл Word - предпросмотр', async () => {
    const { deps, suppliers, files } = await world();
    const before = await suppliers.getCards(['c-alpha', 'c-none']);
    const { code, text } = await run(deps, [...RUN_ARGS, ...UNKNOWN_MAP]);
    expect(code).toBe(EXIT_OK);
    expect(text).toContain('Пробный прогон');
    expect(await suppliers.getCards(['c-alpha', 'c-none'])).toEqual(before);
    const [path] = [...files.keys()];
    expect(path).toBe(`${DEFAULT_OUT_DIR}/supplier-types-2026-12-08-dry-run.docx`);
    expect(text).toContain(`Файл Word: ${path}`);
    const name = 'supplier-types-2026-12-08-dry-run.docx';
    expect(text).toContain(`docker cp pragmatika-app-1:${path} /tmp/${name}`);
    expect(text).toContain('scp <хост>:/tmp/supplier-types-2026-12-08-dry-run.docx .');
  });

  test('вывод: только числа и коды, без названий и ИНН', async () => {
    const { deps } = await world();
    const { text } = await run(deps, [...RUN_ARGS, ...UNKNOWN_MAP, '--apply']);
    for (const secret of [...Object.values(INN), 'Альфа', 'Бета', 'Гамма', 'Омега', 'Эпсилон']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('setFromBitrix.active: 1');
    expect(text).toContain('setFromBitrix.inactive: 1');
    expect(text).toContain('otherNotFound: 1');
    expect(text).toContain('otherNoType: 1');
    expect(text).toContain('disputed: 2');
    expect(text).toContain('manualDiffers: 1');
    expect(text).toContain('unmatchedCompanies: 1');
    expect(text).toContain('written: 4');
  });

  test('запись: типы из Bitrix24, «прочий» остальным, спорное и ручное не тронуты', async () => {
    const { deps, suppliers } = await world();
    const { code } = await run(deps, [...RUN_ARGS, ...UNKNOWN_MAP, '--apply']);
    expect(code).toBe(EXIT_OK);
    const byId = new Map(
      (
        await suppliers.getCards([
          'c-alpha',
          'c-beta',
          'c-gamma',
          'c-delta',
          'c-eps',
          'c-none',
          'c-manual',
        ])
      ).map((item) => [item.id, item]),
    );
    expect(byId.get('c-alpha')).toMatchObject({ status: 'active', statuses: ['active'] });
    expect(byId.get('c-alpha')?.updatedBy).toBe(SUPPLIER_TYPES_BITRIX_AUTHOR);
    expect(byId.get('c-beta')).toMatchObject({ status: 'inactive', statuses: ['inactive'] });
    expect(byId.get('c-gamma')).toMatchObject({ status: 'other', statuses: ['other'] });
    expect(byId.get('c-none')).toMatchObject({ status: 'other', statuses: ['other'] });
    for (const id of ['c-delta', 'c-eps']) {
      expect(byId.get(id)?.statuses).toBeUndefined();
      expect(byId.get(id)?.status).toBe('new');
    }
    expect(byId.get('c-manual')).toMatchObject({ status: 'new', statuses: ['new'] });
  });

  test('повторный запуск ничего не меняет', async () => {
    const { deps, suppliers, setNow } = await world();
    await run(deps, [...RUN_ARGS, ...UNKNOWN_MAP, '--apply']);
    const ids = ['c-alpha', 'c-beta', 'c-gamma', 'c-delta', 'c-eps', 'c-none', 'c-manual'];
    const first = await suppliers.getCards(ids);
    setNow('2026-12-08T12:00:00.000Z');
    const again = await run(deps, [...RUN_ARGS, ...UNKNOWN_MAP, '--apply']);
    expect(again.code).toBe(EXIT_OK);
    expect(again.text).toContain('written: 0');
    expect(await suppliers.getCards(ids)).toEqual(first);
  });

  // Второй случай: время правки совпало с прочитанным (часы с грубым шагом) - спасает только
  // повторная проверка «тип не назван» перед записью.
  const edited = 'карточку правили после чтения (время %s): не затирается, код 2';
  test.each([[LATER], [NOW]])(edited, async (editedAt) => {
    const { deps, suppliers } = await world();
    const original = deps.suppliers.getCard.bind(deps.suppliers);
    let touched = false;
    // Сотрудник назвал тип между чтением плана и записью.
    deps.suppliers.getCard = async (id: string) => {
      if (id === 'c-none' && !touched) {
        touched = true;
        const current = await original(id);
        if (current !== null) {
          await suppliers.saveCard({
            ...current,
            statuses: ['active'],
            status: 'active',
            updatedAt: editedAt,
          });
        }
      }
      return original(id);
    };
    const { code, text } = await run(deps, [...RUN_ARGS, ...UNKNOWN_MAP, '--apply']);
    expect(code).toBe(EXIT_INCOMPLETE);
    expect(text).toContain('failed: 1');
    expect((await original('c-none'))?.statuses).toEqual(['active']);
  });

  test('значение поля без --map: запись отменяется, пробный прогон его показывает', async () => {
    const { deps, suppliers, types } = await world();
    (types as unknown as { values: Map<string, string[]> }).values.set('3', [VALUE_UNKNOWN]);
    const dry = await run(deps, RUN_ARGS);
    expect(dry.code).toBe(EXIT_OK);
    expect(dry.text).toContain(`Архив [${VALUE_UNKNOWN}]: 1`);
    const applied = await run(deps, [...RUN_ARGS, '--apply']);
    expect(applied.code).toBe(EXIT_ERROR);
    expect(applied.text).toContain('Запись отменена');
    expect((await suppliers.getCard('c-gamma'))?.statuses).toBeUndefined();
  });

  test('список CRM неполный: запись отменяется с кодом 2', async () => {
    const { deps, crm, suppliers } = await world();
    crm.unreadable = 1;
    const { code } = await run(deps, [...RUN_ARGS, ...UNKNOWN_MAP, '--apply']);
    expect(code).toBe(EXIT_INCOMPLETE);
    expect((await suppliers.getCard('c-none'))?.statuses).toBeUndefined();
  });

  const dropped = 'компания пропала из ответа по id: запись отменяется с кодом 2, карточки целы';
  test(dropped, async () => {
    const { deps, suppliers, types } = await world();
    types.dropped.add('1');
    const ids = ['c-alpha', 'c-none', 'c-gamma'];
    const before = await suppliers.getCards(ids);
    const { code, text } = await run(deps, [...RUN_ARGS, ...UNKNOWN_MAP, '--apply']);
    expect(code).toBe(EXIT_INCOMPLETE);
    expect(text).toContain('Запись отменена: список CRM неполный');
    expect(text).toContain('Bitrix24 не вернул значения поля у 1 компаний');
    expect(await suppliers.getCards(ids)).toEqual(before);
  });

  const preview = 'пробный прогон: предупреждение, карточка такой компании - спорная, не «прочий»';
  test(preview, async () => {
    const { deps, types, files } = await world();
    types.dropped.add('1');
    const { code, text } = await run(deps, [...RUN_ARGS, ...UNKNOWN_MAP]);
    expect(code).toBe(EXIT_INCOMPLETE);
    expect(text).toContain('ВНИМАНИЕ: список компаний CRM прочитан не целиком');
    expect(text).toContain('Bitrix24 не вернул значения поля у 1 компаний');
    expect(text).toContain('otherNoType: 1');
    expect(text).toContain('disputed: 3');
    const bytes = files.get(`${DEFAULT_OUT_DIR}/supplier-types-2026-12-08-dry-run.docx`);
    if (bytes === undefined) throw new Error('файла нет');
    const doc = documentText(bytes);
    expect(doc).toContain('1. Прочие (2)');
    expect(doc).toContain(
      'тип в Bitrix24 не прочитан: компанию удалили или скрыли во время прогона',
    );
    const others = doc.slice(doc.indexOf('1. Прочие'), doc.indexOf('2. Спорные'));
    expect(others).not.toContain('Альфа Сувенир');
  });

  test('осмотр: пропавшая компания не считается «(пусто)», код 2', async () => {
    const { deps, types } = await world();
    types.dropped.add('3');
    const { code, text } = await run(deps, ['--inspect']);
    expect(code).toBe(EXIT_INCOMPLETE);
    expect(text).toContain('Bitrix24 не вернул значения поля у 1 компаний');
    expect(text).not.toContain('(пусто)');
  });

  test('неизвестное поле: отказ до чтения карточек', async () => {
    const { deps } = await world();
    const { code, text } = await run(deps, ['--field', 'UF_CRM_NOPE', '--map', 'a=active']);
    expect(code).toBe(EXIT_ERROR);
    expect(text).toContain('--inspect');
  });

  test('осмотр: кандидаты полей и число компаний по значениям, без названий', async () => {
    const { deps } = await world();
    const { code, text } = await run(deps, ['--inspect']);
    expect(code).toBe(EXIT_OK);
    expect(text).toContain('Компаний-поставщиков в CRM: 7');
    expect(text).toContain(`${FIELD} «Статус поставщика» (enumeration)`);
    expect(text).toContain(`Действующий [${VALUE_ACTIVE}]: 3`);
    expect(text).toContain('(пусто): 1');
    expect(text).not.toContain('Альфа');
    expect(text).not.toContain(INN.alpha);
  });
});

describe('вывод значений свободного поля', () => {
  test('редкое или длинное значение не печатается: может быть ФИО или названием', () => {
    const free: CompanyTypeField = {
      code: 'UF_CRM_NOTE',
      label: 'Примечание',
      type: 'string',
      values: [],
    };
    const counts = new Map([
      ['Действующий', 5],
      ['Иванов Иван Иванович', 1],
      ['Петров', 2],
      ['д'.repeat(41), 4],
      ['(пусто)', 7],
    ]);
    expect(shownValueCounts(free, counts)).toEqual([
      ['(пусто)', 7],
      ['Действующий', 5],
      ['(прочие значения: 3 разных, не показаны)', 7],
    ]);
  });
});

describe('файл Word', () => {
  test('открывается как docx: части пакета на месте, строки «прочих» и спорных', async () => {
    const { deps, files } = await world();
    await run(deps, [...RUN_ARGS, ...UNKNOWN_MAP, '--apply']);
    const bytes = files.get(`${DEFAULT_OUT_DIR}/supplier-types-2026-12-08-apply.docx`);
    if (bytes === undefined) throw new Error('файла нет');
    const parts = unzip(bytes);
    expect([...parts.keys()]).toEqual(['[Content_Types].xml', '_rels/.rels', 'word/document.xml']);
    expect(parts.get('[Content_Types].xml')).toContain('wordprocessingml.document.main+xml');
    expect(parts.get('_rels/.rels')).toContain('Target="word/document.xml"');
    const text = documentText(bytes);
    expect(text).toContain('Разметка записана в базу.');
    expect(text).toContain('1. Прочие (2)');
    expect(text).toContain(`Гамма Принт | ${INN.gamma} |  | Bitrix24 CRM |`);
    expect(text).toContain('Омега Без CRM |  | ручки; блокноты | чат с агентом |');
    expect(text).toContain('2. Спорные: тип не записан, решает сотрудник (2)');
    expect(text).toContain('название совпало с компанией Bitrix24, но ИНН разный');
    expect(text).toContain('у компаний Bitrix24 с этим ИНН разные типы');
    expect(text).toContain(`Дельта Текстиль (ИНН ${INN.epsilon}; действующий)`);
    expect(text).toContain('3. Тип в карточке задан вручную и расходится с Bitrix24 (1)');
    expect(text).toContain('Альфа Сувенир Регион');
    expect(text).toContain('4. Компании Bitrix24 с типом, не найденные в базе (1)');
    expect(text).toContain('Дзета Вне Базы');
  });

  test('спецсимволы экранируются, управляющие знаки выброшены, пустая таблица - «нет»', () => {
    const bytes = buildDocxReport({
      title: 'Т <&> "к"',
      paragraphs: ['строка\u0001 1\nстрока 2'],
      sections: [{ heading: 'Пусто', table: { columns: ['А'], rows: [] } }],
    });
    const xml = unzip(bytes).get('word/document.xml') ?? '';
    expect(xml).toContain('Т &lt;&amp;&gt; &quot;к&quot;');
    expect(xml).not.toContain('\u0001');
    expect(xml).toContain('<w:br/>');
    expect(documentText(bytes)).toContain('Пусто\nнет\n');
    // Одинаковые данные - одинаковый файл.
    expect(buildDocxReport({ title: 'x', paragraphs: [], sections: [] })).toEqual(
      buildDocxReport({ title: 'x', paragraphs: [], sections: [] }),
    );
  });
});

describe('чтение полей портала', () => {
  /** Схема ответа (zod): заглушке нужен только разбор. */
  interface Parser {
    parse: (value: unknown) => unknown;
  }

  /** Клиент портала в памяти: отвечает на три метода чтения и запоминает запросы. */
  function fakeClient() {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const reply = (method: string, params: Record<string, unknown>): unknown => {
      calls.push({ method, params });
      if (method === 'crm.company.fields') {
        return {
          ID: { type: 'integer' },
          TITLE: { type: 'string' },
          COMPANY_TYPE: { type: 'crm_status', statusType: 'COMPANY_TYPE', title: 'Тип компании' },
          [FIELD]: {
            type: 'enumeration',
            listLabel: 'Статус поставщика',
            items: [{ ID: VALUE_ACTIVE, VALUE: 'Действующий' }],
          },
          'UF_CRM_BAD; DROP': { type: 'string' },
          UF_CRM_FILE: { type: 'file' },
        };
      }
      if (method === 'crm.status.list') {
        return [
          { STATUS_ID: 'SUPPLIER', NAME: 'Поставщик' },
          { STATUS_ID: 'OTHER', NAME: 'Другое' },
        ];
      }
      const filter = params['filter'] as { ID: string[] };
      return filter.ID.map((id) => ({
        ID: id,
        [FIELD]: id === '1' ? VALUE_ACTIVE : '',
        COMPANY_TYPE: 'SUPPLIER',
      }));
    };
    const client = {
      callMethod: async (method: string, params: Record<string, unknown>, schema: Parser) =>
        schema.parse(reply(method, params)),
      // Портал отдаёт `total`: страница с ним - последняя, без него 50 строк значили бы «есть ещё».
      callPage: async (method: string, params: Record<string, unknown>, schema: Parser) => {
        const result = schema.parse(reply(method, params));
        return { result, next: null, total: Array.isArray(result) ? result.length : null };
      },
    };
    return { client: client as unknown as Bitrix24PortalClient['client'], calls };
  }

  test('кандидаты: справочник и списки, без служебных и файловых полей, код проверен', async () => {
    const { client, calls } = fakeClient();
    const fields = await new Bitrix24CompanyTypes(client).listTypeFields();
    expect(fields.map((field) => field.code)).toEqual(['COMPANY_TYPE', FIELD]);
    expect(fields[0]?.values).toEqual([
      { id: 'SUPPLIER', label: 'Поставщик' },
      { id: 'OTHER', label: 'Другое' },
    ]);
    expect(fields[1]).toMatchObject({
      label: 'Статус поставщика',
      values: [{ id: VALUE_ACTIVE, label: 'Действующий' }],
    });
    expect(calls.map((call) => call.method)).toEqual(['crm.company.fields', 'crm.status.list']);
  });

  test('значения: порции по 50 id, пустое - пустой список', async () => {
    const { client, calls } = fakeClient();
    const ids = Array.from({ length: 51 }, (_, index) => String(index + 1));
    const reader = new Bitrix24CompanyTypes(client);
    const values = await reader.readFieldValues(ids, [FIELD, 'BAD FIELD']);
    expect(values.get('1')).toEqual({ [FIELD]: [VALUE_ACTIVE] });
    expect(values.get('2')).toEqual({ [FIELD]: [] });
    expect(values.size).toBe(51);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.params['select']).toEqual(['ID', FIELD]);
  });

  test('значение поля: строки, числа и списки; null и false - пусто', () => {
    expect(fieldValues(['a', 2, null, ' '])).toEqual(['a', '2']);
    expect(fieldValues(null)).toEqual([]);
    expect(fieldValues(false)).toEqual([]);
    expect(fieldValues(' x ')).toEqual(['x']);
  });
});
