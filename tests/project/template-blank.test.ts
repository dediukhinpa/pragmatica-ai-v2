import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createToolContext } from '@business-ai/core';
import type { ChatFile } from '@business-ai/core';
import type { MemoryChatChannel, MemoryFileSource } from '@business-ai/adapters';
import { zipTextParts } from '../../src/adapters/zip-parts';
import { type DocumentsDeps } from '../../src/agents/documents/deps';
import { renderWithMarkers } from '../../src/agents/documents/render-with-markers';
import { CONTRACT_TEMPLATES } from '../../src/agents/documents/template-registry';
import { sendTemplateFile } from '../../src/documents-template-sender';
import { extractFileText } from '../../src/outgoing-guard';
import {
  blankSegments,
  countTemplateBraces,
  readPackageParts,
} from '../../src/template-blank-tags';
import { UNFILLED_FIELD_MARKER } from '../../src/unfilled-field-marker';
import { buildDocumentsDeps } from '../agents/support';
import {
  DocxRenderContract,
  countOf,
  hyperlink,
  para,
  paragraphTexts,
  partXml,
  syntheticDocx,
  syntheticXlsx,
  table,
  tableRow,
  textBox,
  xlsxTexts,
} from './template-blank-support';

/**
 * patch-147: пустой шаблон уходит без сырых меток - на месте каждого поля ровно «[ЗАПОЛНИТЬ]»,
 * синтаксис убран, остаток `{{`/`}}` - отказ. Шаблоны синтетические, имена - из реестра кода
 * (разрешённый список); боевые файлы не читаются.
 */

const THREAD = 'documents/u-blank-147';
const DIR = 'Шаблоны/';
const MARK = UNFILLED_FIELD_MARKER;

/** Тело синтетического договора: все виды меток, которые бывают в шаблонах сборки. */
const CONTRACT_BODY = [
  para('Договор № {{contract_number}} от {{ contract_date }}'),
  // Word разбил метку на три run, вторая метка - в одном.
  para('Поставщик: {{sel', 'ler_na', 'me}}, ИНН {{seller_inn}}'),
  para('{{#if payment_variant=advance}}'),
  para('Аванс {{prepayment_percent}} %'),
  para('{{/if}}'),
  para('{{#if payment_variant=postpay}}'),
  para('Оплата после поставки'),
  para('{{/if}}'),
  para('{{#unless warranty_months}}', 'Гарантия по закону{{/if}}'),
  table(
    tableRow('№', 'Наименование', 'Количество'),
    tableRow('{{items._n}}', '{{items.name}}', '{{items.quantity}}'),
  ),
  table(tableRow('{{#items}}{{name}}', '{{qty}}{{/items}}')),
  para('{{^items}}Позиций нет{{/items}}'),
  para('{{! служебный комментарий шаблона }}'),
  para('Подпись: {{{signatory}}} / {{ a b }}'),
].join('');

/** Абзацы тела после пустого шаблона: директивы ушли, текст блоков остался. */
const CONTRACT_EXPECTED = [
  `Договор № ${MARK} от ${MARK}`,
  `Поставщик: ${MARK}, ИНН ${MARK}`,
  `Аванс ${MARK} %`,
  'Оплата после поставки',
  'Гарантия по закону',
  '№',
  'Наименование',
  'Количество',
  MARK,
  MARK,
  MARK,
  MARK,
  MARK,
  'Позиций нет',
  `Подпись: ${MARK} / ${MARK}`,
];

/**
 * Поля в грамматике рендера сборки (`{{имя}}`) из всех частей текста: рендер заполняет тело и
 * колонтитулы, лишние ключи (сноска) он пропускает, их заменяет код после него.
 */
const RENDER_LABELS = [
  'contract_date',
  'contract_number',
  'footer_page',
  'footnote_text',
  'header_number',
  'items._n',
  'items.name',
  'items.quantity',
  'name',
  'prepayment_percent',
  'qty',
  'seller_inn',
  'seller_name',
];

const contractDocx = (): Uint8Array =>
  syntheticDocx({
    body: CONTRACT_BODY,
    header: para('Договор № {{header_', 'number}}'),
    footer: para('Стр. {{footer_page}}'),
    footnotes: para('Сноска: {{footnote_text}}'),
    media: new Uint8Array([137, 80, 78, 71, 0, 1, 2, 3]),
  });

