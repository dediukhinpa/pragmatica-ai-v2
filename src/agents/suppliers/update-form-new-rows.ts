import {
  DUPLICATE_REASON_LABELS,
  findDuplicateKeys,
  type DuplicateReason,
  type SupplierCard,
} from '../../kit/domain/supplier-card';
import type { SupplierRepository } from '../../kit/ports/repositories.owned';
import {
  cardFromFields,
  newCardId,
  type CardBuildContext,
  type ContactFields,
  type SupplierCardFields,
} from './card-fields';
import type { SupplierBatchRow } from './card-request';
import { sanitizeSupplierCard } from './card-sanitize';
import { checkSupplierRows, type ParsedSupplierRow } from './import-check';
import { parseSupplierCells } from './import-row';
import {
  applyFormChanges,
  type FormApplyResult,
  type FormChangeLine,
} from './update-form-changes';
import {
  FORM_CARD_COLUMNS,
  FORM_CARDS_SHEET,
  FORM_RECORD_LAYOUTS,
  FORM_SUPPLIER_HEADER,
  formCardText,
  type FormRecordSheet,
} from './update-form-layout';
import type { FormCardChanges, FormRecordChange } from './update-form-schema';

/**
 * Новые поставщики строками анкеты (.12, п.1, решение связного 09.12): строка основного листа без
 * id карточки и с названием - новый поставщик. Проверки те же, что у файла-шаблона
 * (`parseSupplierCells` и `checkSupplierRows`): ИНН и прочие значения, дубли с базой и внутри
 * файла, подсказка о форме собственности. Контакты, адреса и предложения нового поставщика -
 * строки своих листов с пустым id и его названием (или ИНН) в колонке «Поставщик».
 *
 * Карточку для показа и для записи строит одна функция `buildNewFormCard`: записывается ровно
 * то, что сотрудник видел.
 */

/** Строка основного листа без id: ячейки по ключам колонок (только непустые). */
export interface FormNewRow {
  row: number;
  cells: Readonly<Record<string, string>>;
}

/** Строка листа записей без id: к новому поставщику её привязывает колонка «Поставщик». */
export interface FormNewRecord {
  row: number;
  sheet: FormRecordSheet;
  /** Текст колонки «Поставщик»: название или ИНН нового поставщика. */
  supplier: string;
  change: FormRecordChange;
}

/** Новый поставщик в показе: то же устройство, что у изменённой карточки анкеты. */
export interface NewShownCard {
  name: string;
  /** Номер строки основного листа. */
  sourceRow: number;
  lines: FormChangeLine[];
  /** Строка пачки: `fields` основного листа и `form` с записями других листов. */
  row: SupplierBatchRow;
}

/** Итог проверки новых строк: что будет создано и замечания для показа. */
export interface PreparedNewRows {
  cards: NewShownCard[];
  warnings: string[];
}

/**
 * Карточка нового поставщика: поля основного листа (как у шаблона), затем записи других листов
 * той же функцией, что правит записи существующих карточек. Общая для показа и записи.
 */
export function buildNewFormCard(
  fields: SupplierCardFields,
  form: FormCardChanges,
  context: CardBuildContext,
  id: string,
): FormApplyResult {
  const base = sanitizeSupplierCard(cardFromFields(fields, context, id));
  const records =
    form.records.length === 0
      ? null
      : applyFormChanges(base.card, { cells: [], records: form.records }, context);
  // Наложение ставит версию правки; у новой карточки создание и правка - один момент.
  const card: SupplierCard = { ...(records?.card ?? base.card), updatedAt: base.card.updatedAt };
  const main = FORM_CARD_COLUMNS.flatMap(({ key, header }): FormChangeLine[] => {
    const text = formCardText(card, key);
    return text === '' ? [] : [{ field: header, before: '', after: text }];
  });
  const notes = card.notes.map(
    (note): FormChangeLine => ({ field: 'Новая заметка', before: '', after: note.text }),
  );
  return {
    card,
    lines: [...main, ...notes, ...(records?.lines ?? [])],
    warnings: [...new Set([...base.warnings, ...(records?.warnings ?? [])])],
  };
}

/** Признаки, по которым запись листа находит своего нового поставщика. */
function rowMatches(fields: SupplierCardFields, supplier: string): boolean {
  const wanted = findDuplicateKeys({ name: supplier, contacts: [] });
  const own = findDuplicateKeys({
    name: fields.name ?? '',
    ...(fields.inn === undefined ? {} : { inn: fields.inn }),
    contacts: [],
  });
  const digits = supplier.replace(/\D/g, '');
  const byInn = own.inn !== undefined && digits !== '' && digits === own.inn;
  return byInn || (wanted.name !== '' && wanted.name === own.name);
}

/**
 * Привязать записи листов к новым строкам. Однозначно - ровно одна новая строка с таким
 * названием или ИНН; иначе запись не пишется, сотрудник получает предупреждение.
 */
