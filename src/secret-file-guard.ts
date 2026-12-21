/**
 * Файлы с секретами не индексируются и не отдаются поиском знаний (срочная задача 206: в индексе
 * диска оказался файл с общим паролем, и бот мог его процитировать). Решает имя или путь файла,
 * расширение любое. Список слов - константа ниже, конкретных имён файлов в коде нет.
 *
 * Сравнение без регистра, «ё» как «е»; слова ищутся целиком в падежных формах: «пароль»,
 * «пароля», «паролей», но не «секретарь» и не «доступные» (прилагательное - не секрет).
 * «Секрет» не признак: это товарное слово («Секрет сияния», «Банные секреты»). Тот же шаблон
 * лежит в tools/knowledge-secret-chunks-* (тест сверяет, что они совпадают).
 */

/** Слова-признаки секрета: основа и окончания, регулярным выражением (нижний регистр). */
export const SECRET_NAME_WORD_PATTERNS: readonly string[] = [
  'парол(?:ь|я|ю|ем|е|и|ей|ям|ями|ях)',
  'логин(?:а|у|ом|е|ы|ов|ам|ами|ах)?',
  'токен(?:а|у|ом|е|ы|ов|ам|ами|ах)?',
  'доступ(?:а|у|ом|е|ы|ов|ам|ами|ах)?',
  'password[a-z]*',
  'passwd',
  'login[a-z]*',
  'credentials?',
  'token[a-z]*',
];

/** Граница слова: начало строки или не буква (цифры, подчёркивание, пробел, слэш, точка). */
const START = '(?:^|[^а-яa-z])';
const END = '(?:$|[^а-яa-z])';

/** Исходный текст шаблона: его же использует SQL-страж миграции. */
export const SECRET_NAME_REGEX_SOURCE = `${START}(?:${SECRET_NAME_WORD_PATTERNS.join('|')})${END}`;
const SECRET_NAME_REGEX = new RegExp(SECRET_NAME_REGEX_SOURCE, 'u');

/** Имя или путь в нижнем регистре и с «е» вместо «ё». */
export function normalizeFileText(text: string): string {
  return text.toLowerCase().replaceAll('ё', 'е');
}

/** Расширения служебных файлов системы и программ: журналы, кэши, ярлыки, временные копии. */
const SERVICE_EXTENSIONS: ReadonlySet<string> = new Set([
  'log', 'db', 'lnk', 'ini', 'tmp', '~tmp', 'temp', 'bak', 'ds_store',
]);

/**
 * Служебный файл по виду: журнал, кэш миниатюр (`Thumbs.db`), ярлык, настройки папки, временная
 * копия Office (`~$...`, `.~tmp`), скрытый файл с точки. Он не товар и не прайс: не попадает в
 * поиск файлов, в кнопки и в отправку. Правило одно, по расширению и началу имени; путей и имён
 * клиента здесь нет. Обычные xlsx, pdf, pptx, docx, картинки, cdr, архивы остаются.
 */
export function isServiceFilePath(path: string | null | undefined): boolean {
  if (path === undefined || path === null || path === '') return false;
  const name = path.replaceAll('\\', '/').split('/').at(-1)?.toLowerCase() ?? '';
  if (name === '' || name.startsWith('~$') || name.startsWith('.')) return true;
  const dot = name.lastIndexOf('.');
  return dot >= 0 && SERVICE_EXTENSIONS.has(name.slice(dot + 1));
}

/** Имя или путь файла (или источника документа) указывает на секрет. */
export function isSecretFilePath(path: string | null | undefined): boolean {
  if (path === undefined || path === null || path === '') return false;
  return SECRET_NAME_REGEX.test(normalizeFileText(path));
}
