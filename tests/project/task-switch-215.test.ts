import { describe, expect, test } from 'bun:test';
import { MemoryWorkflowStateStore } from '@business-ai/adapters';
import {
  PARKED_TASKS_MAX,
  TASK_BOARD_TTL_MS,
  applyClassification,
  attachRef,
  classifyMessage,
  currentSubjectLabel,
  emptyBoard,
  lastTask,
  subjectOf,
  switchLine,
  taskBlockText,
  type TaskBoard,
} from '../../src/task-switch';
import {
  attachTaskRef,
  loadBoard,
  noteIncoming,
  takeTaskBlock,
} from '../../src/task-switch-state';

/** fix/urgent-215: человек бросает старый диалог и пишет про другое - бот переключается. */

const THREAD = 'order/t-215';
const T0 = new Date('2026-12-16T10:00:00Z');
const MINUTE_MS = 60_000;
/** Слова объектов бота «Актуализация сайта»: книга, шаблон, действие над ними. */
const SITE_WORDS = /^(?:книг\p{L}*|шаблон\p{L}*|заполн\p{L}*|таблиц\p{L}*|сайт\p{L}*)$/u;

/** Прогнать реплики по чистой доске; возвращает доску и строки решений. */
function run(
  texts: readonly string[],
  ignoreWords?: RegExp,
): { board: TaskBoard; kinds: string[]; lines: Array<string | null> } {
  let board = emptyBoard();
  const kinds: string[] = [];
  const lines: Array<string | null> = [];
  texts.forEach((text, index) => {
    const decision = classifyMessage({ text, board, ...(ignoreWords ? { ignoreWords } : {}) });
    const now = new Date(T0.getTime() + index * MINUTE_MS);
    const applied = applyClassification(board, decision, now, `t${index}`);
    board = applied.board;
    kinds.push(decision.kind);
    lines.push(switchLine(applied.change));
  });
  return { board, kinds, lines };
}

describe('предмет реплики', () => {
  test('служебные слова, числа и слова бота не предмет', () => {
    expect(subjectOf('нужны вазы фарфоровые, 200 штук, пожалуйста')?.label).toBe(
      'вазы фарфоровые',
    );
    expect(subjectOf('1 и 2 не подходят')).toBeNull();
    expect(subjectOf('собери ещё раз')).toBeNull();
    expect(subjectOf('шорт-лист вязаных из Битрикса')?.label).toBe('вязаных');
    expect(subjectOf('заполни книгу по шаблону CHOKODELIKA', SITE_WORDS)?.label).toBe(
      'chokodelika',
    );
  });
});

describe('живые случаи заказов', () => {
  test('вазы -> шорт-лист вязаных из Битрикса -> «1 и 2 не подходят» относится к вязаным', () => {
    const { board, kinds, lines } = run([
      'нужны вазы фарфоровые',
      'шорт-лист вязаных из Битрикса',
      '1 и 2 не подходят',
    ]);
    expect(kinds).toEqual(['new', 'new', 'continue']);
    expect(lines[0]).toBeNull();
    expect(lines[1]).toBe(
      'Новая задача: вязаных; прежняя «вазы фарфоровые» отложена — вернусь, если напишете.',
    );
    expect(lines[2]).toBeNull();
    expect(currentSubjectLabel(board)).toBe('вязаных');
    expect(board.parked.map((task) => task.subject.label)).toEqual(['вазы фарфоровые']);
  });

  test('«шорт-лист вязаных из Битрикса» без заявки: заводится первая задача, строки нет', () => {
    const { board, kinds, lines } = run(['шорт-лист вязаных из Битрикса']);
    expect(kinds).toEqual(['new']);
    expect(lines).toEqual([null]);
    expect(currentSubjectLabel(board)).toBe('вязаных');
    expect(board.parked).toEqual([]);
  });

  test('«ещё», «собери ещё раз», «не подходят 1, 2» - всегда к последней задаче', () => {
    for (const text of ['ещё', 'собери ещё раз', 'покажи ещё', 'не подходят 1, 2', 'дальше']) {
      const { board, kinds } = run(['нужны вазы', 'нужны вязаные пледы', text]);
      expect(kinds[2]).toBe('continue');
      expect(lastTask(board)?.subject.label).toBe('вязаные пледы');
    }
  });

  test('уточнение предмета остаётся в той же задаче и дополняет её', () => {
    const { board, kinds } = run(['нужны вазы', 'белые вазы пожалуйста', 'нужны белые']);
    expect(kinds).toEqual(['new', 'continue', 'continue']);
    expect(board.parked).toEqual([]);
    expect(board.current?.subject.stems.length).toBe(2);
  });

  test('формы слова («вазами», «вазу») - тот же предмет', () => {
    const { kinds } = run(['нужны вазы', 'а вазу можно в красном цвете?']);
    expect(kinds[1]).toBe('continue');
  });

  test('сомнение - продолжение: одно прилагательное, вопрос про деньги, благодарность', () => {
    const { kinds } = run(['нужны вазы', 'белые', 'сколько это стоит?', 'спасибо', 'ок', '500 шт']);
    expect(kinds.slice(1)).toEqual(['continue', 'continue', 'continue', 'continue', 'continue']);
  });
});

