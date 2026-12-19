import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { NEW_TEXT, OLD_TEXT, patchOutbound } from '../../deploy/docker/apply-adapters-patch';

/**
 * Скрипт образа (`deploy/docker/apply-adapters-patch.ts`) делает ту же правку, что `bun patch` в
 * `patches/`: в образе `bun install` не выполняется. Тест сверяет, что оба пути дают один файл.
 */
const OUTBOUND = 'node_modules/@business-ai/adapters/src/bitrix24/outbound.ts';

describe('правка пакета в образе совпадает с bun patch', () => {
  test('исходный текст + скрипт = пропатченный пакет; повтор ничего не меняет', async () => {
    const patched = await readFile(OUTBOUND, 'utf8');
    expect(patched.includes(NEW_TEXT)).toBe(true);
    const pristine = patched.replace(NEW_TEXT, OLD_TEXT);
    expect(pristine).not.toBe(patched);
    expect(patchOutbound(pristine)).toBe(patched);
    expect(patchOutbound(patched)).toBe(patched);
  });

  test('функция в пакете другая - сборка падает с понятным текстом', () => {
    expect(() => patchOutbound('export const other = 1;\n')).toThrow('не применим');
  });

  test('Dockerfile применяет скрипт, dockerignore его пропускает, патч bun на месте', async () => {
    const docker = await readFile('deploy/docker/project-app.Dockerfile', 'utf8');
    expect(docker).toContain('apply-adapters-patch.ts /app/node_modules/@business-ai/adapters');
    const ignore = await readFile('deploy/docker/project-app.Dockerfile.dockerignore', 'utf8');
    expect(ignore).toContain('!deploy/docker/apply-adapters-patch.ts');
    const patch = await readFile('patches/@business-ai%2Fadapters@1.3.4.patch', 'utf8');
    expect(patch).toContain('dfile:');
    expect(patch).toContain('^dfile:[0-9a-f]{16}$');
  });
});
