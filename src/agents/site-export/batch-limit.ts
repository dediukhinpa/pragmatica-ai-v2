import { DomainError } from '@business-ai/core';

/**
 * Размер порции записи fillTemplateRows (срочное исправление 193). Аргументы вызова модель
 * выписывает в ответе, а он ограничен потолком; упёршись в него, вызов обрывается посреди JSON, и
 * платформа отвечает model_request_failed (format, без повтора) ещё до того, как инструмент
 * получил входные данные. Поэтому порцию меряем заранее: код отказывает слишком большому вызову
 * честной ошибкой «уменьши порцию», а в подсказке модели - правило подбора размера.
 */

/**
 * Потолок ответа модели в токенах. Дублирует MIN_ANSWER_TOKENS сборки (`answer-limits.ts`):
 * агенты не импортируют сборку, равенство проверяет тест проекта.
 */
export const ANSWER_CEILING_TOKENS = 16_000;
/** Доля потолка, которую может занять один вызов: остальное - рассуждения и текст ответа. */
export const BATCH_CEILING_SHARE = 0.5;
/** Бюджет одного вызова в токенах: не больше половины потолка ответа. */
export const BATCH_TOKEN_BUDGET = Math.floor(ANSWER_CEILING_TOKENS * BATCH_CEILING_SHARE);
/**
 * Знаков JSON на токен для русского текста с разметкой. Берём пессимистично (кириллица в
 * токенайзере дороже латиницы): оценка завышает размер, а не занижает его.
 */
export const CHARS_PER_TOKEN = 2;
/** Запас при подсказке размера порции: после усечения порция должна пройти с гарантией. */
const HINT_SAFETY = 0.9;

/** Оценка размера аргументов вызова в токенах по их JSON. */
export function estimateArgsTokens(args: unknown): number {
  return Math.ceil(JSON.stringify(args).length / CHARS_PER_TOKEN);
}

/**
 * Сколько позиций из rowsCount проходит в бюджет при той же средней длине позиции (не меньше
 * одной).
 */
export function suggestBatchRows(rowsCount: number, estimatedTokens: number): number {
  if (rowsCount <= 1 || estimatedTokens <= 0) return 1;
  const fit = Math.floor((rowsCount * BATCH_TOKEN_BUDGET * HINT_SAFETY) / estimatedTokens);
  return Math.max(1, Math.min(fit, rowsCount - 1));
}

/**
 * Отказать вызову, если его аргументы не помещаются в бюджет. Ничего не записано: ошибка
 * приходит до любой правки книги, повторять можно сразу меньшей порцией.
 */
export function assertBatchFits(args: unknown, rowsCount: number): number {
  const tokens = estimateArgsTokens(args);
  if (tokens <= BATCH_TOKEN_BUDGET) return tokens;
  if (rowsCount <= 1) {
    throw new DomainError(
      'invalid_input',
      `Одна позиция занимает около ${tokens} токенов при допустимых ${BATCH_TOKEN_BUDGET}. ` +
        'Ничего не записано. Сократи длинные тексты ячеек (описание) и повтори вызов.',
    );
  }
  const advised = suggestBatchRows(rowsCount, tokens);
  throw new DomainError(
    'invalid_input',
    `Порция слишком велика: ${rowsCount} позиций, около ${tokens} токенов при допустимых ` +
      `${BATCH_TOKEN_BUDGET} (половина предела ответа). Ничего не записано. Уменьши порцию до ` +
      `${advised} позиций или меньше и повтори вызов; остальные запиши следующими вызовами.`,
  );
}
