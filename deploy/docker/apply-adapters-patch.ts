/**
 * Применяет к пакету `@business-ai/adapters` из базового образа ту же правку, что лежит в
 * `patches/` (правка `bun patch` пакета adapters 1.3.4): в образе проекта `bun install` не
 * выполняется (пакеты платформы приходят в базе), поэтому штатный `patchedDependencies` там не
 * действует. Правки: (1) `allowedButtons` дополнительно пропускает кнопку файла
 * `dfile:<16 hex>`; (2) .84f: диагностика `malformed` (событие `bitrix24_event_malformed_shape`:
 * только имена ключей и пути/коды ошибок, без значений) и терпимый разбор нажатия кнопки
 * `ONIMBOTV2COMMANDADD`, если строгая схема не прошла.
 *
 * Запуск: `bun run apply-adapters-patch.ts <каталог пакета>`. Версия пакета не 1.3.4 (и не её
 * сборка `1.3.4-dev.<хэш>`, как в боевой базе) или текст функции другой - ошибка (сборка образа
 * должна остановиться, а не выпустить образ без кнопок). Настоящая защита - точное совпадение
 * исходного текста `allowedButtons`, версия лишь отсекает заведомо чужие пакеты. Повторный запуск
 * безопасен.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const EXPECTED_VERSION = '1.3.4';
/** Сборки базового образа: `1.3.4-dev.<хэш коммита>`. */
const DEV_BUILD_PATTERN = /^1\.3\.4-dev\.[0-9a-z]+$/u;
const TARGET = 'src/bitrix24/outbound.ts';

export const OLD_TEXT =
  'export function allowedButtons(buttons: readonly ChatButton[] | undefined): ChatButton[] {\n' +
  '  return (buttons ?? []).filter((button) => button.id === NEW_DIALOG_BUTTON_ID);\n';
export const NEW_TEXT =
  'export function allowedButtons(buttons: readonly ChatButton[] | undefined): ChatButton[] {\n' +
  '  // Патч проекта (.79): помимо «Нового диалога» пропускается ТОЛЬКО кнопка файла диска\n' +
  '  // строгого вида `dfile:<16 hex>`; прочие кнопки (pick, rfq, scard) остаются скрытыми.\n' +
  '  const diskFile = /^dfile:[0-9a-f]{16}$/;\n' +
  '  return (buttons ?? []).filter(\n' +
  '    (button) => button.id === NEW_DIALOG_BUTTON_ID || diskFile.test(button.id),\n' +
  '  );\n';

/** Одна точная замена в файле пакета. */
export interface FilePatch {
  target: string;
  oldText: string;
  newText: string;
  /** Что сломалось, если старый текст не найден. */
  name: string;
}

const MAPPING = 'src/bitrix24/mapping.ts';
const POLLER = 'src/bitrix24/poller.ts';

export const MAPPING_OLD_TEXT =
  'function mapCommand(route: BotRoute, eventId: number, data: unknown): MappedEvent {\n' +
  '  const parsed = commandEventDataSchema.safeParse(data);\n' +
  "  if (!parsed.success) return { kind: 'ignored', reason: 'malformed' };\n" +
  '  const { command, chat, user } = parsed.data;\n';

