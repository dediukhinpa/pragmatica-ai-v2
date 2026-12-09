import type { DealDocument } from '../../kit/domain/models';
import type { DocumentsDeps } from './deps';
import { isoDay, parseDocumentDate } from './render-data';
import { isNdaTemplatePath } from './template-registry';

/** Длина даты `ГГГГ-ММ-ДД` в ISO-строке момента. */
const ISO_DAY_LENGTH = 10;

/** Сегодняшняя дата `ГГГГ-ММ-ДД` по часам зависимостей, а не по системным. */
export function todayIso(deps: Pick<DocumentsDeps, 'clock'>): string {
  const now = deps.clock?.now() ?? new Date();
  return now.toISOString().slice(0, ISO_DAY_LENGTH);
}

/**
 * Документ с датой выпуска: пустая дата (сотрудник её не назвал) заменяется сегодняшней.
 * Исключение - договор: дату договора агент не присваивает (решение владельца, этап 152),
 * в файле на её месте маркер «[ЗАПОЛНИТЬ: дата договора]». Названную дату не трогает, даже
 * некорректную: её ловит проверка `bad_date`.
 */
export function withIssueDate(doc: DealDocument, deps: Pick<DocumentsDeps, 'clock'>): DealDocument {
  if (doc.kind === 'contract') return doc;
  return doc.issuedAt.trim() !== '' ? doc : { ...doc, issuedAt: todayIso(deps) };
}

/**
 * Дату договора поставки поставила система, а не сотрудник (patch-147, решение связного 09.12):
 * договор (не NDA), дата - сегодняшняя по часам зависимостей, а сотрудник её не называл
 * (источник не `employee`). Такая дата остаётся - от неё считаются НДС и рабочие дни, - но в
 * отчёте о заполнении идёт отдельной строкой, а не пунктом «заполнено». Отметки источника может
 * не быть (модель пересобрала fieldSources): сегодняшнюю дату договора без слов сотрудника ставит
 * только prepareSupplierDocument, поэтому решает именно «не employee».
 */
export function isSystemContractDate(
  doc: DealDocument,
  deps: Pick<DocumentsDeps, 'clock' | 'templatesPrefix'>,
  templatePath: string,
): boolean {
  if (doc.kind !== 'contract' || isNdaTemplatePath(templatePath, deps.templatesPrefix)) {
    return false;
  }
  if (doc.fieldSources?.['issuedAt'] === 'employee') return false;
  const date = parseDocumentDate(doc.issuedAt);
  return date !== undefined && isoDay(date) === todayIso(deps);
}
