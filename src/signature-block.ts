import { CancelledError, type RenderedDocument } from '@business-ai/core';
import type { RenderData } from '@business-ai/core';
import type { DocumentsDeps } from './agents/documents/deps';
import { ownSignatoryForms, ownSignatoryOverrideOf } from './agents/documents/own-signatory';
import type { RenderedWithGaps } from './agents/documents/render-with-markers';
import { GAP_MARKER_PREFIX, gapMarker, type TemplateGap } from './agents/documents/template-fields';
import { contractTemplateByPath } from './agents/documents/template-registry';
import type { DealDocument } from './kit/domain/models';
import {
  OWN_ENTITY_CODE_BY_ALIAS,
  OWN_ENTITY_TITLES,
  shortPersonName,
} from './kit/domain/own-legal-entity';
import type { ContractAmender, SignatureBlockParty } from './kit/ports/contract-amender';

/**
 * Блок подписей под «Подписи Сторон» (решение владельца): часть шаблонов договоров и NDA кончается
 * этим заголовком, а дальше пусто. Блок добавляется в уже заполненный файл сервисом документов
 * (`/docx/signature-block`): сервис сам решает, есть ли блок, и берёт названия сторон из текста
 * документа. Здесь только значения: наша сторона - из записи юрлица шаблона, чужая - из
 * заполненных полей, чего нет - маркер и пропуск в сводке. Сбой сервиса документ не
 * останавливает: сотрудник получает файл и предупреждение.
 */

const DOCX_EXTENSION = '.docx';
/** ИНН индивидуального предпринимателя: 12 цифр. */
const PERSON_INN_LENGTH = 12;
const PERSON_POSITION = 'Индивидуальный предприниматель';
export const SIGNATURE_BLOCK_FAILED =
  'Блок подписей не проверен и не добавлен (сервис документов не ответил или устарел): ' +
  'проверьте, есть ли подписи в конце документа.';
/** «Фамилия И.О.» и «И.О. Фамилия»: в блоке пишем «И. О. Фамилия». */
const SURNAME_FIRST = /^(\p{Lu}[\p{Ll}-]+(?:-\p{Lu}\p{Ll}+)?) (\p{Lu})\.\s?(?:(\p{Lu})\.)?$/u;
const INITIALS_FIRST = /^(\p{Lu})\.\s?(?:(\p{Lu})\.\s?)?(\p{Lu}[\p{Ll}-]+(?:-\p{Lu}\p{Ll}+)?)$/u;

/** Пустые поля подписантов: метка пропуска и название для маркера и сводки. */
const FIELDS = {
  ownPosition: ['own_signatory_position', 'должность нашего подписанта'],
  ownSignatory: ['own_signatory_name', 'ФИО нашего подписанта'],
  seller: ['seller', 'наименование поставщика'],
  sellerPosition: ['seller_position', 'должность подписанта поставщика'],
  sellerSignatory: ['seller_directorName', 'ФИО подписанта поставщика'],
} as const satisfies Readonly<Record<string, readonly [string, string]>>;
type Field = keyof typeof FIELDS;

