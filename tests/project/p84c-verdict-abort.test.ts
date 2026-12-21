import { describe, expect, test } from 'bun:test';
import { FixedClock, MemoryWorkflowStateStore } from '@business-ai/adapters';
import { evaluateCandidates, normalizeVerdictText } from '../../src/candidate-verdict';
import type {
  CandidateVerdictChecker,
  CandidateVerdictInput,
} from '../../src/kit/ports/candidate-verdict';

/**
 * .84 (ревью Q3): ход отменён до вызова оценки или во время него - оценка завершается быстро,
 * кандидаты `unknown`, пачка половинами не повторяется. Данные выдуманные.
 */

const FAST_MS = 1000;

/** Модель, которая отвечает очень долго, но честно слушает сигнал отмены. */
class SlowChecker implements CandidateVerdictChecker {
  calls = 0;
  async check(
    _input: CandidateVerdictInput,
    options: { signal: AbortSignal },
  ): Promise<unknown> {
    this.calls += 1;
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), {
        once: true,
      });
    });
  }
}

const TEXTS = ['Лампа настольная белая', 'Лампа настольная чёрная', 'Лампа напольная'];

async function run(checker: SlowChecker, signal: AbortSignal) {
  const started = Date.now();
  const result = await evaluateCandidates(
    {
      checker,
      state: new MemoryWorkflowStateStore(),
      clock: new FixedClock(new Date('2026-12-21T10:00:00Z')),
      signal,
    },
    [{ subject: 'настольная лампа', traits: [], texts: TEXTS }],
  );
  return { result, ms: Date.now() - started };
}

describe('оценка кандидатов и отмена хода', () => {
  test('ход отменён до вызова: быстро, без обращения к модели, все unknown', async () => {
    const checker = new SlowChecker();
    const controller = new AbortController();
    controller.abort(new Error('turn_over'));
    const { result, ms } = await run(checker, controller.signal);
    expect(ms).toBeLessThan(FAST_MS);
    expect(checker.calls).toBe(0);
    const verdict = result.verdicts[0]?.get(normalizeVerdictText(TEXTS[0] ?? ''));
    expect(verdict?.verdict).toBe('unknown');
  });

  test('ход отменён во время вызова: быстро, пачка не делится пополам', async () => {
    const checker = new SlowChecker();
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('turn_over')), 50);
    const { result, ms } = await run(checker, controller.signal);
    expect(ms).toBeLessThan(FAST_MS);
    expect(checker.calls).toBe(1);
    const verdict = result.verdicts[0]?.get(normalizeVerdictText(TEXTS[1] ?? ''));
    expect(verdict?.verdict).toBe('unknown');
  });
});
