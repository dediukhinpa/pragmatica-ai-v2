import { z } from 'zod';
import { DomainError } from '@business-ai/core';
import type { DealDocument } from '../../kit/domain/models';
import {
  foldRegistryText,
  readContractRegistries,
  registryYear,
  type RegistryRead,
  type RegistrySheet,
  type RegistryState,
} from './contract-registry';
import { isoDay, parseDocumentDate } from './render-data';
import type { ContractTemplate } from './template-registry';
import type { DocumentsDeps } from './deps';

/**
 * Проверка реестров договоров при сборке договора и NDA (patch-147). Раньше реестр читала
 * только модель инструментом searchContractRegistry «перед сборкой договора» и к NDA правило не
 * относила: сотрудник получал «посмотрите номер в реестре». Теперь prepareSupplierDocument
 * вызывает этот код сам, итог и готовая фраза для ответа - в его выходе (registryCheck).
 */

/** Сколько лет читаем: текущий и предыдущий (в январе файла нового года ещё нет). */
const REGISTRY_YEARS_BACK = 1;

/** Короче название не ищем: две буквы совпадут с половиной реестра. */
const MIN_NAME_LENGTH = 3;

/** Длины ИНН: юрлицо и ИП. */
const INN_LENGTHS: readonly number[] = [10, 12];

/** Лимит совпадений в выходе: ответ идёт в модель, весь реестр ей не нужен. */
const MAX_CHECK_MATCHES = 20;

/** Юрлицо шаблона -> имя его реестра. */
const ENTITY_REGISTRY: Readonly<Record<ContractTemplate['entity'], string>> = {
  pr: 'Прагматика',
  mg: 'Мастер Гифтс',
};

/** Метки полей NDA, куда идёт основной договор. */
const NDA_NUMBER_LABEL = 'contract_number';
const NDA_DATE_LABEL = 'contract_date';

/** Организационно-правовые формы: в реестре их пишут по-разному, в поиске они не участвуют. */
const LEGAL_FORM_PHRASES: readonly string[] = [
  'общество с ограниченной ответственностью',
  'публичное акционерное общество',
  'закрытое акционерное общество',
  'открытое акционерное общество',
  'непубличное акционерное общество',
  'акционерное общество',
  'индивидуальный предприниматель',
];
const LEGAL_FORM_WORDS: ReadonlySet<string> = new Set([
  'ооо', 'ао', 'пао', 'зао', 'оао', 'нао', 'ип', 'ано', 'гуп', 'муп', 'фгуп',
]);

/**
 * Признаки записи, которая не основной договор: NDA, допсоглашение, спецификация, приложение.
 * Основной договор для NDA - договор (поставки и т. п.) с этим контрагентом; соглашения и
 * приложения к нему номером основного договора не являются (решение patch-147).
 */
const NOT_MAIN_STEMS: readonly string[] = [
  'nda',
  'неразглаш',
  'конфиденц',
  'соглаш',
  'спецификац',
  'приложени',
];

/** Столбцы с названием контрагента: признаки «не основной» в них не ищем (это имя). */
const PARTY_HEADER_STEMS: readonly string[] = ['контрагент', 'наименован', 'поставщик', 'сторон'];

const statusSchema = z.enum(['found', 'not_found', 'unavailable']);

const checkRegistrySchema = z.object({
  /** Реестр юрлица: «Прагматика» или «Мастер Гифтс». */
  registry: z.string(),
  year: z.number().int(),
  file: z.string(),
  status: z.enum(['read', 'not_found', 'read_error']),
  reason: z.string().optional(),
});

const checkMatchSchema = z.object({
  registry: z.string(),
  year: z.number().int(),
  /** Строка реестра: номер строки прочитанной таблицы, заголовок - строка 1. */
  line: z.number().int(),
  /** Номер договора из строки; столбец не распознан или пуст - нет. */
  number: z.string().optional(),
  /** Дата договора `ДД.ММ.ГГГГ`; не дата - как в реестре. */
  date: z.string().optional(),
  /** Основной договор (не NDA, не соглашение, не спецификация). */
  main: z.boolean(),
});

const substitutedSchema = z.object({
  registry: z.string(),
  year: z.number().int(),
  line: z.number().int(),
  number: z.string(),
  date: z.string().optional(),
});