const ctx = () =>
  createToolContext({
    threadId: THREAD,
    agentId: 'documents',
    operationId: 'op-blank-147',
    initiator: { kind: 'user', userId: 'u-blank-147' },
  });

interface World {
  deps: DocumentsDeps & { chat: MemoryChatChannel; files: MemoryFileSource };
  renderer: DocxRenderContract;
  events: Array<{ event: string; fields: Record<string, unknown> }>;
}

async function world(templates: Record<string, Uint8Array>): Promise<World> {
  const base = await buildDocumentsDeps();
  const files = base.files as unknown as MemoryFileSource;
  for (const [path, content] of Object.entries(templates)) files.put(path, content, 1);
  const renderer = new DocxRenderContract();
  const events: World['events'] = [];
  const deps = {
    ...base,
    renderer,
    templateAllowlist: Object.keys(templates),
    log: (event: string, fields: Record<string, unknown> = {}) => events.push({ event, fields }),
  } as World['deps'];
  return { deps, renderer, events };
}

/** Единственный файл треда. */
function sentFile(current: World): ChatFile {
  const files = current.deps.chat.outboxOf(THREAD).flatMap((record) => record.file ?? []);
  expect(files).toHaveLength(1);
  return files[0] as ChatFile;
}

/** Независимая проверка: текст файла глазами проверки исходящих (сырой XML и без разметки). */
async function bracesIn(file: ChatFile): Promise<number> {
  const text = (await extractFileText(file)) ?? '';
  return (text.match(/\{\{|\}\}/gu) ?? []).length;
}

describe('пустой шаблон docx: все шаблоны реестра', () => {
  for (const template of CONTRACT_TEMPLATES) {
    test(`${template.id}: нет {{ }}, поля - «[ЗАПОЛНИТЬ]», блоки и строка таблицы`, async () => {
      const path = `${DIR}${template.fileName}`;
      const current = await world({ [path]: contractDocx() });
      const result = await sendTemplateFile.execute({ templatePath: path }, current.deps, ctx());
      const file = sentFile(current);
      expect(result).toEqual({
        delivered: true,
        fileName: template.fileName,
        sizeBytes: file.content.length,
      });
      expect(file.name).toBe(template.fileName);
      expect(file.mimeType).toContain('wordprocessingml.document');
      // Тот же рендер, что у сборки: один вызов, все поля - маркер, списков нет.
      expect(current.renderer.requests).toHaveLength(1);
      const [request] = current.renderer.requests;
      expect(request?.templatePath).toBe(path);
      expect(Object.keys(request?.data.fields ?? {}).sort()).toEqual(RENDER_LABELS);
      expect(new Set(Object.values(request?.data.fields ?? {}))).toEqual(new Set([MARK]));
      expect(request?.data.lists).toEqual({});
      // Ни одной пары скобок во всём файле (две независимые проверки).
      expect(countTemplateBraces(file.content)).toBe(0);
      expect(await bracesIn(file)).toBe(0);
      const body = partXml(file.content, 'word/document.xml');
      expect(paragraphTexts(body)).toEqual(CONTRACT_EXPECTED);
      // Маркер ровно «[ЗАПОЛНИТЬ]», без подписи поля.
      expect(body).not.toContain('[ЗАПОЛНИТЬ:');
      expect(paragraphTexts(partXml(file.content, 'word/header1.xml'))).toEqual([
        `Договор № ${MARK}`,
      ]);
      expect(paragraphTexts(partXml(file.content, 'word/footer1.xml'))).toEqual([`Стр. ${MARK}`]);
      // Сноски рендер не обходит: поле в них заменяет код после рендера.
      expect(paragraphTexts(partXml(file.content, 'word/footnotes.xml'))).toEqual([
        `Сноска: ${MARK}`,
      ]);
      expect(current.events).toEqual([]);
    });
  }

  test('метка из трёх run: маркер в первом run, его форматирование живёт, хвосты пусты', () => {
    const result = blankSegments(['Поставщик: {{sel', 'ler_na', 'me}}, ИНН'], 'all');
    expect(result.segments).toEqual([`Поставщик: ${MARK}`, '', ', ИНН']);
  });

  test('картинка и прочие части пакета переживают пересборку байт в байт', async () => {
    const path = `${DIR}${CONTRACT_TEMPLATES[0]?.fileName ?? ''}`;
    const current = await world({ [path]: contractDocx() });
    await sendTemplateFile.execute({ templatePath: path }, current.deps, ctx());
    const media = readPackageParts(sentFile(current).content).find(
      (part) => part.name === 'word/media/image1.png',
    );
    expect(Array.from(media?.data ?? [])).toEqual([137, 80, 78, 71, 0, 1, 2, 3]);
  });

  test('шаблон .dotx уходит документом .docx (рендер открывает только документ)', async () => {
    const path = `${DIR}Шаблон_акта.dotx`;
    const bytes = syntheticDocx({ body: para('Акт № {{act_number}}'), template: true });
    const current = await world({ [path]: bytes });
    const result = await sendTemplateFile.execute({ templatePath: path }, current.deps, ctx());
    expect(result.fileName).toBe('Шаблон_акта.docx');
    const file = sentFile(current);
    expect(partXml(file.content, '[Content_Types].xml')).toContain('document.main+xml');
    expect(paragraphTexts(partXml(file.content, 'word/document.xml'))).toEqual([`Акт № ${MARK}`]);
  });

  test('абзац директивы с разрывом раздела остаётся: уходит только текст метки', async () => {
    const path = `${DIR}Шаблон_раздела.docx`;
    const sectionBreak = '<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>{{#if x}}</w:t></w:r></w:p>';
    const bytes = syntheticDocx({ body: sectionBreak + para('Блок') + para('{{/if}}') });
    const current = await world({ [path]: bytes });
    await sendTemplateFile.execute({ templatePath: path }, current.deps, ctx());
    const body = partXml(sentFile(current).content, 'word/document.xml');
    expect(paragraphTexts(body)).toEqual(['', 'Блок']);
    expect(body).toContain('<w:pPr><w:sectPr/></w:pPr>');
  });

  test('шаблон без меток проходит рендер и уходит с тем же текстом', async () => {
    const path = `${DIR}Шаблон_письма.docx`;
    const current = await world({ [path]: syntheticDocx({ body: para('Просто текст') }) });
    await sendTemplateFile.execute({ templatePath: path }, current.deps, ctx());
    expect(current.renderer.requests).toHaveLength(1);
    const body = partXml(sentFile(current).content, 'word/document.xml');
    expect(paragraphTexts(body)).toEqual(['Просто текст']);
  });
});

