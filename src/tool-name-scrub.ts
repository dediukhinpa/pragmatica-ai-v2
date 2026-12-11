import type { AgentDeclaration } from '@business-ai/core';

/**
 * Имена инструментов не уходят собеседнику (patch-172). Бой 09:33-09:37, агент сайта: в ответе
 * сотруднику стояли имена инструментов («прочитала readChatAttachments…»), хотя промпт это
 * запрещает. Страховка итога хода: точные имена инструментов агентов (латиница camelCase, как
 * в объявлениях) заменяются нейтральным словом; остальной текст не меняется.
 */

/** Чем заменяется имя инструмента в тексте собеседнику. */
export const TOOL_NAME_REPLACEMENT = 'инструмент';

/** Имя инструмента вида camelCase: строчная, затем хотя бы одна заглавная латиница. */
const CAMEL_CASE = /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/u;

/** Известные имена инструментов всех агентов процесса (заполняет сборка). */
const known = new Set<string>();
let pattern: RegExp | null = null;

/** Экранировать имя для регулярного выражения (в именах только латиница и цифры). */
function escapeName(name: string): string {
  return name.replace(/[^A-Za-z0-9]/gu, '\\$&');
}

/** Запомнить имена инструментов объявления (camelCase); декларация не меняется. */
export function rememberToolNames(declaration: AgentDeclaration): AgentDeclaration {
  let added = false;
  for (const tool of declaration.tools) {
    if (!CAMEL_CASE.test(tool.name) || known.has(tool.name)) continue;
    known.add(tool.name);
    added = true;
  }
  if (added) pattern = null;
  return declaration;
}

/** Выражение поиска: имя целиком (не часть слова), с обрамлением `…`, «…», "…" и `()`. */
function patternOf(): RegExp | null {
  if (known.size === 0) return null;
  if (pattern !== null) return pattern;
  // Длинные имена первыми: имя, вложенное в другое, не режет его посередине.
  const names = [...known].sort((a, b) => b.length - a.length).map(escapeName).join('|');
  pattern = new RegExp(
    `([\`"«]?)(?<![A-Za-z0-9_])(?:${names})(?:\\(\\))?(?![A-Za-z0-9_])([\`"»]?)`,
    'gu',
  );
  return pattern;
}

/** Текст без имён инструментов: каждое имя - нейтральное слово, остальное как было. */
export function scrubToolNames(text: string): string {
  const found = patternOf();
  if (found === null) return text;
  return text.replace(found, (_match, open: string, close: string) => {
    // Обрамление снимается только парой: одиночная кавычка - часть окружающего текста.
    const paired =
      (open === '`' && close === '`') ||
      (open === '"' && close === '"') ||
      (open === '«' && close === '»');
    return paired ? TOOL_NAME_REPLACEMENT : `${open}${TOOL_NAME_REPLACEMENT}${close}`;
  });
}

/**
 * Внутренние идентификаторы (1952, бой .32): модель показала сотруднику таблицу с колонкой
 * requestId и токенами показов карточек. Словарь имён инструментов их не знает: это имена
 * полей и значения, а не инструменты. Ловятся по виду: поле camelCase на Id/Ids, значение -
 * хэш-токен (16-64 шестнадцатеричных знака, с буквой и цифрой, можно с префиксом `req-`,
 * `ext-`) или UUID. Числа, ИНН, телефоны и слова не задеваются.
 */
const ID_FIELD = /(?<![A-Za-z0-9_])[a-z][a-z0-9]*Ids?(?![A-Za-z0-9_])/gu;
const ID_VALUE = new RegExp(
  '(?<![\\p{L}\\p{N}_-])(?:' +
    '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' +
    '|(?:[a-z]{2,8}[-:])?(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{16,64}' +
    ')(?![\\p{L}\\p{N}_-])',
  'giu',
);
/** Чем заменяется имя поля-идентификатора. */
export const ID_FIELD_REPLACEMENT = 'номер';
/** Пустые обрамления, оставшиеся от вырезанного значения: `` , «», "", (). */
const EMPTY_WRAP = /``|«»|""|\(\s*\)/gu;

/** Текст без внутренних идентификаторов: поле - «номер», значение вырезается. */
export function scrubInternalIds(text: string): string {
  const fields = text.replace(ID_FIELD, ID_FIELD_REPLACEMENT);
  const values = fields.replace(ID_VALUE, '');
  return values === fields ? fields : values.replace(EMPTY_WRAP, '');
}

/** Для тестов: забыть имена. */
export function resetToolNames(): void {
  known.clear();
  pattern = null;
}