export const MAPPING_NEW_TEXT = String.raw`
// Патч проекта (.84f): диагностика malformed без значений, терпимый разбор кнопки.
const SHAPE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const SHAPE_TYPE = /^[A-Z0-9_]{1,64}$/;
const SHAPE_WORD = /^[a-z_]{1,40}$/;
const SHAPE_MAX_KEYS = 40;
const SHAPE_MAX_ISSUES = 20;
const SHAPE_OTHER = '<other>';
const PROJECT_BUTTON = /^(?:dfile:[0-9a-f]{16}|newdialog)$/;
const FLAG_TRUE = ['Y', '1', 'TRUE'];
const FLAG_FALSE = ['N', '0', 'FALSE', ''];

function shapeName(key: string): string {
  return SHAPE_NAME.test(key) ? key : SHAPE_OTHER;
}

function shapeWord(value: unknown): string {
  return typeof value === 'string' && SHAPE_WORD.test(value) ? value : SHAPE_OTHER;
}

/** Имена ключей объекта; не объект - имя его типа. Значения не читаются. */
function shapeKeys(value: unknown): string {
  if (Array.isArray(value)) return '<array:' + value.length + '>';
  if (value === null) return '<null>';
  if (!isRecord(value)) return '<' + typeof value + '>';
  return Object.keys(value).slice(0, SHAPE_MAX_KEYS).map(shapeName).join(',');
}

function shapeIssues(issues: readonly unknown[], depth: number): string[] {
  const out: string[] = [];
  for (const raw of issues) {
    if (!isRecord(raw)) continue;
    const path = Array.isArray(raw.path)
      ? raw.path.map((part) => (typeof part === 'number' ? '#' : shapeName(String(part)))).join('.')
      : '';
    const code = shapeWord(raw.code);
    // expected/received читаются только у invalid_type: там это имена типов, не значения.
    const types =
      code === 'invalid_type'
        ? '(' + shapeWord(raw.expected) + '>' + shapeWord(raw.received) + ')'
        : '';
    out.push(path + ':' + code + types);
    if (code === 'invalid_union' && depth < 1 && Array.isArray(raw.unionErrors)) {
      for (const sub of raw.unionErrors) {
        if (isRecord(sub) && Array.isArray(sub.issues)) out.push(...shapeIssues(sub.issues, 1));
      }
    }
  }
  return out;
}

function issuesLine(error: unknown): string {
  const issues = isRecord(error) && Array.isArray(error.issues) ? error.issues : [];
  return shapeIssues(issues, 0).slice(0, SHAPE_MAX_ISSUES).join(';');
}

function typeLabel(value: unknown): string {
  if (typeof value === 'string') return SHAPE_TYPE.test(value) ? value : SHAPE_OTHER;
  return '<' + typeof value + '>';
}

/** Поля журнала bitrix24_event_malformed_shape для конверта, не прошедшего схему. */
export function describeEnvelopeShape(
  bot: string,
  raw: unknown,
  error: unknown,
): Record<string, string | number> {
  const rec = isRecord(raw) ? raw : {};
  return {
    bot,
    stage: 'envelope',
    eventType: typeLabel(rec.type),
    envelopeKeys: shapeKeys(raw),
    dataKeys: shapeKeys(rec.data),
    issues: issuesLine(error),
  };
}

/** Поля журнала bitrix24_event_malformed_shape для данных события, не прошедших схему. */
export function describeEventShape(
  bot: string,
  type: string,
  data: unknown,
): Record<string, string | number> {
  const schema = type === COMMAND_EVENT ? commandEventDataSchema : messageEventDataSchema;
  const parsed = schema.safeParse(data);
  const rec = isRecord(data) ? data : {};
  return {
    bot,
    stage: 'data',
    eventType: typeLabel(type),
    dataKeys: shapeKeys(data),
    messageKeys: shapeKeys(rec.message),
    commandKeys: shapeKeys(rec.command),
    chatKeys: shapeKeys(rec.chat),
    userKeys: shapeKeys(rec.user),
    issues: parsed.success ? '' : issuesLine(parsed.error),
  };
}

/** Булево из boolean, 0/1, "0"/"1", "Y"/"N", "true"/"false"; пусто - false; иначе null. */
function looseFlag(value: unknown): boolean | null {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (value === 1) return true;
  if (value === 0) return false;
  if (typeof value !== 'string') return null;
  const text = value.trim().toUpperCase();
  if (FLAG_TRUE.includes(text)) return true;
  if (FLAG_FALSE.includes(text)) return false;
  return null;
}

/**
 * chat нажатия: объект как есть; массив (так PHP отдаёт пустой объект) - первый объект с
 * dialogId внутри, иначе пустой объект (диалог - личный чат нажавшего). Прочее - null.
 */
function looseChat(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (!Array.isArray(value)) return null;
  const inner = value.find((item) => isRecord(item) && item.dialogId !== undefined);
  return isRecord(inner) ? inner : {};
}

/**
 * Терпимый разбор нажатия кнопки, когда строгая схема не прошла: контекст keyboard, команда
 * кнопок и params вида кнопки проекта. Права и тред проверяет обработчик проекта. Не
 * приводится - прежнее malformed.
 */
function looseButton(route: BotRoute, eventId: number, data: unknown): MappedEvent {
  const malformed: MappedEvent = { kind: 'ignored', reason: 'malformed' };
  if (!isRecord(data)) return malformed;
  const { command, user } = data;
  const chat = looseChat(data.chat);
  if (!isRecord(command) || chat === null || !isRecord(user)) return malformed;
  if (command.context !== KEYBOARD_CONTEXT) return malformed;
  if (typeof command.command !== 'string') return malformed;
  if (normalizeCommandName(command.command) !== buttonCommand()) return malformed;
  const params = command.params;
  if (typeof params !== 'string' && typeof params !== 'number') return malformed;
  const buttonId = String(params).trim();
  if (!PROJECT_BUTTON.test(buttonId)) return malformed;
  const rawUser = user.id;
  const userNumber =
    typeof rawUser === 'string' || typeof rawUser === 'number' ? positiveInt(rawUser) : null;
  if (userNumber === null) return malformed;
  // .84e: chat массивом без диалога (бой 22.12: Битрикс24 прислал chat массивом) - нажатие
  // из личного чата нажавшего; объект chat без dialogId - по-прежнему malformed.
  const arrayChat = Array.isArray(data.chat) && chat.dialogId === undefined;
  const rawDialog = arrayChat ? userNumber : chat.dialogId;
  if (typeof rawDialog !== 'string' && typeof rawDialog !== 'number') return malformed;
  const dialogId = String(rawDialog).trim();
  const rawType = arrayChat ? PRIVATE_CHAT_TYPE : chat.type;
  if (rawType !== undefined && rawType !== null && typeof rawType !== 'string') return malformed;
  const isBot = looseFlag(user.bot);
  if (dialogId === '' || isBot === null) return malformed;
  const userId = String(userNumber);
  if (isBot) return { kind: 'ignored', reason: 'bot' };
  if (!isPrivateDialog(rawType ?? undefined, dialogId, userId)) {
    return { kind: 'ignored', reason: 'group' };
  }
  const threadId = bindingThreadId({ botId: route.botKey, userId });
  const event: ChatEvent = {
    kind: 'button',
    threadId,
    userId,
    botId: route.botKey,
    buttonId,
  };
  return { kind: 'event', event, eventId, route, threadId, userId };
}

function mapCommand(route: BotRoute, eventId: number, data: unknown): MappedEvent {
  const parsed = commandEventDataSchema.safeParse(data);
  if (!parsed.success) return looseButton(route, eventId, data);
  const { command, chat, user } = parsed.data;
`;

