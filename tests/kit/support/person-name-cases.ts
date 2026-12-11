/**
 * Синтетический набор ФИО для проверки сокращения «Фамилия И.О.» (строки подписи поставщика).
 * Фамилии, имена и отчества собраны из разных групп: обычные русские, с окончаниями не «как
 * обычно» (-ук, -енко, -ых, -ово, -ич, без окончания), женские формы, двойные через дефис,
 * нерусские (корейские, кавказские, тюркские, немецкие, испанские), имена, похожие на фамилии
 * («Яков», «Лев», «Марина», «Мартин»). Ожидание строится из частей, а не подбирается под
 * функцию. Плюс мусор в поле: он обязан остаться как есть.
 */

/** Человек: части ФИО в именительном падеже; отчества может не быть. */
interface Person {
  surname: string;
  name: string;
  patronymic?: string;
}

/** Случай: что лежит в поле и какое сокращение правильное (`undefined` - только как есть). */
export interface PersonNameCase {
  group: string;
  input: string;
  expected: string | undefined;
}

/** Мужская фамилия -> женская: по правилам русского языка, остальные не меняются. */
function feminineSurname(surname: string): string {
  return surname
    .split('-')
    .map((part) => {
      if (/(?:ов|ев|ёв|ин|ын)$/u.test(part)) return `${part}а`;
      if (/(?:ский|цкий)$/u.test(part)) return `${part.slice(0, -2)}ая`;
      return part;
    })
    .join('-');
}

const RUSSIAN_SURNAMES: readonly string[] = [
  'Иванов', 'Смирнов', 'Кузнецов', 'Попов', 'Лебедев', 'Козлов', 'Новиков', 'Морозов',
  'Соловьёв', 'Васильев', 'Зайцев', 'Павлов', 'Семёнов', 'Голубев', 'Виноградов', 'Фёдоров',
  'Беляев', 'Тарасов', 'Орлов', 'Киселёв', 'Ильин', 'Гусев', 'Кузьмин', 'Сорокин', 'Никитин',
  'Калинин', 'Фомин', 'Зуев', 'Шилов', 'Юдин', 'Лапин', 'Зимин', 'Шубин', 'Щукин', 'Носов',
  'Достоевский', 'Вишневецкий', 'Гордецкий', 'Зуб', 'Гусь', 'Лис', 'Волк',
];
const UNUSUAL_SURNAMES: readonly string[] = [
  'Шевчук', 'Ковальчук', 'Нестерук', 'Шевченко', 'Лысенко', 'Мирошниченко', 'Головко',
  'Дейнеко', 'Бондарь', 'Кравец', 'Гончар', 'Шульга', 'Седых', 'Белых', 'Долгих', 'Черных',
  'Дурново', 'Хитрово', 'Живаго', 'Мицкевич', 'Карпович', 'Шостакович', 'Абрамович', 'Бабич',
  'Гурвич', 'Кривонос', 'Грицай', 'Тен', 'Цой', 'Ким', 'Пак', 'Ли', 'Хан', 'Юн',
];
const FOREIGN_SURNAMES: readonly string[] = [
  'Мамедов', 'Алиев', 'Гусейнов', 'Камалов', 'Хабибуллин', 'Галиев', 'Сафин', 'Ахметов',
  'Табидзе', 'Чачава', 'Джугашвили', 'Акопян', 'Петросян', 'Мкртчян', 'Шмидт', 'Мюллер',
  'Вагнер', 'Кох', 'Розенберг', 'Гарсия', 'Гонсалес', 'Лопес', 'Нгуен', 'Чен', "Д'Артаньян",
  "О'Нил",
];
const DOUBLE_SURNAMES: readonly string[] = [
  'Римский-Корсаков', 'Петров-Водкин', 'Мамин-Сибиряк', 'Соколов-Микитов', 'Бонч-Бруевич',
  'Иванов-Шмидт', 'Ким-Ли', 'Грум-Гржимайло',
];
/** Имя, отчество мужское, отчество женское (по имени отца). */
const MALE_NAMES: readonly string[] = [
  'Иван', 'Пётр', 'Сергей', 'Алексей', 'Андрей', 'Дмитрий', 'Михаил', 'Николай', 'Яков', 'Лев',
  'Илья', 'Никита', 'Фома', 'Савва', 'Кузьма', 'Лука', 'Олег', 'Игорь', 'Мартин', 'Эдуард',
  'Роберт', 'Ян', 'Демьян', 'Рашад', 'Тимур', 'Руслан', 'Мурат', 'Арсений', 'Ростислав', 'Лавр',
];
const FEMALE_NAMES: readonly string[] = [
  'Анна', 'Мария', 'Ольга', 'Елена', 'Ирина', 'Марина', 'Алина', 'Галина', 'Ева', 'Любовь',
  'Нина', 'Зоя', 'Айгуль', 'Лейла', 'Анна-Мария', 'Ия', 'Полина', 'Регина', 'Нинель', 'Агния',
];
const PATRONYMICS: ReadonlyArray<readonly [string, string]> = [
  ['Иванович', 'Ивановна'], ['Петрович', 'Петровна'], ['Сергеевич', 'Сергеевна'],
  ['Алексеевич', 'Алексеевна'], ['Андреевич', 'Андреевна'], ['Дмитриевич', 'Дмитриевна'],
  ['Михайлович', 'Михайловна'], ['Николаевич', 'Николаевна'], ['Яковлевич', 'Яковлевна'],
  ['Львович', 'Львовна'], ['Ильич', 'Ильинична'], ['Никитич', 'Никитична'],
  ['Фомич', 'Фоминична'], ['Саввич', 'Саввична'], ['Кузьмич', 'Кузьминична'],
  ['Лукич', 'Лукинична'], ['Олегович', 'Олеговна'], ['Эдуардович', 'Эдуардовна'],
  ['Янович', 'Яновна'], ['Тимурович', 'Тимуровна'], ['Рустамович', 'Рустамовна'],
];
/** Тюркское отчество с частицей: имя отца, частица мужская и женская. */
const TURKIC_FATHERS: readonly string[] = ['Гасан', 'Али', 'Ильхам', 'Рамиз'];

