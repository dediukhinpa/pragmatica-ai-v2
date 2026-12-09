import { z } from 'zod';
import {
  assertEmployeeChatTurn,
  defineTool,
  joinKey,
  requirePort,
  sha256HexSync,
  turnPredecessor,
} from '@business-ai/core';
import type { DocumentsDeps } from './agents/documents/deps';
import { pickFormFile } from './chat-form-file';
import { FORM_NOT_RECOGNIZED, convertedNote, refusalText } from './document-form-texts';
import {
  DocumentFormRefusedError,
  type FormField,
  type FormFields,
  type FormValue,
} from './document-forms-client';
import { deliverWithReport, maskLongNumbers, reportInstruction } from './fill-report';
import { scanLimits } from './form-scan';
import { isGrounded, readValueSources, replaceRequested, type ValueSources } from './value-sources';

/**
 * Заполнение любой формы, присланной в чат (п.11): docx, .doc, RTF, xlsx. Модель видит номера и
 * подписи полей (длинные номера скрыты), но не нынешние значения занятых полей. Каждое значение
 * сверяет код. Форма - файл сотрудника, а не наш документ, поэтому от включённых видов
 * документов (`DOCUMENTS_ENABLED_KINDS`) она не зависит и ни одного вида не включает.
 */

const FORM_EXTENSIONS = ['.docx', '.doc', '.rtf', '.xlsx'] as const;
/** Пределы сервиса документов. */
const MAX_VALUES = 300;
const MAX_VALUE_CHARS = 1000;
const MAX_LABEL_CHARS = 2000;

/** Почему поле не заполнено, словами сотрудника. */
const SKIP_TEXTS: Readonly<Record<string, string>> = {
  unknown_field: 'такого поля в файле нет',
  label_mismatch: 'номер поля не совпал с подписью',
  not_empty: 'поле уже заполнено, а прямой просьбы изменить его нет',
  duplicate: 'для поля передано несколько значений',
  empty_value: 'пустое значение',
  too_long: 'значение слишком длинное',
  bad_value: 'в значении есть недопустимые знаки',
  formula_like: 'значение похоже на формулу',
  not_in_list: 'такого варианта нет в списке поля',
  not_written: 'значение не удалось записать',
  not_confirmed: 'значения нет в сообщениях, карточке, КП и других файлах',
};

const STATUSES = [
  'ok',
  'sent',
  'no_file',
  'not_recognized',
  'nothing_filled',
  'refused',
] as const;

const publicField = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.string(),
  options: z.array(z.string()).optional(),
});

const fieldsInput = z.object({ fileName: z.string().trim().min(1).optional() });
const fieldsOutput = z.object({
  status: z.enum(STATUSES),
  fileName: z.string().optional(),
  fields: z.array(publicField).optional(),
  /** Уже заполненные поля: без значений. */
  occupied: z.array(publicField).optional(),
  incomplete: z.string().optional(),
  reason: z.string().optional(),
  message: z.string(),
});

/** Поле для модели: без нынешнего значения и длинных номеров. */
function publicOf({ id, label, kind, options }: FormField): z.infer<typeof publicField> {
  return {
    id,
    label: maskLongNumbers(label),
    kind,
    ...(options.length === 0 ? {} : { options: options.map(maskLongNumbers) }),
  };
}

/** Полей нет совсем: форма не распознана. */
const isUnrecognized = (form: FormFields): boolean =>
  form.fields.length === 0 && form.occupied.length === 0;

/** Показать поля присланной формы; файл не меняется. */
export const showFormFields = defineTool<
  z.infer<typeof fieldsInput>,
  z.infer<typeof fieldsOutput>,
  DocumentsDeps
