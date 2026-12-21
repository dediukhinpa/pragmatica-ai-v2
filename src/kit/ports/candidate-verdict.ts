/**
 * Оценка кандидатов моделью (.83, E1): «тот же / похожий / чужой» относительно позиции заявки.
 * В запрос идут предмет позиции, названные сотрудником признаки и тексты кандидатов - без
 * поставщиков, цен, контактов. Ответ - сырой объект: проверяет код вызывающей стороны.
 * Сбой - исключение: вызывающий код делает кандидатов пачки `unknown`.
 */

/** Кандидат пачки: ключ и только данные кандидата. */
export interface CandidateVerdictItem {
  key: string;
  text: string;
}

/** Позиция заявки и её кандидаты. */
export interface CandidateVerdictPosition {
  /** Номер позиции во входе. */
  p: number;
  /** Предмет позиции как в заявке. */
  subject: string;
  /**
   * Подлинная фраза сотрудника из заявки, к которой относится позиция (до 300 знаков): по ней
   * модель понимает многозначное слово предмета. Нет - предмет читается сам по себе.
   */
  request?: string | undefined;
  /** Признаки, названные сотрудником (цвет, объём, материал, нанесение, «под заказ»). */
  traits: string[];
  candidates: CandidateVerdictItem[];
}

export interface CandidateVerdictInput {
  positions: CandidateVerdictPosition[];
}

export interface CandidateVerdictOptions {
  /** Сигнал отмены: срабатывает по таймауту. */
  signal: AbortSignal;
}

export interface CandidateVerdictChecker {
  /** Сырой объект `{results: [{key, verdict, differs?, traits?, quote?}]}` от модели. */
  check(input: CandidateVerdictInput, options: CandidateVerdictOptions): Promise<unknown>;
}
