import type { DocumentFormRefusal } from './document-forms-client';

/** Что сказать сотруднику, когда файл не обработан (п.11): формулировки задаёт код. */

/** Файл не тронут: этим заканчивается каждый отказ. */
const UNTOUCHED = ' Файл не менялся и не отправлен.';

/** Наш шаблон вместо нераспознанной формы: агент предлагает, но сам не подменяет. */
export const OFFER_OWN_SPECIFICATION =
  ' Предложи спецификацию по нашему шаблону (sendSpecification) и жди ответа: ничего не ' +
  'угадывай и сам форму не подменяй.';

/** Форма без распознанных полей. */
export const FORM_NOT_RECOGNIZED =
  'Код не нашёл в файле полей для заполнения: форма не распознана.' +
  UNTOUCHED +
  ' Скажи об этом прямо. Если нужен договор или спецификация, предложи наш шаблон; иначе ' +
  'попроси файл с подписанными пустыми местами. Ничего не угадывай.';

const REFUSALS: Readonly<Record<DocumentFormRefusal, string>> = {
  bad_request: 'Данные для заполнения некорректны или их слишком много.',
  unsupported_format:
    'Этот формат не заполняется, или файл повреждён (формат определяется по содержимому). ' +
    'Договоры: docx, .doc, RTF; формы - ещё и xlsx. Попроси пересохранить файл и прислать снова.',
  pdf_not_fillable:
    'PDF и сканы не заполняются. Попроси исходный файл Word или Excel.',
  conversion_failed:
    'Файл .doc или RTF не удалось преобразовать. Попроси пересохранить его в docx.',
  conversion_unavailable:
    'Преобразование .doc и RTF сейчас недоступно. Попроси прислать файл в docx.',
  appendix_not_found: 'В файле не найдено приложение со спецификацией, либо оно пустое.',
  appendix_ambiguous:
    'В файле несколько подходящих приложений или не видно, где кончается нужное. Если номер ' +
    'приложения называет сам сотрудник, повтори с appendixNumber.',
  appendix_unbalanced: 'Границу приложения пересекает поле или блок файла, вырезать его нельзя.',
  items_table_not_found: 'В спецификации не найдена таблица позиций.',
  items_table_ambiguous: 'В спецификации неясно, какая таблица или столбцы - позиции.',
  items_table_merged: 'В таблице позиций объединены ячейки, новые строки по ней не построить.',
  macros_not_allowed:
    'В файле есть макросы или активное содержимое. Попроси копию без макросов.',
  external_links_not_allowed:
    'Файл связан с внешними данными или файлами. Попроси копию без таких связей.',
  embedded_document_not_allowed: 'В файл вложен другой документ. Попроси обычный файл.',
  tracked_changes:
    'В файле есть непринятые правки. Попроси принять или отклонить их и прислать файл снова.',
  verification_failed: 'Проверка после заполнения не сошлась, поэтому результат не выдан.',
  spool_unavailable: 'Сервису документов временно не хватило места. Предложи повторить позже.',
  damaged_file: 'Файл не открывается: он повреждён или защищён паролем.',
  file_too_large: 'Файл слишком большой или сложный. Попроси файл поменьше.',
  service_outdated:
    'Отдельные спецификации и заполнение форм пока недоступны: сервис документов ещё не ' +
    'обновлён. Остальные документы готовятся как обычно.',
};

/** Отказы, после которых уместна наша спецификация: не подошла сама форма. */
const LAYOUT_REFUSALS: ReadonlySet<DocumentFormRefusal> = new Set([
  'appendix_not_found',
  'appendix_ambiguous',
  'appendix_unbalanced',
  'items_table_not_found',
  'items_table_ambiguous',
  'items_table_merged',
]);

/** Текст отказа; у спецификации с неподошедшей формой - вместе с предложением шаблона. */
export function refusalText(reason: DocumentFormRefusal): string {
  const offer = LAYOUT_REFUSALS.has(reason) ? OFFER_OWN_SPECIFICATION : '';
  return `${REFUSALS[reason]}${UNTOUCHED}${offer}`;
}

/** В нашем шаблоне приложение не вырезалось: предлагать его же бессмысленно. */
export function ownTemplateRefusalText(reason: DocumentFormRefusal): string {
  return LAYOUT_REFUSALS.has(reason)
    ? `В нашем шаблоне не удалось выделить приложение № 1 (${reason}).${UNTOUCHED} Скажи, что ` +
        'шаблон должен проверить ответственный за шаблоны.'
    : `${REFUSALS[reason]}${UNTOUCHED}`;
}

/** Файл приведён к docx: сотруднику об этом надо сказать. */
export function convertedNote(from: 'doc' | 'rtf' | null): string[] {
  return from === null
    ? []
    : [`файл приведён к docx из ${from === 'doc' ? '.doc' : 'RTF'}: сверьте оформление`];
}
