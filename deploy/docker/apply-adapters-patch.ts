/**
 * Применяет к пакету `@business-ai/adapters` из базового образа ту же правку, что лежит в
 * `patches/@business-ai%2Fadapters@1.3.4.patch` (`bun patch`): в образе проекта `bun install` не
 * выполняется (пакеты платформы приходят в базе), поэтому штатный `patchedDependencies` там не
 * действует. Правка: `allowedButtons` дополнительно пропускает кнопку файла `dfile:<16 hex>`.
 *
 * Запуск: `bun run apply-adapters-patch.ts <каталог пакета>`. Версия пакета не 1.3.4 (и не её
 * сборка `1.3.4-dev.<хэш>`, как в боевой базе) или текст функции другой - ошибка (сборка образа
 * должна остановиться, а не выпустить образ без кнопок). Настоящая защита - точное совпадение
 * исходного текста `allowedButtons`, версия лишь отсекает заведомо чужие пакеты. Повторный запуск
 * безопасен.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const EXPECTED_VERSION = '1.3.4';
/** Сборки базового образа: `1.3.4-dev.<хэш коммита>`. */
const DEV_BUILD_PATTERN = /^1\.3\.4-dev\.[0-9a-z]+$/u;
const TARGET = 'src/bitrix24/outbound.ts';

export const OLD_TEXT =
  'export function allowedButtons(buttons: readonly ChatButton[] | undefined): ChatButton[] {\n' +
  '  return (buttons ?? []).filter((button) => button.id === NEW_DIALOG_BUTTON_ID);\n';
export const NEW_TEXT =
  'export function allowedButtons(buttons: readonly ChatButton[] | undefined): ChatButton[] {\n' +
  '  // Патч проекта (.79): помимо «Нового диалога» пропускается ТОЛЬКО кнопка файла диска\n' +
  '  // строгого вида `dfile:<16 hex>`; прочие кнопки (pick, rfq, scard) остаются скрытыми.\n' +
  '  const diskFile = /^dfile:[0-9a-f]{16}$/;\n' +
  '  return (buttons ?? []).filter(\n' +
  '    (button) => button.id === NEW_DIALOG_BUTTON_ID || diskFile.test(button.id),\n' +
  '  );\n';

/** Результат правки текста файла; бросает, если файл не тот. */
export function patchOutbound(source: string): string {
  if (source.includes(NEW_TEXT)) return source;
  if (!source.includes(OLD_TEXT)) {
    throw new Error('allowedButtons в пакете изменился: патч .79 не применим, обновите патч');
  }
  return source.replace(OLD_TEXT, NEW_TEXT);
}

/** Версия пакета подходит: ровно 1.3.4 или её сборка `1.3.4-dev.<хэш>`. */
export function versionAccepted(version: string | undefined): boolean {
  return version === EXPECTED_VERSION || (version !== undefined && DEV_BUILD_PATTERN.test(version));
}

/** Применить правку к каталогу пакета; версия чужая или текст другой - ошибка. */
export function applyPatch(dir: string): void {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string };
  if (!versionAccepted(pkg.version)) {
    const got = pkg.version ?? '?';
    throw new Error(`версия @business-ai/adapters ${got}, ждали ${EXPECTED_VERSION}`);
  }
  const file = join(dir, TARGET);
  writeFileSync(file, patchOutbound(readFileSync(file, 'utf8')));
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (dir === undefined) throw new Error('не указан каталог пакета');
  applyPatch(dir);
}
