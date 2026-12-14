import { describe, expect, test } from 'bun:test';
import type { TableCell, TableSheet } from '@business-ai/core';
import { candidateOfCard } from '../../src/agents/order-calc/search-sources';
import { buildShortlistCardsSheet } from '../../src/agents/order-calc/shortlist-cards-file';
import {
  SITE_BROKEN_NOTE,
  leadTimeText,
  showSuppliers,
  siteOf,
} from '../../src/agents/order-calc/shortlist-message';
import { buildShortlistSheets } from '../../src/agents/order-calc/shortlist-xlsx';
import { applyFieldsToCard } from '../../src/agents/suppliers/card-fields';
import { cardViewForModel } from '../../src/agents/suppliers/supplier-tools';
import { buildCompareFacts } from '../../src/kit/domain/shortlist-compare';
import {
  mergeCandidates,
  shortlistProposalSchema,
  type ShortlistEntry,
  type ShortlistProposal,
  type SupplierCandidate,
} from '../../src/kit/domain/shortlist';
import { WEB_FILL_NOTE, type SupplierCard } from '../../src/kit/domain/supplier-card';
import { buildDossierSheets } from '../../src/supplier-dossier';

/**
 * patch-172: сайт и срок, записанные дозаполнением в карточку из интернета (`webMarks`), видны
 * с пометкой «из интернета, не проверено» в шорт-листе (сообщение, текст для модели, файл
 * списка, файл карточек), в досье и в фактах для модели; правка человеком пометку снимает.
 * Данные синтетические, две разные категории и формулировки срока.
 */

const CHECKED_AT = '2026-12-12T08:00:00.000Z';
const NOW = new Date('2026-12-12T09:00:00.000Z');
const NOTE = `(${WEB_FILL_NOTE})`;

interface Sample {
  id: string;
  name: string;
  category: string;
  site: string;
  leadTime: string;
}

const SAMPLES: readonly Sample[] = [
  {
    id: 'plumb',
    name: 'ООО «Сантех Опт»',
    category: 'Сантехника',
    site: 'santeh-opt.test',
    leadTime: '10 рабочих дней',
  },
  {
    id: 'textile',
    name: 'ИП Ткани Севера',
    category: 'Текстиль',
    site: 'https://tkani-sever.test/',
    leadTime: 'от 3 до 5 дней',
  },
];

/** Карточка, в которую дозаполнение записало сайт и срок с пометками. */
function webFilledCard(sample: Sample): SupplierCard {
  return {
    id: sample.id,
    name: sample.name,
    status: 'new',
    contacts: [],
    supplies: { categories: [sample.category], brands: [], regions: [] },
    terms: { leadTime: sample.leadTime },
    notes: [],
    website: sample.site,
    webMarks: [
      {
        field: 'website',
        value: sample.site,
        url: `https://${sample.id}.test/`,
        checkedAt: CHECKED_AT,
      },
      {
        field: 'leadTime',
        value: sample.leadTime,
        url: `https://${sample.id}.test/delivery`,
        checkedAt: CHECKED_AT,
      },
    ],
  };
}

function candidateOf(card: SupplierCard): SupplierCandidate {
  return candidateOfCard(card, 1, { value: null }, [], undefined, NOW);
}

function entryOf(card: SupplierCard): ShortlistEntry {
  const merged = mergeCandidates(
    [{ source: 'knowledge', status: 'ok', candidates: [candidateOf(card)] }],
    { limit: 10, externalId: (name) => `ext-${name}` },
  );
  const entry = merged.entries[0];
  if (entry === undefined) throw new Error('строки нет');
  return entry;
}

function proposalOf(entries: ShortlistEntry[]): ShortlistProposal {
  return {
    requestId: 'req-1',
    version: 'v1',
    createdAt: NOW.toISOString(),
    managerThreadId: 'thread-1',
    entries,
    truncated: 0,
    sources: [],
  };
}

/** Ячейка листа по заголовку колонки в строке `row`. */
function cell(sheet: TableSheet | undefined, column: string, row = 0): TableCell | undefined {
  if (sheet === undefined) throw new Error('листа нет');
  const index = sheet.columns.indexOf(column);
  expect(index).toBeGreaterThanOrEqual(0);
  return sheet.rows[row]?.[index];
}

