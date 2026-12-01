import { z } from 'zod';

/**
 * Изменения одной карточки из заполненной анкеты: то, что лежит в запросе подтверждения. Здесь
 * только изменённые ячейки и как есть, текстом. Что они значат, решает `applyFormChanges`, одна
 * и та же при показе и при записи. Тексты содержат ПДн и стираются вместе с запросом.
 */

/** Изменённая ячейка основного листа. */
const formCellChangeSchema = z.object({
  key: z.string().min(1),
  text: z.string().min(1),
  /** Отпечаток значения на момент выдачи анкеты; нет - контрольная ячейка потеряна. */
  base: z.string().min(1).optional(),
});
export type FormCellChange = z.infer<typeof formCellChangeSchema>;

/** Изменённая или новая запись листа контактов, адресов или предложений. */
const formRecordChangeSchema = z.object({
  sheet: z.enum(['contacts', 'locations', 'offerings']),
  /** Код исходной записи; нет - новая запись. */
  code: z.string().min(1).optional(),
  /** Сотрудник отметил запись на удаление. */
  remove: z.boolean().optional(),
  cells: z.record(z.string(), z.string()),
});
export type FormRecordChange = z.infer<typeof formRecordChangeSchema>;

export const formCardChangesSchema = z.object({
  cells: z.array(formCellChangeSchema),
  records: z.array(formRecordChangeSchema),
});
export type FormCardChanges = z.infer<typeof formCardChangesSchema>;
