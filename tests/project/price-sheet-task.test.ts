import { describe, expect, test } from 'bun:test';
import { MemoryIntakeStore, MemoryWorkflowStateStore } from '@business-ai/adapters';
import type { AgentRunSpec } from '@business-ai/core';
import { isAssent, isRefusal } from '../../src/price-sheet-guards';
import {
  createSheetModeChooser, dropSheetMode, heardOf, requiresToolCall,
} from '../../src/price-sheet-mode';
import {
  lastTurnFileOf, resetTurnFileBufferForTests, restoreLastFile,
} from '../../src/turn-file-buffer';

/** Пакет 233: просьба, файл и ответ отдельными сообщениями (жалоба 29.12). */

const THREAD = 'prices/233';
const ASK = 'подними цены в столбце Цена на 10%';
const HOUR = 3_600_000;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const file = (path = 'dir/1_Прайс.xlsx', name = 'Прайс.xlsx'): string =>
  `Сотрудник прислал файл «${name}», путь ${path}`;
const spec = { id: 'prices', prompt: 'ШИРОКИЙ', tools: [] } as unknown as AgentRunSpec;

/** Чат: реплики подряд, ответ бота и отправка файла задаются на каждом ходе. */
function chat() {
  resetTurnFileBufferForTests();
  let now = Date.parse('2026-12-29T05:00:00Z');
  const clock = { now: () => new Date(now) };
  const state = new MemoryWorkflowStateStore();
  const intake = new MemoryIntakeStore();
  let sends = 0;
  const say = async (
    input: string, { reply = 'Готово.', sent = false, crash = false } = {},
  ) => {
    const reasons: string[] = [];
    const choose = createSheetModeChooser({
      state, clock, intake, log: (_event, fields) => reasons.push(String(fields?.['reason'])),
    });
    const choice = await choose(spec, THREAD, input);
    if (sent) {
      sends += 1;
      restoreLastFile(THREAD, {
        name: 'Прайс.xlsx', mimeType: XLSX, content: new Uint8Array([80, 75, 3, 4, sends]),
        sentAt: clock.now().toISOString(),
      });
    }
    if (!crash) await choice.done(reply);
    return {
      narrow: choice.spec !== spec, reason: reasons[0], input: choice.input,
      heard: heardOf(choice.spec)?.heard, settled: heardOf(choice.spec)?.settled,
      must: requiresToolCall(choice.spec),
    };
  };
  return {
    say, state, intake,
    later: (hours: number) => { now += hours * HOUR; },
    /** Перезапуск приложения: память процесса пуста. */
    restart: () => resetTurnFileBufferForTests(),
  };
}

describe('просьба и файл в любом порядке', () => {
  test('жалоба: просьба, потом файл без подписи', async () => {
    const { say } = chat();
    expect((await say(ASK, { reply: 'Файл не приложен. Пришлите?' })).narrow).toBe(false);
    const turn = await say(file());
    expect(turn).toMatchObject({ narrow: true, must: true, heard: `${ASK}\n\n${file()}` });
    // Слова сотрудника первыми, просьба после них
    expect(turn.input.startsWith(file())).toBe(true);
    expect(turn.input).toContain(`«${ASK}»`);
  });

  test.each(['вот файл', 'Держите', 'вот прайс, забыл'])('файл с подписью «%s»', async (text) => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    expect((await say(`${text}\n\n${file()}`)).heard).toBe(`${ASK}\n\n${file()}`);
  });

  test('файл, потом просьба', async () => {
    const { say } = chat();
    expect((await say(file(), { reply: 'Что сделать с файлом?' })).narrow).toBe(false);
    expect(await say(ASK)).toMatchObject({
      narrow: true, reason: 'file_request', must: true, heard: `${ASK}\n\n${file()}`,
    });
  });

  test.each([
    'подтверждаю', 'верно', 'Конечно', 'все', 'да, все 103', 'весь столбец', '+', 'именно',
    'всё верно', 'да, для всех 103 позиций', 'правильно', 'делайте',
  ])('ответ «%s» выполняет исходную просьбу', async (answer) => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 103 позиций?' });
    const turn = await say(answer);
    expect(turn).toMatchObject({
      narrow: true, must: true, settled: true, heard: `${ASK}\n\n${file()}`,
    });
    expect(turn.input.startsWith(answer)).toBe(true);
  });

  test('уточнение дополняет просьбу, новый процент заменяет прежний', async () => {
    const { say } = chat();
    await say(`подними цены\n\n${file()}`, { reply: 'На сколько?' });
    expect((await say('на 10% и только в разделе «Зефир»', { reply: 'Какой?' })).heard)
      .toBe(`подними цены\nна 10% и только в разделе «Зефир»\n\n${file()}`);
    const other = chat();
    await other.say(`${ASK}\n\n${file()}`, { reply: 'Для всех?' });
    expect((await other.say('нет, на 15%')).heard).toContain('подними цены в столбце Цена на 15%');
  });
});

