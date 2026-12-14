/**
 * Оформление сообщений, которые код пишет сотруднику в чат (patch-188, замечание клиента: «не
 * выделено, не отформатировано, без пропусков строк»): заголовок или название жирным, перечень -
 * построчно, между блоками пустая строка. Только для чата: в файлы (xlsx, docx), письма
 * поставщикам и тексты для модели эта разметка не идёт.
 *
 * Жирный - BB-код портала `[B]`: адаптер Битрикс24 пропускает его как есть, а прочие скобочные
 * теги обезвреживает.
 */

/** Знак пункта перечня. */
const BULLET = '• ';
/** Отступ вложенного пункта. */
const NESTED_INDENT = '  ';

/**
 * Заголовок или название жирным. Скобки и «**» из чужих данных не становятся разметкой чата.
 *
 * @param text текст без разметки
 * @returns тот же текст внутри `[B]`
 */
export function bold(text: string): string {
  const safe = text.replaceAll('[', '(').replaceAll(']', ')').replaceAll('**', '');
  return `[B]${safe}[/B]`;
}

/** Пункты перечня: каждый с новой строки. */
export function bullets(items: readonly string[]): string[] {
  return items.map((item) => `${BULLET}${item}`);
}

/** Вложенные пункты (под пунктом или строкой карточки). */
export function nestedBullets(items: readonly string[]): string[] {
  return items.map((item) => `${NESTED_INDENT}${BULLET}${item}`);
}

/**
 * «Подпись: значение» одной строкой, а несколько значений - подписью и пунктами под ней.
 *
 * @param label подпись без двоеточия
 * @param items значения
 * @returns строки сообщения
 */
export function labelled(label: string, items: readonly string[]): string[] {
  return items.length === 1 ? [`${label}: ${items[0]}`] : [`${label}:`, ...bullets(items)];
}

/**
 * Блоки сообщения через пустую строку; пустые блоки выпадают.
 *
 * @param parts блоки: строка или строки блока
 * @returns текст сообщения
 */
export function blocks(...parts: ReadonlyArray<string | readonly string[]>): string {
  return parts
    .map((part) => (typeof part === 'string' ? part : part.join('\n')))
    .filter((part) => part !== '')
    .join('\n\n');
}
