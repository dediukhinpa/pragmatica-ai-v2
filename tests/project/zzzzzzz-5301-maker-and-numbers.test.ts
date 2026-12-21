import { describe, expect, test } from 'bun:test';
import { numbersIn, validateReading } from '../../src/incoming-reading';
import { makerAskObjects } from '../../src/kit/domain/request-supply-kind';
import { emptyBoard } from '../../src/task-switch';

/**
 * Ревью 2: R2 (исполнитель и глагол изготовления - общее правило, не список фраз), следы
 * режимов на разговорной форме и числа словами во всех падежах.
 */
const MAKER_YES = [
  'Подскажи, какая типография напечатает нам 500 блокнотов с логотипом',
  'ищу цех по нанесению логотипа на зонты',
  'Кто сошьёт нам 200 фартуков с вышивкой',
  'где нам отольют 300 сувенирных медалей',
  'какая фабрика изготовит для нас кружки с нашим принтом',
  'нужен подрядчик на пошив спецодежды',
  'подскажите, какая мастерская выгравирует 100 деревянных ручек',
  'какое ателье пошьёт нам 50 курток',
  'ищу цех по гравировке деревянных шкатулок',
  'кто изготовит нам 500 подарочных коробок',
  'где напечатают 500 визиток',
  'какая типография сделает буклеты',
  'какой завод произведёт 1000 металлических значков',
];
const MAKER_NO = [
  'куплю готовые кружки со склада',
  'у кого есть в наличии белые футболки',
  'кто продаёт готовые пледы',
  'найди прайс на ручки',
  'найди файл с ценами на блокноты',
  'где мой заказ',
  'в каком статусе заказ 123',
  'подбери готовые термосы, страна производитель Китай',
  'кто дешевле продаёт пледы от производителя',
  'какая типография самая дешёвая',
  'какая цена на зонты',
  'где купить готовые кружки',
  'кто из поставщиков в Екатеринбурге',
  'какая типография напечатала мой заказ вчера',
];

describe('R2: просьба найти изготовителя - общее правило', () => {
  for (const phrase of MAKER_YES) {
    test(`да: ${phrase}`, () => {
      expect(makerAskObjects(phrase).length).toBeGreaterThan(0);
    });
  }
  for (const phrase of MAKER_NO) {
    test(`нет: ${phrase}`, () => {
      expect(makerAskObjects(phrase)).toEqual([]);
    });
  }
});

const KEEP = { web: 'keep', base: 'keep', cityOnly: 'keep', madeToOrderOnly: 'keep' };

/** Идеальный ответ модели для новой просьбы на товар; поля поверх. */
function answer(over: Record<string, unknown>, modes: Record<string, string> = {}): unknown {
  return {
    link: 'new',
    product: 'блокноты',
    returnTo: null,
    maker: 'none',
    modes: { ...KEEP, ...modes },
    city: null,
    excludedCities: [],
    budget: null,
    budgetBasis: null,
    quantity: null,
    ...over,
  };
}

function read(text: string, over: Record<string, unknown>, modes: Record<string, string> = {}) {
  return validateReading(answer(over, modes), { text, board: emptyBoard() });
}

describe('R2: след в реплике поднимает вид, даже если модель сказала none', () => {
  test('исполнитель и глагол - maker', () => {
    const reading = read(MAKER_YES[0] ?? '', {});
    expect(reading?.maker).toBe('maker');
  });
  test('нет исполнителя - none', () => {
    for (const phrase of MAKER_NO) expect(read(phrase, {})?.maker).not.toBe('maker');
  });
  test('«any» от модели не меняется', () => {
    expect(read(MAKER_YES[0] ?? '', { maker: 'any' })?.maker).toBe('any');
  });
});

describe('следы режимов на разговорной форме', () => {
  test('«поищи в инете» - web on сохраняется', () => {
    for (const text of ['поищи в инете', 'а в инете что есть?', 'погугли блокноты']) {
      const reading = read(text, { link: 'clarify', product: null }, { web: 'on' });
      expect(reading?.modes.web).toBe('on');
    }
  });
  test('перепродавцы не нужны - madeToOrderOnly on сохраняется', () => {
    for (const text of [
      'перекупы не нужны',
      'посредники не нужны, только фабрики',
      'нужен именно изготовитель, перепродавцы не интересуют',
    ]) {
      const reading = read(text, { link: 'clarify', product: null }, { madeToOrderOnly: 'on' });
      expect(reading?.modes.madeToOrderOnly).toBe('on');
    }
  });
  test('без слов режима поле отбрасывается', () => {
    const reading = read('нужны блокноты', { link: 'clarify', product: null }, { web: 'on' });
    expect(reading?.modes.web).toBe('keep');
  });
});

describe('числа словами во всех падежах', () => {
  const CASES: Array<[string, number]> = [
    ['до восьмисот', 800],
    ['тысяча штук будет', 1000],
    ['две тысячи штук', 2000],
    ['до пятисот рублей', 500],
    ['около трёхсот пятидесяти', 350],
    ['двадцать пять тысяч', 25000],
    ['тираж двух тысяч', 2000],
    ['бюджет до семисот двадцати', 720],
    ['девятьсот девяносто девять', 999],
    ['полторы тысячи', 1500],
  ];
  for (const [text, value] of CASES) {
    test(`${text} = ${value}`, () => {
      expect(numbersIn(text).has(value)).toBe(true);
    });
  }
  test('бюджет и тираж словами принимаются проверкой ответа', () => {
    const clarify = { link: 'clarify', product: null };
    const budget = read('бюджет поднимаем до восьмисот', { ...clarify, budget: 800 });
    expect(budget?.budget).toBe(800);
    const qty = read('тысяча штук будет', { ...clarify, quantity: 1000 });
    expect(qty?.quantity).toBe(1000);
  });
  test('выдуманное число отбрасывается', () => {
    const reading = read('до восьмисот', { link: 'clarify', product: null, budget: 900 });
    expect(reading?.budget).toBeNull();
  });
});
