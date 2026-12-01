import { CancelledError } from '@business-ai/core';
import type { ProducedFile, DocumentFormsClient } from './document-forms-client';
import { DocumentFormRefusedError } from './document-forms-client';

/** Пустые места готового файла: для списка «осталось» присланных договоров и форм (п.11). */

/** Места, которые код не заполняет, словами сотрудника. */
const UNSUPPORTED_TEXTS: Readonly<Record<string, string>> = {
  signature: 'места для подписи и печати',
  unlabelled: 'пустые места без подписи рядом',
  control: 'элементы управления, которые код не меняет',
  rich_text: 'ячейки с оформлением внутри текста',
  protected: 'защищённые места',
};

/** Почему список пустых мест неполный; `undefined` - показаны все. */
export function scanLimits(scan: {
  unsupported: Readonly<Record<string, number>>;
  truncated: boolean;
}): string | undefined {
  const parts = Object.entries(scan.unsupported)
    .filter(([, amount]) => amount > 0)
    .map(([kind, amount]) => `${UNSUPPORTED_TEXTS[kind] ?? 'прочие места'} - ${amount}`);
  const manual = parts.length === 0 ? [] : [`заполняются вручную: ${parts.join(', ')}`];
  const cut = scan.truncated ? ['файл большой, показаны не все поля'] : [];
  const all = [...manual, ...cut];
  return all.length === 0 ? undefined : `${all.join('; ')}.`;
}

/** Пустые места файла и то, насколько полон их список. */
export interface EmptyPlaces {
  labels: string[];
  incomplete: string | undefined;
}

/**
 * Найти пустые места готового файла. Сбой проверки документ не останавливает (он уже собран),
 * но и «пустых мест нет» из него не следует: список помечается неполным.
 */
export async function findEmptyPlaces(
  forms: DocumentFormsClient | undefined,
  file: ProducedFile,
  signal: AbortSignal | undefined,
): Promise<EmptyPlaces> {
  const unknown = (why: string): EmptyPlaces => ({
    labels: [],
    incomplete: `${why}, просмотрите файл целиком.`,
  });
  if (forms === undefined) return unknown('проверка пустых мест не подключена');
  try {
    const scan = await forms.formFields({ fileName: file.fileName, bytes: file.bytes, signal });
    return { labels: scan.fields.map((field) => field.label), incomplete: scanLimits(scan) };
  } catch (error) {
    if (error instanceof CancelledError || signal?.aborted === true) throw error;
    const outdated =
      error instanceof DocumentFormRefusedError && error.reason === 'service_outdated';
    return unknown(
      outdated ? 'сервис документов ещё не умеет искать пустые места' : 'проверка не выполнена',
    );
  }
}
