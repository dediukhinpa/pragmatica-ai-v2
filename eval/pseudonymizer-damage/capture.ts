import type {
  JsonValue,
  ModelGateway,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from '@business-ai/core';

/*
 * Перехват запросов адаптеров app без вызова модели (patch-145). Адаптер строит запрос своим
 * кодом (тот же системный промпт и та же сборка входа, что на бою), шлюз-перехватчик его
 * запоминает и отвечает ошибкой: в модель и шлюз ничего не уходит, траты 0. Тексты запроса
 * раскладываются так же, как их раскладывает шлюз с псевдонимизацией ядра
 * (`pseudonymizing-model-gateway.ts`, `maskRequest`): содержимое сообщения целиком, у
 * сообщения `tool` с JSON - каждый строковый лист отдельно.
 */

/** Ошибка перехватчика: адаптер её получает вместо ответа модели. */
export class CapturedRequestError extends Error {
  constructor() {
    super('pd145_captured');
    this.name = 'CapturedRequestError';
  }
}

/** Шлюз, который запоминает запросы и не отвечает. */
export class CaptureGateway implements ModelGateway {
  readonly requests: ModelRequest[] = [];

  complete(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return Promise.reject(new CapturedRequestError());
  }

  stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new CapturedRequestError()),
      }),
    };
  }

  /** Забрать запомненные запросы (список очищается). */
  take(): ModelRequest[] {
    return this.requests.splice(0, this.requests.length);
  }
}

/** Текст запроса на маскирование и роль сообщения, из которого он взят. */
export interface RequestText {
  text: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
}

/** Разобрать JSON-контейнер (объект или массив); иначе `undefined`, как в ядре. */
function parseContainer(text: string): JsonValue | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as JsonValue) : undefined;
  } catch {
    return undefined;
  }
}

/** Строковые листья JSON по порядку обхода (ключи объектов - тоже строки, как в ядре). */
function jsonStrings(value: JsonValue, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) jsonStrings(item, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      jsonStrings(item, out);
    }
  }
}

/**
 * Тексты запроса в порядке, в котором их маскирует шлюз ядра: содержимое каждого сообщения
 * (у `tool` с JSON - листья), затем строки аргументов вызовов инструментов.
 */
export function requestTexts(request: ModelRequest): RequestText[] {
  const texts: RequestText[] = [];
  for (const message of request.messages) {
    const parsed = message.role === 'tool' ? parseContainer(message.content) : undefined;
    if (parsed === undefined) {
      texts.push({ text: message.content, role: message.role });
    } else {
      const leaves: string[] = [];
      jsonStrings(parsed, leaves);
      for (const leaf of leaves) texts.push({ text: leaf, role: 'tool' });
    }
    for (const call of message.toolCalls ?? []) {
      const leaves: string[] = [];
      jsonStrings(call.arguments, leaves);
      for (const leaf of leaves) texts.push({ text: leaf, role: message.role });
    }
  }
  return texts;
}