describe('возврат к отложенной', () => {
  const base = ['нужны вазы фарфоровые', 'нужны чайные пары'];

  test('«вернись к вазам» поднимает отложенную, текущая откладывается', () => {
    const { board, kinds, lines } = run([...base, 'вернись к вазам']);
    expect(kinds).toEqual(['new', 'new', 'resume']);
    expect(lines[2]).toBe(
      'Вернулся к «вазы фарфоровые»; «чайные пары» отложена — вернусь, если напишете.',
    );
    expect(currentSubjectLabel(board)).toBe('вазы фарфоровые');
    expect(board.parked.map((task) => task.subject.label)).toEqual(['чайные пары']);
  });

  test('«продолжи по чайным парам» - к отложенной чайным парам', () => {
    const { board, kinds } = run(['нужны чайные пары', 'нужны вазы', 'продолжи по чайным парам']);
    expect(kinds[2]).toBe('resume');
    expect(currentSubjectLabel(board)).toBe('чайные пары');
  });

  test('«вернись к прежней» без названия - к последней отложенной', () => {
    const { board, kinds } = run([...base, 'вернись к прежней задаче']);
    expect(kinds[2]).toBe('resume');
    expect(currentSubjectLabel(board)).toBe('вазы фарфоровые');
  });

  test('«продолжи» без предмета - продолжение текущей, не возврат', () => {
    expect(run([...base, 'продолжи']).kinds[2]).toBe('continue');
  });

  test('возврат к тому, чего нет на доске, - обычная смена, а не потеря текущей', () => {
    const { board, kinds } = run(['нужны вазы', 'вернись к подсвечникам']);
    expect(kinds[1]).toBe('new');
    expect(board.parked.map((task) => task.subject.label)).toEqual(['вазы']);
  });

  test('после возврата «ещё» относится к поднятой задаче', () => {
    const { board, kinds } = run([...base, 'вернись к вазам', 'ещё']);
    expect(kinds[3]).toBe('continue');
    expect(lastTask(board)?.subject.label).toBe('вазы фарфоровые');
  });
});

describe('ответ на вопрос бота и явная смена', () => {
  test('короткая реплика на вопрос бота - ответ, а не новая задача', () => {
    const board = run(['нужны вазы']).board;
    const decision = classifyMessage({ text: 'для кафе', board, awaitingAnswer: true });
    expect(decision.kind).toBe('answer');
    const other = classifyMessage({ text: 'корзины', board, awaitingAnswer: true });
    expect(other.kind).toBe('answer');
  });

  test('на вопрос бота можно ответить сменой: шорт-лист другого товара - новая задача', () => {
    const board = run(['нужны вазы']).board;
    const decision = classifyMessage({
      text: 'шорт-лист вязаных из Битрикса',
      board,
      awaitingAnswer: true,
    });
    expect(decision.kind).toBe('new');
  });

  test('«новая задача» без предмета парковка текущей, строки нет (бот спросит)', () => {
    const { board, kinds, lines } = run(['нужны вазы', 'новая задача']);
    expect(kinds[1]).toBe('new');
    expect(lines[1]).toBeNull();
    expect(board.current?.subject.label).toBe('');
    expect(board.parked.length).toBe(1);
  });

  test('«теперь» вместе с другим предметом - смена', () => {
    expect(run(['нужны вазы', 'теперь подсвечники']).kinds[1]).toBe('new');
  });
});

