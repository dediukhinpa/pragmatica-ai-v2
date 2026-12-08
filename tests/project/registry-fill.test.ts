import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EgrulLookup, EgrulSource } from '../../src/egrul-client';
import {
  AUTO_CONTACT_SOURCE_PREFIX,
  type SupplierContact,
} from '../../src/kit/domain/supplier-card';
import {
  REGISTRY_FILL_ACTOR,
  parseRegistryFillArgs,
  registryFillReportLines,
  runRegistryFill,
  type RegistryFillArgs,
  type RegistryFillDeps,
} from '../../src/registry-fill';
import { INN_ALPHA, INN_BETA, buildDiscoveryWorld } from './supplier-discovery-support';

/** Разовое заполнение директора из ЕГРЮЛ (Z3). Поставщики и люди вымышлены. */

const HEAD = 'Главов Пётр Ильич';
const OTHER = 'Иной Иван Иванович';
const DIRS: string[] = [];

afterEach(() => {
  for (const dir of DIRS.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'registry-fill-'));
  DIRS.push(dir);
  return dir;
}

interface Seed {
  id: string;
  inn: string;
  contacts?: SupplierContact[];
}

async function setup(seeds: readonly Seed[], answers: Record<string, EgrulLookup>) {
  const world = await buildDiscoveryWorld({ hitsBySearch: [] });
  for (const seed of seeds) {
    await world.deps.suppliers.saveCard({
      id: seed.id,
      name: `ООО «${seed.id}»`,
      status: 'new',
      inn: seed.inn,
      contacts: seed.contacts ?? [],
      supplies: { categories: [], brands: [], regions: [] },
      terms: {},
      notes: [],
    });
  }
  const asked: string[] = [];
  const egrul: EgrulSource = {
    async lookup(inn) {
      asked.push(inn);
      return answers[inn] ?? { status: 'not_found' };
    },
  };
  const ids = seeds.map((seed) => seed.id).sort();
  const deps: RegistryFillDeps = {
    candidates: {
      async list(afterId, limit, offset) {
        return ids.filter((id) => afterId === null || id > afterId).slice(offset, offset + limit);
      },
    },
    cards: world.deps.suppliers,
    egrul,
    now: () => world.deps.clock.now(),
  };
  return { world, deps, asked };
}

const args = (patch: Partial<RegistryFillArgs> = {}): RegistryFillArgs => ({
  apply: false,
  limit: 100,
  offset: 0,
  maxRequests: 100,
  ...patch,
});

const found = (name: string): EgrulLookup => ({ status: 'found', directors: [name] });

describe('разовое заполнение директора', () => {
  test('пробный проход ничего не пишет и показывает только числа', async () => {
    const { world, deps } = await setup([{ id: 'a', inn: INN_ALPHA }], {
      [INN_ALPHA]: found(HEAD),
    });
    const report = await runRegistryFill(deps, args());
    expect(report).toMatchObject({ mode: 'dry', checked: 1, directorFound: 1, written: 1 });
    expect((await world.deps.suppliers.getCard('a'))?.contacts).toEqual([]);
    expect(registryFillReportLines(report).join('\n')).not.toContain('Главов');
  });

  test('--apply пишет только пустую роль с источником ЕГРЮЛ; повтор ничего не меняет', async () => {
    const known: SupplierContact = {
      fullName: OTHER,
      roles: ['director'],
      source: 'визитка',
      isPrimary: true,
    };
    const { world, deps, asked } = await setup(
      [
        { id: 'a', inn: INN_ALPHA },
        { id: 'b', inn: INN_BETA, contacts: [known] },
      ],
      { [INN_ALPHA]: found(HEAD), [INN_BETA]: found(HEAD) },
    );
    const report = await runRegistryFill(deps, args({ apply: true }));
    expect(report).toMatchObject({ written: 1, hasDirector: 1 });
    expect(asked).toEqual([INN_ALPHA]);
    const card = await world.deps.suppliers.getCard('a');
    expect(card?.contacts.map((item) => [item.fullName, item.roles])).toEqual([
      [HEAD, ['director']],
    ]);
    expect(card?.contacts[0]?.source).toStartWith(`${AUTO_CONTACT_SOURCE_PREFIX}ЕГРЮЛ ФНС, `);
    expect(card?.updatedBy).toBe(REGISTRY_FILL_ACTOR);
    expect((await world.deps.suppliers.getCard('b'))?.contacts).toEqual([known]);
    const again = await runRegistryFill(deps, args({ apply: true }));
    expect(again).toMatchObject({ written: 0, hasDirector: 2 });
  });

  test('отказ правил ЕГРЮЛ и «не найдено» - не пишется', async () => {
    const { world, deps } = await setup(
      [
        { id: 'a', inn: INN_ALPHA },
        { id: 'b', inn: INN_BETA },
      ],
      { [INN_ALPHA]: { status: 'found', directors: [], reject: 'not_director' } },
    );
    const report = await runRegistryFill(deps, args({ apply: true }));
    expect(report).toMatchObject({ rejected: 1, written: 0 });
    expect(report.egrul.not_found).toBe(1);
    expect((await world.deps.suppliers.getCard('a'))?.contacts).toEqual([]);
  });

  test('капча: остановка, курсор на последнем пройденном; повтор продолжает с места', async () => {
    const dir = tempDir();
    const cursorFile = join(dir, 'cursor.json');
    const peopleFile = join(dir, 'people.jsonl');
    const answers: Record<string, EgrulLookup> = {
      [INN_ALPHA]: found(HEAD),
      [INN_BETA]: { status: 'blocked' },
    };
    const { deps, asked } = await setup(
      [
        { id: 'a', inn: INN_ALPHA },
        { id: 'b', inn: INN_BETA },
      ],
      answers,
    );
    const first = await runRegistryFill(deps, args({ apply: true, cursorFile, peopleFile }));
    expect(first).toMatchObject({ stopped: 'blocked', checked: 1, written: 1 });
    expect(JSON.parse(readFileSync(cursorFile, 'utf8'))).toEqual({ mode: 'apply', lastId: 'a' });
    expect(statSync(cursorFile).mode & 0o777).toBe(0o600);
    expect(statSync(peopleFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(peopleFile, 'utf8')).toContain(HEAD);
    answers[INN_BETA] = found(OTHER);
    asked.length = 0;
    const second = await runRegistryFill(deps, args({ apply: true, cursorFile, peopleFile }));
    expect(asked).toEqual([INN_BETA]);
    expect(second).toMatchObject({ stopped: 'done', checked: 1, written: 1 });
  });

  test('курсор пробного прохода не годится для записи', async () => {
    const dir = tempDir();
    const cursorFile = join(dir, 'cursor.json');
    writeFileSync(cursorFile, JSON.stringify({ mode: 'dry', lastId: 'a' }));
    const { deps } = await setup([{ id: 'a', inn: INN_ALPHA }], {});
    await expect(runRegistryFill(deps, args({ apply: true, cursorFile }))).rejects.toThrow();
  });

  test('флаги', () => {
    expect(parseRegistryFillArgs([])).toMatchObject({ apply: false, offset: 0 });
    expect(
      parseRegistryFillArgs(['--apply', '--limit', '5', '--offset', '10', '--max-requests', '7']),
    ).toMatchObject({ apply: true, limit: 5, offset: 10, maxRequests: 7 });
    for (const bad of [['--limit'], ['--limit', '-1'], ['--limit', 'x'], ['--what', '1']]) {
      expect(parseRegistryFillArgs(bad)).toHaveProperty('error');
    }
  });
});