>({
  name: 'showFormFields',
  description:
    'Показать поля формы, присланной в этот чат (docx, .doc, RTF, xlsx): fields - пустые, ' +
    'occupied - уже заполненные (без значений). Вызови перед fillForm и бери id и label ' +
    'отсюда. incomplete - чего в списке нет: скажи об этом. status not_recognized - поля не ' +
    'найдены: перескажи message, ничего не угадывай. Файл не меняется.',
  readsFile: true,
  inputSchema: fieldsInput,
  outputSchema: fieldsOutput,
  async execute(input, deps, context) {
    assertEmployeeChatTurn(context);
    const forms = requirePort(deps.documentForms, 'спецификации и формы');
    const picked = await pickFormFile(deps, context, input.fileName, FORM_EXTENSIONS);
    if (picked.kind !== 'file') return { status: 'no_file', message: picked.message };
    const { name, bytes } = picked.file;
    try {
      const form = await forms.formFields({ fileName: name, bytes, signal: context.signal });
      if (isUnrecognized(form)) return { status: 'not_recognized', message: FORM_NOT_RECOGNIZED };
      const incomplete = scanLimits(form);
      return {
        status: 'ok',
        fileName: name,
        fields: form.fields.map(publicOf),
        occupied: form.occupied.map(publicOf),
        ...(incomplete === undefined ? {} : { incomplete }),
        message:
          'Значения бери только из сообщений сотрудника, карточки, КП и других файлов чата. ' +
          'Чего нет, не придумывай: поле останется пустым. Заполненные поля не трогай без ' +
          'прямой просьбы сотрудника.',
      };
    } catch (error) {
      if (!(error instanceof DocumentFormRefusedError)) throw error;
      return { status: 'refused', reason: error.reason, message: refusalText(error.reason) };
    }
  },
});

const fillInput = z.object({
  fileName: z.string().trim().min(1).optional(),
  values: z
    .array(
      z.object({
        id: z.string().min(1),
        label: z.string().max(MAX_LABEL_CHARS),
        value: z.string().trim().min(1).max(MAX_VALUE_CHARS),
      }),
    )
    .min(1)
    .max(MAX_VALUES),
  /** Откуда ещё взяты значения: карточка поставщика и КП по заявке. */
  supplierId: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
});
type FillInput = z.infer<typeof fillInput>;

const skippedSchema = z.object({ id: z.string(), label: z.string(), reason: z.string() });
const fillOutput = z.object({
  status: z.enum(STATUSES),
  fileName: z.string().optional(),
  skipped: z.array(skippedSchema).optional(),
  reason: z.string().optional(),
  message: z.string(),
});
type Skipped = z.infer<typeof skippedSchema>;

/**
 * Что можно записать: номер совпал с подписью, значение есть в источниках, занятое поле просили
 * заменить. Сервис потом сверит номер и подпись ещё раз, уже при записи.
 */
function acceptValues(
  input: FillInput,
  form: FormFields,
  sources: ValueSources,
): { accepted: FormValue[]; skipped: Skipped[] } {
  const accepted: FormValue[] = [];
  const skipped: Skipped[] = [];
  const open = new Map(form.fields.map((field) => [field.id, field]));
  const occupied = new Map(form.occupied.map((field) => [field.id, field]));
  for (const { id, label, value } of input.values) {
    const taken = occupied.get(id);
    const field = open.get(id) ?? taken;
    const skip = (reason: string): void => {
      skipped.push({ id, label: maskLongNumbers(field?.label ?? label), reason });
    };
    if (field === undefined) skip('unknown_field');
    else if (maskLongNumbers(field.label) !== maskLongNumbers(label)) skip('label_mismatch');
    else if (!isGrounded(value, sources)) skip('not_confirmed');
    else if (taken !== undefined && !replaceRequested(value, taken, sources)) skip('not_empty');
    else {
      const replace = taken === undefined ? {} : { replaceCurrent: taken.current };
      accepted.push({ id, label: field.label, value, ...replace });
    }
  }
  return { accepted, skipped };
}

/** Незаполненное с причиной: строки для списка и для модели. */
function skipLines(skipped: readonly Skipped[]): string[] {
  return skipped.map(({ label, reason }) => `«${label}»: ${SKIP_TEXTS[reason] ?? reason}`);
}

