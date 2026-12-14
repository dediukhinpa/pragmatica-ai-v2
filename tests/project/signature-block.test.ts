import { describe, expect, test } from 'bun:test';
import type { FetchFn } from '@business-ai/adapters';
import type { DocumentsDeps } from '../../src/agents/documents/deps';
import type { RenderedWithGaps } from '../../src/agents/documents/render-with-markers';
import { applySellerNoSeal, SELLER_NO_SEAL_KEY } from '../../src/agents/documents/seller-seal';
import { noteEmployeeMessage } from '../../src/agents/documents/employee-messages';
import { CONTRACT_TEMPLATES } from '../../src/agents/documents/template-registry';
import { HttpContractAmender } from '../../src/kit/adapters/http/http-contract-amender';
import { MemoryContractAmender } from '../../src/kit/adapters/memory/contract-amender';
import type { SignatureBlockParty } from '../../src/kit/ports/contract-amender';
import {
  initialsFirst,
  SIGNATURE_BLOCK_FAILED,
  withSignatureBlock,
} from '../../src/signature-block';
import { buildDocument, buildDocumentsDeps } from '../agents/support';

/**
 * Блок подписей под «Подписи Сторон»: значения сторон, пропуски в сводке, сбой сервиса. Разбор
 * самого docx проверяет pytest сервиса документов. Данные синтетические.
 */

const PREFIX = 'templates/';
const NDA = CONTRACT_TEMPLATES.find((item) => item.id === 'pr_nda');
const TEMPLATE = `${PREFIX}${NDA?.fileName ?? ''}`;
const OUTPUT = new TextEncoder().encode('с блоком');

interface Call {
  own: SignatureBlockParty;
  counterparty: SignatureBlockParty;
  counterpartySeal: boolean;
}

async function hostWith(added: number, calls: Call[]): Promise<DocumentsDeps> {
  const deps = await buildDocumentsDeps();
  return {
    ...deps,
    templatesPrefix: PREFIX,
    contractAmender: Object.assign(new MemoryContractAmender(), {
      async addSignatureBlock(request: Call & { bytes: Uint8Array }) {
        calls.push(request);
        return { bytes: added === 0 ? request.bytes : OUTPUT, headings: 1, added };
      },
    }),
  };
}

const rendered = (name = 'nda.docx'): RenderedWithGaps => ({
  file: { name, mimeType: 'application/x', content: new TextEncoder().encode('файл') },
  gaps: [],
  warnings: [],
});

const input = (requisites: Record<string, string> = {}, seller = 'ООО «Василёк»') => ({
  templatePath: TEMPLATE,
  document: { ...buildDocument(), kind: 'contract' as const, seller, requisites },
  data: { fields: { seller }, lists: {} },
  counterpartySeal: true,
});

