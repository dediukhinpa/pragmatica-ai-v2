import { describe, expect, test } from 'bun:test';
import type { RenderValue } from '@business-ai/core';
import { gapMarker, titleOf } from '../../src/agents/documents/template-fields';
import { fillReportText } from '../../src/fill-report';
import {
  SYSTEM_CONTRACT_DATE_LINE,
  templateFillReport,
  usedLabels,
} from '../../src/template-fill-report';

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

  test('штраф NDA - один пункт: пропись и тысячи считает код (patch-147)', () => {
    const labels = ['nda_penalty_amount', 'nda_penalty_words', 'nda_penalty_thousands_words'];
    const marker = gapMarker(titleOf('nda_penalty_amount'));
    const fields = Object.fromEntries(labels.map((label) => [label, marker]));
    const open = report(
      fields,
      labels,
      ['nda_penalty_amount', 'nda_penalty_words'],
    );
    expect(open.remaining).toEqual([titleOf('nda_penalty_amount')]);
    expect(open.filled).toEqual([]);
    const named = report(
      {
        nda_penalty_amount: 100000,
        nda_penalty_words: 'сто тысяч рублей',
        nda_penalty_thousands_words: 'сто',
      },
      labels,
    );
    expect(named.filled).toEqual([titleOf('nda_penalty_amount')]);
    expect(named.remaining).toEqual([]);
  });

  test('дата договора от системы - отдельная строка, а не пункт «заполнено» (patch-147)', () => {
    const fields = { number: '7', issuedAt: '«09» декабря 2026 года' };
    const input = {
      fileName: 'Договор.docx',
      data: { fields, lists: {} },
      gaps: [],
      labels: ['number', 'issuedAt'],
    };
    const system = templateFillReport({ ...input, systemDate: true });
    expect(system.filled).toEqual([titleOf('number')]);
    expect(system.remaining).toEqual([]);
    expect(system.systemLines).toEqual([SYSTEM_CONTRACT_DATE_LINE]);
    const text = fillReportText(system);
    expect(text.split('\n')).toContain(SYSTEM_CONTRACT_DATE_LINE);
    expect(text).not.toContain(`- ${titleOf('issuedAt')}`);
    // Дата со слов сотрудника - обычный пункт, строки нет.
    const named = templateFillReport(input);
    expect(named.filled).toEqual([titleOf('number'), titleOf('issuedAt')]);
    expect(named.systemLines).toBeUndefined();
    expect(fillReportText(named)).not.toContain('поставлена системой');
    // Даты в файле нет (маркер): строки нет, дата - в «осталось».
    const marker = gapMarker(titleOf('issuedAt'));
    const open = templateFillReport({
      ...input,
      data: { fields: { ...fields, issuedAt: marker }, lists: {} },
      systemDate: true,
    });
    expect(open.systemLines).toBeUndefined();
    expect(open.remaining).toEqual([titleOf('issuedAt')]);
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
