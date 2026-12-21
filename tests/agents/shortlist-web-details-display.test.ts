import { describe, expect, test } from 'bun:test';
import {
  WEB_SEARCH_QUOTA_NOTE,
  buildChoiceMessage,
} from '../../src/agents/order-calc/ask-manager-to-choose';
import {
  FOUND_LABEL,
  UNCHECKED_NOTES,
  entryLines,
  showSuppliers,
  uncheckedNotes,
  SITE_TERMS_LABEL,
} from '../../src/agents/order-calc/shortlist-message';
import {
  SHORTLIST_COLUMNS,
  buildShortlistSheets,
} from '../../src/agents/order-calc/shortlist-xlsx';
import { shortlistProposalSchema, type ShortlistProposal } from '../../src/kit/domain/shortlist';
import { shortlistReasonText } from '../../src/kit/domain/shortlist-reason';
import {
  WEB_DETAIL_MAX_CHARS,
  webDetailHost,
  webDetailSchema,
  type WebDetail,
} from '../../src/kit/domain/shortlist-web-details';
import { REQUEST_ID } from './order-support';

/** Показ найденного на сайтах (п.9 и п.4): источник, дата и строка о непроверенном. */

type Entry = ShortlistProposal['entries'][number];

const detail = (extra: Partial<WebDetail> = {}): WebDetail => ({
  kind: 'stock',
  quote: 'Керамические кружки от 150 ₽',
  url: 'https://www.alpha.test/kruzhki',
  checkedAt: '2026-12-01T09:00:00.000Z',
  ...extra,
});

const entry = (extra: Partial<Entry> = {}): Entry => ({
  supplierId: 's1',
  name: 'Ромашка',
  sources: ['knowledge'],
  score: 1,
  references: [],
  ...extra,
});

const proposal = (entries: Entry[]): ShortlistProposal => ({
  requestId: REQUEST_ID,
  version: 'v1',
  createdAt: '2026-12-01T09:00:00.000Z',
  managerThreadId: 'mgr',
  entries,
  truncated: 0,
  sources: [],
});

const textOf = (target: Entry): string =>
  entryLines(target, 0)
    .join('\n')
    // Пункты под подписью - в одну строку через «;».
    .replace(/:\n\s+• /gu, ': ')
    .replace(/\n\s+• /gu, '; ');
const SOURCE = '(ИЗ ИНТЕРНЕТА: alpha.test, просмотрено 01.12.2026)';