/** Схема `registryCheck` в выходе prepareSupplierDocument. */
export const registryCheckSchema = z.object({
  /**
   * found - есть записи с поставщиком; not_found - реестры прочитаны, записей нет;
   * unavailable - не прочитан ни один реестр (причина в reason).
   */
  status: statusSchema,
  registries: z.array(checkRegistrySchema),
  matches: z.array(checkMatchSchema),
  /** Совпадений больше лимита: показаны первые. */
  truncated: z.boolean(),
  /** Почему реестры не проверены целиком (unavailable) или частично. */
  reason: z.string().optional(),
  /** NDA: основной договор, номер и дата которого подставлены в соглашение. */
  substituted: substitutedSchema.optional(),
  /** Готовая фраза для итога ответа сотруднику: перескажи её как есть. */
  summary: z.string(),
});

export type RegistryCheck = z.infer<typeof registryCheckSchema>;
type CheckMatch = z.infer<typeof checkMatchSchema>;
type CheckRegistry = z.infer<typeof checkRegistrySchema>;

/** Кого ищем в реестре: название (как в карточке или со слов сотрудника) и ИНН, если есть. */
export interface RegistryParty {
  name: string;
  inn?: string | undefined;
}

/** Что проверка знает о документе. */
export interface RegistryCheckOptions {
  /** Документ - NDA: основной договор подставляется в contract_number/contract_date. */
  nda: boolean;
  /** Юрлицо шаблона: основной договор для NDA ищется только в его реестре. */
  entity?: ContractTemplate['entity'] | undefined;
  /** Номер (у NDA - номер или дата основного договора) уже назвал сотрудник. */
  numberNamed: boolean;
}

/** Годы проверки: предыдущий и текущий по часам зависимостей. */
export function registryCheckYears(deps: Pick<DocumentsDeps, 'clock'>): number[] {
  const year = registryYear(deps);
  return [year - REGISTRY_YEARS_BACK, year];
}

/** Название без организационно-правовой формы: «ООО «Ромашка»» -> «ромашка». */
export function registryNameNeedle(name: string): string {
  let text = foldRegistryText(name).replace(/[.,()]/g, ' ');
  for (const phrase of LEGAL_FORM_PHRASES) text = text.replaceAll(phrase, ' ');
  return text
    .split(' ')
    .filter((word) => word !== '' && !LEGAL_FORM_WORDS.has(word))
    .join(' ');
}

/** Буква или цифра: граница слова для поиска названия. */
function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

/** Название входит в текст целым словом (не «ромашка» внутри «ромашкаторг»). */
function containsWord(text: string, needle: string): boolean {
  let at = text.indexOf(needle);
  while (at !== -1) {
    if (!isWordChar(text[at - 1]) && !isWordChar(text[at + needle.length])) return true;
    at = text.indexOf(needle, at + 1);
  }
  return false;
}

/** Только цифры ИНН; не 10 и не 12 цифр - ИНН нет. */
function innDigits(inn: string | undefined): string | undefined {
  const digits = (inn ?? '').replace(/\D/g, '');
  return INN_LENGTHS.includes(digits.length) ? digits : undefined;
}

/** Номера столбцов реестра по подписям заголовка. */
interface RegistryColumns {
  number?: number | undefined;
  date?: number | undefined;
  inn?: number | undefined;
  parties: number[];
}

/** Первый столбец, подходящий по признаку; среди подходящих - с «договор» в подписи. */
function pickColumn(
  header: readonly string[],
  fits: (title: string) => boolean,
): number | undefined {
  const titles = header.map((title) => foldRegistryText(title));
  const fitting = titles.flatMap((title, index) => (fits(title) ? [index] : []));
  const preferred = fitting.find((index) => /договор|заключ/.test(titles[index] ?? ''));
  return preferred ?? fitting.at(0);
}