function linkRecords(
  parsed: readonly ParsedSupplierRow[],
  records: readonly FormNewRecord[],
  warnings: string[],
): Map<number, FormRecordChange[]> {
  const linked = new Map<number, FormRecordChange[]>();
  for (const record of records) {
    const place = `лист «${FORM_RECORD_LAYOUTS[record.sheet].title}», строка ${record.row}`;
    const found = parsed.filter((item) => rowMatches(item.fields, record.supplier));
    const [only, ...more] = found;
    if (only === undefined) {
      warnings.push(
        `${place}: нет id карточки, а в колонке «${FORM_SUPPLIER_HEADER}» не название новой ` +
          `строки листа «${FORM_CARDS_SHEET}». Строка пропущена: у существующего поставщика ` +
          'скопируйте его ID.',
      );
      continue;
    }
    if (more.length > 0) {
      const rows = found.map((item) => item.row).join(', ');
      warnings.push(
        `${place}: подходит к нескольким новым строкам (${rows}), строка пропущена. ` +
          `Уточните в колонке «${FORM_SUPPLIER_HEADER}» название или ИНН.`,
      );
      continue;
    }
    linked.set(only.row, [...(linked.get(only.row) ?? []), record.change]);
  }
  return linked;
}

/** Контакты карточки как поля строки: по почте ищутся дубли, как у шаблона. */
function contactFields(card: SupplierCard): ContactFields[] {
  return card.contacts.map((contact) => ({
    ...(contact.fullName === undefined ? {} : { fullName: contact.fullName }),
    ...(contact.email === undefined ? {} : { email: contact.email }),
    ...(contact.phone === undefined ? {} : { phone: contact.phone }),
  }));
}

function reasonsText(reasons: readonly DuplicateReason[]): string {
  return reasons.map((reason) => DUPLICATE_REASON_LABELS[reason]).join(', ');
}

/** Подпись строки основного листа в предупреждениях. */
function placeOf(row: number): string {
  return `лист карточек, строка ${row}`;
}

/**
 * Проверить новые строки анкеты и собрать карточки для показа. `firstNumber` - номер первой
 * новой карточки в показе (после изменённых): по нему же итог записи называет строку.
 */
export async function prepareNewRows(
  suppliers: SupplierRepository,
  input: {
    rows: readonly FormNewRow[];
    records: readonly FormNewRecord[];
    context: CardBuildContext;
    firstNumber: number;
  },
): Promise<PreparedNewRows> {
  const warnings: string[] = [];
  // Разбор ячеек - тот же, что у строки шаблона: правила значений общие.
  const parsed: ParsedSupplierRow[] = input.rows.map(({ row, cells }) => ({
    row,
    ...parseSupplierCells((key) => cells[key]),
  }));
  const linked = linkRecords(parsed, input.records, warnings);
  const built = new Map<number, FormApplyResult & { form: FormCardChanges }>();
  for (const item of parsed) {
    if (item.issues.length > 0) continue;
    const form: FormCardChanges = { cells: [], records: linked.get(item.row) ?? [] };
    const result = buildNewFormCard(item.fields, form, input.context, newCardId(item.fields));
    built.set(item.row, { ...result, form });
  }
  // Дубли ищутся и по почте контактов с листа «Контакты», как у шаблона с контактом в строке.
  const checked = parsed.map((item) => {
    const card = built.get(item.row)?.card;
    return card === undefined || card.contacts.length === 0
      ? item
      : { ...item, fields: { ...item.fields, contacts: contactFields(card) } };
  });
  const report = await checkSupplierRows(suppliers, checked);
  const withRecords = (row: number): string =>
    (linked.get(row)?.length ?? 0) > 0 ? ' Её строки на других листах тоже не записаны.' : '';
  for (const item of report.invalid) {
    warnings.push(
      `${placeOf(item.row)}: новый поставщик не создаётся. ${item.issues.join(' ')}` +
        withRecords(item.row),
    );
  }
  for (const item of report.duplicates) {
    const why = reasonsText(item.reasons);
    warnings.push(
      item.scope === 'base'
        ? `${placeOf(item.row)}: «${item.name}» похоже на существующего: ` +
            `«${item.existingName ?? ''}», id ${item.targetId ?? '?'} (${why}). Новая ` +
            'карточка не создаётся: правьте строку этого поставщика.' + withRecords(item.row)
        : `${placeOf(item.row)}: повторяет строку ${item.firstRow ?? '?'} (${why}), не ` +
            'создаётся.' + withRecords(item.row),
    );
  }
  // Очищенные значения важны только у создаваемых строк: остальные и так не пишутся.
  const created = new Set(report.valid.map((item) => item.row));
  for (const item of report.cleaned.filter((entry) => created.has(entry.row))) {
    warnings.push(`${placeOf(item.row)}: ${item.issues.join(' ')}`);
  }
  const cards: NewShownCard[] = [];
  for (const item of report.valid) {
    const result = built.get(item.row);
    if (result === undefined) continue;
    if (item.warnings.length > 0) {
      warnings.push(`${placeOf(item.row)}: добавьте форму собственности (ООО, АО, ИП).`);
    }
    warnings.push(...result.warnings.map((text) => `${placeOf(item.row)}: ${text}`));
    const original = parsed.find((entry) => entry.row === item.row);
    cards.push({
      name: item.name,
      sourceRow: item.row,
      lines: result.lines,
      row: {
        row: input.firstNumber + cards.length,
        fields: original?.fields ?? item.fields,
        form: result.form,
      },
    });
  }
  return { cards, warnings: [...new Set(warnings)] };
}
