import { describe, expect, test } from 'bun:test';
import type { RenderValue } from '@business-ai/core';
import { gapMarker, titleOf } from '../../src/agents/documents/template-fields';
import { templateFillReport, usedLabels } from '../../src/template-fill-report';

/** Список «заполнено / осталось» по нашему шаблону (п.11): считается по данным сборки. */

const gap = (label: string) => ({
  label,
  title: titleOf(label),
  marker: gapMarker(titleOf(label)),
  question: '',
});

const report = (
  fields: Record<string, RenderValue>,
  labels: readonly string[],
  gaps: readonly string[] = [],
) =>
  templateFillReport({
    fileName: 'Договор.docx',
    data: { fields, lists: {} },
    gaps: gaps.map(gap) as never,
    labels,
  });

describe('список по нашему шаблону', () => {
  test('спутник пропуска с маркером осталось заполнить, хотя в пропусках его нет', () => {
    const marker = gapMarker(titleOf('vat_sum'));
    const result = report({ vat_rate: marker, vat_sum: marker }, ['vat_rate', 'vat_sum'], [
      'vat_rate',
    ]);
    expect(result.remaining).toEqual([titleOf('vat_rate'), titleOf('vat_sum')]);
    expect(result.filled).toEqual([]);
  });

  test('вариант не выбран: назван он сам, без служебного ключа и скрытых меток', () => {
    const marker = gapMarker('x');
    const result = report(
      {
        delivery_variant: 'unset',
        delivery_variant__gap: marker,
        delivery_address: marker,
      },
      ['delivery_variant', 'delivery_variant__gap', 'delivery_address'],
      ['delivery_variant'],
    );
    expect(result.remaining).toEqual([titleOf('delivery_variant')]);
  });

  test('номер договора в двух метках - одно данное', () => {
    const result = report({ number: '7', contract_number: '7' }, ['number', 'contract_number']);
    expect(result.filled).toEqual([...new Set([titleOf('number'), titleOf('contract_number')])]);
  });

  test('без ответа сборки берутся метки шаблона, неиспользованные ключи не считаются', () => {
    const data = { fields: { number: '7', issuedAt: '1' }, lists: {} };
    expect(usedLabels(data, ['issuedAt'], undefined)).toEqual(['number']);
    expect(usedLabels(data, undefined, undefined)).toEqual(['number', 'issuedAt']);
    expect(usedLabels(data, undefined, 'mg_ready')).toContain('spec_number');
  });
});
