import type { ChatEvent } from '@business-ai/core';
import { ChatPump } from '@business-ai/core/compose';
import { noteVoiceSourceKey } from '../price-turn-recap';

/**
 * R1 (.82): распознанное голосовое проходит хук входящих так же, как текст.
 *
 * Насос платформы зовёт `onIncoming` только для сообщений-текстов; расшифровка голосового
 * уходит сразу в `route()` и хук не видит её слов (критерии, режимы поиска, вид запроса молча
 * пропадают). Платформенной точки для этого нет, поэтому `route` оборачивается: для сообщения,
 * которое насос сам собрал из голосового файла, вызывается тот же `notifyIncoming`. Остальные
 * события идут прежним путём. Постоянное решение - точка в самой платформе.
 */
type Route = (event: ChatEvent, draft: unknown) => Promise<string>;
type Notify = (
  event: Extract<ChatEvent, { kind: 'message' }>,
  agent: unknown,
) => Promise<void>;

/** Метка установки обёртки: повторный вызов ничего не меняет. */
const INSTALLED = Symbol.for('pragmatika.voiceIncoming.installed');

/** Поставить обёртку на `ChatPump.prototype.route` (идемпотентно). */
export function installVoiceIncoming(): void {
  const proto = ChatPump.prototype as unknown as Record<string | symbol, unknown>;
  if (proto[INSTALLED] === true) return;
  const route = proto['route'];
  if (typeof route !== 'function') return;
  const original = route as Route;
  proto['route'] = async function voiceAwareRoute(
    this: object,
    event: ChatEvent,
    draft: unknown,
  ): Promise<string> {
    if (event.kind === 'message') await notifyVoiceText(this, event);
    return original.call(this, event, draft);
  };
  proto[INSTALLED] = true;
}

/** Журнал насоса: событие с числами и кодами, без текстов. */
type Log = (event: string, fields: Record<string, string | number>) => void;
/** Какие недостающие части насоса уже записаны: одно событие на часть за процесс. */
const REPORTED = new Set<string>();

/**
 * Платформа сменила внутренности насоса: обёртка не может позвать хук, и голосовые снова
 * молча теряют слова. Раньше она выходила без следа; теперь пишется событие (один раз на
 * часть за процесс, чтобы не засорять журнал каждым сообщением).
 */
function reportMissing(pump: object, part: string): void {
  if (REPORTED.has(part)) return;
  REPORTED.add(part);
  const options = Reflect.get(pump, 'options') as { log?: Log } | undefined;
  options?.log?.('voice_incoming_hook_unavailable', { part });
}

/** Сбросить память о записанных событиях (тесты). */
export function resetVoiceIncomingReports(): void {
  REPORTED.clear();
}

/** Хук для сообщения, собранного из голосового файла; сбой хука ход не ломает. */
export async function notifyVoiceText(
  pump: object,
  event: Extract<ChatEvent, { kind: 'message' }>,
): Promise<void> {
  try {
    const origins = Reflect.get(pump, 'origins') as WeakMap<ChatEvent, ChatEvent> | undefined;
    if (!(origins instanceof WeakMap)) return reportMissing(pump, 'origins');
    const origin = origins.get(event);
    if (origin?.kind !== 'file') return;
    // Пакет 230: два голосовых «да» - разные реплики, справка различает их по ключу события.
    noteVoiceSourceKey(event, origin.sourceKey);
    const notify = Reflect.get(pump, 'notifyIncoming') as Notify | undefined;
    const agentOf = Reflect.get(pump, 'agentOf') as ((e: ChatEvent) => unknown) | undefined;
    if (typeof notify !== 'function') return reportMissing(pump, 'notifyIncoming');
    if (typeof agentOf !== 'function') return reportMissing(pump, 'agentOf');
    await notify.call(pump, event, agentOf.call(pump, event));
  } catch (error) {
    // Расшифровка уходит агенту и без записи слов: хук - добавка, а не условие хода. Сбой
    // записывается событием без текста реплики: только код причины.
    const options = Reflect.get(pump, 'options') as
      | { log?: (event: string, fields: Record<string, string | number>) => void }
      | undefined;
    options?.log?.('voice_incoming_hook_failed', {
      code: error instanceof Error ? error.name : 'unexpected',
    });
  }
}