/** Детерминированный выбор элемента по номеру (без случайности: прогон воспроизводим). */
function pick<T>(items: readonly T[], index: number): T {
  const item = items[index % items.length];
  if (item === undefined) throw new Error('пустой список');
  return item;
}

function initial(word: string): string {
  return `${word.slice(0, 1)}.`;
}

/** Люди: каждая фамилия - мужчина и женщина с разными именами и отчествами. */
function people(): Array<{ group: string; person: Person }> {
  const groups: Array<[string, readonly string[]]> = [
    ['русская', RUSSIAN_SURNAMES],
    ['необычная', UNUSUAL_SURNAMES],
    ['нерусская', FOREIGN_SURNAMES],
    ['двойная', DOUBLE_SURNAMES],
  ];
  const result: Array<{ group: string; person: Person }> = [];
  let index = 0;
  for (const [group, surnames] of groups) {
    for (const surname of surnames) {
      const [male, female] = pick(PATRONYMICS, index);
      result.push({
        group,
        person: { surname, name: pick(MALE_NAMES, index), patronymic: male },
      });
      result.push({
        group: `${group}, женская`,
        person: {
          surname: feminineSurname(surname),
          name: pick(FEMALE_NAMES, index),
          patronymic: female,
        },
      });
      // Без отчества (нерусское имя, ИП-иностранец): только фамилия и имя.
      result.push({
        group: `${group}, без отчества`,
        person: { surname, name: pick(MALE_NAMES, index + 7) },
      });
      index += 1;
    }
  }
  return result;
}

