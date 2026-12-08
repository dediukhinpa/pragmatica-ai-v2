import { describe, expect, test } from 'bun:test';

import {
  anonymizeAnswer,
  duplicateLineShare,
  expectedClass,
  namesToCheck,
  priceRowId,
  signalsOf,
  windowRepeatShare,
} from './signals';

/** Тело ответа шлюза в формате Anthropic: блоки и итог. */
function body(text: string, stop: string, output: number, thinking = false): string {
  const content = [
    ...(thinking ? [{ type: 'thinking', thinking: 'рассуждение' }] : []),
    { type: 'text', text },
  ];
  return JSON.stringify({
    content,
    stop_reason: stop,
    usage: { input_tokens: 6273, output_tokens: output },
  });
}

const META = { run: 1, seq: 1, route: 'main' as const, status: 200, ms: 70_000, maxTokens: 16000 };

describe('признаки ответа для воспроизведения', () => {
  test('цикл до потолка: код, причина, токены, рассуждение, без текста ответа', () => {
    const loop = '{"key":"p3","grade":"exact","reason":"кружка синяя"},'.repeat(300);
    const text = `{"results":[{"item":0,"grades":[${loop}`;
    const signals = signalsOf('relevance', body(text, 'max_tokens', 16000, true), META);
    expect(signals).toMatchObject({
      ok: false,
      code: 'answer_repetitive',
      stopReason: 'max_tokens',
      inputTokens: 6273,
      outputTokens: 16000,
      thinkingBlocks: 1,
    });
    expect(signals.windowRepeatShare).toBeGreaterThan(0.8);
    expect(JSON.stringify(signals)).not.toContain('кружка');
  });

  test('годный ответ проверки цен - ok; не та форма - путь ошибки', () => {
    const good = '{"results":[{"item":0,"grades":[{"key":"p1","grade":"wrong"}]}]}';
    expect(signalsOf('relevance', body(good, 'end_turn', 40), META).ok).toBe(true);
    const flat = signalsOf('relevance', body('{"p1":"wrong"}', 'end_turn', 10), META);
    expect(flat).toMatchObject({ ok: false, code: 'schema', zodPath: 'results' });
  });

  test('обезличенная форма: ключи и оценки остаются, названия и длинные числа - нет', () => {
    const text =
      'Ответ: {"results":[{"item":0,"grades":[{"key":"p12","grade":"exact",' +
      '"reason":"Кружка Peroni ИНН 7701234567"}]}]}';
    const raw = body(text, 'end_turn', 50);
    const shape = anonymizeAnswer(signalsOf('relevance', raw, META), raw);
    expect(shape.text).toContain('"key":"p12"');
    expect(shape.text).toContain('"grade":"exact"');
    expect(shape.text).not.toContain('Peroni');
    expect(shape.text).not.toContain('Кружка');
    expect(shape.text).not.toContain('7701234567');
    expect(shape.text.length).toBe(text.length);
  });

  test('доли повторов строк и окон', () => {
    expect(duplicateLineShare('строка один\nстрока один\nстрока два')).toBeCloseTo(1 / 3);
    expect(windowRepeatShare('x'.repeat(10))).toBe(0);
    expect(windowRepeatShare('a'.repeat(640))).toBeGreaterThan(0.8);
  });

  test('ожидаемый исход и названия на проверку - как в приложении', () => {
    const drop = ['визитк', 'лент'];
    expect(expectedClass('Кружка керамическая 330 мл', ['кружк'], drop)).toBe('keep');
    expect(expectedClass('Гравировка визитки', ['кружк'], drop)).toBe('drop');
    expect(expectedClass('Ручка', ['кружк'], ['визитк'])).toBe('unknown');
    const row = (supplierId: string, productName: string): {
      supplierId: string;
      productName: string;
      price: number;
      currency: string;
      date: string;
    } => ({ supplierId, productName, price: 1, currency: 'RUB', date: '2026-12-01' });
    const rows = ['a', 'b', 'c', 'd'].map((name) => row('s1', `Кружка ${name}`));
    expect(namesToCheck(rows)).toHaveLength(3);
    expect(priceRowId(rows[0] ?? row('x', 'y'))).toMatch(/^[0-9a-f]{12}$/);
  });
});
