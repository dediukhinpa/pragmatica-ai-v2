import { DomainError } from '@business-ai/core';
import type { DiskFile, FileChange, FileEntry, FileSource, KnowledgeHit } from '@business-ai/core';
import type { KnowledgeScope, KnowledgeSearch } from './kit/ports/knowledge-search.owned';
import type { SectionAwareKnowledge } from './knowledge-section';

/**
 * Закрытые для «Поиска поставщика» документы диска (решение владельца D10, 19.12): договоры,
 * реестры договоров, отчётность и «Маркетинговый бонус» бот не находит, не цитирует и не
 * открывает. Политика одна, по пути (id документа или источник фрагмента); применяется
 * обёртками над `knowledge` и `diskFiles` зависимостей агента заказов (`assembly/agents.ts`),
 * поэтому закрыты разом поиск по содержимому диска, поиск файлов, подсказки внутри заявки и
 * файлы в карточке поставщика. Индекс, монтирование реестра и права на диск не меняются;
 * агент договоров и NDA получает прежние источники и сверяется с реестром как раньше.
 * Конкретных имён поставщиков и сотрудников здесь нет.
 */

/** Папка диска целиком закрыта: реестры договоров (на любом уровне пути). */
export const CLOSED_ROOT_FOLDER = 'reestr';
/** Закрытые папки раздела закупок: на любом уровне пути (после нормализации, без регистра). */
export const CLOSED_FOLDER_NAMES: readonly string[] = [
  'договоры с поставщиками',
  'отчетность оз',
  'маркетинговый бонус',
];
/**
 * Слово «договор» в имени файла - целым словом в падежных формах («договора», «договоров»);
 * «договорная цена» не подходит. Латиница - для имён, набранных транслитом.
 */
const CONTRACT_WORD = new RegExp(
  '(?:^|[^а-яa-z])(?:договор(?:а|у|ом|е|ы|ов|ам|ами|ах)?|dogovor(?:a|y|om|e|ov|am|ami|ah)?)' +
    '(?:$|[^а-яa-z])',
  'u',
);
/** Начало закрытого имени папки: следом не буква («Отчетность ОЗ 2025» закрыто). */
const NOT_LETTER_NEXT = /^[^а-яa-z]/u;
/** Невидимые знаки, которыми можно «сломать» имя папки при сравнении. */
const INVISIBLE = /[\u200b-\u200f\u2060\ufeff\u00ad]/gu;
/** Диск в начале пути («K:»): не папка. */
const DRIVE_SEGMENT = /^[a-z]:$/u;
/** Расширение файла в конце имени. */
const EXTENSION = /\.[^./]{1,8}$/u;
/** Сколько документов запрашивается у базы знаний за один добор и потолок добора. */
const REFETCH_FACTOR = 3;
export const CLOSED_REFETCH_MAX = 600;

/**
 * Путь по сегментам: NFC, нижний регистр, ё как е, обратные слэши как прямые, пробелы схлопнуты,
 * хвостовые точки и пробелы сегмента сняты (так Windows читает «reestr.»), «.» убраны, «..»
 * поднимают на уровень выше, диск в начале отброшен.
 */
export function normalizedSegments(path: string): string[] {
  const text = path
    .normalize('NFC')
    .replace(INVISIBLE, '')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replaceAll('\\', '/');
  const result: string[] = [];
  for (const raw of text.split('/')) {
    if (raw.trim() === '..') {
      result.pop();
      continue;
    }
    const part = raw.replace(/\s+/gu, ' ').replace(/[. ]+$/u, '').trim();
    if (part === '') continue;
    if (result.length === 0 && DRIVE_SEGMENT.test(part)) continue;
    result.push(part);
  }
  return result;
}

/** Сегмент - закрытая папка раздела закупок (точно или с неалфавитным продолжением). */
function isClosedFolderName(segment: string): boolean {
  return CLOSED_FOLDER_NAMES.some(
    (name) =>
      segment === name ||
      (segment.startsWith(name) && NOT_LETTER_NEXT.test(segment.slice(name.length))),
  );
}

/**
 * Закрыт ли документ для «Поиска поставщика»: любой сегмент пути - `reestr` или закрытая папка
 * закупок, либо в имени файла есть слово «договор». Пустой путь и id без пути (`mail:…`,
 * заметки) не закрыты.
 */
