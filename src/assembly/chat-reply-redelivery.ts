/**
 * Досылка ответа сотруднику (patch-186). Насос чата платформы делает три попытки с паузой в
 * секунду и, если портал их не принял, оставляет только запись `chat_reply_failed`: сотрудник
 * не узнаёт ни ответа, ни того, что ход не удался. Здесь неудавшаяся отправка ответа насоса
 * повторяется позже под тем же ключом (канал по нему не задваивает сообщение). Очередь живёт
 * в памяти процесса: перезапуск службы её теряет.
 */
import type { ChatChannel, ChatMessage } from '@business-ai/core';

/** Паузы перед досылками, мс: от короткого сбоя портала до десятиминутного. */
const REDELIVERY_DELAYS_MS = [30_000, 120_000, 600_000] as const;
/** Ключи ответов насоса (случайный и под журналом ходов); отправки инструментов не трогаем. */
const PUMP_REPLY_KEY = /^(chat-|turn:)/;

/** Выполнить работу через `delayMs` (подменяется в тестах). */
export type Schedule = (work: () => Promise<void>, delayMs: number) => void;
type RedeliveryLog = (event: string, fields?: Record<string, number>) => void;

const later: Schedule = (work, delayMs) => {
  setTimeout(() => void work(), delayMs).unref();
};

const INSTALLED = Symbol.for('pragmatika.replyRedelivery.installed');

/** Поставить досылку каналу насоса (тот же объект, что `services.chat`); один раз на объект. */
export function applyChatReplyRedelivery(
  chat: ChatChannel,
  log: RedeliveryLog,
  schedule: Schedule = later,
): void {
  if (Reflect.get(chat, INSTALLED) === true) return;
  const reply = chat.reply.bind(chat);
  /** Ключи, ждущие досылки: удачная попытка насоса снимает ключ. */
  const pending = new Set<string>();

  const redeliver = (threadId: string, message: ChatMessage, key: string, index: number) => {
    const delayMs = REDELIVERY_DELAYS_MS[index];
    if (delayMs === undefined) {
      pending.delete(key);
      log('chat_reply_lost', { attempts: index });
      return;
    }
    schedule(async () => {
      if (!pending.has(key)) return;
      try {
        await reply(threadId, message, key);
        pending.delete(key);
        log('chat_reply_redelivered', { attempt: index + 1 });
      } catch {
        redeliver(threadId, message, key, index + 1);
      }
    }, delayMs);
  };

  chat.reply = async (threadId, message, key) => {
    try {
      await reply(threadId, message, key);
      pending.delete(key);
    } catch (error) {
      if (PUMP_REPLY_KEY.test(key) && !pending.has(key)) {
        pending.add(key);
        redeliver(threadId, message, key, 0);
      }
      throw error;
    }
  };
  Reflect.set(chat, INSTALLED, true);
}
