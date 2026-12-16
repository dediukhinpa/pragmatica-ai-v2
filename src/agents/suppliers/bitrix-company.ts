import { z } from 'zod';
import { defineTool, isDomainError, requirePort } from '@business-ai/core';
import { normalizeInn, type SupplierCard } from '../../kit/domain/supplier-card';
import { maskDigitSeries } from './card-view';
import type { BitrixCompanyCard, BitrixCompanyReader } from './bitrix-company-port';

export type {
  BitrixCompanyCard,
  BitrixCompanyFileField,
  BitrixCompanyFileLink,
  BitrixCompanyReader,
  BitrixRequisite,
} from './bitrix-company-port';
import type { SupplierCardsHost } from './deps';

/**
 * Юрлица и реквизиты поставщика из Битрикс24 «по требованию» (задача 201, решение владельца).
 * В момент вопроса код читает карточку компании по сохранённой связи (`bitrix_company_id`) и
 * сопоставляет с карточкой базы. ТОЛЬКО чтение: ничего не пишется ни в Битрикс, ни в нашу базу;
 * расхождения показываются оба, выбирает человек.
 */

const MODULE_NAME = 'карточки поставщиков';
/** Сколько реквизитов (юрлиц) компании показываем: у компании их обычно один-два. */
export const BITRIX_REQUISITES_MAX = 10;
/** Короче этого числа знаков название не сравнивается по вхождению (случайные совпадения). */
const MIN_NAME_PART = 4;

/** Расхождение значения: показываются оба варианта, ничего не выбирается и не записывается. */
export interface BitrixConflict {
  field: 'inn' | 'kpp' | 'ogrn' | 'legalName' | 'director';
  /** Значения нашей карточки (длинные цифры маскированы). */
  base: string[];
  /** Значения Битрикса (длинные цифры маскированы). */
  bitrix: string[];
}

const digits = (value: string | undefined): string => normalizeInn(value ?? '');
const fold = (value: string | undefined): string =>
  (value ?? '').toLowerCase().replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Список без пустых и повторов (сохраняя порядок). */
function unique(values: ReadonlyArray<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => (value ?? '') !== ''))];
}

/** Нет пересечения двух непустых наборов (по сравнимому виду значений) - это расхождение. */
function disjoint(base: string[], bitrix: string[], key: (value: string) => string): boolean {
  if (base.length === 0 || bitrix.length === 0) return false;
  const known = base.map(key);
  return !bitrix.some((value) => known.some((item) => sameKey(item, key(value))));
}

/** Равны, а для названий (с формой «ООО» и без неё) - одно содержится в другом. */
function sameKey(left: string, right: string): boolean {
  if (left === right) return true;
  return left.length >= MIN_NAME_PART && right.length >= MIN_NAME_PART
    && (left.includes(right) || right.includes(left)) && !/^\d+$/.test(left);
}

/**
 * Сравнить юридические сведения карточки базы и компании Битрикса. Расхождение - когда у обеих
 * сторон значение есть и общих нет. У ИНН сравниваются все юрлица карточки (`legalEntities`) и
 * все реквизиты компании: у поставщика бывает несколько юрлиц. Чистая функция.
 */
export function compareLegalData(card: SupplierCard, company: BitrixCompanyCard): BitrixConflict[] {
  const mask = (value: string): string => maskDigitSeries(value);
  const conflicts: BitrixConflict[] = [];
  const check = (
    field: BitrixConflict['field'],
    base: string[],
    bitrix: string[],
    key: (value: string) => string,
  ): void => {
    if (disjoint(base, bitrix, key)) {
      conflicts.push({ field, base: base.map(mask), bitrix: bitrix.map(mask) });
    }
  };
  const entities = card.legalEntities ?? [];
  const reqs = company.requisites;
  check(
    'inn',
    unique([card.inn, ...entities.map((entity) => entity.inn)]).map(digits),
    unique(reqs.map((req) => req.inn)).map(digits),
    digits,
  );
  check('kpp', unique([card.kpp]), unique(reqs.map((req) => req.kpp)), digits);
  check('ogrn', unique([card.ogrn]), unique(reqs.map((req) => req.ogrn)), digits);
  check(
    'legalName',
    unique([card.name, ...entities.map((entity) => entity.name)]),
    unique([company.title, ...reqs.map((req) => req.fullName)]),
    fold,
  );
  check('director', unique([card.directorName]), unique(reqs.map((req) => req.director)), fold);
  return conflicts;
}

/** Материалы компании из файловых полей Битрикса: подпись поля и ссылки (задача 211). */
const filesSchema = z.array(
  z.object({
    label: z.string(),
    links: z.array(z.object({ url: z.string(), name: z.string().optional() })),
  }),
);

const requisiteSchema = z.object({
  fullName: z.string().optional(),
  inn: z.string().optional(),
  kpp: z.string().optional(),
  ogrn: z.string().optional(),
  director: z.string().optional(),
});

