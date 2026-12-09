import { describe, expect, test } from 'bun:test';

import { CaptureGateway, CapturedRequestError, requestTexts } from './capture';

/* Перехват запросов и раскладка текстов, как у шлюза ядра (patch-145), на вымышленных данных. */

describe('перехватчик запросов', () => {
  test('запоминает запрос и отвечает ошибкой: модель не вызывается', async () => {
    const gateway = new CaptureGateway();
    const messages = [{ role: 'user' as const, content: 'x' }];
    const request = { model: 'm', threadId: 't', messages };
    await expect(gateway.complete(request)).rejects.toBeInstanceOf(CapturedRequestError);
    const iterator = gateway.stream(request)[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toBeInstanceOf(CapturedRequestError);
    expect(gateway.take()).toHaveLength(2);
    expect(gateway.take()).toHaveLength(0);
  });

  test('тексты: сообщение целиком, у tool с JSON - каждый строковый лист и ключ', () => {
    const texts = requestTexts({
      model: 'm',
      threadId: 't',
      messages: [
        { role: 'system', content: 'Правила' },
        { role: 'user', content: '{"name":"Ложка чайная"}' },
        { role: 'tool', content: '{"items":[{"name":"Кружка белая","price":120}]}' },
        { role: 'tool', content: 'не JSON: Кружка' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c1', name: 'search', arguments: { query: 'Блокнот' } }],
        },
      ],
    });
    expect(texts).toEqual([
      { text: 'Правила', role: 'system' },
      { text: '{"name":"Ложка чайная"}', role: 'user' },
      { text: 'items', role: 'tool' },
      { text: 'name', role: 'tool' },
      { text: 'Кружка белая', role: 'tool' },
      { text: 'price', role: 'tool' },
      { text: 'не JSON: Кружка', role: 'tool' },
      { text: '', role: 'assistant' },
      { text: 'query', role: 'assistant' },
      { text: 'Блокнот', role: 'assistant' },
    ]);
  });
});
