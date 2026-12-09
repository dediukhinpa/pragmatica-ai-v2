/**
 * Сопоставление ответа поставщика с отправленными запросами КП по смыслу (решение владельца
 * 08.12: метки заявки в письме больше нет). Вызывается кодом, только когда заголовки ответа
 * (`In-Reply-To`/`References`) и адрес отправителя однозначной привязки не дали. Тексты писем -
 * данные: реализация, отправляющая их внешней модели, обязана вызывать её через
 * `PseudonymizingModelGateway` (в подписях писем бывают ФИО и телефоны). В журналы тексты не
 * пишутся.
 */

/** Отправленный запрос-кандидат: метка для ответа модели и то, что ушло поставщику. */
export interface SupplierReplyMatchCandidate {
  /** Короткая метка кандидата в этом вызове (`q1`, `q2`...): модель отвечает ею. */
  key: string;
  /** Тема отправленного письма. */
  subject: string;
  /** Строки письма с параметрами заказа (продукция, тираж, сроки...). */
  details: string;
  /** Дата подготовки запроса, `ГГГГ-ММ-ДД`. */
  sentOn: string;
}

/** Что сверяется: ответ поставщика и пачка отправленных запросов. */
export interface SupplierReplyMatchInput {
  reply: {
    subject: string;
    /** Текст ответа, уже обрезанный вызывающим кодом. */
    body: string;
    /** Дата получения, `ГГГГ-ММ-ДД`. */
    receivedOn: string;
  };
  candidates: readonly SupplierReplyMatchCandidate[];
}

/** Параметры одного вызова. */
export interface SupplierReplyMatchOptions {
  /** Сигнал отмены (таймаут вызова): реализация обязана прервать запрос к модели. */
  signal: AbortSignal;
  /** Потолок вывода: вызывающий считает его по размеру пачки. */
  maxTokens: number;
  /** Повторный вызов после негодного ответа: реализация напоминает формат строже. */
  retry: boolean;
  /**
   * Ключ вызова из ответа первой попытки (`SupplierReplyMatchAnswer.callKey`): повтор той же
   * пачки передаёт его, и реализация ведёт обе попытки одним тредом псевдонимизации
   * (patch-145). Нет ключа - первая попытка.
   */
  callKey?: string;
}

/** Сырой ответ модели: текст разбирает и проверяет вызывающий код, порту верить нельзя. */
export interface SupplierReplyMatchAnswer {
  content: string;
  /** Ответ упёрся в потолок вывода (`max_tokens`): вероятно, обрезан. */
  truncated: boolean;
  /** Непрозрачный ключ вызова для повтора (см. `SupplierReplyMatchOptions.callKey`). */
  callKey?: string;
}

/** Сопоставитель ответа с запросами. Ошибки - обычные исключения (тексты из них не берутся). */
export interface SupplierReplyMatcher {
  match(
    input: SupplierReplyMatchInput,
    options: SupplierReplyMatchOptions,
  ): Promise<SupplierReplyMatchAnswer>;
}