describe('ночь и перезапуск', () => {
  test('правка продолжается по последнему отправленному файлу', async () => {
    const { say, later, restart } = chat();
    await say(`удали зефир\n\n${file()}`, { sent: true });
    later(15);
    restart();
    expect(lastTurnFileOf(THREAD)).toBeUndefined();
    const turn = await say(ASK);
    expect(turn).toMatchObject({ narrow: true, reason: 'known_file', heard: ASK });
    expect(lastTurnFileOf(THREAD)?.content).toEqual(new Uint8Array([80, 75, 3, 4, 1]));
  });

  test('копия не попадает в список присланных файлов и живёт 72 часа', async () => {
    const { say, later, restart, intake } = chat();
    await say(`удали зефир\n\n${file()}`, { sent: true });
    expect(await intake.list(THREAD)).toEqual([]);
    later(73);
    restart();
    expect((await say(ASK)).narrow).toBe(false);
  });

  test('просьба ждёт файла сутки, не дольше', async () => {
    const { say, later } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    later(25);
    expect((await say(file())).narrow).toBe(false);
  });

  test('повтор упавшего хода даёт модели тот же текст', async () => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    const first = await say(file(), { crash: true });
    expect(await say(file(), { sent: true })).toMatchObject({
      narrow: true, input: first.input, heard: first.heard,
    });
  });
});

describe('просьба снимается', () => {
  test.each(['да', 'подтверждаю', 'спасибо', 'все'])(
    'после отправки файла «%s» ничего не повторяет', async (text) => {
      const { say } = chat();
      await say(`${ASK}\n\n${file()}`, { sent: true });
      expect((await say(text)).input).toBe(text);
    });

  test.each(['нет, не надо', 'отмена', 'найди поставщика орехов в базе'])(
    '«%s», потом файл: файл не правится', async (text) => {
      const { say } = chat();
      await say(ASK, { reply: 'Пришлите файл?' });
      await say(text);
      expect((await say(file())).narrow).toBe(false);
    });

  test('«нет» на вопрос: файл и «да» просьбу не запускают, уточнение - да', async () => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 103?' });
    await say('нет', { reply: 'Каким позициям?' });
    expect((await say('да', { reply: 'Каким?' })).input).toBe('да');
    expect((await say('только зефир')).heard).toBe(`${ASK}\nтолько зефир\n\n${file()}`);
  });

  test('«да» на вопрос о базе - не согласие с правкой', async () => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Обновить цены и в базе?' });
    expect((await say('да')).input).toBe('да');
  });

  test('вопрос сотрудника просьбу не отменяет', async () => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 103?' });
    expect((await say('а почему спрашиваешь?', { reply: 'Уточняю. Для всех?' })).heard)
      .not.toContain(ASK);
    expect((await say('верно')).heard).toContain(ASK);
  });

  test('«Новый диалог» снимает просьбу и файл', async () => {
    const { say, state } = chat();
    await say(ASK, { reply: 'Пришлите файл?' });
    await dropSheetMode(state, THREAD);
    expect((await say(file())).narrow).toBe(false);
  });

  test('pdf и несколько файлов - прежний режим, просьба без файла к ним не относится', async () => {
    const { say } = chat();
    await say(`удали зефир\n\n${file()}`, { sent: true });
    expect((await say(file('dir/2', 'Прайс.pdf'))).narrow).toBe(false);
    expect((await say(ASK)).narrow).toBe(false);
  });
});

