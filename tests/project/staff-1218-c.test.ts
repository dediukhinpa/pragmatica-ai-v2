import { afterAll, describe, expect, test } from 'bun:test';
import { markdownBoldToBbCode } from '@business-ai/adapters';
import type {
  AgentDeclaration,
  ChatChannel,
  ChatMessage,
  FileSource,
} from '@business-ai/core';
import { say, scriptedRuntime } from '@business-ai/testing';
import { configureTurnRuntimeWrap } from '../../src/assembly/turn-runtime-wrap';
import {
  FIND_SUPPLIER_FILES_PROMPT,
  findSupplierFilesOn,
} from '../../src/agents/order-calc/find-supplier-files';
import type { SupplierRepository } from '../../src/kit/ports/repositories.owned';
import { cleanFalseClaims } from '../../src/reply-false-claims';
import {
  applyPathItalicGuard,
  protectMessage,
  protectPathUnderscores,
} from '../../src/reply-path-italic';
import { MODEL_ALIAS } from '../agents/support';
import { resetAssemblyGuards } from './guards-reset';

// Охраны сборки глобальны на весь процесс: после файла возвращаем исходное состояние.
afterAll(resetAssemblyGuards);

/**
 * Этап «жалобы сотрудников 13-18.12», поток C (вывод и ответы): жалобы 4, 5, 8, 9а, 9в, 9г, 12.
 * Пути, поставщики и товары синтетические; формулировки жалоб воспроизведены по смыслу.
 */

describe('жалоба 5: пути не становятся курсивом', () => {
  // Дословная форма из ответа боя 17.12 (путь в обратных кавычках, имена папок с «_»).
  const BULLET =
    '- `K:/produkciya/2_Контрактная продукция/3 Ежедневники по дизайну_Иванова/Берег/' +
    'Презентация блоки_Берег 2026 .pdf`';
  // Другая формулировка: диск с обратной косой чертой, имя без обратных кавычек.
  const PLAIN = 'Лежит здесь: P:\\Отдел_закупок\\Прайсы\\Склад_Север\\Прайс_лист.xlsx - берите.';

  test('платформа без нашей защиты оставляет [i] посреди пути (корень жалобы)', () => {
    expect(markdownBoldToBbCode(BULLET)).toContain('[i]');
    expect(markdownBoldToBbCode(PLAIN)).toContain('[i]');
  });

  test('с защитой в итоге нет [i], путь цел и взят в блок кода', () => {
    for (const text of [BULLET, PLAIN]) {
      const out = markdownBoldToBbCode(protectPathUnderscores(text));
      expect(out).not.toContain('[i]');
      expect(out).toContain('[code]');
    }
    const bullet = markdownBoldToBbCode(protectPathUnderscores(BULLET));
    expect(bullet).toContain('[code]K:/produkciya/2_Контрактная продукция/3 Ежедневники');
    expect(bullet).toContain('Презентация блоки_Берег 2026 .pdf[/code]');
    expect(bullet).not.toContain('`');
  });

  test('настоящий курсив и текст без подчёркиваний не меняются', () => {
    for (const text of ['Это _важно_ знать', 'просто текст', 'файл price_list.xlsx готов']) {
      expect(protectPathUnderscores(text)).toBe(text);
    }
  });

  test('повтор безвреден, готовые блоки кода и заборы не трогаются', () => {
    const once = protectPathUnderscores(BULLET);
    expect(protectPathUnderscores(once)).toBe(once);
    const block = '[code]Папка_Один/Папка_Два[/code]\n```\nа_б и в_г\n```';
    expect(protectPathUnderscores(block)).toBe(block);
  });

  test('сообщение: текст, подводка и блоки-сообщения; таблицы не трогаются', () => {
    const grid = { kind: 'grid' as const, rows: [{ name: 'Путь', value: PLAIN }] };
    const message: ChatMessage = {
      text: BULLET,
      blocksLead: PLAIN,
      blocks: [{ kind: 'message', text: BULLET }, grid],
    };
    const out = protectMessage(message);
    expect(out.text).toContain('[code]');
    expect(out.blocksLead).toContain('[code]');
    expect(out.blocks?.[0]).toEqual({ kind: 'message', text: out.text });
    expect(out.blocks?.[1]).toBe(grid);
    const clean: ChatMessage = { text: 'без путей' };
    expect(protectMessage(clean)).toBe(clean);
  });

  test('канал насоса: reply и updateMessage защищены, установка один раз', async () => {
    const seen: string[] = [];
    const chat = {
      reply: async (_t: string, m: ChatMessage) => void seen.push(m.text),
      updateMessage: async (_t: string, _d: string, m: ChatMessage) => void seen.push(m.text),
    } as unknown as ChatChannel;
    applyPathItalicGuard(chat);
    applyPathItalicGuard(chat);
    await chat.reply('t', { text: BULLET }, 'k');
    await chat.updateMessage?.('t', 'd', { text: PLAIN });
    expect(seen).toHaveLength(2);
    const ok = seen.every((text) => text.includes('[code]') && !text.includes('[code][code]'));
    expect(ok).toBe(true);
  });
});

