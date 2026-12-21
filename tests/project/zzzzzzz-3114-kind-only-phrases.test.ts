import { describe, expect, test } from 'bun:test';
import { classifyMessage, emptyBoard, subjectOf } from '../../src/task-switch';

/** .82 (R29): реплика только о виде поставщика не заводит новую задачу. */

const T0 = new Date('2026-12-20T10:00:00Z');

/** Доска с текущей задачей «ручки». */
function boardWithPens() {
  const stamp = T0.toISOString();
  return {
    ...emptyBoard(),
    current: {
      id: 'task-pens',
      subject: { label: 'ручки', stems: ['ручк'] },
      refs: {},
      createdAt: stamp,
      updatedAt: stamp,
    },
  };
}

const KIND_ONLY_PHRASES: readonly string[] = [
  'нужны изготовители под заказ, готовые не предлагай',
  'не надо готовые со склада, ищу тех, кто производит на заказ',
  'ищем только производителей, посредников не нужно',
  'покажи тех, кто изготавливает под заказ, а не продаёт из наличия',
  'нужны именно производители напрямую, без дилеров',
  'мелкосерийное производство под заказ, серийные не предлагай',
  'ищи тех, кто делает по индивидуальному заказу, не оптовиков',
  'предлагай только изготовителей, не склад',
];

describe('реплика только о виде поставщика', () => {
  for (const text of KIND_ONLY_PHRASES) {
    test(`предмета нет, задача та же: ${text}`, () => {
      expect(subjectOf(text)).toBeNull();
      const result = classifyMessage({ text, board: boardWithPens() });
      expect(result.kind).not.toBe('new');
    });
  }

  test('настоящая новая заявка остаётся новой', () => {
    for (const text of ['ищу, кто шьёт шапки', 'нужны изготовители кружек под заказ']) {
      const result = classifyMessage({ text, board: boardWithPens() });
      expect(result.kind).toBe('new');
      expect(subjectOf(text)?.label).not.toContain('изготовител');
    }
  });
});
