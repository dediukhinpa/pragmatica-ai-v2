import type { AgentDeclaration, AnyToolDefinition, FileSource } from '@business-ai/core';
import { isSecretFilePath, normalizeFileText } from './secret-file-guard';
import type { SupplierCard } from './kit/domain/supplier-card';

/**
 * Файлы поставщика с диска документов в карточке (срочная задача 210). `supplier_materials` на
 * бою пуста, а презентации и прайсы лежат на диске. Схема таблицы допускает только виды
 * «презентация» и «портфолио», поэтому в базу ничего не пишется: при показе карточки
 * (`findSupplierCard`) к её описанию дописывается список файлов, подобранных по названию.
 *
 * Привязка только однозначная: в имени папки или файла (без расширения и слов-видов) остаются
 * ровно слова названия поставщика (или его юрлица), либо в пути стоит его ИНН целым числом.
 * «Атлас» не цепляет «Атлас Групп каталог»: лишнее слово - другая компания. Файлы с секретом в
 * имени или пути не показываются. Конкретных поставщиков и имён в коде нет.
 */

/** Инструмент показа карточки, к описанию которого дописываются файлы. */
export const DISK_MATERIALS_TARGET_TOOL = 'findSupplierCard';
/** Событие журнала: список диска не прочитан (карточка показана без файлов). */
export const DISK_MATERIALS_FAILED_EVENT = 'supplier_disk_materials_failed';
/** Сколько файлов показывается у карточки; остальные - числом. */
export const DISK_MATERIALS_MAX_FILES = 10;
/** Сколько карточек ответа дополняется файлами. */
export const DISK_MATERIALS_MAX_CARDS = 10;
/** Список диска не перечитывается чаще, чем раз в это число миллисекунд. */
export const DISK_LIST_TTL_MS = 300_000;
/** Слова названия короче этого не считаются (предлоги, «и»). */
const MIN_WORD_CHARS = 2;
/** Название из меньшего числа букв не привязывается (слишком общее). */
const MIN_NAME_CHARS = 4;
/** Сколько букв с конца отбрасывается у длинного слова (падежи). */
const STEM_CUT = 2;
const STEM_CUT_FROM_LENGTH = 6;
/** ИНН юрлица (10) и ИП (12) цифр. */
const INN_LENGTHS: ReadonlySet<number> = new Set([10, 12]);
const DEFAULT_LABEL = 'K:';

/** Слова, не отличающие компанию: организационная форма и слова-виды файла. */
const NOISE_WORDS: ReadonlySet<string> = new Set([
  'ооо', 'оао', 'зао', 'пао', 'ао', 'ип', 'нпо', 'нпп', 'llc', 'ltd', 'inc', 'gmbh', 'co',
  'презентация', 'презентации', 'каталог', 'каталоги', 'прайс', 'прайслист', 'лист', 'портфолио',
  'price', 'list', 'catalog', 'catalogue', 'presentation', 'portfolio', 'файл', 'кп',
  'коммерческое', 'предложение', 'актуальный', 'актуальная', 'новый', 'новая', 'версия',
  'final', 'new', 'copy', 'копия',
]);

/** Вид файла и подпись в карточке; порядок - порядок показа. */
const KINDS = [
  {
    id: 'presentation',
    label: 'Презентация',
    words: /презентац|presentation/u,
    exts: ['pptx', 'ppt', 'odp', 'key'],
  },
  { id: 'portfolio', label: 'Портфолио', words: /портфолио|portfolio/u, exts: [] },
  { id: 'catalog', label: 'Каталог', words: /каталог|catalog/u, exts: [] },
  { id: 'price', label: 'Прайс', words: /прайс|price/u, exts: ['xlsx', 'xls', 'ods', 'csv'] },
] as const;
const OTHER_LABEL = 'Файл';

/** Нижний регистр, ё как е, ъ как ь (в названиях папок они смешаны). */
function fold(text: string): string {
  return normalizeFileText(text).replaceAll('ъ', 'ь');
}

function stemOf(word: string): string {
  return word.length >= STEM_CUT_FROM_LENGTH ? word.slice(0, word.length - STEM_CUT) : word;
}