describe('жалобы 9г и 12: ложные «1С» и «файлы не читаются»', () => {
  const ONE_C =
    'Вы правы. Давайте уточню: вы хотите искать **только по базе (1С)** или также в интернете?';
  const NOT_READ =
    'Нашёл файл на диске К. Путь: K:/produkciya/Обвесы/Прайс на связки.xlsx\n\n' +
    'Почему не взял оттуда сразу: подбор идёт по базе знаний, а файлы на диске автоматически ' +
    'не читаются - их надо открывать отдельно. Чтобы подставить данные, пришлите, пожалуйста, ' +
    'сам файл сюда в чат. Тираж по заявке не указан.';

  test('«1С» убирается, если сотрудник её не называл; вопрос остаётся вопросом', () => {
    const out = cleanFalseClaims(ONE_C, 'найди поставщика');
    expect(out).not.toMatch(/1\s?[СC]/iu);
    expect(out).toContain('искать **только по базе**');
  });

  test('«1С» из слов сотрудника не трогается; без «1С» текст байт в байт', () => {
    expect(cleanFalseClaims(ONE_C, 'ищи в 1С')).toBe(ONE_C);
    const plain = 'Нашёл 3 поставщика.\n\n\nТиражи не указаны.';
    expect(cleanFalseClaims(plain, 'запрос')).toBe(plain);
  });

  test('«не читаются» и «пришлите файл» вырезаются, путь и остальное остаются', () => {
    const out = cleanFalseClaims(NOT_READ, 'Я имела ввиду сувенирный обвесы');
    expect(out).toContain('K:/produkciya/Обвесы/Прайс на связки.xlsx');
    expect(out).toContain('Тираж по заявке не указан.');
    expect(out).not.toMatch(/не\s+читают|пришлите/iu);
  });

  test('просьба прислать файл там, где путь диска не назван (правка прайса), остаётся', () => {
    const edit = 'Чтобы поправить цены, пришлите, пожалуйста, сам файл прайса.';
    expect(cleanFalseClaims(edit, 'поправь прайс')).toBe(edit);
  });

  test('остался бы пустой ответ - текст прежний', () => {
    const only = 'Файлы на диске не читаются.';
    expect(cleanFalseClaims(only, 'вопрос')).toBe(only);
  });

  describe('в итоге хода', () => {
    const declaration: AgentDeclaration = {
      id: 'order-calc',
      prompt: 'Тест',
      tools: [],
      validators: [],
      model: MODEL_ALIAS,
    };
    const wrap = (guard: boolean): void =>
      configureTurnRuntimeWrap({
        enabled: false,
        stepTextEnabled: false,
        foreignGuard: guard,
        pricesAgentId: 'prices',
      });
    afterAll(() =>
      configureTurnRuntimeWrap({ enabled: false, stepTextEnabled: false, pricesAgentId: '' }),
    );

    test('страховка включена: «1С» нет; выключена: ответ прежний', async () => {
      wrap(true);
      const on = scriptedRuntime(declaration, {}, [say(ONE_C)]);
      const result = await on.runtime.run(on.spec, 'order/t-c1', 'найди поставщика календарей');
      expect(result.output).not.toMatch(/1\s?[СC]/iu);
      wrap(false);
      const off = scriptedRuntime(declaration, {}, [say(ONE_C)]);
      expect((await off.runtime.run(off.spec, 'order/t-c2', 'найди')).output).toBe(ONE_C);
    });
  });

  test('промпт: «найди прайс» - поиск файла, не шорт-лист; без «1С» и «не читаются»', () => {
    expect(FIND_SUPPLIER_FILES_PROMPT).toMatch(/ПОИСК ФАЙЛА/u);
    expect(FIND_SUPPLIER_FILES_PROMPT).toMatch(/шорт-лист \(buildShortlist\) НЕ/u);
    expect(FIND_SUPPLIER_FILES_PROMPT).toMatch(/«1С»/u);
    expect(FIND_SUPPLIER_FILES_PROMPT).toMatch(/Шорт-лист_<заявка>\.xlsx/u);
  });
});