describe('ревью 1', () => {
  const asked = async (reply = 'Для всех 103 позиций?') => {
    const talk = chat();
    await talk.say(`${ASK}\n\n${file()}`, { reply });
    return talk;
  };

  test.each(['где файл', 'жду', 'ну что', 'повтори'])(
    'Б1: «%s» - просьба в силе, но не согласие', async (text) => {
      expect(await (await asked()).say(text)).toMatchObject({
        heard: `${ASK}\n\n${file()}`, settled: false,
      });
    });

  test('Б2: «да» на посторонний вопрос после другой темы', async () => {
    const { say } = await asked();
    await say('кстати какой курс доллара?', { reply: 'Не знаю. Создать напоминание?' });
    expect((await say('да')).input).toBe('да');
  });

  test.each([
    ['а в базу цены загружены?', 'Загрузить прайс в базу?'],
    ['а ты умеешь искать поставщиков?', 'Да, пришлите название?'],
    ['а что ещё можешь?', 'Загрузить прайс в базу?'],
  ])('Б3: после «%s» файл просьбу не запускает', async (text, reply) => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    await say(text, { reply });
    expect((await say(file('dir/2', 'Новый.xlsx'))).narrow).toBe(false);
  });

  test.each([
    ['и ещё на 5%', `${ASK}\nи ещё на 5%`], ['а зефир на 5%', `${ASK}\nа зефир на 5%`],
    ['и округли до 10', `${ASK}\nи округли до 10`],
    ['нет, лучше на 15%', ASK.replace('10%', '15%')],
  ])('Б5: «%s»', async (text, whole) => {
    expect((await (await asked()).say(text)).heard).toBe(`${whole}\n\n${file()}`);
  });

  test('Б7: вопрос о столбце «Базовая цена» - о просьбе', async () => {
    const { say } = await asked('Изменить столбец «Базовая цена» целиком?');
    expect((await say('подтверждаю')).settled).toBe(true);
  });

  test.each(['сейчас пришлю', 'сек, сейчас скину', 'подожди, сейчас найду файл',
    'спасибо, сейчас отправлю', 'завтра'])('Б8: «%s», потом файл', async (text) => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл?' });
    await say(text, { reply: 'Хорошо, жду.' });
    expect((await say(file())).heard).toBe(`${ASK}\n\n${file()}`);
  });

  test.each(['стой', 'не делай', 'забудь', 'неа'])('«%s» снимает просьбу', async (text) => {
    const { say } = await asked();
    await say(text);
    expect((await say(file())).narrow).toBe(false);
  });
});

describe('ревью 2', () => {
  test.each([
    'сейчас загрузи прайс в базу', 'вечером оформи заказ', 'сейчас нужен шорт-лист',
    'подожди, не надо', 'сейчас не надо', 'не надо, потом', 'нет, подожди', 'стоп, погоди',
    'пока не надо я сейчас уточню', 'не',
  ])('Н1, Н2: после «%s» файл просьбу не запускает', async (text) => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    await say(text, { reply: 'Пришлите его.' });
    expect((await say(file())).narrow).toBe(false);
  });

  test('Н1: «сейчас удали зефир» заменяет просьбу', async () => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 4?' });
    await say('сейчас удали зефир', { reply: 'Удалить 1 позицию?' });
    expect((await say('да')).heard).not.toContain(ASK);
  });

  test.each([
    ['а сколько в файле позиций?', 'В файле 4 позиции. Прислать список названий?'],
    ['сколько стоит зефир?', 'Зефир 100 руб. Показать цены остальных?'],
    ['какой завтра день?', 'Не знаю. Поставить напоминание на все дни?'],
  ])('Н3: «да» после «%s» - не согласие', async (text, reply) => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 4?' });
    await say(text, { reply });
    expect((await say('да')).input).toBe('да');
  });

  test.each(['а заказ по нему сделаешь?', 'а ты умеешь читать pdf?'])(
    'Н3: после «%s» присланный файл - для другой задачи', async (text) => {
      const { say } = chat();
      await say(ASK, { reply: 'Пришлите файл.' });
      await say(text, { reply: 'Да, пришлите?' });
      expect((await say(file())).narrow).toBe(false);
    });

  test('вопрос о формате файла просьбу не откладывает', async () => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    await say('а в каком формате?', { reply: 'xlsx, пришлите его сюда.' });
    expect((await say(file())).heard).toBe(`${ASK}\n\n${file()}`);
  });
});

