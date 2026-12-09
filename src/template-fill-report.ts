import type { RenderData, RenderValue } from '@business-ai/core';
import type { FillReport } from './fill-report';
import {
  GAP_MARKER_PREFIX,
  LINES_LIST_NAME,
  NOT_APPLICABLE_VALUE,
  VARIANT_GAP_SUFFIX,
  VARIANT_UNSET_VALUE,
  templateLabels,
  titleOf,
  type TemplateGap,
} from './agents/documents/template-fields';

/**
 * Список «заполнено / осталось» для документа по нашему шаблону (п.11). Источник - данные, из
 * которых собран файл: метка со значением заполнена, метка с маркером осталась. Одного списка
 * пропусков мало: у части пропусков есть спутники (у ставки НДС - её сумма), они тоже стоят в
 * файле маркером, а в списке пропусков их нет.
 */

/** Метки веток, которые при невыбранном варианте скрыты: в файле вместо них один маркер. */
const VARIANT_BRANCHES: Readonly<Record<string, readonly string[]>> = {
  payment_variant: ['prepayment_percent', 'final_payment_percent'],
  delivery_variant: ['delivery_address'],
};
/**
 * Метки, которые код выводит из основной (patch-147): «размер штрафа прописью» и число тысяч
 * считаются из суммы штрафа - для сотрудника это одно поле, а не два пункта списка.
 */
const DERIVED_FROM: Readonly<Record<string, string>> = {
  nda_penalty_words: 'nda_penalty_amount',
  nda_penalty_thousands_words: 'nda_penalty_amount',
};
/**
 * Дата договора поставки, которую поставила система, а не сотрудник (patch-147, решение связного
 * 09.12): от неё считаются НДС и сроки, поэтому она остаётся, но не прячется в «заполнено» -
 * сотрудник получает отдельную строку как есть.
 */
export const SYSTEM_CONTRACT_DATE_LINE =
  'Дата договора — сегодняшняя, поставлена системой для расчёта НДС и сроков; если договор ' +
  'датируется другим днём, назовите дату.';
/** Метка даты договора в шаблоне. */
const CONTRACT_DATE_LABEL = 'issuedAt';
/** Прочерк здесь бывает, только когда ставка НДС неизвестна: место не заполнено. */
const DASH_IS_EMPTY: ReadonlySet<string> = new Set(['vat_sum']);
const ITEMS_PREFIX = `${LINES_LIST_NAME}.`;
const ITEMS_TITLE = 'позиции';

/** Входные данные: то, что ушло в сборку, и метки собранного файла. */
export interface TemplateReportInput {
  fileName: string;
  /** Данные сборки вместе с маркерами. */
  data: RenderData;
  /** Пропуски, в том числе найденные при сборке. */
  gaps: readonly TemplateGap[];
  /** Метки, которые есть в файле. */
  labels: readonly string[];
  notes?: readonly string[] | undefined;
  /** Дату договора поставила система (сотрудник её не называл): строка вместо пункта списка. */
  systemDate?: boolean | undefined;
}

/**
 * Метки файла: всё, что шаблон использовал, по ответу сборки. Без него (сборка не отдаёт
 * неиспользованное) - метки шаблона из реестра, для прочих шаблонов ключи данных.
 */
export function usedLabels(
  data: RenderData,
  unusedKeys: readonly string[] | undefined,
  templateId: string | undefined,
): string[] {
  const keys = Object.keys(data.fields);
  if (unusedKeys !== undefined) return keys.filter((key) => !unusedKeys.includes(key));
  const known = templateId === undefined ? [] : templateLabels(templateId);
  return known.length > 0 ? [...known] : keys;
}

/** Место заполнено маркером: данных не было. */
function isMarker(value: RenderValue | undefined): boolean {
  return (
    value === VARIANT_UNSET_VALUE ||
    (typeof value === 'string' && value.includes(GAP_MARKER_PREFIX))
  );
}

/** В месте есть значение, а не пусто и не «не применимо». */
function hasValue(value: RenderValue | undefined): boolean {
  const text = String(value ?? '').trim();
  return text !== '' && text !== NOT_APPLICABLE_VALUE;
}

/** Собрать список по данным, из которых собран файл. */
export function templateFillReport(input: TemplateReportInput): FillReport {
  const { data, gaps } = input;
  const gapLabels = new Set(gaps.map((gap) => gap.label));
  // Выводимая метка идёт вместе с основной: есть основная (в файле или в пропусках) - отдельного
  // пункта у выводимой нет.
  const derived = (label: string): boolean => {
    const main = DERIVED_FROM[label];
    return main !== undefined && (input.labels.includes(main) || gapLabels.has(main));
  };
  // `<вариант>__gap` - служебный ключ с текстом маркера: сам вариант уже есть в пропусках.
  const labels = new Set(
    input.labels.filter(
      (label) =>
        !label.startsWith(ITEMS_PREFIX) && !label.endsWith(VARIANT_GAP_SUFFIX) && !derived(label),
    ),
  );
  const hidden = new Set(
    Object.entries(VARIANT_BRANCHES)
      .filter(([variant]) => gapLabels.has(variant))
      .flatMap(([, branch]) => branch),
  );
  const rows = data.lists[LINES_LIST_NAME] ?? [];
  const isOpen = (label: string): boolean =>
    gapLabels.has(label) ||
    isMarker(data.fields[label]) ||
    (DASH_IS_EMPTY.has(label) && data.fields[label] === NOT_APPLICABLE_VALUE);
  const open = [...labels].filter(
    (label) => isOpen(label) && (gapLabels.has(label) || !hidden.has(label)),
  );
  // У непоименованной метки названия нет: сотруднику она ничего не скажет, в «заполнено» её нет.
  const placed = [...labels].filter(
    (label) => !isOpen(label) && hasValue(data.fields[label]) && titleOf(label) !== label,
  );
  // Дата системы стоит в файле, но сотрудник её не называл: не пункт «заполнено», а строка.
  const systemDate = input.systemDate === true && placed.includes(CONTRACT_DATE_LABEL);
  const filled = systemDate ? placed.filter((label) => label !== CONTRACT_DATE_LABEL) : placed;
  const rest = gaps
    .filter((gap) => !labels.has(gap.label) && !derived(gap.label))
    .map((gap) => gap.title);
  return {
    fileName: input.fileName,
    // Метки с одним названием (номер договора в двух местах) - одно данное, а не два места.
    filled: [
      ...new Set(filled.map(titleOf)),
      ...(rows.length > 0 && !gapLabels.has(LINES_LIST_NAME)
        ? [`${ITEMS_TITLE} (${rows.length})`]
        : []),
    ],
    remaining: [...new Set([...open.map(titleOf), ...rest])],
    notes: input.notes,
    ...(systemDate ? { systemLines: [SYSTEM_CONTRACT_DATE_LINE] } : {}),
  };
}
