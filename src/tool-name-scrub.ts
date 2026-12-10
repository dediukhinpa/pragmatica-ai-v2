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

/** Для тестов: забыть имена. */
export function resetToolNames(): void {
  known.clear();
  pattern = null;
}