/**
 * Прочитать компанию из Битрикс24 по связи карточки и показать юрлица и реквизиты. Читает
 * портал ровно в момент вопроса (два запроса: компания и её реквизиты); в базу ничего не пишет.
 */
export const readBitrixCompanyCard = defineTool<
  { supplierId: string },
  {
    status: 'ok' | 'not_in_bitrix' | 'supplier_not_found' | 'not_configured' | 'unavailable';
    message?: string | undefined;
    supplierName?: string | undefined;
    bitrix?:
      | { title: string; url?: string | undefined; legalEntities: z.infer<typeof requisiteSchema>[] }
      | undefined;
    conflicts?: BitrixConflict[] | undefined;
    files?: z.infer<typeof filesSchema> | undefined;
  },
  SupplierCardsHost
>({
  name: 'readBitrixCompanyCard',
  description:
    'Прочитать из Битрикс24 карточку компании поставщика (юрлица и реквизиты: полное название, ' +
    'ИНН, КПП, ОГРН, руководитель) по связи его карточки с Битриксом - в момент вопроса, ' +
    'только чтение. supplierId - id карточки базы (из findSupplierCard). not_in_bitrix - у ' +
    'поставщика нет компании в Битриксе (скажи так, не ищи сам). conflicts - где наша база и ' +
    'Битрикс расходятся: покажи ОБА варианта и не выбирай, ничего не записывай ни в базу, ни ' +
    'в Битрикс. Цифры в ответе маскированы: показывай как есть. unavailable - Битрикс ' +
    'недоступен, скажи об этом и ответь по базе. Вызывай, когда спрашивают про юрлица, ' +
    'реквизиты, ИНН поставщика «как в Битриксе», а также про материалы (презентация, ' +
    'портфолио, прайсы): files - файловые поля карточки компании, ссылки дай как есть ' +
    '(их открывают сотрудники с доступом к Битриксу). Нет files - файлов в Битриксе нет.',
  inputSchema: z.object({ supplierId: z.string().min(1) }),
  outputSchema: z.object({
    status: z.enum(['ok', 'not_in_bitrix', 'supplier_not_found', 'not_configured', 'unavailable']),
    message: z.string().optional(),
    supplierName: z.string().optional(),
    bitrix: z
      .object({
        title: z.string(),
        url: z.string().optional(),
        legalEntities: z.array(requisiteSchema),
      })
      .optional(),
    files: filesSchema.optional(),
    conflicts: z
      .array(
        z.object({
          field: z.enum(['inn', 'kpp', 'ogrn', 'legalName', 'director']),
          base: z.array(z.string()),
          bitrix: z.array(z.string()),
        }),
      )
      .optional(),
  }),
  async execute(input, host, context) {
    const deps = requirePort(host.supplierCards, MODULE_NAME);
    const card = await deps.suppliers.getCard(input.supplierId);
    if (card === null) return { status: 'supplier_not_found' };
    if (card.bitrixCompanyId === undefined) {
      return {
        status: 'not_in_bitrix',
        supplierName: card.name,
        message: 'У поставщика нет компании в Битрикс24 (связь не установлена).',
      };
    }
    const reader = deps.bitrixCompany;
    if (reader === undefined) {
      return {
        status: 'not_configured',
        supplierName: card.name,
        message: 'Битрикс24 не подключён: ответь по данным базы.',
      };
    }
    try {
      const company = await reader.read(card.bitrixCompanyId, context.signal);
      if (company === null) {
        return {
          status: 'not_in_bitrix',
          supplierName: card.name,
          message: 'Компания, на которую указывает связь, в Битриксе не найдена.',
        };
      }
      const conflicts = compareLegalData(card, company);
      const fieldNote = company.legalFieldFound
        ? undefined
        : 'Поле «Все юридические лица» в Битриксе не найдено: показаны только реквизиты.';
      const mask = (value: string | undefined): string | undefined =>
        value === undefined ? undefined : maskDigitSeries(value);
      return {
        status: 'ok',
        supplierName: card.name,
        ...(fieldNote === undefined ? {} : { message: fieldNote }),
        bitrix: {
          title: company.title,
          ...(company.url === undefined ? {} : { url: company.url }),
          legalEntities: company.requisites.slice(0, BITRIX_REQUISITES_MAX).map((req) => ({
            ...(req.fullName === undefined ? {} : { fullName: req.fullName }),
            ...(mask(req.inn) === undefined ? {} : { inn: mask(req.inn) }),
            ...(mask(req.kpp) === undefined ? {} : { kpp: mask(req.kpp) }),
            ...(mask(req.ogrn) === undefined ? {} : { ogrn: mask(req.ogrn) }),
            ...(req.director === undefined ? {} : { director: req.director }),
          })),
        },
        ...(conflicts.length === 0 ? {} : { conflicts }),
        ...(company.files === undefined || company.files.length === 0
          ? {}
          : { files: company.files }),
      };
    } catch (error) {
      if (!isDomainError(error)) throw error;
      return {
        status: 'unavailable',
        supplierName: card.name,
        message: 'Битрикс24 сейчас недоступен: ответь по данным базы.',
      };
    }
  },
});
