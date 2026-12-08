import { z } from 'zod';

/**
 * Форма ответа проверки строк прайсов моделью (этапы 121, 135, patch-142): по позиции - оценки
 * по ключам названий. Оценка читается строкой и проверяется отдельно: одна неизвестная оценка
 * не должна ронять ответ по остальным ключам. Схему проверяют и слой вызовов со схемой (ответ
 * не той формы повторяется), и вызывающий код.
 */
export const priceRelevanceAnswerSchema = z.object({
  results: z.array(
    z.object({
      item: z.coerce.number().int().nonnegative(),
      grades: z.array(
        z.object({
          key: z.string(),
          grade: z.string(),
          reason: z.string().optional(),
        }),
      ),
    }),
  ),
});
export type PriceRelevanceAnswer = z.infer<typeof priceRelevanceAnswerSchema>;
