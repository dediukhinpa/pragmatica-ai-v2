import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RegistryFolderSource } from '../../src/assembly/agents';

/** Источник одной папки реестров: только она и только под корнем. Данные синтетические. */

let base: string;
let root: string;
const source = (dir: string) => new RegistryFolderSource(root, dir, { stableSeconds: 0 });

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'registry-folder-'));
  root = join(base, 'root');
  await mkdir(join(root, 'reestr'), { recursive: true });
  await mkdir(join(root, 'other'));
  await mkdir(join(base, 'outside'));
  await writeFile(join(root, 'reestr', 'a.csv'), 'a');
  await writeFile(join(root, 'other', 'b.csv'), 'b');
  await writeFile(join(base, 'outside', 'c.csv'), 'c');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('папка реестров как источник', () => {
  test('листинг и чтение только папки, пути от корня', async () => {
    const files = source('reestr');
    expect((await files.list()).map((entry) => entry.path)).toEqual(['reestr/a.csv']);
    expect(new TextDecoder().decode(await files.read('reestr/a.csv'))).toBe('a');
  });

  test('чужие пути и «..» не читаются', async () => {
    const files = source('reestr');
    for (const path of ['other/b.csv', 'reestr/../other/b.csv', 'reestr//etc/passwd']) {
      await expect(files.read(path)).rejects.toMatchObject({ code: 'access_denied' });
    }
  });

  test('симлинк на папке или выше не выводит за корень', async () => {
    await symlink(join(base, 'outside'), join(root, 'link'));
    await mkdir(join(base, 'outside', 'deep'));
    for (const dir of ['link', 'link/deep']) {
      await expect(source(dir).list()).rejects.toMatchObject({ code: 'access_denied' });
    }
    await expect(source('link').read('link/c.csv')).rejects.toMatchObject({
      code: 'access_denied',
    });
  });

  test('папки нет: ошибка ENOENT', async () => {
    await expect(source('нет').list()).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