/** «Фамилия Имя Отчество» или с инициалами -> «И. О. Фамилия»; не разобрано - как есть. */
export function initialsFirst(name: string): string {
  const short = shortPersonName(name);
  const direct = SURNAME_FIRST.exec(short);
  const reversed = INITIALS_FIRST.exec(short);
  const [surname, first, second] = direct
    ? [direct[1], direct[2], direct[3]]
    : [reversed?.[3], reversed?.[1], reversed?.[2]];
  if (surname === undefined || first === undefined) return short;
  return `${first}. ${second === undefined ? '' : `${second}. `}${surname}`;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Значение или маркер; пустое попадает в список пропусков. */
function filled(value: string, field: Field, gaps: TemplateGap[]): string {
  if (value !== '' && !value.includes(GAP_MARKER_PREFIX)) return value;
  const [label, title] = FIELDS[field];
  const marker = gapMarker(title);
  gaps.push({ label, title, marker, question: `В блоке подписей не заполнено: ${title}.` });
  return value === '' ? marker : value;
}

/** Наша сторона: запись юрлица шаблона; подписант «только в этом договоре» главнее записи. */
async function ownParty(
  deps: DocumentsDeps,
  templatePath: string,
  document: DealDocument,
  gaps: TemplateGap[],
  signal: AbortSignal | undefined,
): Promise<SignatureBlockParty> {
  const registered = contractTemplateByPath(templatePath, deps.templatesPrefix ?? '');
  const code = registered && OWN_ENTITY_CODE_BY_ALIAS[registered.entity];
  const record =
    code === undefined || deps.ownRequisites === undefined
      ? null
      : ((await deps.ownEntities?.get(code)) ?? null);
  const title = code === undefined ? undefined : OWN_ENTITY_TITLES[code];
  // Без записи - название из документа, но только если это то же юрлицо, что и у шаблона.
  const fromDocument =
    title === undefined || document.buyer.toLowerCase().includes(title.toLowerCase())
      ? document.buyer
      : title;
  const override = ownSignatoryOverrideOf(document);
  const position = override?.position ?? record?.signatoryPosition ?? '';
  let signatory = record?.signatoryName ?? '';
  if (override !== undefined) {
    // Названный сотрудником может быть в косвенном падеже: тот же разбор, что и в тексте.
    const built = await ownSignatoryForms(
      deps,
      { signatoryName: override.name, signatoryPosition: position },
      () => signal?.aborted === true,
    );
    signatory = 'forms' in built ? built.forms.nominativeReversed : '';
  }
  return {
    name: record?.shortName ?? fromDocument,
    position: filled(position, 'ownPosition', gaps),
    signatory: filled(initialsFirst(signatory), 'ownSignatory', gaps),
  };
}

/** Чужая сторона: только то, что уже есть в заполненном документе. */
function counterparty(
  document: DealDocument,
  data: RenderData,
  gaps: TemplateGap[],
): SignatureBlockParty {
  const inn = text(document.requisites?.['inn']).replace(/\D/gu, '');
  const position =
    text(document.templateFields?.['seller_position']) ||
    (inn.length === PERSON_INN_LENGTH ? PERSON_POSITION : '');
  const signatory =
    text(document.requisites?.['directorName']) || text(data.fields['seller_directorName']);
  return {
    name: filled(text(data.fields['seller']) || document.seller.trim(), 'seller', gaps),
    position: filled(position, 'sellerPosition', gaps),
    signatory: filled(initialsFirst(signatory), 'sellerSignatory', gaps),
  };
}

/**
 * Добавить блок подписей в заполненный договор или NDA. Не договор, не docx или сервис не
 * подключён - без изменений. Заголовка нет или блок на месте - файл тот же и без новых пропусков.
 */
export async function withSignatureBlock(
  deps: DocumentsDeps,
  rendered: RenderedWithGaps,
  input: {
    templatePath: string;
    document: DealDocument;
    data: RenderData;
    /** Просьба убрать «М.П.» поставщика: в добавляемом блоке её тоже нет. */
    counterpartySeal: boolean;
  },
  signal?: AbortSignal,
): Promise<RenderedWithGaps> {
  const amender = deps.contractAmender;
  const file: RenderedDocument = rendered.file;
  if (
    input.document.kind !== 'contract' ||
    amender?.addSignatureBlock === undefined ||
    !file.name.toLowerCase().endsWith(DOCX_EXTENSION)
  ) {
    return rendered;
  }
  const blank: TemplateGap[] = [];
  try {
    const result = await amender.addSignatureBlock({
      bytes: file.content,
      own: await ownParty(deps, input.templatePath, input.document, blank, signal),
      counterparty: counterparty(input.document, input.data, blank),
      counterpartySeal: input.counterpartySeal,
      signal,
    });
    deps.log?.('signature_block', { headings: result.headings, added: result.added });
    if (result.added === 0) return rendered;
    const known = new Set(rendered.gaps.map((gap) => gap.label));
    return {
      ...rendered,
      file: { ...file, content: result.bytes },
      gaps: [...rendered.gaps, ...blank.filter((gap) => !known.has(gap.label))],
    };
  } catch (error) {
    if (error instanceof CancelledError || signal?.aborted === true) throw error;
    deps.log?.('signature_block_failed', {});
    return { ...rendered, warnings: [...rendered.warnings, SIGNATURE_BLOCK_FAILED] };
  }
}

/**
 * Добавит ли код блок подписей в этот шаблон: тогда «М.П.» поставщика, которой в шаблоне нет,
 * убирается в самом добавляемом блоке, а не считается отказом. Сбой - считаем, что не добавит.
 */
export async function templateLacksSignatureBlock(
  amender: ContractAmender,
  bytes: Uint8Array,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (amender.addSignatureBlock === undefined) return false;
  const party = { name: '-', position: '-', signatory: '-' };
  try {
    const result = await amender.addSignatureBlock({
      bytes,
      own: party,
      counterparty: party,
      counterpartySeal: false,
      signal,
    });
    return result.added > 0;
  } catch (error) {
    if (error instanceof CancelledError || signal?.aborted === true) throw error;
    return false;
  }
}