describe('withSignatureBlock', () => {
  test('значения сторон из заполненных полей, файл заменён', async () => {
    const calls: Call[] = [];
    const host = await hostWith(1, calls);
    const out = await withSignatureBlock(host, rendered(), {
      ...input({ directorName: 'Иванов Иван Иванович' }),
      document: {
        ...input({ directorName: 'Иванов Иван Иванович' }).document,
        buyer: 'ООО «Прагматика»',
        templateFields: { seller_position: 'Директор' },
      },
    });
    expect(out.file.content).toBe(OUTPUT);
    expect(calls[0]?.counterparty).toEqual({
      name: 'ООО «Василёк»',
      position: 'Директор',
      signatory: 'И. И. Иванов',
    });
    expect(calls[0]?.own.name).toBe('ООО «Прагматика»');
    // Записи юрлица нет: наш подписант - маркеры и пропуски.
    expect(out.gaps.map((gap) => gap.label)).toEqual([
      'own_signatory_position',
      'own_signatory_name',
    ]);
  });

  test('пустые поля поставщика - маркеры и названия в пропусках, без повторов', async () => {
    const calls: Call[] = [];
    const host = await hostWith(1, calls);
    const present = {
      label: 'seller_position',
      title: 'должность подписанта поставщика',
      marker: '[ЗАПОЛНИТЬ: должность подписанта поставщика]',
      question: 'Какая должность?',
    };
    const out = await withSignatureBlock(host, { ...rendered(), gaps: [present] }, input());
    expect(calls[0]?.counterparty.signatory).toBe('[ЗАПОЛНИТЬ: ФИО подписанта поставщика]');
    expect(out.gaps.filter((gap) => gap.label === 'seller_position')).toEqual([present]);
    expect(out.gaps.map((gap) => gap.question)).toContain(
      'В блоке подписей не заполнено: ФИО подписанта поставщика.',
    );
  });

  test('наша сторона из записи юрлица шаблона', async () => {
    const calls: Call[] = [];
    const host = await hostWith(1, calls);
    const record = {
      shortName: 'ООО «Прагматика»',
      signatoryName: 'Петров Пётр Петрович',
      signatoryPosition: 'Генеральный директор',
    };
    await withSignatureBlock(
      {
        ...host,
        ownRequisites: { forEntity: async () => undefined },
        ownEntities: { get: async () => record } as unknown as DocumentsDeps['ownEntities'],
      } as DocumentsDeps,
      rendered(),
      input(),
    );
    expect(calls[0]?.own).toEqual({
      name: 'ООО «Прагматика»',
      position: 'Генеральный директор',
      signatory: 'П. П. Петров',
    });
  });

  test('блок на месте - файл и пропуски прежние', async () => {
    const source = rendered();
    const out = await withSignatureBlock(await hostWith(0, []), source, input());
    expect(out).toBe(source);
  });

  test('не договор и не docx - сервис не вызывается', async () => {
    const calls: Call[] = [];
    const host = await hostWith(1, calls);
    await withSignatureBlock(host, rendered('nda.xlsx'), input());
    await withSignatureBlock(host, rendered(), {
      ...input(),
      document: { ...input().document, kind: 'invoice' },
    });
    expect(calls).toEqual([]);
  });

  test('сбой сервиса - файл без изменений и предупреждение', async () => {
    const host = await hostWith(1, []);
    host.contractAmender = Object.assign(new MemoryContractAmender(), {
      addSignatureBlock: async () => {
        throw new Error('404');
      },
    });
    const source = rendered();
    const out = await withSignatureBlock(host, source, input());
    expect(out.file).toBe(source.file);
    expect(out.warnings).toEqual([SIGNATURE_BLOCK_FAILED]);
  });

  test('запись имени', () => {
    expect(initialsFirst('Иванова Анна Сергеевна')).toBe('А. С. Иванова');
    expect(initialsFirst('Петров П.П.')).toBe('П. П. Петров');
    expect(initialsFirst('И.О.Сидоров')).toBe('И. О. Сидоров');
    expect(initialsFirst('')).toBe('');
  });
});

test('«М.П.» поставщика нет в шаблоне без блока подписей - не отказ', async () => {
  const thread = 'documents/u-block';
  const base = await buildDocumentsDeps();
  await noteEmployeeMessage(base.state, thread, 'убери М.П. у поставщика');
  const template = { path: 'Шаблон.docx', content: new TextEncoder().encode('Подписи Сторон:') };
  const flag = { templateFields: { [SELLER_NO_SEAL_KEY]: 'да' } };
  for (const added of [1, 0]) {
    const host: DocumentsDeps = {
      ...base,
      contractAmender: Object.assign(new MemoryContractAmender(), {
        removeSellerSeal: async (request: { bytes: Uint8Array }) => ({
          bytes: request.bytes,
          removed: 0,
          customer: 0,
          unchanged: true,
        }),
        addSignatureBlock: async (request: { bytes: Uint8Array }) => ({
          bytes: request.bytes,
          headings: 1,
          added,
        }),
      }),
    };
    const run = applySellerNoSeal(host, template, undefined, flag, thread);
    if (added === 1) expect(await run).toBe(template);
    else await expect(run).rejects.toMatchObject({ code: 'conflict' });
  }
});

test('HTTP-адаптер: параметры и разбор ответа /docx/signature-block', async () => {
  const urls: string[] = [];
  const fetchFn = (async (url: unknown) => {
    urls.push(String(url));
    const body = {
      content_base64: Buffer.from('новый').toString('base64'),
      headings: 1,
      added: 1,
    };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as FetchFn;
  const amender = new HttpContractAmender({ baseUrl: 'http://documents.test', fetchFn });
  const party = { name: 'a', position: 'b', signatory: 'c' };
  const out = await amender.addSignatureBlock({
    bytes: new TextEncoder().encode('x'),
    own: party,
    counterparty: party,
    counterpartySeal: true,
  });
  expect(new TextDecoder().decode(out.bytes)).toBe('новый');
  expect(urls).toEqual(['http://documents.test/docx/signature-block']);
});