describe('найденное на сайтах в чате и Excel', () => {
  test('цитата, сайт и дата; виды подписаны', () => {
    const webDetails = [
      detail(),
      detail({ kind: 'branding', quote: 'Вышивка от 50 ₽' }),
    ];
    const parts = [
      `готовая продукция: «Керамические кружки от 150 ₽» ${SOURCE}`,
      `нанесение: «Вышивка от 50 ₽» ${SOURCE}`,
    ];
    const shown = `${FOUND_LABEL}: ${parts.join('; ')}`;
    expect(textOf(entry({ webDetails }))).toContain(shown);
    const [sheet] = buildShortlistSheets(proposal([entry({ webDetails }), entry()]));
    expect(sheet?.columns).toEqual([...SHORTLIST_COLUMNS, FOUND_LABEL]);
    expect(sheet?.rows.map((row) => row.at(-1))).toEqual([parts.join('\n'), '']);
  });

  test('срок с сайта стоит в поле срока и входит в причину; свой срок важнее', () => {
    const webDetails = [detail({ kind: 'leadTime', quote: 'Кружки отгружаем за 2 дня' })];
    const found = entry({ webDetails });
    expect(textOf(found)).toContain(`Срок: «Кружки отгружаем за 2 дня» ${SOURCE}`);
    expect(textOf(found)).not.toContain(FOUND_LABEL);
    expect(shortlistReasonText(found, true)).toContain('на сайте указан срок');
    expect(shortlistReasonText(entry(), true)).not.toContain('срок');
    const own = textOf(entry({ webDetails, leadTime: '5 дней' }));
    expect(own).toContain('Срок: 5 дней');
    // Срок сайта не занимает поле срока: он показан отдельно, с пометкой из интернета.
    expect(own).not.toContain('Срок: «');
    expect(own).toContain(`${SITE_TERMS_LABEL}: срок: «Кружки отгружаем за 2 дня»`);
  });

  test('ничего не найдено: поля и столбца нет, прежний файл не меняется', () => {
    expect(textOf(entry())).not.toContain(FOUND_LABEL);
    const [sheet] = buildShortlistSheets(proposal([entry()]));
    expect(sheet?.columns).toEqual(SHORTLIST_COLUMNS);
    expect(sheet?.rows[0]).toHaveLength(SHORTLIST_COLUMNS.length);
  });

  test('чужой текст: разметки и ссылок нет, для модели скрыты номера и контакты', () => {
    const quote =
      'Кружки [B]от 150 ₽[/B] https://bad.example/x, код 4600000000017, 8 843 555-01-01';
    const shown = showSuppliers([entry({ webDetails: [detail({ quote })] })], 0, false);
    expect(shown.text).not.toContain('[B]от');
    expect(shown.text).not.toContain('bad.example');
    expect(shown.text).toContain('4600000000017');
    expect(shown.modelText).not.toContain('4600000000017');
    expect(shown.modelText).not.toContain('555-01-01');
  });

  test('цитата не становится формулой в Excel', () => {
    const note = entry({ webDetails: [detail({ quote: '=HYPERLINK("x") 150 ₽' })] });
    const [sheet] = buildShortlistSheets(proposal([note]));
    expect(String(sheet?.rows[0]?.at(-1))).not.toMatch(/^[=+@-]/u);
  });
});

describe('что не успели проверить', () => {
  const rows = [
    entry({ unchecked: 'time' }),
    entry(),
    entry({ unchecked: 'limit' }),
    entry({ unchecked: 'time' }),
  ];

  test('одна строка на причину, номера сквозные; всё проверено - строк нет', () => {
    expect(uncheckedNotes(rows, 10)).toEqual([
      'Не успели проверить в интернете (не хватило времени): №11, №14.',
      'Не успели проверить в интернете (отведённое время вышло): №13.',
    ]);
    expect(uncheckedNotes([entry()])).toEqual([]);
  });

  test('слов о лимите запросов в чате нет (владелец 08.12, patch-142)', () => {
    const texts = [...Object.values(UNCHECKED_NOTES), ...uncheckedNotes(rows), WEB_SEARCH_QUOTA_NOTE];
    for (const text of texts) expect(text).not.toMatch(/лимит|ограничен/iu);
  });

  test('строка стоит под списком один раз, у поставщика в чате её нет, в Excel - есть', () => {
    const message = buildChoiceMessage(proposal(rows));
    expect(message.text.split('Не успели проверить в интернете (не хватило')).toHaveLength(2);
    expect(message.text).toContain('№1, №4');
    expect(textOf(entry({ unchecked: 'time' }))).not.toContain('не хватило времени');
    const [sheet] = buildShortlistSheets(proposal(rows));
    expect(sheet?.rows.map((row) => row.at(-1))).toEqual([
      'не проверено: не хватило времени',
      '',
      'не проверено: отведённое время вышло',
      'не проверено: не хватило времени',
    ]);
  });
});

describe('сохранение', () => {
  test('новые поля сохраняются, прежние записи читаются', () => {
    const saved = proposal([entry({ webDetails: [detail()], unchecked: 'limit' }), entry()]);
    expect(shortlistProposalSchema.parse(structuredClone(saved))).toEqual(saved);
  });

  test('цитата длиннее предела или без адреса не проходит; негодный адрес без сайта', () => {
    const long = 'a'.repeat(WEB_DETAIL_MAX_CHARS + 1);
    expect(webDetailSchema.safeParse(detail()).success).toBe(true);
    for (const bad of [{ quote: long }, { quote: '' }, { url: '' }]) {
      expect(webDetailSchema.safeParse(detail(bad)).success).toBe(false);
    }
    expect(webDetailHost('не адрес')).toBe('');
  });
});