/** Все записи одного человека в поле карточки и правильный ответ для каждой. */
function writings(group: string, person: Person): PersonNameCase[] {
  const { surname, name, patronymic } = person;
  const initials = patronymic === undefined ? initial(name) : initial(name) + initial(patronymic);
  const expected = `${surname} ${initials}`;
  const forms: Array<[string, string]> = [
    ['Фамилия И.О.', `${surname} ${initials}`],
    ['И.О. Фамилия', `${initials} ${surname}`],
    ['И.О.Фамилия', `${initials}${surname}`],
    ['  лишние пробелы  ', `  ${surname}   ${initials}  `],
  ];
  if (patronymic === undefined) {
    forms.push(['Фамилия Имя', `${surname} ${name}`], ['Имя Фамилия', `${name} ${surname}`]);
  } else {
    forms.push(
      ['Фамилия Имя Отчество', `${surname} ${name} ${patronymic}`],
      ['Имя Отчество Фамилия', `${name} ${patronymic} ${surname}`],
      ['Фамилия И. О.', `${surname} ${initial(name)} ${initial(patronymic)}`],
    );
  }
  return forms.map(([form, input]) => ({ group: `${group}: ${form}`, input, expected }));
}

function turkic(): PersonNameCase[] {
  const result: PersonNameCase[] = [];
  TURKIC_FATHERS.forEach((father, index) => {
    const surname = pick(['Мамедов', 'Алиев', 'Гусейнов', 'Керимов'], index);
    const name = pick(['Рашад', 'Эльчин', 'Фарид', 'Самир'], index);
    const female = pick(['Лейла', 'Айгюн', 'Севиль', 'Нармин'], index);
    const he = `${surname} ${initial(name)}${initial(father)}`;
    const she = `${feminineSurname(surname)} ${initial(female)}${initial(father)}`;
    result.push(
      { group: 'тюркское: Ф И О оглы', input: `${surname} ${name} ${father} оглы`, expected: he },
      { group: 'тюркское: И О оглы Ф', input: `${name} ${father} оглы ${surname}`, expected: he },
      {
        group: 'тюркское: Ф И О кызы',
        input: `${feminineSurname(surname)} ${female} ${father} кызы`,
        expected: she,
      },
      { group: 'тюркское: О-оглы', input: `${surname} ${name} ${father}-оглы`, expected: he },
    );
  });
  return result;
}

/** Мусор и не-ФИО: правильно только оставить как есть. */
const JUNK: readonly string[] = [
  '-', '—', 'нет', 'не указан', 'уточнить', 'директор', 'Директор',
  'Генеральный директор Иванов Иван Иванович', 'Иванов Иван Иванович, генеральный директор',
  'ИП Иванов Иван Иванович', 'ООО «Ромашка»', '123', 'Иванов 123', 'ivanov@example.test',
  'Иванов И.И. (по доверенности)', 'ИВАНОВ ИВАН ИВАНОВИЧ', 'иванов иван иванович',
  'Иванов Иван Иванович Петров', 'Иванов, Иван', '[ЗАПОЛНИТЬ: руководитель поставщика]',
  'Петров / Сидоров', 'Иванов ИО', 'И. Иванов О.', 'Иванов И.О.П.', 'Иванов Ив. Ив.',
  'Людвиг ван Бетховен', 'Иванов', 'Ким', 'Иван Петрович', 'Анна Сергеевна',
  'Иванов Иван Петрович Сидоров', 'по Уставу', 'Директор Ромашка', '+7 900 000-00-00',
  'Иванов-', 'И.И.', 'Иван Сидоров Петрович',
];

/** Весь набор: сотни записей разных видов и порядков плюс мусор. */
export function personNameCases(): PersonNameCase[] {
  const cases = people().flatMap(({ group, person }) => writings(group, person));
  const junk = JUNK.map((input) => ({ group: 'мусор', input, expected: undefined }));
  return [...cases, ...turkic(), ...junk];
}
