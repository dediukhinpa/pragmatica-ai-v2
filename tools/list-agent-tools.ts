/**
 * Реестр инструментов агентов проекта для проверки сохранённых spec тредов (patch-199).
 * Печатает в stdout строки `агент<TAB>инструмент` (отсортированы, без повторов): объединение
 * наборов всех агентов со ВСЕМИ необязательными возможностями включёнными, плюс инструменты,
 * которые добавляет `restoreLegacyTools`. Только чтение, без сети и базы.
 * Запуск: `bun tools/list-agent-tools.ts`.
 */
import type { AgentDeclaration } from '@business-ai/core';
import { createDocumentsAgent } from '../src/agents/documents/declaration';
import { createOrderCalcAgent } from '../src/agents/order-calc/declaration';
import { createPricesAgent } from '../src/agents/prices/declaration';
import { createSiteExportAgent } from '../src/agents/site-export/declaration';
import { restoreLegacyTools } from '../src/legacy-tools';

const MODEL = 'registry-check';
const cards = { supplierCards: { greetingButtons: true, businessCardPhoto: true } };

const declarations: AgentDeclaration[] = [
  createPricesAgent({
    model: MODEL,
    monitoring: true,
    dataScript: true,
    priceEditFirst: true,
    priceEditDbWrite: true,
    priceTextBlocks: true,
    ...cards,
  }),
  createDocumentsAgent({
    model: MODEL,
    dataScript: true,
    chatAttachments: true,
    counterpartyAmend: true,
    ownRequisitesUpdate: true,
    specsForms: true,
    fillReport: true,
    ...cards,
  }),
  createOrderCalcAgent({
    model: MODEL,
    dataScript: true,
    handoffToPrices: true,
    intake: true,
    completeness: true,
    mailbox: true,
    dailyDigest: true,
    reminderReply: true,
    supplierMailProposals: true,
    shortlistPaging: true,
    supplierDiscovery: true,
    supplierExport: true,
    supplierFiles: true,
    ...cards,
  }),
  createSiteExportAgent({ model: MODEL, dataScript: true, ...cards }),
];

const lines = new Set<string>();
for (const declaration of restoreLegacyTools(declarations, {})) {
  for (const tool of declaration.tools) lines.add(`${declaration.id}\t${tool.name}`);
}
console.log([...lines].sort().join('\n'));
