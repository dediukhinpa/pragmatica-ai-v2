import { describe, expect, test } from 'bun:test';
import {
  buildInitialImportSummary,
  buildRetrySummary,
} from '../../src/agents/prices/initial-import-summary';
import type { DiskSyncOutcome } from '../../src/agents/prices/disk-sync-outcome';

/**
 * Сводка загрузки с диска: у новых карточек поставщиков нужно уточнить тип и вид (решение
 * владельца 02.12). Код их не угадывает, поэтому в сводке только отметка. Данные синтетические.
 */

const AT = '2026-12-02T03:00:00.000Z';
const CLARIFY = 'нужно уточнить тип и вид поставщика';

function outcome(patch: Partial<DiskSyncOutcome>): DiskSyncOutcome {
  return { run: 'r', file: 'f.xlsx', status: 'written', rows: 1, at: AT, ...patch };
}

describe('сводка первичного импорта: тип и вид новых карточек', () => {
  test('новые карточки есть: отметка с их числом, повтор карточки считается один раз', () => {
    const text = buildInitialImportSummary(
      [
        outcome({ file: 'a.xlsx', draft: { supplierId: 'd1', name: 'Альфа' } }),
        outcome({ file: 'b.xlsx', draft: { supplierId: 'd1', name: 'Альфа' } }),
        outcome({ file: 'c.xlsx', draft: { supplierId: 'd2', name: 'Бета' } }),
        outcome({ file: 'd.xlsx', supplierId: 'known' }),
      ],
      false,
    );
    expect(text).toContain(`У новых карточек (2) ${CLARIFY}`);
    // Значения карточек не называются: только число и то, что уточнить.
    expect(text.split('\n').find((line) => line.includes(CLARIFY))).not.toContain('Альфа');
  });

  test('новых карточек нет - отметки нет', () => {
    const text = buildInitialImportSummary(
      [outcome({ supplierId: 'known' }), outcome({ status: 'skipped', reason: 'scan_skipped' })],
      false,
    );
    expect(text).not.toContain(CLARIFY);
    expect(text).not.toContain('новых карточек');
  });

  test('догрузка карточек не заводит: отметки нет и там', () => {
    const text = buildRetrySummary(
      [outcome({ draft: { supplierId: 'd1', name: 'Альфа' }, attempt: 1 })],
      1,
      false,
    );
    expect(text).not.toContain(CLARIFY);
  });
});