describe('жалобы 6, 8, 9а, 9в: поиск файлов', () => {
  const source = (paths: readonly string[]): FileSource =>
    ({
      list: async () => paths.map((path) => ({ path, mtimeMs: 1, hash: 'h' })),
    }) as unknown as FileSource;
  const PATHS = [
    'produkciya/7 Промо_Сувениры/Паракорды обвесы/Прайс на связки_25.09.2026.xlsx',
    'produkciya/6 Продукты питания/Кофе/Бразилия/Каталог зерна.pdf',
    'produkciya/6 Продукты питания/Кофе/Бразилия/Прайс-лист 2026.xlsx',
    'produkciya/3 Канцелярия/Ручки/Каталог Север.pdf',
    'produkciya/3 Канцелярия/Ручки/Каталог Юг.pdf',
  ];

  test('9в: слово есть только в имени папки - файл находится', async () => {
    const result = await findSupplierFilesOn(source(PATHS), { query: 'прайс на обвесы' });
    expect(result.status).toBe('ok');
    expect(result.files.map((f) => f.name)).toEqual(['Прайс на связки_25.09.2026.xlsx']);
    expect(result.matchedBy).toBe('all_words');
  });

  test('8: «презентация» находит каталог по теме (синоним вида файла)', async () => {
    const result = await findSupplierFilesOn(source(PATHS), {
      query: 'презентация поставщика кофе',
    });
    expect(result.status).toBe('ok');
    expect(result.files.map((f) => f.name)).toEqual(['Каталог зерна.pdf']);
  });

  test('другая категория и формулировка: «прайс на ручку» - основа по числу и падежу', async () => {
    const result = await findSupplierFilesOn(source(PATHS), {
      query: 'пришлите каталог на ручку',
    });
    const names = result.files.map((f) => f.name).sort();
    expect(names).toEqual(['Каталог Север.pdf', 'Каталог Юг.pdf']);
  });

  test('нужного вида файла нет - показаны файлы по теме и это помечено', async () => {
    const result = await findSupplierFilesOn(source(PATHS), { query: 'прайс на ручки' });
    expect(result.status).toBe('ok');
    expect(result.matchedBy).toBe('topic_only');
    expect(result.files).toHaveLength(2);
  });

  test('ничего по теме - not_found, без выдумки', async () => {
    const result = await findSupplierFilesOn(source(PATHS), { query: 'презентация подшипники' });
    expect(result.status).toBe('not_found');
    expect(result.matchedBy).toBeUndefined();
  });

  describe('6: портфолио Б24 в выдаче (ревью 10)', () => {
    const link = 'Портфолио: https://example.test/disk/portfolio/coffee-house';
    const cards = [
      { id: 's1', name: 'ООО «Кофейный дом»', pragmatikaPortfolio: link },
      { id: 's2', name: 'Чайная лавка', pragmatikaPortfolio: 'Портфолио: https://example.test/2' },
    ];
    const repo = (calls: string[]): SupplierRepository =>
      ({
        searchCards: async (q: { query?: string; category?: string }) => {
          calls.push(`${q.query ?? ''}|${q.category ?? ''}`);
          return cards;
        },
      }) as unknown as SupplierRepository;

    test('запрос про презентацию и название поставщика: только совпавший по названию', async () => {
      const calls: string[] = [];
      const result = await findSupplierFilesOn(
        source(PATHS),
        { query: 'презентация Кофейного дома' },
        'K:',
        repo(calls),
      );
      expect(result.portfolio).toEqual([{ supplier: 'ООО «Кофейный дом»', link }]);
      expect(calls.every((call) => call.endsWith('|'))).toBe(true);
    });

    test('запрос про категорию или про прайс: чужих портфолио нет', async () => {
      const queries = ['презентация поставщика кофе', 'прайс на ручки', 'прайс Кофейного дома'];
      for (const query of queries) {
        const result = await findSupplierFilesOn(source(PATHS), { query }, 'K:', repo([]));
        expect(result.portfolio).toBeUndefined();
      }
    });

    test('сбой базы не ломает поиск файлов', async () => {
      const broken = {
        searchCards: async () => {
          throw new Error('db down');
        },
      } as unknown as SupplierRepository;
      const safe = await findSupplierFilesOn(
        source(PATHS),
        { query: 'каталог Кофейного дома' },
        'K:',
        broken,
      );
      expect(safe.portfolio).toBeUndefined();
    });
  });
});