export const POLLER_IMPORT_OLD =
  "import { mapEvent, type BotRoute, type MappedEvent } from './mapping';\n";
export const POLLER_IMPORT_NEW =
  'import {\n' +
  '  describeEnvelopeShape,\n' +
  '  describeEventShape,\n' +
  '  mapEvent,\n' +
  '  type BotRoute,\n' +
  '  type MappedEvent,\n' +
  "} from './mapping';\n";

export const POLLER_ENVELOPE_OLD =
  "          this.logger('bitrix24_event_ignored', { bot: route.botKey, reason: 'malformed' });\n";
export const POLLER_ENVELOPE_NEW =
  '          // Патч проекта (.84f): форма конверта без значений.\n' +
  "          this.logger('bitrix24_event_malformed_shape', {\n" +
  '            ...describeEnvelopeShape(route.botKey, raw, envelope.error),\n' +
  '          });\n' +
  POLLER_ENVELOPE_OLD;

export const POLLER_HANDLE_OLD =
  "      this.logger('bitrix24_event_ignored', { bot: route.botKey, reason: mapped.reason });\n";
export const POLLER_HANDLE_NEW =
  "      if (mapped.reason === 'malformed') {\n" +
  '        // Патч проекта (.84f): форма данных без значений.\n' +
  "        this.logger('bitrix24_event_malformed_shape', {\n" +
  '          ...describeEventShape(route.botKey, type, data),\n' +
  '        });\n' +
  '      }\n' +
  POLLER_HANDLE_OLD;

/** Все правки пакета в порядке применения. */
export const FILE_PATCHES: readonly FilePatch[] = [
  { target: TARGET, oldText: OLD_TEXT, newText: NEW_TEXT, name: 'allowedButtons (.79)' },
  { target: MAPPING, oldText: MAPPING_OLD_TEXT, newText: MAPPING_NEW_TEXT, name: 'mapCommand' },
  { target: POLLER, oldText: POLLER_IMPORT_OLD, newText: POLLER_IMPORT_NEW, name: 'импорт poller' },
  { target: POLLER, oldText: POLLER_ENVELOPE_OLD, newText: POLLER_ENVELOPE_NEW, name: 'конверт' },
  { target: POLLER, oldText: POLLER_HANDLE_OLD, newText: POLLER_HANDLE_NEW, name: 'handle' },
];

/** Применить одну правку к тексту; уже применённая не повторяется, чужой текст - ошибка. */
export function applyFilePatch(source: string, patch: FilePatch): string {
  if (source.includes(patch.newText)) return source;
  if (!source.includes(patch.oldText)) {
    throw new Error(`${patch.name} в пакете изменился: патч не применим, обновите патч`);
  }
  return source.replace(patch.oldText, () => patch.newText);
}

/** Результат правки текста outbound.ts; бросает, если файл не тот. */
export function patchOutbound(source: string): string {
  if (source.includes(NEW_TEXT)) return source;
  if (!source.includes(OLD_TEXT)) {
    throw new Error('allowedButtons в пакете изменился: патч .79 не применим, обновите патч');
  }
  return source.replace(OLD_TEXT, NEW_TEXT);
}

/** Версия пакета подходит: ровно 1.3.4 или её сборка `1.3.4-dev.<хэш>`. */
export function versionAccepted(version: string | undefined): boolean {
  return version === EXPECTED_VERSION || (version !== undefined && DEV_BUILD_PATTERN.test(version));
}

/** Применить правку к каталогу пакета; версия чужая или текст другой - ошибка. */
export function applyPatch(dir: string): void {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string };
  if (!versionAccepted(pkg.version)) {
    const got = pkg.version ?? '?';
    throw new Error(`версия @business-ai/adapters ${got}, ждали ${EXPECTED_VERSION}`);
  }
  // Сначала считаем все файлы, потом пишем: ошибка на любой правке не оставляет полупатча.
  const texts = new Map<string, string>();
  for (const patch of FILE_PATCHES) {
    const file = join(dir, patch.target);
    const current = texts.get(file) ?? readFileSync(file, 'utf8');
    texts.set(file, applyFilePatch(current, patch));
  }
  for (const [file, text] of texts) writeFileSync(file, text);
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (dir === undefined) throw new Error('не указан каталог пакета');
  applyPatch(dir);
}