describe('ревью 3', () => {
  test.each([
    'Да. Сделать заказ для всех позиций?', 'Да. Собрать его для всех 4 позиций?',
    'Для всех 4 позиций?', 'Могу. Дописать для всех?',
  ])('Б1: «да» на «%s» после «а заказ сделаешь?»', async (reply) => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 4?' });
    await say('а заказ по нему сделаешь?', { reply });
    expect((await say('да')).input).toBe('да');
  });

  test.each([
    'сейчас пришлю новый файл', 'сейчас пришлю excel', 'хорошо сейчас пришлю свежий прайс',
    'скину после обеда', 'скину через полчаса', 'сейчас, секунду, открою компьютер', 'спасибо',
    'в каком формате',
  ])('Б2: «%s» просьбу сохраняет', async (text) => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    await say(text, { reply: 'Жду. Чем ещё помочь?' });
    expect((await say(file())).heard).toBe(`${ASK}\n\n${file()}`);
  });

  test.each(['отставить', 'не буду', 'не сейчас', 'давай не будем', 'пришлю заказ'])(
    '«%s» просьбу останавливает', async (text) => {
      const { say } = chat();
      await say(ASK, { reply: 'Пришлите файл.' });
      await say(text);
      expect((await say(file())).narrow).toBe(false);
    });

  test.each(['Подтвердите: все 4 позиции?', 'Меняем все?', 'Выполнять?'])(
    'переспрос «%s» после «почему»', async (reply) => {
      const { say } = chat();
      await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 4?' });
      await say('а почему спрашиваешь?', { reply: `Уточняю. ${reply}` });
      expect((await say('да')).settled).toBe(true);
    });
});

describe('ревью 4', () => {
  test.each([
    ['а описания допишешь?', 'Да. Для всех 4?'],
    ['а описания допишешь?', 'Могу. Меняем описания для всех?'],
    ['а счет выставишь?', 'Могу. Выполнять?'], ['а КП сделаешь?', 'Да. Для всех позиций?'],
  ])('Б1: «%s», «%s», «да» - не согласие с ценой', async (text, reply) => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 4?' });
    await say(text, { reply });
    expect((await say('да')).input).toBe('да');
  });

  test.each([
    'сейчас загружу новый файл', 'сейчас пришлю, проверю только', 'сейчас прешлю файл',
    'минуту, загружаю',
  ])('Б2: «%s» просьбу сохраняет', async (text) => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    await say(text, { reply: 'Жду.' });
    expect((await say(file())).heard).toBe(`${ASK}\n\n${file()}`);
  });

  test('«спасибо» после вопроса, потом «да»', async () => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 4?' });
    await say('спасибо', { reply: 'Пожалуйста.' });
    expect((await say('да')).settled).toBe(true);
  });
});

describe('ревью 5 и живой прогон', () => {
  test.each([
    ['сейчас скину, только зефир не трогай', 'только зефир не трогай'],
    ['сейчас пришлю, кроме зефира', 'кроме зефира'],
    ['скину, зефир оставь как есть', 'зефир оставь как есть'],
  ])('Б1: оговорка «%s» не теряется', async (text, kept) => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    await say(text, { reply: 'Жду.' });
    const { heard } = await say(file());
    expect(heard).toContain(ASK);
    expect(heard).toContain(kept);
  });

  test.each([
    ['а это с копейками будет?', 'С копейками. Выполнять?'],
    ['это сколько позиций?', 'Четыре. Для всех 4?'],
    ['а старый файл сохранится?', 'Да. Меняем все?'],
  ])('Б2: «%s», «%s», «да» - согласие', async (text, reply) => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 4?' });
    await say(text, { reply });
    expect((await say('да')).settled).toBe(true);
  });

  test('Б2: отложенная просьба возвращается прямым вопросом о цене', async () => {
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 4?' });
    await say('а описания допишешь?', { reply: 'Да. Дописать?' });
    await say('позже', { reply: 'Поднять цены на 10% для всех 4?' });
    expect((await say('да')).settled).toBe(true);
  });

  test('«да, все 115» прямо говорит модели, что менять весь столбец', async () => {
    const { say } = chat();
    await say(`подними цены на 10% новинки\n\n${file()}`, { reply: 'Какие позиции новинки?' });
    expect((await say('да, все 115')).input).toContain('все строки столбца');
    const whole = chat();
    await whole.say(`${ASK}\n\n${file()}`, { reply: 'Во всём файле или только у части?' });
    expect((await whole.say('конечно')).input).toContain('все строки столбца');
    const part = chat();
    await part.say(`${ASK}, зефир не трогай\n\n${file()}`, { reply: 'Весь столбец или часть?' });
    expect((await part.say('да')).input).not.toContain('все строки столбца');
    const other = chat();
    await other.say(`${ASK}\n\n${file()}`, { reply: 'Поднять цены?' });
    expect((await other.say('да')).input).not.toContain('все строки столбца');
  });
});