describe('бот сайта: книга по шаблону -> чайные пары', () => {
  test('CHOKODELIKA (книга/шаблон) -> чайные пары: прежняя отложена', () => {
    const { board, kinds, lines } = run(
      ['заполни книгу по шаблону CHOKODELIKA', 'теперь чайные пары для сайта', 'ещё раз'],
      SITE_WORDS,
    );
    expect(kinds).toEqual(['new', 'new', 'continue']);
    expect(lines[1]).toBe(
      'Новая задача: чайные пары; прежняя «chokodelika» отложена — вернусь, если напишете.',
    );
    expect(currentSubjectLabel(board)).toBe('чайные пары');
  });

  test('«вернись к CHOKODELIKA» поднимает книгу', () => {
    const { board, kinds } = run(
      ['заполни книгу по шаблону CHOKODELIKA', 'теперь чайные пары', 'вернись к CHOKODELIKA'],
      SITE_WORDS,
    );
    expect(kinds[2]).toBe('resume');
    expect(currentSubjectLabel(board)).toBe('chokodelika');
  });

  test('без слов бота реплика про книгу и шаблон не создаёт предмет', () => {
    expect(classifyMessage({ text: 'заполни по шаблону', board: emptyBoard() }).kind).toBe('new');
    const board = run(['нужны вазы']).board;
    expect(classifyMessage({ text: 'заполни книгу', board, ignoreWords: SITE_WORDS }).kind).toBe(
      'continue',
    );
  });
});

describe('доска', () => {
  test('отложенных не больше предела: старейшая вытесняется, свежие целы', () => {
    const names = ['вазы', 'чашки', 'ложки', 'вилки', 'ножи', 'тарелки', 'кастрюли'];
    const { board } = run(names.map((name) => `нужны ${name}`));
    expect(board.parked.length).toBe(PARKED_TASKS_MAX);
    expect(board.parked[0]?.subject.label).toBe('тарелки');
    expect(board.parked.some((task) => task.subject.label === 'вазы')).toBe(false);
  });

  test('привязанные ресурсы уходят в отложенную вместе с задачей', () => {
    let board = run(['нужны вазы']).board;
    board = attachRef(board, 'requestId', 'req-1', T0);
    const decision = classifyMessage({ text: 'нужны пледы вязаные', board });
    board = applyClassification(board, decision, T0, 'n1').board;
    expect(board.parked[0]?.refs).toEqual({ requestId: 'req-1' });
    expect(board.current?.refs).toEqual({});
  });

  test('блок хода: предмет текущей, отложенные, строка-объявление', () => {
    const { board } = run(['нужны вазы', 'нужны пледы вязаные']);
    const text = taskBlockText(board, 'Новая задача: пледы вязаные; прежняя «вазы» отложена.');
    expect(text).toContain('Текущая задача: «пледы вязаные»');
    expect(text).toContain('Отложены: «вазы»');
    expect(text).toContain('Новая задача: пледы вязаные');
    expect(taskBlockText(emptyBoard(), null)).toBeNull();
  });

  test('строки без подписей не выдумывают предмет', () => {
    const { board } = run(['нужны вазы', 'новая задача', 'нужны пледы']);
    expect(board.parked.length).toBe(1);
  });
});

describe('хранение по треду', () => {
  test('приём реплик, объявление выдаётся один раз, ресурсы привязываются к текущей', async () => {
    const store = new MemoryWorkflowStateStore();
    await noteIncoming(store, THREAD, 'нужны вазы фарфоровые', T0);
    await attachTaskRef(store, THREAD, 'requestId', 'req-7', T0);
    const second = await noteIncoming(
      store,
      THREAD,
      'шорт-лист вязаных из Битрикса',
      new Date(T0.getTime() + MINUTE_MS),
    );
    expect(second?.decision.kind).toBe('new');
    const first = await takeTaskBlock(store, THREAD, new Date(T0.getTime() + 2 * MINUTE_MS));
    expect(first).toContain('Новая задача: вязаных; прежняя «вазы фарфоровые» отложена');
    const again = await takeTaskBlock(store, THREAD, new Date(T0.getTime() + 3 * MINUTE_MS));
    expect(again).not.toContain('Новая задача:');
    expect(again).toContain('Текущая задача: «вязаных»');
    const { board } = await loadBoard(store, THREAD, new Date(T0.getTime() + 3 * MINUTE_MS));
    expect(board.parked[0]?.refs).toEqual({ requestId: 'req-7' });
  });

  test('треды независимы, пустая реплика и пустой тред доску не трогают', async () => {
    const store = new MemoryWorkflowStateStore();
    await noteIncoming(store, THREAD, 'нужны вазы', T0);
    expect(await noteIncoming(store, THREAD, '   ', T0)).toBeNull();
    expect(await noteIncoming(store, '', 'нужны вазы', T0)).toBeNull();
    const other = await loadBoard(store, 'order/other', T0);
    expect(other.board.current).toBeNull();
  });

  test('доска старше срока забывается', async () => {
    const store = new MemoryWorkflowStateStore();
    await noteIncoming(store, THREAD, 'нужны вазы', T0);
    const late = new Date(T0.getTime() + TASK_BOARD_TTL_MS + MINUTE_MS);
    expect((await loadBoard(store, THREAD, late)).board.current).toBeNull();
  });
});
