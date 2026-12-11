import { beforeEach, describe, expect, test } from 'bun:test';
import { CONTRACT_TEMPLATES } from '../../src/agents/documents/template-registry';
import { buildRenderData } from '../../src/agents/documents/render-data';
import { fillTemplate } from '../../src/agents/documents/fill-template';
import type { DealDocument } from '../../src/kit/domain/models';
import type { RenderRequest } from '@business-ai/core';
import { CTX, buildDocument, buildDocumentsDeps, putFile } from './support';

let deps: Awaited<ReturnType<typeof buildDocumentsDeps>>;

beforeEach(async () => {
  deps = await buildDocumentsDeps();
  for (const template of CONTRACT_TEMPLATES) putFile(deps, template.fileName, 'tpl');
});

const FULL_NAME = 'Смирнова Анна Ильинична';
const PREAMBLE = 'генерального директора Смирновой Анны Ильиничны';

function contract(directorName: string | undefined, extra: Partial<DealDocument> = {}) {
  return buildDocument({
    kind: 'contract',
    number: 'Д-1',
    issuedAt: '2026-10-21',
    seller: 'ООО «Ромашка»',
    supplierId: 's1',
    total: 1,
    lines: [{ name: 'Болт', quantity: 1, unitPrice: 1 }],
    requisites: {
      inn: '7707083893',
      ...(directorName === undefined ? {} : { directorName }),
    },
    templateFields: {
      seller_representative: PREAMBLE,
      seller_position: 'генеральный директор',
      seller_contactName: 'Петров Пётр Петрович',
      buyer_contact_name: 'Сидоров Сидор Сидорович',
    },
    ...extra,
  });
}

async function renderedFields(document: DealDocument, templatePath: string) {
  const seen: RenderRequest[] = [];
  const spy = {
    render: async (request: RenderRequest) => {
      seen.push(request);
      return deps.renderer.render(request);
    },
  };
  await fillTemplate.execute({ templatePath, document }, { ...deps, renderer: spy }, CTX);
  return seen[0]?.data.fields ?? {};
}

describe('seller_directorName в строке подписи - «Фамилия И.О.»', () => {
  test('полное ФИО из карточки сокращается, преамбула и контакты полные', () => {
    const doc = contract(FULL_NAME);
    const fields = buildRenderData(doc).fields;
    expect(fields['seller_directorName']).toBe('Смирнова А.И.');
    expect(fields['seller_representative']).toBe(PREAMBLE);
    expect(fields['seller_contactName']).toBe('Петров Пётр Петрович');
    // Реквизиты документа (из них пишется карточка) остаются полными.
    expect(doc.requisites?.['directorName']).toBe(FULL_NAME);
  });

  test('ФИО, названное сотрудником (источник employee), сокращается так же', () => {
    const doc = contract('Иван Петрович Зотов', {
      fieldSources: { 'requisites.directorName': 'employee' },
    });
    expect(buildRenderData(doc).fields['seller_directorName']).toBe('Зотов И.П.');
    expect(doc.requisites?.['directorName']).toBe('Иван Петрович Зотов');
  });

  test('уже сокращённое и неразобранное - без порчи; нет ФИО - метки нет', () => {
    expect(buildRenderData(contract('А.И. Смирнова')).fields['seller_directorName']).toBe(
      'Смирнова А.И.',
    );
    expect(buildRenderData(contract('ИП Смирнова А.')).fields['seller_directorName']).toBe(
      'ИП Смирнова А.',
    );
    expect(buildRenderData(contract(undefined)).fields['seller_directorName']).toBeUndefined();
  });

  test('документы других видов (КП, счёт) получают ФИО как в карточке', () => {
    for (const kind of ['commercial_offer', 'invoice', 'closing'] as const) {
      const fields = buildRenderData(contract(FULL_NAME, { kind })).fields;
      expect(fields['seller_directorName']).toBe(FULL_NAME);
    }
  });

  test('сборка всех договоров через fillTemplate подставляет сокращённое ФИО', async () => {
    for (const template of CONTRACT_TEMPLATES.filter((item) => item.variant !== 'nda')) {
      const fields = await renderedFields(contract(FULL_NAME), template.fileName);
      expect(fields['seller_directorName']).toBe('Смирнова А.И.');
      expect(fields['seller_representative']).toBe(PREAMBLE);
    }
  });
});