describe('ревью 6', () => {
  test.each([
    ['сейчас пришлю, без зефира', 'без зефира'],
    ['скину, а зефир пусть как был', 'зефир пусть как был'],
    ['сейчас пришлю, мармелад не считай', 'мармелад не считай'],
    ['пришлю, на зефир не распространяется', 'на зефир не распространяется'],
    ['сейчас скину, зефир не повышай', 'зефир не повышай'],
    ['сейчас пришлю, зефир не надо', 'зефир не надо'],
    ['сейчас пришлю, зефир убери', 'зефир убери'],
    ['сейчас отправлю, там новые позиции добавлены', 'там новые позиции добавлены'],
  ])('«%s» дополняет просьбу', async (text, extra) => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    await say(text, { reply: 'Жду.' });
    expect((await say(file())).heard).toBe(`${ASK}\n${extra}\n\n${file()}`);
  });

  test.each(['не надо, потом пришлю', 'не пришлю'])('«%s» файл не ждёт', async (text) => {
    const { say } = chat();
    await say(ASK, { reply: 'Пришлите файл.' });
    await say(text);
    expect((await say(file())).narrow).toBe(false);
  });
});

describe('ревью 8: согласие с частью строк - не весь столбец', () => {
  const line = async (request: string, reply: string, answer: string): Promise<boolean> => {
    const { say } = chat();
    await say(`${request}\n\n${file()}`, { reply });
    return (await say(answer)).input.includes('все строки столбца');
  };

  test.each([
    ['подними цены на новинки на 10%', 'Поднять на 10% все новинки?', 'да'],
    ['подними цены на новинки на 10%', 'Поднять на 10% все новинки?', 'да, все'],
    ['подними на мармелад на 10%', 'Поднять на 10% все 4 позиции мармелада?', 'верно'],
    ['подними на 10% зефир', 'Для всех позиций зефира?', 'да, все 4'],
    ['подними цены на новинки на 10%', 'Поднять все цены на новинки на 10%?', 'да'],
    ['подними на 10% весовые', 'Нашёл весовые товары, поднять все 4?', 'да'],
    ['подними на 10% весовые', 'Нашёл весовые товары, поднять все 4?', 'да, все'],
    ['подними на мармелад на 10%', 'Мармелад: поднять все позиции?', 'да'],
    ['подними на 10% новинки', 'Поднять новинки во всём файле?', 'да'],
  ])('«%s», «%s», «%s»', async (request, reply, answer) => {
    expect(await line(request, reply, answer)).toBe(false);
  });

  test('«Для всех 103?» и «да»: согласие действует и без строки о столбце', async () => {
    expect(await line(ASK, 'Для всех 103 позиций?', 'да')).toBe(false);
    const { say } = chat();
    await say(`${ASK}\n\n${file()}`, { reply: 'Для всех 103 позиций?' });
    expect((await say('да')).settled).toBe(true);
  });

  test.each([
    ['подними на 10% к ярмарке',
      'Уточните: поднять во всём файле или только у части? Если у части, назовите её.', 'конечно'],
    ['подними на 10% новинки', 'Как они обозначены?', 'да, все 115'],
    [ASK, 'Поднять цены на 10% во всём файле или только в разделе «ярмарка»?', 'конечно'],
    ['подними на 10% новинки', 'Поднять все новинки?', 'да, весь столбец'],
  ])('весь столбец: «%s», «%s», «%s»', async (request, reply, answer) => {
    expect(await line(request, reply, answer)).toBe(true);
  });
});

describe('слова согласия и отказа', () => {
  test.each(['10', 'на 10%', 'спасибо', 'хорошо, спасибо', 'все?', 'да, на 10%', 'только зефир',
    'всё, спасибо', 'да, удали зефир', ''])('не согласие: «%s»', (text) => {
    expect(isAssent(text)).toBe(false);
  });
  test('отказ', () => {
    expect(isRefusal('нет')).toBe('no');
    expect(isRefusal('Нет, не надо')).toBe('all');
    expect(isRefusal('нет, на 15%')).toBeUndefined();
    expect(isRefusal('нет, только зефир')).toBeUndefined();
    expect(isRefusal('все')).toBeUndefined();
  });
});
