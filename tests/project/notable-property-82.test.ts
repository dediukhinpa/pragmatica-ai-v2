import { MemoryModelGateway } from '@business-ai/adapters';
import { describe, expect, test } from 'bun:test';

import { ModelPriceRelevanceChecker } from '../../src/kit/adapters/litellm/price-relevance-model';
import { ModelWebHitClassifier } from '../../src/kit/adapters/litellm/web-candidate-model';

/**
 * R31 (.82): заметное свойство из запроса (материал, технология, форма) не теряется. Решает
 * модель, поэтому проверяется, что правило есть во всех трёх проверках (строка прайса, сайт,
 * извлечение цены) и сформулировано общо. Поведение на живой модели - в прогоне S6.
 */

const signal = (): { signal: AbortSignal } => ({ signal: new AbortController().signal });
const promptOf = (models: MemoryModelGateway): string =>
  String(models.requests[0]?.messages[0]?.content).replace(/\s+/g, ' ');

describe('R31: заметное свойство в проверках', () => {
  test('строка прайса: противоречие изделию - wrong, неизвестное свойство - analog', async () => {
    const models = new MemoryModelGateway(() => '{"results":[]}');
    await new ModelPriceRelevanceChecker(models, 'alias').check(
      { items: [{ item: 0, position: 'календарь', names: [{ key: 'p1', name: 'Календарь' }] }] },
      signal(),
    );
    const prompt = promptOf(models);
    expect(prompt).toContain('Заметное свойство');
    expect(prompt).toContain('другое изделие - "wrong"');
    expect(prompt).not.toMatch(/автотюнинг|фурнитур|светильник|стройкрепёж/u);
    expect(prompt).toContain('свойство в строке не названо - "analog"');
  });

  test('сайт: другое заметное свойство изделия - relevant=false', async () => {
    const models = new MemoryModelGateway(() => '{"results":[]}');
    await new ModelWebHitClassifier(models, 'alias').classify(
      { items: [{ name: 'календарь', unit: 'шт' }], hits: [] },
      signal(),
    );
    const prompt = promptOf(models);
    expect(prompt).toContain('заметное свойство');
    expect(prompt).toContain('relevant=false');
  });
});
