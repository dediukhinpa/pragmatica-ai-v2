import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { issueSupplierUpdateForm } from '../../src/agents/suppliers/update-form-tool';

/**
 * patch-154: в треде заявки на керамические кружки сотрудник написал «анкета», а модель сама
 * подставила товарную группу из заявки. Описание поля category, которое видит модель, говорит:
 * группа - только названная в этой просьбе, не из заявки и истории треда.
 */

/** Описание поля входа анкеты, как его видит модель. */
function fieldDescription(field: string): string {
  const schema = issueSupplierUpdateForm.inputSchema;
  if (!(schema instanceof z.ZodObject)) throw new Error('вход анкеты - не объект');
  const shape: Record<string, unknown> = schema.shape;
  const item = shape[field];
  if (!(item instanceof z.ZodType)) throw new Error(`нет поля ${field}`);
  return item.description ?? '';
}

describe('анкета: товарная группа только из просьбы сотрудника (patch-154)', () => {
  test('описание category запрещает брать группу из заявки и истории треда', () => {
    const text = fieldDescription('category');
    expect(text).toContain('Только если сотрудник назвал группу в этой просьбе');
    expect(text).toContain('из заявки и истории треда не бери');
  });

  test('прежняя подсказка о расширении общей группы сохранена', () => {
    expect(fieldDescription('category')).toContain('расширяется её видами');
  });

  test('без category анкета по-прежнему допустима: поле необязательное', () => {
    expect(issueSupplierUpdateForm.inputSchema.safeParse({}).success).toBe(true);
  });
});
