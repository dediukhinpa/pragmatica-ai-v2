import type { DocxReport } from './adapters/docx-report';
import { crmDifferenceText, crmFieldLabel } from './crm-suppliers-findings';
import type {
  CrmDisputeReason,
  SupplierCrmAction,
  SupplierCrmItem,
  SupplierCrmSyncResult,
} from './agents/suppliers/crm-sync';

/**
 * Word по компаниям Bitrix24, которые не сопоставились с карточкой напрямую (patch-137, решение
 * владельца 08.12): что заведено, куда привязано и что спорно. С patch-139 в нём же все
 * расхождения с карточками, включая название: руководителю их больше не шлют. Названия и ИНН -
 * только в этом файле (права 600, пишет `writeCrmSyncReport`); контактов в нём нет.
 */

const LIST_JOIN = '; ';
const COMPANY_COLUMNS = ['№', 'Компания Bitrix24', 'ИНН', 'id в Bitrix24'] as const;

/** Почему компания спорная (patch-137). */
export const CRM_DISPUTE_TEXT: Readonly<Record<CrmDisputeReason, string>> = {
  legal_entity_ambiguous: 'юрлицо с этим ИНН или названием есть у нескольких карточек',
  merged_ambiguous: 'в файле слитых оставшаяся карточка неоднозначна',
  merged_no_card: 'в файле слитых оставшейся карточки нет (или её уже нет в базе)',
};

/** Прочие причины, по которым решает человек (как в отчёте прохода 5е). */
const ACTION_TEXT: Partial<Record<SupplierCrmAction, string>> = {
  ambiguous: 'подходят несколько карточек',
  linkMismatch: 'связанная карточка с другим ИНН',
  rejected: 'база отклонила значения компании',
  overLimit: 'у карточки слишком длинные списки, запись обрезала бы их',
  unread: 'Bitrix24 отдал компанию не целиком',
};

function companyCells(item: SupplierCrmItem, index: number): string[] {
  return [String(index + 1), item.title, item.inn ?? '', item.companyId];
}

function reasonOf(item: SupplierCrmItem): string {
  if (item.dispute !== undefined) return CRM_DISPUTE_TEXT[item.dispute];
  return ACTION_TEXT[item.action] ?? item.action;
}

function candidatesOf(item: SupplierCrmItem): string {
  return item.candidates
    .map((candidate) => candidate.supplierName ?? candidate.supplierId)
    .join(LIST_JOIN);
}

/** Все расхождения прохода: компания, поле, текст (почта и телефоны в тексте скрыты). */
function differenceRows(result: SupplierCrmSyncResult): string[][] {
  const rows = result.items.flatMap((item) =>
    item.differences.map((difference) => [
      item.title,
      item.companyId,
      crmFieldLabel(difference.field),
      crmDifferenceText(difference),
    ]),
  );
  return rows.map((row, index) => [String(index + 1), ...row]);
}

/** Отчёт Word: новые карточки, привязанные по файлу слитых и по юрлицу, спорные, расхождения. */
export function buildCrmUnmatchedReport(result: SupplierCrmSyncResult): DocxReport {
  const created = result.items.filter((item) => item.action === 'created');
  const merged = result.items.filter((item) => item.via === 'merged');
  const legal = result.items.filter((item) => item.via === 'legal_entity');
  const disputed = result.items.filter((item) => result.needsReview.includes(item.companyId));
  const differences = differenceRows(result);
  const bound = (items: readonly SupplierCrmItem[]): string[][] =>
    items.map((item, index) => [...companyCells(item, index), item.supplierName ?? '']);
  return {
    title: 'Компании Bitrix24 без прямого совпадения с карточкой',
    paragraphs: [
      result.dryRun
        ? 'Пробный прогон: в базу ничего не записано, список показывает, что будет при записи.'
        : 'Перенос записан в базу.',
      'Сопоставление: ИНН, затем точное название - по карточкам и их юрлицам, затем файл ' +
        'слитых при чистке 26.11. В найденных карточках заполнены только пустые поля.',
    ],
    sections: [
      {
        heading: `1. Заведены новые карточки (${created.length})`,
        note: 'Карточка заведена сразу с типом, видом и всеми полями из Bitrix24.',
        table: { columns: [...COMPANY_COLUMNS], rows: created.map(companyCells) },
      },
      {
        heading: `2. Привязаны к оставшейся карточке по файлу слитых (${merged.length})`,
        note: 'ИНН и название компании добавлены в юрлица карточки.',
        table: { columns: [...COMPANY_COLUMNS, 'Карточка'], rows: bound(merged) },
      },
      {
        heading: `3. Найдены по юрлицу карточки (${legal.length})`,
        table: { columns: [...COMPANY_COLUMNS, 'Карточка'], rows: bound(legal) },
      },
      {
        heading: `4. Спорные: ничего не записано, решает сотрудник (${disputed.length})`,
        table: {
          columns: [...COMPANY_COLUMNS, 'Почему', 'Карточки-кандидаты'],
          rows: disputed.map((item, index) => [
            ...companyCells(item, index),
            reasonOf(item),
            candidatesOf(item),
          ]),
        },
      },
      {
        heading: `5. Расхождения с карточками, карточки не изменены (${differences.length})`,
        note: 'Все поля, включая название: название руководителю закупок не отправляется.',
        table: {
          columns: ['№', 'Компания Bitrix24', 'id в Bitrix24', 'Поле', 'Расхождение'],
          rows: differences,
        },
      },
    ],
  };
}