/** Столбцы реестра: номер договора (не «№ п/п»), дата заключения, ИНН, контрагент. */
function registryColumns(header: readonly string[]): RegistryColumns {
  const number = pickColumn(
    header,
    (title) =>
      (title.includes('номер') || title.includes('№')) &&
      !/п\/п|пп|инн/.test(title),
  );
  const date = pickColumn(
    header,
    (title) => title.includes('дата') && !/оконч|срок|действ|исполн|растор/.test(title),
  );
  const inn = pickColumn(header, (title) => title.includes('инн'));
  const parties = header.flatMap((title, index) =>
    PARTY_HEADER_STEMS.some((stem) => foldRegistryText(title).includes(stem)) ? [index] : [],
  );
  return { number, date, inn, parties };
}

/** Ячейка по номеру столбца, без краевых пробелов; пустая - undefined. */
function cellAt(cells: readonly string[], index: number | undefined): string | undefined {
  const value = index === undefined ? undefined : cells[index]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** Строка относится к поставщику: ИНН совпал или название целым словом (и ИНН не чужой). */
function rowMatches(
  cells: readonly string[],
  columns: RegistryColumns,
  needle: string,
  inn: string | undefined,
): boolean {
  const text = foldRegistryText(cells.join(' '));
  const rowInn = cellAt(cells, columns.inn)?.replace(/\D/g, '');
  if (inn !== undefined && rowInn !== undefined && rowInn !== '') return rowInn === inn;
  const numbers: string[] = text.match(/\d+/g) ?? [];
  if (inn !== undefined && numbers.includes(inn)) return true;
  return needle.length >= MIN_NAME_LENGTH && containsWord(text, needle);
}

/** Основной договор: есть номер и нигде, кроме имени контрагента, нет признаков соглашения. */
function isMainContract(cells: readonly string[], columns: RegistryColumns): boolean {
  if (cellAt(cells, columns.number) === undefined) return false;
  const text = foldRegistryText(
    cells.filter((_, index) => !columns.parties.includes(index)).join(' '),
  );
  return !NOT_MAIN_STEMS.some((stem) => text.includes(stem));
}

/** Дата из реестра `ДД.ММ.ГГГГ`; не дата - как в реестре. */
function registryDate(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const date = parseDocumentDate(raw);
  if (date === undefined) return raw;
  const [year, month, day] = isoDay(date).split('-');
  return `${day}.${month}.${year}`;
}

/** Дата из реестра распознана (а не текст или число Excel как есть). */
function isRegistryDate(value: string | undefined): value is string {
  return value !== undefined && parseDocumentDate(value) !== undefined;
}

/** Совпадения по одной таблице реестра. */
function sheetMatches(sheet: RegistrySheet, needle: string, inn: string | undefined): CheckMatch[] {
  const columns = registryColumns(sheet.header);
  return sheet.rows
    .filter((row) => rowMatches(row.cells, columns, needle, inn))
    .map((row) => {
      const number = cellAt(row.cells, columns.number);
      const date = registryDate(cellAt(row.cells, columns.date));
      return {
        registry: sheet.entity,
        year: sheet.year,
        line: row.line,
        ...(number === undefined ? {} : { number }),
        ...(date === undefined ? {} : { date }),
        main: isMainContract(row.cells, columns),
      };
    });
}

/** Название в кавычках «…»; уже с кавычками (ООО «Ромашка») - как есть, без двойных. */
function quotedName(name: string): string {
  const text = name.trim();
  return /[«»"“”]/.test(text) ? text : `«${text}»`;
}

/** «2026 год» или «2025 и 2026 годы». */
export function yearsText(years: readonly number[]): string {
  const sorted = [...new Set(years)].sort((a, b) => a - b);
  if (sorted.length === 1) return `${sorted[0] ?? ''} год`;
  return `${sorted.slice(0, -1).join(', ')} и ${sorted.at(-1) ?? ''} годы`;
}

/** Реестры по юрлицам: «„Прагматика“ и „Мастер Гифтс“ за 2025 и 2026 годы». */
function registriesText(items: readonly CheckRegistry[]): string {
  const byEntity = new Map<string, number[]>();
  for (const item of items) {
    byEntity.set(item.registry, [...(byEntity.get(item.registry) ?? []), item.year]);
  }
  const groups = [...byEntity.entries()];
  const first = yearsText(groups[0]?.[1] ?? []);
  const sameYears = groups.every(([, years]) => yearsText(years) === first);
  if (sameYears) {
    const names = groups.map(([entity]) => `„${entity}“`).join(' и ');
    return `${names} за ${first}`;
  }
  return groups.map(([entity, years]) => `„${entity}“ за ${yearsText(years)}`).join(' и ');
}

/** Чего не нашли или не прочитали: годы называются честно, без «проверил» на непрочитанное. */
function gapsText(registries: readonly CheckRegistry[]): string {
  const parts: string[] = [];
  const missing = registries.filter((item) => item.status === 'not_found');
  if (missing.length > 0) parts.push(`Реестр не найден: ${registriesText(missing)}.`);
  for (const item of registries.filter((entry) => entry.status === 'read_error')) {
    const year = yearsText([item.year]);
    parts.push(`Реестр „${item.registry}“ за ${year} не прочитан: ${item.reason ?? ''}.`);
  }
  return parts.join(' ');
}

/** Запись реестра для фразы: «договор № … от …» или «запись … (не основной договор)». */
function matchText(match: CheckMatch): string {
  const number = match.number === undefined ? 'без распознанного номера' : `№ ${match.number}`;
  const date = match.date === undefined ? '' : ` от ${match.date}`;
  const what = match.main
    ? `договор ${number}${date}`
    : `запись ${number}${date} (не основной договор)`;
  const where = `„${match.registry}“ за ${yearsText([match.year])}, строка ${match.line}`;
  return `В реестре ${where}: ${what}.`;
}

/** Основные договоры для NDA: в реестре юрлица шаблона, без повторов одного номера. */
function mainCandidates(matches: readonly CheckMatch[], entity: string | undefined): CheckMatch[] {
  const seen = new Set<string>();
  const result: CheckMatch[] = [];
  // Свежий год первым: при повторе номера в двух годах берётся запись последнего.
  for (const match of [...matches].sort((a, b) => b.year - a.year)) {
    if (!match.main || (entity !== undefined && match.registry !== entity)) continue;
    const key = `${match.registry}|${foldRegistryText(match.number ?? '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(match);
  }
  return result;
}

/** Причина, по которой не прочитан ни один реестр: точные причины без повторов. */
function unavailableReason(registries: readonly CheckRegistry[], deps: DocumentsDeps): string {
  const reasons = [...new Set(registries.map((item) => item.reason ?? item.status))];
  const path = (deps.contractRegistryPath ?? '').trim();
  const configured =
    path === '' ? 'CONTRACT_REGISTRY_PATH не задан' : `CONTRACT_REGISTRY_PATH=${path}`;
  return `${configured}; ${reasons.join('; ')}`;
}

/** Статусы реестров для выхода: имя реестра вместо entity, год обязателен. */
function checkRegistries(read: RegistryRead): CheckRegistry[] {
  return read.registries.map((item: RegistryState) => ({
    registry: item.entity,
    year: item.year,
    file: item.file,
    status: item.status,
    ...(item.reason === undefined ? {} : { reason: item.reason }),
  }));
}

/** Итог «не проверено»: документ собирается, номер - маркер, причина точная. */
function unavailableCheck(registries: CheckRegistry[], reason: string): RegistryCheck {
  return {
    status: 'unavailable',
    registries,
    matches: [],
    truncated: false,
    reason,
    summary: `Реестры договоров не проверены: ${reason}. Номер оставил для заполнения.`,
  };
}

/**
 * Проверить реестры договоров по названию и ИНН поставщика: текущий и предыдущий год, оба юрлица.
 * Никогда не бросает: сбой чтения - `unavailable` с причиной, сборка документа не останавливается.
 * Для NDA ровно один основной договор в реестре юрлица шаблона - его номер и дата в `substituted`.
 */
export async function checkContractRegistry(
  deps: DocumentsDeps,
  party: RegistryParty,
  options: RegistryCheckOptions,
): Promise<RegistryCheck> {
  let read: RegistryRead;
  try {
    read = await readContractRegistries(deps, registryCheckYears(deps));
  } catch (error) {
    const detail = error instanceof DomainError ? `: ${error.message}` : '';
    return unavailableCheck([], `ошибка чтения реестров${detail}`);
  }
  const registries = checkRegistries(read);
  const checked = registries.filter((item) => item.status === 'read');
  if (checked.length === 0) {
    return unavailableCheck(registries, unavailableReason(registries, deps));
  }
  const needle = registryNameNeedle(party.name);
  const inn = innDigits(party.inn);
  const all = read.sheets.flatMap((sheet) => sheetMatches(sheet, needle, inn));
  const matches = all.slice(0, MAX_CHECK_MATCHES);
  const gaps = gapsText(registries);
  const partial = registries.length > checked.length;
  const entity = options.entity === undefined ? undefined : ENTITY_REGISTRY[options.entity];
  const numberLeft = options.numberNamed ? '' : ' - номер оставил для заполнения';
  const base = {
    registries,
    matches,
    truncated: all.length > matches.length,
    ...(partial ? { reason: gaps } : {}),
  };
  if (all.length === 0) {
    const verb = checked.length === 1 ? 'реестр' : 'реестры';
    const summary =
      `Проверил ${verb} договоров ${registriesText(checked)}: договоров с ` +
      `${quotedName(party.name)} нет${numberLeft}.`;
    return { status: 'not_found', ...base, summary: [summary, gaps].filter(Boolean).join(' ') };
  }
  const lines = matches.map(matchText);
  let conclusion = '';
  let substituted: RegistryCheck['substituted'];
  if (options.nda) {
    const mains = mainCandidates(all, entity);
    const only = mains.length === 1 ? mains[0] : undefined;
    if (options.numberNamed) {
      conclusion = 'Номер и дату основного договора назвал сотрудник - оставил их.';
    } else if (only?.number !== undefined) {
      // Нераспознанная дата не подставляется: на её месте останется маркер.
      const date = isRegistryDate(only.date) ? only.date : undefined;
      substituted = {
        registry: only.registry,
        year: only.year,
        line: only.line,
        number: only.number,
        ...(date === undefined ? {} : { date }),
      };
      conclusion =
        `${date === undefined ? 'Номер' : 'Номер и дату'} основного договора подставил в ` +
        `соглашение (источник: реестр „${only.registry}“, строка ${only.line}) - проверьте.`;
    } else if (mains.length > 1) {
      conclusion =
        'Основных договоров несколько - номер и дату оставил для заполнения: выберите нужный.';
    } else {
      conclusion =
        `Основного договора${entity === undefined ? '' : ` в реестре „${entity}“`} нет - ` +
        'номер и дату оставил для заполнения.';
    }
  } else if (!options.numberNamed) {
    conclusion = 'Номер нового договора оставил для заполнения.';
  }
  const summary = [...lines, conclusion, gaps].filter((part) => part !== '').join(' ');
  return {
    status: 'found',
    ...base,
    ...(substituted === undefined ? {} : { substituted }),
    summary,
  };
}

/** Поле шаблона пусто (сотрудник не назвал). */
function isBlankField(document: DealDocument, label: string): boolean {
  return (document.templateFields?.[label] ?? '').trim() === '';
}

/** NDA: сотрудник уже назвал номер или дату основного договора. */
export function ndaMainContractNamed(document: DealDocument | undefined): boolean {
  if (document === undefined) return false;
  return !isBlankField(document, NDA_NUMBER_LABEL) || !isBlankField(document, NDA_DATE_LABEL);
}

/**
 * NDA с одним основным договором в реестре: номер и дата - в поля шаблона с отметкой «система»
 * (источник - строка реестра в registryCheck.substituted и в summary). Дата есть в substituted
 * только распознанная: иначе на её месте останется маркер, номер того же договора подставлен.
 */
export function withRegistryMainContract(
  document: DealDocument,
  check: RegistryCheck,
): DealDocument {
  const found = check.substituted;
  if (found === undefined) return document;
  const added: Record<string, string> = {
    [NDA_NUMBER_LABEL]: found.number,
    ...(found.date === undefined ? {} : { [NDA_DATE_LABEL]: found.date }),
  };
  const marks = Object.fromEntries(
    Object.keys(added).map((label) => [`templateFields.${label}`, 'knowledge' as const]),
  );
  return {
    ...document,
    templateFields: { ...document.templateFields, ...added },
    fieldSources: { ...document.fieldSources, ...marks },
  };
}
