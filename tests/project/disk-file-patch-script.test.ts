import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NEW_TEXT,
  OLD_TEXT,
  applyPatch,
  patchOutbound,
  versionAccepted,
} from '../../deploy/docker/apply-adapters-patch';

/**
 * Скрипт образа (`deploy/docker/apply-adapters-patch.ts`) делает ту же правку, что `bun patch` в
 * `patches/`: в образе `bun install` не выполняется. Тест сверяет, что оба пути дают один файл.
 */
const ADAPTERS_SRC = 'node_modules/@business-ai/adapters/src/bitrix24';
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

  test('версия: 1.3.4 и её dev-сборки принимаются, чужие нет', () => {
    expect(versionAccepted('1.3.4')).toBe(true);
    expect(versionAccepted('1.3.4-dev.55aba566')).toBe(true);
    expect(versionAccepted('1.3.0')).toBe(false);
    expect(versionAccepted('1.3.40')).toBe(false);
    expect(versionAccepted('1.3.4-dev.')).toBe(false);
    expect(versionAccepted(undefined)).toBe(false);
  });

  describe('копия пакета с версией 1.3.4-dev.<хэш>', () => {
    let copy = '';
    const FILE = 'src/bitrix24/outbound.ts';
    async function makeCopy(version: string, outbound: string): Promise<void> {
      copy = await mkdtemp(join(tmpdir(), 'adapters-copy-'));
      await mkdir(join(copy, 'src/bitrix24'), { recursive: true });
      await writeFile(join(copy, 'package.json'), JSON.stringify({ version }));
      await writeFile(join(copy, FILE), outbound);
      // .84f: скрипт правит и mapping.ts/poller.ts; берём их исходный текст из пакета.
      for (const name of ['mapping.ts', 'poller.ts']) {
        const source = await readFile(join(ADAPTERS_SRC, name));
        await writeFile(join(copy, 'src/bitrix24', name), source);
      }
    }
    afterEach(async () => {
      await rm(copy, { recursive: true, force: true });
    });

    test('dev-сборка с исходным текстом: правка применяется', async () => {
      await makeCopy('1.3.4-dev.0123abcd', `before\n${OLD_TEXT}after\n`);
      applyPatch(copy);
      expect(await readFile(join(copy, FILE), 'utf8')).toBe(`before\n${NEW_TEXT}after\n`);
    });

    test('dev-сборка с другим текстом allowedButtons: сборка падает', async () => {
      await makeCopy('1.3.4-dev.0123abcd', 'export function allowedButtons() { return []; }\n');
      expect(() => applyPatch(copy)).toThrow('не применим');
    });

    test('чужая версия: сборка падает', async () => {
      await makeCopy('1.3.0', OLD_TEXT);
      expect(() => applyPatch(copy)).toThrow('версия');
    });
  });
});
