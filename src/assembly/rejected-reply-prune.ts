/**
 * Пойманные охраной ответы-подделки не должны остаться в истории чата (бой order/2508, 19:38:
 * три отклонённых «шорт-лист уже собран» записались в messages и учили модель отговариваться
 * дальше). Хранилище тредов платформы пишет ответ бота сразу при ходе, а охрана отбрасывает его
 * только в выдаче сотруднику; каждый повтор дописывает и ещё одну копию реплики сотрудника.
 * Здесь после хода из сохранённого треда убирается всё, что появилось с его начала, кроме одной
 * реплики сотрудника и последнего ответа бота. Текст не сравнивается (в выдаче он мог пройти
 * замену имён и масок): режется по числу сообщений ДО хода. Старые записи не трогаются.
 */

/** Сообщение треда (достаточно роли и текста). */
interface StoredMessage {
  role: string;
  text: string;
}

/** Хранилище тредов рантайма (закрытое поле платформы читается через `Reflect`). */
interface ThreadsLike {
  load(threadId: string): Promise<
    | ({ state: { messages: StoredMessage[] } } & Record<string, unknown>)
    | null
  >;
  save(thread: unknown): Promise<void>;
}

/** Роли сообщений треда платформы. */
const AGENT_ROLE = 'agent';
const USER_ROLE = 'user';

function threadsOf(runtime: unknown): ThreadsLike | undefined {
  const threads: unknown = Reflect.get(Object(runtime), 'threads');
  if (typeof threads !== 'object' || threads === null) return undefined;
  const hasApi =
    typeof Reflect.get(threads, 'load') === 'function' &&
    typeof Reflect.get(threads, 'save') === 'function';
  return hasApi ? (threads as ThreadsLike) : undefined;
}

/** Сколько сообщений в сохранённом треде сейчас; `null` - не удалось узнать. */
export async function threadMessageCount(
  runtime: unknown,
  threadId: string,
): Promise<number | null> {
  try {
    const stored = await threadsOf(runtime)?.load(threadId);
    if (stored === undefined) return null;
    return stored === null ? 0 : stored.state.messages.length;
  } catch {
    return null;
  }
}

/**
 * Оставить в треде от этого хода одну реплику сотрудника (первую) и последний ответ бота;
 * `finalText` (текст, который реально ушёл сотруднику вместо ответа модели) заменяет текст
 * этого ответа. Возвращает true, если тред приведён к виду «реплика + один ответ».
 * При приостановке (`suspended`) ход кончился вопросом сотруднику, а не ответом: все ответы бота
 * с начала хода (подделки) убираются, остаётся одна реплика сотрудника. Приостановка остаётся
 * в записи треда как была.
 * Сбой хранилища ход не ломает: false, запись остаётся как была.
 */
export async function pruneTurnReplies(
  runtime: unknown,
  threadId: string,
  startCount: number | null,
  finalText?: string,
  suspended = false,
): Promise<boolean> {
  if (startCount === null) return false;
  try {
    const threads = threadsOf(runtime);
    const stored = await threads?.load(threadId);
    if (threads === undefined || stored === null || stored === undefined) return false;
    const messages = stored.state.messages;
    const start = Math.min(startCount, messages.length);
    const turn = messages.slice(start);
    const firstUser = turn.findIndex((message) => message.role === USER_ROLE);
    const lastAgent = turn.map((message) => message.role).lastIndexOf(AGENT_ROLE);
    if (lastAgent < 0) return false;
    const keepAgent = suspended ? -1 : lastAgent;
    const kept = turn.flatMap((message, at) => {
      if (at === keepAgent) {
        const text = finalText === undefined ? message.text : finalText;
        return [{ ...message, text }];
      }
      return at === firstUser ? [message] : [];
    });
    const unchanged =
      kept.length === turn.length && kept.every((item, at) => item.text === turn[at]?.text);
    if (unchanged) return true;
    await threads.save({
      ...stored,
      state: { ...stored.state, messages: [...messages.slice(0, start), ...kept] },
    });
    return true;
  } catch {
    return false;
  }
}
