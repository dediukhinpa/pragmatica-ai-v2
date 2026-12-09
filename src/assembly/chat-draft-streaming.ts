import type { ChatChannel } from '@business-ai/core';

/**
 * Ответ сотруднику без потокового черновика (patch-147, `CHAT_DRAFT_STREAMING=false`).
 *
 * Жалоба владельца: бот почти сразу шлёт сообщение из одной буквы («П»), потом правит его до
 * полного текста. Это черновик насоса чата платформы 1.3.3: `ChatDraft` отдаёт первую дельту
 * через `updateMessage` сразу (`lastSentAt = -Infinity`), дальше раз в секунду. Настройки в
 * платформе нет, а насос решает на каждом ходе по самому каналу: `ChatPump.newDraft` - «нет
 * `updateMessage` у канала - нет черновика», и тогда итог уходит одним `reply` (с ключом ответа,
 * повторами, предложенными действиями и защитой от дублей хода), а «печатает» остаётся.
 *
 * Канал насоса - тот же объект, что приходит в сборку проекта как `services.chat`: композиция
 * платформы делает один `TurnDedupChannel` на весь исходящий текст (`compose-production.ts`), его
 * же отдаёт `app.chat` в `createService` (`main.ts`), а насос новую обёртку не создаёт, если канал
 * уже `TurnDedupChannel` (`chat-pump.ts`, конструктор). Поэтому снимаем `updateMessage` у этого
 * объекта: собственное свойство со значением `undefined`, без записи и переопределения.
 * Вызывать ДО обёрток каналов инструментов: `turnFileChat` копирует `updateMessage` при
 * обёртке, прокси языка ответа и проверки файлов читают его у исходного объекта.
 */

/** Имя необязательного метода канала, по которому насос включает черновик. */
const UPDATE_MESSAGE = 'updateMessage';

/** Журнал сборки (`services.log`). */
type DraftLog = (event: string, fields?: Record<string, string | number | boolean>) => void;

/** Метод правки сообщений у канала уже снят этой функцией. */
function alreadyOff(chat: ChatChannel): boolean {
  const own = Object.getOwnPropertyDescriptor(chat, UPDATE_MESSAGE);
  return own !== undefined && own.value === undefined && own.writable === false;
}

/**
 * Применить `CHAT_DRAFT_STREAMING` к каналу насоса. `true` - канал не трогаем (как было байт в
 * байт). `false` - `updateMessage` недоступен раз и навсегда; повторный вызов ничего не меняет и
 * журнал не пишет. Событие: было ли у канала что снимать (`had_update`).
 */
export function applyChatDraftStreaming(
  chat: ChatChannel,
  enabled: boolean,
  log: DraftLog,
): void {
  if (enabled || alreadyOff(chat)) return;
  const hadUpdate = typeof chat.updateMessage === 'function';
  Object.defineProperty(chat, UPDATE_MESSAGE, {
    value: undefined,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  // Событие одно на процесс (сборка агентов): черновик ответа выключен.
  log('chat_draft_streaming_off', { had_update: hadUpdate });
}