/** Заполнить присланную форму и отправить копию со списком. */
export const fillForm = defineTool<FillInput, z.infer<typeof fillOutput>, DocumentsDeps>({
  name: 'fillForm',
  description:
    'Заполнить форму, присланную в этот чат, и отправить копию сотруднику. values - id и label ' +
    'точно из showFormFields и значение из сообщений сотрудника, карточки поставщика ' +
    '(supplierId), КП по заявке (requestId и supplierId) или другого файла чата: код сверит ' +
    'каждое. Заполненное поле меняется, только если сотрудник в одном сообщении просит ' +
    'заменить это поле и называет новое значение. Передай все значения одним вызовом. Что не ' +
    'записано и почему - в skipped. Если status не sent, перескажи message.',
  readsFile: true,
  sideEffect: true,
  replay: 'confirm',
  inputSchema: fillInput,
  outputSchema: fillOutput,
  // Новый присланный файл - новая операция (id файлов чата), и так же новая реплика сотрудника:
  // без хода та же форма с теми же значениями уходила один раз, дальше кэш молча отвечал
  // «отправлено». Повтор того же хода (ретрай, возобновление) файл не дублирует.
  idempotencyPredecessor: async (_input, deps, threadId, turnNumber) =>
    joinKey(
      (deps.botFiles?.recent(threadId) ?? []).map((file) => file.fileId).join(','),
      turnPredecessor(threadId, turnNumber),
    ),
  async execute(input, deps, context) {
    assertEmployeeChatTurn(context);
    const forms = requirePort(deps.documentForms, 'спецификации и формы');
    const picked = await pickFormFile(deps, context, input.fileName, FORM_EXTENSIONS);
    if (picked.kind !== 'file') return { status: 'no_file', message: picked.message };
    const source = {
      fileName: picked.file.name,
      bytes: picked.file.bytes,
      signal: context.signal,
    };
    try {
      const form = await forms.formFields(source);
      if (isUnrecognized(form)) return { status: 'not_recognized', message: FORM_NOT_RECOGNIZED };
      const sources = await readValueSources(deps, context, input, picked.sameNames);
      const { accepted, skipped } = acceptValues(input, form, sources);
      const result =
        accepted.length === 0 ? undefined : await forms.fillForm({ ...source, values: accepted });
      const rejected = [
        ...skipped,
        ...(result?.skipped ?? []).map((item) => ({ ...item, label: maskLongNumbers(item.label) })),
      ];
      const file = result?.file;
      if (result === undefined || file === undefined) {
        return {
          status: 'nothing_filled',
          skipped: rejected,
          message:
            `Не записано ни одно поле, файл не отправлен. ${skipLines(rejected).join('; ')}. ` +
            'Скажи об этом сотруднику и спроси недостающее, не придумывай значения.',
        };
      }
      const report = {
        fileName: file.fileName,
        filled: result.filled,
        remaining: result.remaining,
        incomplete: scanLimits(result),
        notes: [
          ...skipLines(rejected).map((line) => `не записано ${line}`),
          ...convertedNote(result.convertedFrom),
        ],
      };
      // patch-147: в режиме reply список не уходит отдельно - он в message для ответа модели.
      const reported = await deliverWithReport({
        chat: deps.chat,
        enabled: deps.fillReport,
        mode: deps.fillReportMode,
        log: deps.log,
        employeeThreadId: context.threadId,
        fileThreadId: context.threadId,
        file: { name: file.fileName, mimeType: file.mimeType, content: file.bytes },
        key: joinKey(
          'fill-form',
          picked.hash,
          sha256HexSync(JSON.stringify(input.values)),
          turnPredecessor(context.threadId, context.turnNumber),
        ),
        report,
      });
      return {
        status: 'sent',
        fileName: file.fileName,
        skipped: rejected,
        message:
          'Копия формы отправлена, исходный файл не менялся.' +
          reportInstruction(reported, report),
      };
    } catch (error) {
      if (!(error instanceof DocumentFormRefusedError)) throw error;
      return { status: 'refused', reason: error.reason, message: refusalText(error.reason) };
    }
  },
});