describe('пустой шаблон: куда рендер не заходит', () => {
  test('надпись и ссылка: рендер повторил поле - собирает код, событие warning', async () => {
    const path = `${DIR}Шаблон_ПР_Соглашение_NDA.docx`;
    const bytes = syntheticDocx({
      body:
        para('Соглашение № {{nda_number}}') +
        textBox('В надписи {{box_field}}') +
        hyperlink('Сайт: ', '{{site_url}}'),
    });
    const current = await world({ [path]: bytes });
    await sendTemplateFile.execute({ templatePath: path }, current.deps, ctx());
    const file = sentFile(current);
    expect(countTemplateBraces(file.content)).toBe(0);
    expect(await bracesIn(file)).toBe(0);
    const body = partXml(file.content, 'word/document.xml');
    expect(countOf(body, MARK)).toBe(3);
    expect(paragraphTexts(body)).toContain(`В надписи ${MARK}`);
    expect(current.events).toEqual([
      { event: 'template_blank_render_fallback', fields: { origin: 'template' } },
    ]);
  });
});

describe('последний рубеж: остались {{ или }} - отказ и событие, файла нет', () => {
  for (const [title, text] of [
    ['незакрытая метка', 'Номер {{contract_number}'],
    ['лишние скобки', 'Итог }} по договору'],
  ] as const) {
    test(title, async () => {
      const path = `${DIR}Шаблон_ПР_Соглашение_NDA.docx`;
      const current = await world({ [path]: syntheticDocx({ body: para(text) }) });
      await expect(
        sendTemplateFile.execute({ templatePath: path }, current.deps, ctx()),
      ).rejects.toMatchObject({ code: 'validation_failed' });
      expect(current.deps.chat.outboxOf(THREAD)).toEqual([]);
      expect(current.events).toEqual([
        { event: 'template_blank_tags_left', fields: { origin: 'template', count: 1 } },
      ]);
    });
  }
});

