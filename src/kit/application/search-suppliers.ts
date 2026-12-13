import { z } from 'zod';
import { supplierSchema, type Supplier } from '../domain/models';
import type { SupplierRepository } from '../ports/repositories.owned';
import { defineTool } from '@business-ai/core';
import { cardsBySimilarName } from '../../agents/suppliers/supplier-near-name';

/** Лимит выдачи по умолчанию. */
const SEARCH_SUPPLIERS_DEFAULT_LIMIT = 10;
/** Максимальный лимит выдачи. */
const SEARCH_SUPPLIERS_MAX_LIMIT = 50;

interface SearchSuppliersInput {
  query: string;
  limit: number;
}
interface SearchSuppliersOutput {
  suppliers: Supplier[];
  didYouMean?: Array<{ id: string; name: string }> | undefined;
  message?: string | undefined;
}

/** Подсказка похожих названий (patch-178): вопрос сотруднику, а не найденный поставщик. */
const DID_YOU_MEAN_TEXT =
  'Поставщика с таким названием нет; есть похожие (didYouMean). Спроси сотрудника «вы имели ' +
  'в виду …?»; до его ответа ни один не используй и ничего по нему не записывай.';
/** Зависимости инструмента. */
export interface SearchSuppliersDeps {
  suppliers: SupplierRepository;
}

/** Образец инструмента: поиск поставщиков по названию. */
export const searchSuppliers = defineTool<
  SearchSuppliersInput,
  SearchSuppliersOutput,
  SearchSuppliersDeps
>({
  name: 'searchSuppliers',
  description:
    'Найти поставщиков по части названия. Ничего нет, но есть похожие (опечатка, падеж) - ' +
    'didYouMean: это только вопрос сотруднику.',
  inputSchema: z.object({
    query: z.string().min(1),
    limit: z
      .number()
      .int()
      .positive()
      .max(SEARCH_SUPPLIERS_MAX_LIMIT)
      .default(SEARCH_SUPPLIERS_DEFAULT_LIMIT),
  }),
  outputSchema: z.object({
    suppliers: z.array(supplierSchema),
    didYouMean: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
    message: z.string().optional(),
  }),
  async execute(input, deps) {
    const suppliers = await deps.suppliers.search(input.query, input.limit);
    if (suppliers.length > 0) return { suppliers };
    // Сбой обхода базы - прежний пустой ответ.
    const similar = await cardsBySimilarName(deps.suppliers, input.query).catch(() => []);
    if (similar.length === 0) return { suppliers };
    return {
      suppliers,
      didYouMean: similar.map((card) => ({ id: card.id, name: card.name })),
      message: DID_YOU_MEAN_TEXT,
    };
  },
});