export function isClosedForSupplierSearch(path: string | null | undefined): boolean {
  if (path === undefined || path === null || path === '') return false;
  const segments = normalizedSegments(path);
  if (segments.some((segment) => segment === CLOSED_ROOT_FOLDER || isClosedFolderName(segment))) {
    return true;
  }
  const file = segments.at(-1);
  if (file === undefined) return false;
  return CONTRACT_WORD.test(file.replace(EXTENSION, ''));
}

/** Порт знаний, который умеет отдать источник (путь) документов; нужен для отсева по нему. */
export interface SourceAwareKnowledge extends KnowledgeSearch, SectionAwareKnowledge {
  sourcesOf?(documentIds: readonly string[]): Promise<Map<string, string>>;
}

/**
 * База знаний без закрытых документов. Закрытость определяют id документа И его источник
 * (столбец `source`). Отсев идёт до обрезки по лимиту: если закрытые документы заняли выдачу,
 * запрос повторяется с большим числом документов, пока не наберётся лимит разрешённых, выдача
 * не кончится или не будет достигнут потолок {@link CLOSED_REFETCH_MAX}.
 */
export function closeKnowledgeForSupplierSearch(inner: SourceAwareKnowledge): KnowledgeSearch {
  const allowed = async (hits: readonly KnowledgeHit[]): Promise<KnowledgeHit[]> => {
    const open = hits.filter((hit) => !isClosedForSupplierSearch(hit.documentId));
    if (open.length === 0 || inner.sourcesOf === undefined) return open;
    const sources = await inner.sourcesOf(open.map((hit) => hit.documentId));
    return open.filter((hit) => !isClosedForSupplierSearch(sources.get(hit.documentId)));
  };
  const wrapped: SourceAwareKnowledge = {
    async search(query: string, limit: number, scope?: KnowledgeScope): Promise<KnowledgeHit[]> {
      let want = limit;
      let previous = -1;
      for (;;) {
        const hits = await inner.search(query, want, scope);
        const open = await allowed(hits);
        const exhausted = hits.length <= previous || hits.length < want;
        if (open.length >= limit || exhausted || want >= CLOSED_REFETCH_MAX) {
          return open.slice(0, limit);
        }
        previous = hits.length;
        want = Math.min(want * REFETCH_FACTOR, CLOSED_REFETCH_MAX);
      }
    },
  };
  const supplierIdsOf = inner.supplierIdsOf?.bind(inner);
  if (supplierIdsOf !== undefined) {
    wrapped.supplierIdsOf = async (ids) =>
      supplierIdsOf(ids.filter((id) => !isClosedForSupplierSearch(id)));
  }
  const sectionOf = inner.sectionOf?.bind(inner);
  if (sectionOf !== undefined) {
    // Раздел закрытого файла не отдаётся (хиты закрытых уже отсеяны, здесь вторая защита).
    wrapped.sectionOf = async (id, snippet) =>
      isClosedForSupplierSearch(id) ? undefined : sectionOf(id, snippet);
  }
  return wrapped;
}

/** Ошибка чтения закрытого файла: для вызывающего его «нет». */
function closedFile(): DomainError {
  return new DomainError('not_found', 'Файл не найден.');
}

/**
 * Файловый источник без закрытых файлов: в списке, `stat`, изменениях их нет, `read` и
 * `openFile` отвечают «не найден». Остальное - как у исходного источника.
 */
export function closeFilesForSupplierSearch(inner: FileSource): FileSource {
  const open = (entry: FileEntry): boolean => !isClosedForSupplierSearch(entry.path);
  const source: FileSource = {
    list: async () => (await inner.list()).filter(open),
    stat: async (path: string): Promise<FileEntry | null> =>
      isClosedForSupplierSearch(path) ? null : inner.stat(path),
    read: async (path: string): Promise<Uint8Array> => {
      if (isClosedForSupplierSearch(path)) throw closedFile();
      return inner.read(path);
    },
    changesSince: async (known: FileEntry[]): Promise<FileChange[]> =>
      (await inner.changesSince(known)).filter((change) => open(change.entry)),
  };
  const openFile = inner.openFile?.bind(inner);
  if (openFile !== undefined) {
    source.openFile = async (path: string): Promise<DiskFile> => {
      if (isClosedForSupplierSearch(path)) throw closedFile();
      return openFile(path);
    };
  }
  return source;
}