describe('ревью 8: ложные утверждения - границы', () => {
  const PATH = 'K:/a/Прайс_лист.xlsx';

  test('«1 с логотипом» не «1С»; отдельное «1С» и «1C» вырезаются', () => {
    const price = 'Цена за 1 с логотипом. Всё остальное по прайсу.';
    expect(cleanFalseClaims(price, 'цена')).toBe(price);
    expect(cleanFalseClaims('Ищем в 1C? Нет, в базе.', 'найди')).not.toMatch(/1C/u);
    expect(cleanFalseClaims('Базы 1С нет.\nИтог готов.', 'найди')).not.toMatch(/1С/u);
  });

  test('правдивое «скан не читается» и «повреждён» остаётся, даже с путём к другому файлу', () => {
    const scan = `Файл ${PATH} найден. Скан прайса не читается, это картинка. Пришлите файл.`;
    expect(cleanFalseClaims(scan, 'найди')).toBe(scan);
    const broken = `Нашёл ${PATH}. Документ не открывается, он повреждён.`;
    expect(cleanFalseClaims(broken, 'найди')).toBe(broken);
  });

  test('путь к макету .cdr или без пути диска: «не читаются» не режется', () => {
    const cdr = 'Нашёл K:/a/Макет.cdr. Файлы на диске не читаются.';
    expect(cleanFalseClaims(cdr, 'найди')).toBe(cdr);
    const none = 'Файлы на диске не читаются. Тираж не указан.';
    expect(cleanFalseClaims(none, 'найди')).toBe(none);
  });

  test('обрывков нет: вырезанное «…:» уносит свой список', () => {
    const claim = 'Файлы на диске не читаются, потому что:\n- причина один\n- причина два';
    const text = `Нашёл ${PATH}\n${claim}\nТираж не указан.`;
    expect(cleanFalseClaims(text, 'найди')).toBe(`Нашёл ${PATH}\nТираж не указан.`);
  });

  test('точка в имени файла не конец предложения: «Файл K:/…/прайс.xlsx не читается.»', () => {
    const text = 'Нашёл. Файл K:/a/прайс.xlsx не читается. Тираж не указан.';
    expect(cleanFalseClaims(text, 'найди')).toBe('Нашёл. Тираж не указан.');
  });

  test('корень диска не зашит: другой диск и папки', () => {
    const text = 'Путь: P:\\Отдел\\Прайс.xlsx\nФайлы диска не читаются.';
    expect(cleanFalseClaims(text, 'найди')).toBe('Путь: P:\\Отдел\\Прайс.xlsx');
  });
});

describe('ревью 9: граница пути - пробел', () => {
  test('«Тема_про_цены и _просто курсив_»: курсив остаётся, в блок только слово', () => {
    const text = 'Тема_про_цены и _просто курсив_';
    const out = protectPathUnderscores(text);
    expect(out).toBe('[code]Тема_про_цены[/code] и _просто курсив_');
    expect(markdownBoldToBbCode(out)).toContain('[i]просто курсив[/i]');
  });

  test('знаки препинания не расширяют блок', () => {
    expect(protectPathUnderscores('а файл Альфа_Бета/Гамма_Дельта есть')).toBe(
      'а файл [code]Альфа_Бета/Гамма_Дельта[/code] есть',
    );
    expect(protectPathUnderscores('Колонка_а, колонка_б')).toBe(
      '[code]Колонка_а, колонка_б[/code]',
    );
  });

  test('путь с диском и пробелами берётся целиком до расширения', () => {
    const text = 'Путь: K:/p/Контракт_Один/7 Промо_Петров/Прайс на связки.xlsx - вот.';
    expect(markdownBoldToBbCode(protectPathUnderscores(text))).toBe(
      'Путь: [code]K:/p/Контракт_Один/7 Промо_Петров/Прайс на связки.xlsx[/code] - вот.',
    );
  });
});