/** Значимые слова (основы) названия без формы организации, слов-видов и чисел. */
function significantStems(text: string): string[] {
  const words = fold(text).split(/[^а-яa-z0-9]+/u);
  const stems = words
    .filter((w) => w.length >= MIN_WORD_CHARS && !NOISE_WORDS.has(w) && !/^\d+$/u.test(w))
    .map(stemOf);
  return [...new Set(stems)].sort();
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

/** Что нужно от карточки для привязки файлов. */
export type DiskCard = Pick<SupplierCard, 'name' | 'inn' | 'unclearName'> & {
  legalEntities?: readonly { name: string }[] | undefined;
};

interface CardsHost {
  supplierCards?: { suppliers: { getCard(id: string): Promise<SupplierCard | null> } };
}

/** Названия, по которым ищутся файлы: имя поставщика и его юрлица. */
function namesOf(card: DiskCard): string[][] {
  // Прежнее название переименованной карточки: папка на диске могла остаться старой.
  return [card.name, card.unclearName ?? '', ...(card.legalEntities ?? []).map((item) => item.name)]
    .map(significantStems)
    .filter((stems) => stems.join('').length >= MIN_NAME_CHARS);
}

/** ИНН целым числом в пути: между цифрами нет других цифр. */
function innInPath(inn: string | undefined, path: string): boolean {
  if (inn === undefined) return false;
  const digits = inn.replace(/\D/gu, '');
  if (!INN_LENGTHS.has(digits.length)) return false;
  const numbers: string[] = path.match(/\d+/gu) ?? [];
  return numbers.includes(digits);
}

/** Сегменты пути: папки целиком и имя файла без расширения. */
function segmentsOf(path: string): string[] {
  const parts = path.replaceAll('\\', '/').split('/').filter((part) => part !== '');
  const file = (parts.pop() ?? '').replace(/\.[^.]+$/u, '');
  return [...parts, file];
}

/** Файл диска, привязанный к поставщику, и его вид. */
export interface DiskMaterial {
  path: string;
  kind: string;
  rank: number;
}

function kindOf(path: string): { label: string; rank: number } {
  const name = fold(path.replaceAll('\\', '/').split('/').at(-1) ?? path);
  const ext = name.includes('.') ? (name.split('.').at(-1) ?? '') : '';
  const index = KINDS.findIndex((kind) => kind.words.test(name));
  const byExt = KINDS.findIndex((kind) => (kind.exts as readonly string[]).includes(ext));
  const at = index >= 0 ? index : byExt;
  return at >= 0
    ? { label: KINDS[at]?.label ?? OTHER_LABEL, rank: at }
    : { label: OTHER_LABEL, rank: KINDS.length };
}

/** Файлы диска, однозначно относящиеся к карточке (без секретных имён). */
export function diskMaterialsOf(paths: readonly string[], card: DiskCard): DiskMaterial[] {
  const names = namesOf(card);
  if (names.length === 0 && card.inn === undefined) return [];
  return paths
    .filter((path) => !isSecretFilePath(path))
    .filter(
      (path) =>
        innInPath(card.inn, path) ||
        segmentsOf(path).some((segment) => {
          const stems = significantStems(segment);
          return names.some((name) => sameSet(name, stems));
        }),
    )
    .map((path): DiskMaterial => {
      const { label, rank } = kindOf(path);
      return { path, kind: label, rank };
    })
    .sort(
      (a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path),
    );
}

/** Блок для описания карточки; пусто, если файлов нет. */
export function diskMaterialsText(
  materials: readonly DiskMaterial[],
  label: string = DEFAULT_LABEL,
): string {
  if (materials.length === 0) return '';
  const shown = materials.slice(0, DISK_MATERIALS_MAX_FILES);
  const lines = shown.map((m) => `- ${m.kind}: ${label}/${m.path.replaceAll('\\', '/')}`);
  const rest = materials.length - shown.length;
  return [
    'Файлы на диске (подобраны по названию поставщика, в карточке не записаны):',
    ...lines,
    ...(rest > 0 ? [`- и ещё ${rest}`] : []),
  ].join('\n');
}

export interface DiskMaterialsOptions {
  source: FileSource;
  label?: string | undefined;
  log?: ((event: string, fields?: Record<string, string | number>) => void) | undefined;
  now?: (() => number) | undefined;
}

interface CardsOutput {
  count: number;
  cards: Array<{ id: string; details?: string | undefined }>;
}

function isCardsOutput(value: unknown): value is CardsOutput {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { cards?: unknown }).cards)
  );
}

/**
 * Дописать файлы диска к описанию карточек в ответе `findSupplierCard`. Только чтение: базу не
 * пишет, ошибка чтения диска или карточки оставляет ответ без изменений.
 */
export function withSupplierDiskMaterials(
  declaration: AgentDeclaration,
  options: DiskMaterialsOptions,
): AgentDeclaration {
  if (!declaration.tools.some((tool) => tool.name === DISK_MATERIALS_TARGET_TOOL)) {
    return declaration;
  }
  const now = options.now ?? Date.now;
  let cached: { at: number; paths: string[] } | undefined;
  const pathsOf = async (): Promise<string[]> => {
    if (cached !== undefined && now() - cached.at < DISK_LIST_TTL_MS) return cached.paths;
    const paths = (await options.source.list()).map((entry) => entry.path);
    cached = { at: now(), paths };
    return paths;
  };
  const wrap = (tool: AnyToolDefinition): AnyToolDefinition => ({
    ...tool,
    execute: async (input, deps, context) => {
      const output: unknown = await tool.execute(input, deps, context);
      if (!isCardsOutput(output)) return output;
      try {
        const suppliers = (deps as CardsHost).supplierCards?.suppliers;
        if (suppliers === undefined) return output;
        const paths = await pathsOf();
        const cards = await Promise.all(
          output.cards.map(async (view, index) => {
            if (index >= DISK_MATERIALS_MAX_CARDS) return view;
            const card = await suppliers.getCard(view.id);
            if (card === null) return view;
            const text = diskMaterialsText(diskMaterialsOf(paths, card), options.label);
            if (text === '') return view;
            return { ...view, details: [view.details, text].filter(Boolean).join('\n\n') };
          }),
        );
        return { ...output, cards };
      } catch {
        options.log?.(DISK_MATERIALS_FAILED_EVENT);
        return output;
      }
    },
  });
  return {
    ...declaration,
    tools: declaration.tools.map((tool) =>
      tool.name === DISK_MATERIALS_TARGET_TOOL ? wrap(tool) : tool,
    ),
  };
}