describe('пустой шаблон xlsx: те же правила, без рендера docx', () => {
  test('общие строки (в том числе rich text), встроенная строка, колонтитул', async () => {
    const path = `${DIR}Шаблон_счёта.xlsx`;
    const bytes = syntheticXlsx(
      [
        '<si><t>Счёт № {{invoice_number}}</t></si>',
        '<si><r><t>{{cust</t></r><r><rPr><b/></rPr><t>omer_name}}</t></r></si>',
        '<si><t>{{#if vat}}НДС включён{{/if}}</t></si>',
        '<si><t>{{items.name}}</t></si>',
        '<si><t>Итого</t></si>',
        '<si><t>Фонетика</t><rPh sb="0" eb="1"><t>{{reading}}</t></rPh></si>',
      ],
      '<worksheet><sheetData><row r="5"><c r="A5" t="inlineStr"><is><t>{{ manager }}</t>' +
        '</is></c></row></sheetData><headerFooter><oddHeader>&amp;C{{company}}</oddHeader>' +
        '</headerFooter></worksheet>',
    );
    const current = await world({ [path]: bytes });
    const result = await sendTemplateFile.execute({ templatePath: path }, current.deps, ctx());
    expect(result.fileName).toBe('Шаблон_счёта.xlsx');
    const file = sentFile(current);
    expect(file.mimeType).toContain('spreadsheetml');
    expect(current.renderer.requests).toEqual([]);
    expect(countTemplateBraces(file.content)).toBe(0);
    expect(await bracesIn(file)).toBe(0);
    expect(xlsxTexts(partXml(file.content, 'xl/sharedStrings.xml'))).toEqual([
      `Счёт № ${MARK}`,
      MARK,
      'НДС включён',
      MARK,
      'Итого',
      `Фонетика${MARK}`,
    ]);
    expect(xlsxTexts(partXml(file.content, 'xl/worksheets/sheet1.xml'))).toEqual([
      MARK,
      `&amp;C${MARK}`,
    ]);
  });
});

describe('заполненная сборка документов не меняется', () => {
  test('renderWithMarkers отдаёт ровно то, что собрал рендер, без пустого шаблона', async () => {
    const template = syntheticDocx({
      body: para('Договор № {{contract_number}} от {{contract_date}}'),
    });
    const fields = { contract_number: '17-П', contract_date: '01.12.2026' };
    const direct = await new DocxRenderContract().render({
      template: { kind: 'bytes', content: template },
      templatePath: 'Шаблоны/Договор.docx',
      outputName: 'Договор.docx',
      data: { fields, lists: {} },
    });
    const renderer = new DocxRenderContract();
    const assembled = await renderWithMarkers(
      renderer,
      {
        template: { kind: 'bytes', content: template },
        templatePath: 'Шаблоны/Договор.docx',
        outputName: 'Договор.docx',
      },
      { data: { fields, lists: {} }, gaps: [], warnings: [] },
    );
    expect(Array.from(assembled.file.content)).toEqual(Array.from(direct.content));
    // В рендер ушли данные сборки как есть: маркера пустого шаблона там нет.
    expect(renderer.requests[0]?.data.fields).toEqual(fields);
    const body = partXml(assembled.file.content, 'word/document.xml');
    expect(paragraphTexts(body)).toEqual(['Договор № 17-П от 01.12.2026']);
  });

  test('сборка zip для анкеты и списка Word байт в байт как до patch-147', () => {
    const zip = zipTextParts([
      ['[Content_Types].xml', '<Types/>'],
      ['xl/worksheets/sheet1.xml', '<worksheet>Лист</worksheet>'],
    ]);
    // Хэш снят с zipTextParts до выноса общей части в zipParts (25b3f51).
    expect(createHash('sha256').update(zip).digest('hex')).toBe(ZIP_TEXT_PARTS_SHA256);
  });
});

/** sha256 zipTextParts на входе теста выше, посчитан кодом 25b3f51. */
const ZIP_TEXT_PARTS_SHA256 = '5dba9f5023f5b8aa0a22c8630dd7fa74da4bd9ab26e1b6b6e3762ba839a8941f';
