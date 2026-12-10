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

describe('договор поставки: сегодняшняя дата системы - отдельной строкой (patch-147)', () => {
  /** Ядро строки о дате системы (текст строки задаёт код отчёта). */
  const DATE_LINE = 'поставлена системой для расчёта НДС и сроков';
  const DATE_TITLE = 'дата договора';

  /** Собрать и передать договор поставки; источники полей - как у модели после проверки. */
  async function handoffReady(
    input: Record<string, unknown>,
    mode: 'reply' | 'separate',
    keepDateSource = true,
  ) {
    Object.assign(deps, { fillReport: true, fillReportMode: mode });
    // Шаблон-заглушка с датой договора: список считается по меткам, которые есть в файле.
    putFile(deps, PR_READY, 'Договор от {{issuedAt}}');
    const prepared = (await prepare({ templatePath: PR_READY, ...input })).document;
    if (prepared === undefined) throw new Error('документ не собран');
    const sourced = withSources(prepared, 'knowledge');
    const document = keepDateSource
      ? { ...sourced, fieldSources: { ...sourced.fieldSources, ...prepared.fieldSources } }
      : sourced;
    const out = await handoffForReview.execute({ templatePath: PR_READY, document }, deps, CTX);
    const filled = (/Заполнено: ([^.]*)\./u.exec(out.message)?.[1] ?? '').split('; ');
    const texts = deps.chat
      .outboxOf(CTX.threadId)
      .map((item) => item.message?.text ?? '')
      .filter((text) => text !== '');
    return { prepared, out, filled, texts };
  }

  test('дату назвал сотрудник - берётся она, строки нет, дата - пункт «заполнено»', async () => {
    const { prepared, out, filled } = await handoffReady({ issuedAt: '05.12.2026' }, 'reply');
    expect(prepared.issuedAt).toBe('05.12.2026');
    expect(prepared.fieldSources?.['issuedAt']).toBe('employee');
    expect(filled).toContain(DATE_TITLE);
    expect(out.message).not.toContain(DATE_LINE);
  });

  test('сотрудник сам назвал сегодняшнюю дату - это его дата, строки нет', async () => {
    const { prepared, out, filled } = await handoffReady({ issuedAt: TODAY }, 'reply');
    expect(prepared.issuedAt).toBe(TODAY);
    expect(filled).toContain(DATE_TITLE);
    expect(out.message).not.toContain(DATE_LINE);
  });

  test('дату поставила система: строка дословно, в «заполнено» даты нет', async () => {
    const { prepared, out, filled } = await handoffReady({}, 'reply');
    expect(prepared.issuedAt).toBe(TODAY);
    expect(prepared.fieldSources?.['issuedAt']).toBe('knowledge');
    expect(filled).not.toContain(DATE_TITLE);
    expect(out.message).toContain(
      'передай сотруднику дословно: «Дата договора — сегодняшняя, поставлена системой для ' +
        'расчёта НДС и сроков; если договор датируется другим днём, назовите дату.»',
    );
    expect(out.message).not.toMatch(/Осталось заполнить: [^.]*дата договора/u);
  });

  test('отметку источника модель потеряла: дата сегодняшняя - всё равно строка', async () => {
    const { out, filled } = await handoffReady({}, 'reply', false);
    expect(filled).not.toContain(DATE_TITLE);
    expect(out.message).toContain(DATE_LINE);
  });

  test('separate: строка - в сообщении кода отдельной строкой, не пунктом списка', async () => {
    const { texts } = await handoffReady({}, 'separate');
    expect(texts).toHaveLength(1);
    const lines = (texts[0] ?? '').split('\n');
    expect(lines.filter((line) => line.includes(DATE_LINE))).toHaveLength(1);
    expect(lines).not.toContain(`- ${DATE_TITLE}`);
  });

  test('NDA: строки о дате системы нет, дата сотрудника - пункт «заполнено»', async () => {
    Object.assign(deps, { fillReport: true, fillReportMode: 'reply' });
    putFile(deps, PR_NDA, 'Соглашение от {{issuedAt}}');
    const prepared = (await prepare({ templatePath: PR_NDA, issuedAt: TODAY })).document;
    if (prepared === undefined) throw new Error('документ не собран');
    // Отметку источника модель потеряла, дата сегодняшняя: у NDA это всё равно не дата системы.
    const document = withSources(prepared, 'knowledge');
    const out = await handoffForReview.execute({ templatePath: PR_NDA, document }, deps, CTX);
    const filled = (/Заполнено: ([^.]*)\./u.exec(out.message)?.[1] ?? '').split('; ');
    expect(filled).toContain(DATE_TITLE);
    expect(out.message).not.toContain(DATE_LINE);
  });
});
