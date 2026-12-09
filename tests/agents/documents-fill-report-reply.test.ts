import { beforeEach, describe, expect, test } from 'bun:test';
import { FixedClock } from '@business-ai/adapters';
import { handoffForReview } from '../../src/agents/documents/handoff-for-review';
import { prepareSupplierDocument } from '../../src/agents/documents/prepare-supplier-document';
import { CONTRACT_TEMPLATES } from '../../src/agents/documents/template-registry';
import { CTX, buildDocumentsDeps, putFile, withSources } from './support';

/**
 * patch-147, часть 2: отчёт о заполнении одним сообщением (DOCUMENTS_FILL_REPORT_MODE=reply) и
 * дата NDA, которую никто не называл, - маркер, а не сегодняшняя дата. Синтетика.
 */

const PR_NDA = 'Шаблон_ПР_Соглашение_NDA.docx';
const PR_READY = 'Шаблон_ПР_Договора_на_поставку_готовой_продукции.docx';
const SUPPLIER = 'sup-lutik';
const TODAY = '2026-12-09';

let deps: Awaited<ReturnType<typeof buildDocumentsDeps>>;

beforeEach(async () => {
  deps = await buildDocumentsDeps();
  deps.clock = new FixedClock(new Date(`${TODAY}T12:00:00.000Z`));
  for (const template of CONTRACT_TEMPLATES) putFile(deps, template.fileName, 'tpl');
  await deps.suppliers.upsert({ id: SUPPLIER, name: 'ООО «Лютик»', inn: '7700000016' });
});

const prepare = (input: Record<string, unknown>) =>
  prepareSupplierDocument.execute({ kind: 'contract', supplierId: SUPPLIER, ...input }, deps, CTX);

describe('NDA: дату, которую не называли, код не придумывает', () => {
  test('без даты сотрудника у NDA пусто, названная - как есть', async () => {
    expect((await prepare({ templatePath: PR_NDA })).document?.issuedAt).toBe('');
    const named = await prepare({ templatePath: PR_NDA, issuedAt: '01.12.2026' });
    expect(named.document?.issuedAt).toBe('01.12.2026');
  });

  test('договор на поставку - как раньше: без даты сотрудника сегодняшняя', async () => {
    expect((await prepare({ templatePath: PR_READY })).document?.issuedAt).toBe(TODAY);
  });
});

describe('reply: список уходит модели, а не отдельным сообщением', () => {
  test('NDA без даты: «дата договора» в «осталось», штраф одним пунктом, в чат - только файл',
    async () => {
      Object.assign(deps, { fillReport: true, fillReportMode: 'reply' });
      const prepared = (await prepare({ templatePath: PR_NDA })).document;
      if (prepared === undefined) throw new Error('документ не собран');
      const document = withSources(
        {
          ...prepared,
          templateFields: {
            seller_representative: 'директора Лютикова Л. Л.',
            seller_position: 'директор',
            seller_authority_basis: 'Устава',
          },
        },
        'knowledge',
      );
      const out = await handoffForReview.execute({ templatePath: PR_NDA, document }, deps, CTX);
      const outbox = deps.chat.outboxOf(CTX.threadId);
      expect(outbox.filter((item) => item.message !== undefined)).toEqual([]);
      expect(outbox.filter((item) => item.file !== undefined)).toHaveLength(1);
      const remaining = /Осталось заполнить: ([^.]*)\./u.exec(out.message)?.[1] ?? '';
      const filled = /Заполнено: ([^.]*)\./u.exec(out.message)?.[1] ?? '';
      expect(remaining.split('; ')).toContain('дата договора');
      expect(filled.split('; ')).not.toContain('дата договора');
      expect(remaining.split('; ').filter((item) => item.startsWith('размер штрафа'))).toEqual([
        'размер штрафа',
      ]);
    });
});
