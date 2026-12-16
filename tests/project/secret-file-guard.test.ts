import { describe, expect, test } from 'bun:test';
import { isSecretFilePath, SECRET_NAME_REGEX_SOURCE } from '../../src/secret-file-guard';

/** Стража файлов с секретами: имена синтетические, список слов - константа кода. */

describe('isSecretFilePath', () => {
  test('слова секрета в имени или пути, любое расширение', () => {
    const secret = [
      'Общий пароль для входа.docx',
      'sait/Пароли сотрудников.xlsx',
      'Пароль.PDF',
      'папка/ПАРОЛЯ.txt',
      'admin_password.txt',
      'Login Password.png',
      'логин и пароль.pdf',
      'Логины.csv',
      'credentials.json',
      'API-token.md',
      'Токен доступа.docx',
      'Доступы к серверу.xlsx',
      'Адъютант_Общий пароль для входа.docx',
      'zakupki/Данные для входа/доступ.pdf',
      'ПАРОЛЬ2024.docx',
    ];
    for (const path of secret) expect(isSecretFilePath(path)).toBe(true);
  });

  test('ё и е равны, регистр не важен', () => {
    expect(isSecretFilePath('ПАРОЛЬ')).toBe(true);
    expect(isSecretFilePath('Токен')).toBe(true);
  });

  test('«секрет» - товарное слово, не признак секрета', () => {
    for (const name of ['Секрет сияния.xlsx', 'БАННЫЕ СЕКРЕТЫ.pdf', 'СЕКРЕТ ТАЙГИ.docx']) {
      expect(isSecretFilePath(name)).toBe(false);
    }
  });

  test('обычные файлы и однокоренные несекретные слова не задеваются', () => {
    const plain = [
      'Презентация Ежедневники и Планинги_2027.pdf',
      'Прайс.xlsx',
      'Секретарь отдела.docx',
      'Доступные цвета.xlsx',
      'Доступность склада.pdf',
      'Парольный сыр.xlsx',
      'Токенизация.pdf',
      'catalog/logistics.pdf',
    ];
    for (const path of plain) expect(isSecretFilePath(path)).toBe(false);
  });

  test('пустое и отсутствующее значение - не секрет', () => {
    expect(isSecretFilePath(undefined)).toBe(false);
    expect(isSecretFilePath(null)).toBe(false);
    expect(isSecretFilePath('')).toBe(false);
  });

  test('шаблон совпадает с запросом подсчёта и скриптом удаления в tools/', async () => {
    for (const name of ['knowledge-secret-chunks-count.sql', 'knowledge-secret-chunks-delete.sh']) {
      const text = await Bun.file(new URL(`../../tools/${name}`, import.meta.url)).text();
      expect(text).toContain(SECRET_NAME_REGEX_SOURCE);
    }
  });

  test('скрипт удаления: сухой прогон, резервная копия до удаления, set -euo', async () => {
    const text = await Bun.file(
      new URL('../../tools/knowledge-secret-chunks-delete.sh', import.meta.url),
    ).text();
    expect(text).toContain('set -euo pipefail');
    expect(text).toContain('--apply');
    expect(text.indexOf('\\copy')).toBeGreaterThan(-1);
    expect(text.indexOf('\\copy')).toBeLessThan(text.indexOf('DELETE FROM knowledge_chunks'));
    // Счётный запрос только читает и не выбирает текст фрагментов.
    const count = await Bun.file(
      new URL('../../tools/knowledge-secret-chunks-count.sql', import.meta.url),
    ).text();
    expect(count).toContain('READ ONLY');
    expect(count).not.toMatch(/\bcontent\b\s*[,\n]/);
  });
});