/** Человек правит сайт и срок той же формой, что и чат (`applyFieldsToCard`). */
function editedByHuman(card: SupplierCard, fields: { website?: string; leadTime?: string }) {
  return applyFieldsToCard(
    card,
    {
      ...(fields.website === undefined ? {} : { website: fields.website }),
      ...(fields.leadTime === undefined ? {} : { terms: { leadTime: fields.leadTime } }),
    },
    { userId: 'employee-1', nowIso: NOW.toISOString(), source: 'chat' },
  );
}

describe('patch-172: пометка у сайта и срока карточки из интернета', () => {
  for (const sample of SAMPLES) {
    describe(sample.category, () => {
      const card = webFilledCard(sample);

      test('кандидат и строка шорт-листа несут пометку; схема записи её сохраняет', () => {
        expect(candidateOf(card).cardWebMarks).toEqual(['website', 'leadTime']);
        const entry = entryOf(card);
        expect(entry.cardWebMarks).toEqual(['website', 'leadTime']);
        const saved = shortlistProposalSchema.parse(
          JSON.parse(JSON.stringify(proposalOf([entry]))),
        );
        expect(saved.entries[0]?.cardWebMarks).toEqual(['website', 'leadTime']);
      });

      test('сообщение, текст для модели и строки поля - с пометкой', () => {
        const entry = entryOf(card);
        expect(leadTimeText(entry)).toBe(`${sample.leadTime} ${NOTE}`);
        expect(siteOf(entry)?.text.endsWith(NOTE)).toBe(true);
        // Ссылка остаётся ссылкой: пометка только в тексте.
        expect(siteOf(entry)?.url?.includes(NOTE)).not.toBe(true);
        const shown = showSuppliers([entry], 0, false);
        expect(shown.text).toContain(`Срок: ${sample.leadTime} ${NOTE}`);
        expect(shown.modelText).toContain(`${sample.leadTime} ${NOTE}`);
        const siteLine = shown.text.split('\n').find((line) => line.includes('Сайт'));
        expect(siteLine).toContain(NOTE);
      });

      test('проверенный сайт карточки - тоже с пометкой (открывается и не открывается)', () => {
        const entry = entryOf(card);
        const url = `https://${sample.site.replace(/^https:\/\//u, '').replace(/\/$/u, '')}`;
        const ok = siteOf({
          ...entry,
          siteCheck: { status: 'ok', url, origin: 'card', checkedAt: CHECKED_AT },
        });
        expect(ok?.text).toBe(`${url} ${NOTE}`);
        const broken = siteOf({
          ...entry,
          siteCheck: { status: 'broken', url, origin: 'card', checkedAt: CHECKED_AT },
        });
        expect(broken?.text).toContain(`${sample.site} ${NOTE}`);
        expect(broken?.text).toContain(SITE_BROKEN_NOTE);
      });

      test('файл шорт-листа и файл карточек - с пометкой, страницей и датой', () => {
        const entry = entryOf(card);
        const [list] = buildShortlistSheets(proposalOf([entry]));
        expect(cell(list, 'Срок')).toBe(`${sample.leadTime} ${NOTE}`);
        expect(String(cell(list, 'Сайт'))).toContain(NOTE);
        const cards = buildShortlistCardsSheet([card]);
        expect(cell(cards, 'Сайт')).toBe(
          `${sample.site} (${WEB_FILL_NOTE}: https://${sample.id}.test/, 2026-12-12)`,
        );
        expect(cell(cards, 'Срок')).toBe(
          `${sample.leadTime} (${WEB_FILL_NOTE}: https://${sample.id}.test/delivery, 2026-12-12)`,
        );
      });

      test('досье: листы карточек и шорт-листа - с пометкой', () => {
        const entry = entryOf(card);
        const sheets = buildDossierSheets({
          proposal: proposalOf([entry]),
          label: null,
          cards: [card],
          web: undefined,
        });
        const texts = sheets.flatMap((sheet) => sheet.rows.flat()).map(String);
        expect(texts.filter((text) => text.startsWith(`${sample.leadTime} (`))).toEqual([
          `${sample.leadTime} (${WEB_FILL_NOTE}: https://${sample.id}.test/delivery, 2026-12-12)`,
          `${sample.leadTime} ${NOTE}`,
        ]);
        // Пятое место - «Почему в списке»: срок из интернета и там с пометкой.
        expect(texts.filter((text) => text.includes(NOTE) || text.includes(`${WEB_FILL_NOTE}:`)))
          .toHaveLength(5);
      });

      test('факты сравнения и карточка для модели - с признаком', () => {
        const { facts } = buildCompareFacts([entryOf(card)]);
        expect(facts.candidates[0]?.unverified).toEqual(['site', 'leadTime']);
        const view = cardViewForModel(card);
        expect(view.websiteNote).toBe(WEB_FILL_NOTE);
        expect(view.leadTimeNote).toBe(WEB_FILL_NOTE);
      });

      test('человек поправил срок: пометка срока пропала везде, у сайта осталась', () => {
        const edited = editedByHuman(card, { leadTime: `${sample.leadTime}, уточнено` });
        expect(edited.webMarks?.map((mark) => mark.field)).toEqual(['website']);
        const entry = entryOf(edited);
        expect(entry.cardWebMarks).toEqual(['website']);
        expect(leadTimeText(entry)).toBe(`${sample.leadTime}, уточнено`);
        expect(siteOf(entry)?.text.endsWith(NOTE)).toBe(true);
        expect(String(cell(buildShortlistCardsSheet([edited]), 'Срок'))).not.toContain(
          WEB_FILL_NOTE,
        );
        expect(buildCompareFacts([entry]).facts.candidates[0]?.unverified).toEqual(['site']);
        expect(cardViewForModel(edited).leadTimeNote).toBeUndefined();
      });

      test('человек подтвердил сайт тем же значением: пометка сайта пропала', () => {
        const edited = editedByHuman(card, { website: sample.site });
        const entry = entryOf(edited);
        expect(entry.cardWebMarks).toEqual(['leadTime']);
        expect(siteOf(entry)?.text).not.toContain(WEB_FILL_NOTE);
        expect(String(cell(buildShortlistCardsSheet([edited]), 'Сайт'))).toBe(sample.site);
        expect(cardViewForModel(edited).websiteNote).toBeUndefined();
      });

      test('значение изменено мимо формы (не равно пометке): пометки нет', () => {
        const changed: SupplierCard = { ...card, website: 'other-site.test', terms: {} };
        expect(candidateOf(changed).cardWebMarks).toBeUndefined();
        const entry = entryOf(changed);
        expect(siteOf(entry)?.text).not.toContain(WEB_FILL_NOTE);
        expect(buildShortlistCardsSheet([changed]).rows.flat().map(String).join(' ')).not
          .toContain(WEB_FILL_NOTE);
      });
    });
  }

  test('карточка без пометок: в показе пометки нет нигде', () => {
    const sample = SAMPLES[0];
    if (sample === undefined) throw new Error('нет образца');
    const { webMarks: _marks, ...plain } = webFilledCard(sample);
    const entry = entryOf(plain);
    expect(entry.cardWebMarks).toBeUndefined();
    expect(showSuppliers([entry], 0, false).text).not.toContain(WEB_FILL_NOTE);
    expect(buildCompareFacts([entry]).facts.candidates[0]?.unverified).toBeUndefined();
  });

  test('пометка идёт за значением: сайт и срок взяты у кандидата без пометки', () => {
    const [first, second] = SAMPLES;
    if (first === undefined || second === undefined) throw new Error('нет образца');
    const { webMarks: _marks, ...plain } = webFilledCard(first);
    // Тот же поставщик найден дважды (карточка и подсказка): первым - без пометок.
    const marked = { ...webFilledCard(first), website: first.site };
    const merged = mergeCandidates(
      [
        { source: 'knowledge', status: 'ok', candidates: [candidateOf(plain)] },
        { source: 'telegram', status: 'ok', candidates: [candidateOf(marked)] },
      ],
      { limit: 10, externalId: (name) => `ext-${name}` },
    );
    expect(merged.entries[0]?.cardWebMarks).toBeUndefined();
    expect(merged.entries[0]?.website).toBe(first.site);
  });

  test('срок не похож на срок: в строке его нет - и пометки нет', () => {
    const sample = SAMPLES[1];
    if (sample === undefined) throw new Error('нет образца');
    const card = webFilledCard(sample);
    const odd: SupplierCard = {
      ...card,
      terms: { leadTime: 'по договорённости' },
      webMarks: (card.webMarks ?? []).map((mark) =>
        mark.field === 'leadTime' ? { ...mark, value: 'по договорённости' } : mark,
      ),
    };
    const candidate = candidateOf(odd);
    expect(candidate.leadTime).toBeUndefined();
    expect(candidate.cardWebMarks).toEqual(['website']);
  });
});
