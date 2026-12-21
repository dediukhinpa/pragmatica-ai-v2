import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { ORDER_CALC_MAIL_PROMPT, ORDER_CALC_PROMPT } from '../../src/agents/order-calc/prompt';
import { INCOMING_READING_SYSTEM_PROMPT } from '../../src/incoming-reading-model';
import { COMPANY_CONTEXT } from '../../src/kit/domain/company-context';
import {
  ModelCandidateVerdictChecker,
} from '../../src/kit/adapters/litellm/candidate-verdict-model';

/**
 * .84, Q2/F2: описание компании - один текст, дословно из решения владельца, в трёх подсказках.
 * Это контекст предметной области, а не список исключений: других слов и товаров из жалоб
 * в подсказках быть не должно (слова самого описания владельца из проверки вычитаются).
 */
const OTHER_COMPLAINT_WORDS =
  new RegExp(
    'термокруж|паракорд|брелок|брелк|кашпо|кулон|керамич|минерал|' +
      'екатеринбург|екб|челябинск|хардвик|россимвол',
    'iu',
  );
const ALL_COMPLAINT_WORDS =
  /подвес|обвес|термокруж|ежедневник|календар|паракорд|брелок|кашпо|кулон/iu;

/** Системная подсказка оценки так, как она уходит модели. */
async function verdictSystemPrompt(): Promise<string> {
  const seen: Array<{ role: string; content: string }> = [];
  const gateway = {
    complete: async (request: { messages: Array<{ role: string; content: string }> }) => {
      seen.push(...request.messages);
      return { content: '{"results":[]}', stopReason: 'end_turn' };
    },
  };
  const checker = new ModelCandidateVerdictChecker(gateway as never, 'm');
  await checker.check(
    { positions: [{ p: 1, subject: 'лампа', request: 'нужны лампы', traits: [],
      candidates: [{ key: 'c1', text: 'Лампа настольная' }] }] },
    { signal: new AbortController().signal },
  );
  return seen.find((item) => item.role === 'system')?.content ?? '';
}

describe('описание компании в подсказках', () => {
  test('константа: текст владельца дословно, без чужих слов', () => {
    // Переводы строк в константе - только перенос до 100 знаков, слова те же.
    const flat = COMPANY_CONTEXT.replaceAll('\n', ' ');
    for (const line of COMPANY_CONTEXT.split('\n')) expect(line.length).toBeLessThanOrEqual(100);
    expect(flat.startsWith('Ты работаешь в компании «Прагматика»')).toBe(true);
    expect(flat).toContain('сувенирную и подарочную продукцию, мерч и корпоративные');
    expect(flat).toContain('по умолчанию понимай значение из сувенирной и подарочной');
    expect(flat).toContain('если сотрудник прямо не написал обратное.');
    // Дословность: sha256 текста из PLAN-84.md (решение владельца 21.12) с пробелами вместо
    // переводов строк; сам текст отличается от записанного прежде только переносами строк.
    expect(createHash('sha256').update(flat, 'utf8').digest('hex')).toBe(
      'eab4f953451636dd88b6f2d031698e663262db60ed98fea445a941b10bd4f400',
    );
    expect(OTHER_COMPLAINT_WORDS.exec(COMPANY_CONTEXT)?.[0]).toBeUndefined();
  });

  test('агент «Поиск поставщика»: оба варианта подсказки', () => {
    for (const prompt of [ORDER_CALC_PROMPT, ORDER_CALC_MAIL_PROMPT]) {
      expect(prompt).toContain(COMPANY_CONTEXT);
      expect(prompt.split(COMPANY_CONTEXT)).toHaveLength(2);
      expect(ALL_COMPLAINT_WORDS.exec(prompt.replace(COMPANY_CONTEXT, ''))?.[0]).toBeUndefined();
    }
  });

  test('оценка кандидатов: текст есть один раз, строка области работы заменена', async () => {
    const system = await verdictSystemPrompt();
    expect(system.split(COMPANY_CONTEXT)).toHaveLength(2);
    expect(system).not.toContain('Закупки идут для рекламно-сувенирной продукции');
    expect(ALL_COMPLAINT_WORDS.exec(system.replace(COMPANY_CONTEXT, ''))?.[0]).toBeUndefined();
  });

  test('оценка: правило «описание не делает разные изделия похожими» после описания', async () => {
    const system = await verdictSystemPrompt();
    const rule = 'Описание компании задаёт только, в каком смысле понимать слова заявки';
    expect(system).toContain(`${COMPANY_CONTEXT}\n${rule}`);
    expect(system).toContain('другое изделие той же сферы - foreign.');
    // В агенте и разборе реплики правила нет: оно только для оценки.
    const others = [ORDER_CALC_PROMPT, ORDER_CALC_MAIL_PROMPT, INCOMING_READING_SYSTEM_PROMPT];
    for (const other of others) expect(other).not.toContain(rule);
    // Слов жалоб в самом правиле нет.
    const start = system.indexOf(rule);
    const ruleText = system.slice(start, system.indexOf('\n', start));
    expect(ALL_COMPLAINT_WORDS.exec(ruleText)?.[0]).toBeUndefined();
  });

  test('оценка: правило о торговых названиях и размере сразу после правила F13', async () => {
    const system = await verdictSystemPrompt();
    const f13 = 'другое изделие той же сферы - foreign.';
    const rule = 'Разные торговые названия одного и того же предмета - тот же предмет.';
    expect(system).toContain(`${f13}\n${rule} Размер и объём - признак из заявки`);
    expect(system).toContain('(confirmed или contradicts в traits)');
    const start = system.indexOf(rule);
    const ruleText = system.slice(start, system.indexOf('\n', start));
    expect(ALL_COMPLAINT_WORDS.exec(ruleText)?.[0]).toBeUndefined();
    const others = [ORDER_CALC_PROMPT, ORDER_CALC_MAIL_PROMPT, INCOMING_READING_SYSTEM_PROMPT];
    for (const other of others) expect(other).not.toContain(rule);
  });

  test('разбор реплики сотрудника (товар заявки): текст есть', () => {
    expect(INCOMING_READING_SYSTEM_PROMPT).toContain(COMPANY_CONTEXT);
    const rest = INCOMING_READING_SYSTEM_PROMPT.replace(COMPANY_CONTEXT, '');
    expect(ALL_COMPLAINT_WORDS.exec(rest)?.[0]).toBeUndefined();
  });
});
