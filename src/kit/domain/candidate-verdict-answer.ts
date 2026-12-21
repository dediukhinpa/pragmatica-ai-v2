import { z } from 'zod';

/**
 * Форма ответа оценки кандидата моделью (.83, E1). Вердикт и состояние признака читаются
 * строками: значение вне перечня не должно ронять ответ по остальным ключам, его превращает в
 * `unknown` проверка кода (`src/candidate-verdict.ts`). Схема общая для пачки оценки (по ключу
 * кандидата) и для извлечения со страницы сайта (по позиции, поле `verdicts`).
 */
export const verdictTraitAnswerSchema = z.object({
  trait: z.string(),
  state: z.string(),
});

/** Тело одного вердикта: без привязки к кандидату. */
export const verdictBodySchema = z.object({
  verdict: z.string(),
  differs: z.string().optional(),
  traits: z.array(verdictTraitAnswerSchema).optional(),
  quote: z.string().optional(),
});

/** Ответ пачки: вердикт на каждый ключ кандидата. */
export const candidateVerdictAnswerSchema = z.object({
  /**
   * Шаг 1 подсказки (E22): смысл позиции одной фразой. Только помогает модели рассуждать:
   * код его не читает и в журнал не пишет.
   */
  positions: z
    .array(z.object({ p: z.number(), meaning: z.string().optional() }))
    .optional()
    .catch(undefined),
  /** `is` (шаг 2) - что за изделие, 2-6 слов: тоже опора рассуждения, кодом не читается. */
  results: z.array(verdictBodySchema.extend({ key: z.string(), is: z.string().optional() })),
  /**
   * Порядок кандидатов по позициям (E17): необязателен и читается мягко - негодная форма не
   * роняет вердикты, её разбирает и проверяет код (`src/candidate-verdict.ts`).
   */
  order: z.unknown().optional(),
});
export type CandidateVerdictAnswer = z.infer<typeof candidateVerdictAnswerSchema>;
export type VerdictAnswerItem = z.infer<typeof verdictBodySchema>;

/** Поле `verdicts` ответа извлечения со страницы: вердикт по позиции заявки. */
export const pageVerdictsSchema = z.array(verdictBodySchema.extend({ item: z.string() }));
