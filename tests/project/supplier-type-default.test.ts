import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { supplierTypeUnknown } from '../../src/agents/suppliers/card-follow-ups';
import { DEFAULT_SUPPLIER_STATUS, SUPPLIER_STATUSES } from '../../src/kit/domain/supplier-card';

/**
 * Что считается «тип не задан» (доработки 01.12, п.7). У карточек до миграции 027 набора типов
 * нет, а единственный `status` пришёл из столбца с DEFAULT: он и есть умолчание. Если DEFAULT
 * столбца и умолчание кода разойдутся, агент начнёт переспрашивать тип, который сотрудники уже
 * выбрали, или перестанет спрашивать о незаданном.
 */

const CARDS_MIGRATION = new URL('../../db/app/007_supplier_cards.sql', import.meta.url);
const STATUS_DEFAULT = /ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT '([a-z]+)'/u;

describe('умолчание типа поставщика', () => {
  test('DEFAULT столбца suppliers.status совпадает с умолчанием кода', () => {
    const match = STATUS_DEFAULT.exec(readFileSync(CARDS_MIGRATION, 'utf8'));
    expect(match?.[1]).toBe(DEFAULT_SUPPLIER_STATUS);
  });

  test('без набора типов неизвестен только тип по умолчанию', () => {
    const unknown = SUPPLIER_STATUSES.filter((status) => supplierTypeUnknown({ status }));
    expect(unknown).toEqual([DEFAULT_SUPPLIER_STATUS]);
    expect(supplierTypeUnknown({ status: DEFAULT_SUPPLIER_STATUS, statuses: ['new'] })).toBe(false);
  });
});
