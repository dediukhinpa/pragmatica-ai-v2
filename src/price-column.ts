import { z } from 'zod';
import {
  chatThreadOf,
  defineTool,
  DomainError,
  extensionOf,
  stableHash,
  turnPredecessor,
} from '@business-ai/core';
import type { PricesDeps } from './agents/prices/deps';
import { openPriceSource } from './agents/prices/price-sources';
import { COLUMN_STATUSES, type PriceColumnClient } from './price-column-client';

/**
 * Новая колонка с пересчитанной ценой в прайсе сотрудника («добавь на каждой вкладке РРЦ с НДС =
 * цена × 1,7», 27.11). Правка цен меняет только существующие ячейки, поэтому агент отказывал.
 * Цены находит, умножает и пишет код; исходные ячейки, картинки и формулы не меняются.
 */

/** Название инструмента. */
export const PRICE_COLUMN_TOOL = 'addPriceColumn';
const XLSX_EXTENSION = '.xlsx';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MAX_FACTOR = 100;
const MAX_TITLE_CHARS = 100;
/** Длина короткого хэша в ключе операции. */
const KEY_HASH_CHARS = 16;

/** Абзац промпта: уточняет прежний запрет добавлять столбцы. */
export const PRICE_COLUMN_PROMPT = `

Новая колонка по прямой просьбе сотрудника («добавь столбец РРЦ = цена × 1,7»): вызови
${PRICE_COLUMN_TOOL}. Запрет добавлять столбцы и менять структуру файла к такой просьбе не
относится. Не отвечай, что добавить столбец нельзя, и не собирай вместо этого новый файл.
Коэффициент и название бери из просьбы, числа не считай. После отправки назови листы без новой
колонки и строки, где цена без НДС или НДС в заголовке не указан.
`;

const inputSchema = z.object({
  path: z.string().min(1),
  title: z.string().trim().min(1).max(MAX_TITLE_CHARS),
  factor: z.number().positive().max(MAX_FACTOR),
});
type Input = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  status: z.enum(['sent', 'nothing_added', 'not_xlsx']),
  delivered: z.boolean(),
  fileName: z.string().optional(),
  sheets: z.array(
    z.object({
      sheet: z.string(),
      status: z.enum(COLUMN_STATUSES),
      column: z.string(),
      written: z.number(),
      withoutVatRows: z.array(z.number()),
      vatUnknownRows: z.array(z.number()),
    }),
  ),
  message: z.string(),
});
type Output = z.infer<typeof outputSchema>;

/** Ключ операции: тот же файл, название и коэффициент - та же отправка. */
function columnKey(input: Input): string {
  const hash = stableHash([input.path, input.title, input.factor]).slice(0, KEY_HASH_CHARS);
  return `price-column:${hash}`;
}

/** Инструмент новой колонки поверх клиента сервиса документов. */
export function createAddPriceColumn(client: PriceColumnClient) {
  return defineTool<Input, Output, PricesDeps>({
    name: PRICE_COLUMN_TOOL,
    readsFile: true,
    sideEffect: true,
    description:
      'Добавить в xlsx-прайс сотрудника НОВУЮ колонку = цена × коэффициент на каждом листе и ' +
      'отправить файл сотруднику. Только по прямой просьбе сотрудника. path - идентификатор ' +
      'файла (listIntakeFiles или fileRef), title - название колонки, factor - коэффициент ' +
      '(«×1,7» = 1.7, «+20%» = 1.2). Код сам находит столбец «Цена», считает до копейки и ' +
      'пишет колонку справа; остальное в файле не меняется. В sheets итог по листам: ' +
      'no_prices - цен нет; several_price_columns - столбцов цены несколько, лист не менялся; ' +
      'column_exists - такая колонка уже есть. withoutVatRows - строки с ценой без НДС, ' +
      'vatUnknownRows - НДС в заголовке не указан: назовите их сотруднику.',
    inputSchema,
    outputSchema,
    idempotencyKey: columnKey,
    // Ключ «на ход» (тред и реплика): повтор хода (ретрай, возобновление) не шлёт файл дважды,
    // а та же просьба в новой реплике - новая отправка. Без хода ключ жил в общем хранилище весь
    // срок хранения: тот же файл с той же просьбой (присланный заново, те же байты - тот же путь)
    // молча получал из кэша «отправлено» без файла.
    idempotencyPredecessor: async (_input, _deps, threadId, turnNumber) =>
      turnPredecessor(threadId, turnNumber),
    async execute(input, deps, context) {
      const source = await openPriceSource(deps, input.path, context);
      if (extensionOf(source.name) !== XLSX_EXTENSION) {
        return {
          status: 'not_xlsx',
          delivered: false,
          sheets: [],
          message: 'Колонку можно добавить только в xlsx. Попросите файл в формате xlsx.',
        };
      }
      const result = await client.add({
        fileName: source.name,
        bytes: await source.read(),
        title: input.title,
        factor: input.factor,
      });
      if (result.bytes === undefined) {
        return {
          status: 'nothing_added',
          delivered: false,
          sheets: result.sheets,
          message: 'Колонка не добавлена, файл не отправлен: причины по листам в sheets.',
        };
      }
      const thread = deps.state === undefined ? null : await chatThreadOf(deps.state, context);
      try {
        await deps.chat.sendFile(
          thread ?? context.threadId,
          { name: source.name, mimeType: XLSX_MIME, content: result.bytes },
          `${columnKey(input)}:${turnPredecessor(context.threadId, context.turnNumber)}:file`,
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'неизвестная причина';
        throw new DomainError('external_failure', `Файл не доставлен: ${reason}.`, {
          retryable: true,
        });
      }
      const written = result.sheets.reduce((sum, item) => sum + item.written, 0);
      return {
        status: 'sent',
        delivered: true,
        fileName: source.name,
        sheets: result.sheets,
        message: `Файл с колонкой «${input.title}» уйдёт сотруднику, цен рассчитано: ${written}.`,
      };
    },
  });
}
