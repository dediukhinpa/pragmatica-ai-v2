import { z } from 'zod';
import { DOCUMENT_KINDS } from '../../kit/domain/models';
import { defineTool } from '@business-ai/core';
import {
  lookupInputShape,
  lookupOutputSchema,
  lookupSupplierInBase,
  runSupplierLookup,
} from '../suppliers/supplier-lookup';
import { lookupNameOf } from '../suppliers/supplier-lookup-offer';
import type { DocumentsDeps } from './deps';
import { disabledKindMessage } from './enabled-kinds';

/**
 * Поиск поставщика для агента «Подготовка документов» (этап 219). Предложение завести
 * карточку поставщика, которого нет в базе, делается только для договора (NDA тоже
 * `kind=contract`), и только если вид `contract` включён в `DOCUMENTS_ENABLED_KINDS`: по КП,
 * счёту и закрывающим карточку не предлагают.
 *
 * Ограничение держится на модели лишь отчасти. Вид документа в момент поиска код не знает
 * (поиск идёт до сборки), поэтому его называет модель, и назвать `contract` для счёта она
 * технически может; код этого не проверяет. Что делает код: при любом другом виде (и при
 * выключенном `contract`) предложение не регистрируется, ответ - `offer: 'not_offered'`, а
 * `recordSupplierLookupDecision` по такому поиску вернёт `not_asked`, то есть карточка без
 * зарегистрированного вопроса не создаётся. Карточка в любом случае создаётся только после
 * явного «да» сотрудника.
 */

/** Вид документа, для которого предлагают завести карточку. */
const OFFER_KIND = 'contract';

/**
 * Вопрос о карточке в агенте документов (решение владельца 08.12): он задаётся после выдачи
 * файла с маркерами и обещает пересборку, чтобы сотрудник прислал реквизиты.
 */
export function documentsOfferQuestion(name: string): string {
  return (
    `Добавить «${lookupNameOf(name)}» в базу? Пришлите реквизиты - впишу в карточку и ` +
    'пересоберу документ.'
  );
}

/** Что делать модели, когда поставщика нет в базе: сначала файл, потом вопрос. */
const DOCUMENT_FIRST_MESSAGE =
  'Поставщика нет в базе. Сначала собери и выдай документ (prepareSupplierDocument с ' +
  'supplierName - название со слов сотрудника; реквизиты - маркеры), потом в конце сообщения ' +
  'задай question дословно. «Да» с реквизитами - recordSupplierLookupDecision (decision=create ' +
  'с реквизитами), затем пересобери документ с новой карточкой и выдай заново; «нет» - ' +
  'ничего не делай.';

const inputSchema = z.object({
  ...lookupInputShape,
  /** Вид документа, который готовится в этом ходе. */
  documentKind: z.enum(DOCUMENT_KINDS),
});
type Input = z.infer<typeof inputSchema>;

/** Найти поставщика в общей базе; предложение завести карточку - только для договора. */
export const lookupSupplierInBaseForDocuments = defineTool<
  Input,
  z.infer<typeof lookupOutputSchema>,
  DocumentsDeps
>({
  name: lookupSupplierInBase.name,
  description:
    lookupSupplierInBase.description +
    ' documentKind - вид документа, который готовишь (contract - договор или NDA, ' +
    'commercial_offer, invoice, closing). Вопрос о добавлении поставщика возвращается только ' +
    'для договора (documentKind=contract); для других документов предложение не делается ' +
    '(offer=not_offered) - не спрашивай.',
  inputSchema,
  outputSchema: lookupOutputSchema,
  async execute({ documentKind, ...query }, host, context) {
    // Предложение - только для договора и только когда договоры вообще готовятся.
    const offerAllowed =
      documentKind === OFFER_KIND && disabledKindMessage(host, OFFER_KIND) === undefined;
    const result = await runSupplierLookup(query, host, context, offerAllowed);
    if (result.question === undefined || query.name === undefined) return result;
    // Вопрос - после выдачи файла: документ от ответа не зависит (решение владельца 08.12).
    return {
      ...result,
      message: DOCUMENT_FIRST_MESSAGE,
      question: documentsOfferQuestion(query.name),
    };
  },
});
