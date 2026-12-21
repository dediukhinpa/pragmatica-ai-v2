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
  /**
   * Контекст кандидата (E16): источник, файл или раздел прайса, 2-3 категории поставщика,
   * 2-3 соседние строки, домен. Не цитируется: цитата берётся только из `text`.
   */
  ctx?: string | undefined;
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
  /** Предметы других позиций заявки (E16): кандидат чужой позиции не «тот же» товар. */
  others?: string[] | undefined;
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
  /**
   * Текст кандидата в том виде, в каком он уходит модели (после очистки ПДн, пометки вроде
   * «[ФИО]»). Цитату модели код сверяет именно с ним (E16). Нет метода - текст как есть.
   */
  sentText?(text: string): string;
  /**
   * Знаков во всём теле запроса (подсказка и очищенный вход с ctx): оценка токенов, пока шлюз
   * не отдаёт расход. Нет метода - считается по JSON входа.
   */
  requestChars?(input: CandidateVerdictInput): number;
  /** Имя модели, на которой идёт оценка (для журнала). Нет метода - в сводке без имени. */
  modelName?(): string;
}
