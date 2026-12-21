import type {
  CandidateVerdictChecker,
  CandidateVerdictInput,
} from '../../src/kit/ports/candidate-verdict';

/** Число слов цитаты: проверка кода принимает цитату не короче двух слов. */
const QUOTE_WORDS = 2;

/**
 * Заглушка модели оценки с записанным ответом: вердикт по тексту кандидата задаёт `verdictOf`
 * (по умолчанию `same`), цитата - первые слова текста, признаки - `confirmed`. Запоминает входы.
 */
export class StubCandidateVerdictChecker implements CandidateVerdictChecker {
  readonly inputs: CandidateVerdictInput[] = [];

  constructor(
    private readonly verdictOf: (text: string, subject: string) => string = () => 'same',
  ) {}

  async check(input: CandidateVerdictInput): Promise<unknown> {
    this.inputs.push(input);
    return {
      results: input.positions.flatMap((position) =>
        position.candidates.map((candidate) => ({
          key: candidate.key,
          verdict: this.verdictOf(candidate.text, position.subject),
          differs: 'тест',
          quote: candidate.text.split(/\s+/u).slice(0, QUOTE_WORDS).join(' '),
          traits: position.traits.map((trait) => ({ trait, state: 'confirmed' })),
        })),
      ),
    };
  }

  /** Все тексты кандидатов, которые видела модель. */
  get texts(): string[] {
    return this.inputs.flatMap((input) =>
      input.positions.flatMap((position) => position.candidates.map((item) => item.text)),
    );
  }
}
