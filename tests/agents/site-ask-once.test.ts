import { describe, expect, test } from 'bun:test';
import { buildSiteExportPrompt } from '../../src/agents/site-export/prompt';

/** Жалоба 16.12: четыре круга вопросов по одному перед заполнением шаблона. */
describe('промпт агента сайта: вопросы разом', () => {
  const prompt = buildSiteExportPrompt();

  test('недостающее спрашивается одним сообщением, умолчания помечаются в итоге', () => {
    expect(prompt).toContain('ОДНИМ сообщением со списком');
    expect(prompt).toContain('приняты умолчания');
    expect(prompt).toContain('Не начинай с вопросов по одному');
  });

  test('уже полученный ответ не переспрашивается', () => {
    expect(prompt).toContain('не переспрашивай и не проси подтвердить второй раз');
  });

  test('НДС не указан: бот определяет сам, вопроса сотруднику нет', () => {
    expect(prompt).toContain('определи сам по файлу и материалу (вопроса сотруднику нет)');
    expect(prompt).not.toContain('включи этот вопрос в общее сообщение');
  });
});
