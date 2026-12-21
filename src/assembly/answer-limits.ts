import type { ModelRequest, ModelResponse, ModelStreamEvent } from '@business-ai/core';
import { CARD_FIT_THREAD_ID } from '../card-fit-check';
import { INCOMING_READING_THREAD_ID } from '../incoming-reading-model';
import { SHORTLIST_REASON_THREAD_ID } from '../shortlist-reason-model';
import { noteBodyBytes, startStreamDiag } from './model-stream-diag';
import { baseThreadIdOf } from '../kit/adapters/litellm/call-thread';
import { CONTRACT_OFFER_KIND_THREAD_ID } from '../kit/adapters/litellm/contract-offer-kind-model';
import { PRICE_RELEVANCE_THREAD_ID } from '../kit/adapters/litellm/price-relevance-model';
import { SHORTLIST_COMPARE_THREAD_ID } from '../kit/adapters/litellm/shortlist-model-comparer';
import {
  SUPPLIER_DIGEST_THREAD_ID,
  WEB_CANDIDATE_ENRICH_THREAD_ID,
} from '../kit/adapters/litellm/web-candidate-model';
import {
  PlatformImageReader,
  PlatformModelGateway,
  PlatformWebPageReader,
  PlatformWebSearch,
} from '../model-clients';

/**
 * Пределы ответа модели (решение владельца 30.11: предел не должен мешать сотруднику).
 *
 * Рассуждения модели входят в `max_tokens`, поэтому малые пределы служебных вызовов (80-4096 у
 * классификаторов, сводки, чтения сайтов и фото) обрывали ответ до текста. Платформу менять
 * нельзя, поэтому нижняя граница ставится здесь, одна на все запросы к модели основного
 * маршрута; на маршрутах шлюза с проверкой формы (фото, сайты, поиск) - их предел
 * (`GUARDED_ROUTE_MAX_TOKENS`). Оплачиваются только выданные токены, не сам предел. Предел хода
 * агента задаёт `MODEL_MAX_TOKENS`.
 *
 * Здесь же запоминается, что последний ответ агента в треде оборван пределом: по этой отметке
 * `empty-reply-guard.ts` говорит сотруднику настоящую причину.
 */

/** Нижняя граница предела: столько успевает прийти и без потокового режима. */
export const MIN_ANSWER_TOKENS = 16_000;

/**
 * Предел ответа на маршрутах шлюза с проверкой формы запроса (зрение `/vision`, страницы
 * `/webpage`, поиск `/search`). Guard шлюза (labops-pii, `SEARCH_MAX_TOKENS_LIMIT` в
 * `guard/litellm/search_route.py`) отклоняет там тело с `max_tokens` больше 8192: 403
 * `*_route_form.params`. Граница 16 000 на этих маршрутах роняла каждое чтение картинки ботом
 * (бой 30.11-02.12.2026), поэтому там предел ровно этот: и выше прежних 4096, и шлюз пропускает.
 */
export const GUARDED_ROUTE_MAX_TOKENS = 8192;

/**
 * Треды вызовов со схемой, у которых свой жёсткий потолок вывода по размеру ответа (patch-142):
 * граница 16 000 и ровно 8192 маршрута страниц к ним не применяются - модель шлюза (с 07.12)
 * не останавливается сама и выписывала эти пределы целиком (бой 08.12: проверка цен и сравнение
 * - 16000 токенов, страница и сводка - 8192). Их предел - из запроса, на маршруте страниц не
 * выше `GUARDED_ROUTE_MAX_TOKENS`. Подбор контрактных предложений по виду (patch-145) - тот же
 * слой со схемой.
 */
export const CEILED_THREAD_IDS: ReadonlySet<string> = new Set([
  PRICE_RELEVANCE_THREAD_ID,
  CONTRACT_OFFER_KIND_THREAD_ID,
  SHORTLIST_COMPARE_THREAD_ID,
  WEB_CANDIDATE_ENRICH_THREAD_ID,
  SUPPLIER_DIGEST_THREAD_ID,
  CARD_FIT_THREAD_ID,
  INCOMING_READING_THREAD_ID,
  SHORTLIST_REASON_THREAD_ID,
]);

/**
 * Тело запроса вызова со схемой: предел из запроса как есть, на маршруте страниц - не выше
 * предела guard. Тело без предела не меняется.
 */
export function withOwnCeiling(
  body: Record<string, unknown>,
  mainRoute: boolean,
): Record<string, unknown> {
  const current = body['max_tokens'];
  if (typeof current !== 'number' || mainRoute || current <= GUARDED_ROUTE_MAX_TOKENS) return body;
  return { ...body, max_tokens: GUARDED_ROUTE_MAX_TOKENS };
}

/**
 * Свой ли потолок у запроса: тред вызова со схемой и явный `maxTokens`. Тред вызова
 * `<id>:<uuid>` (`PSEUDONYMIZER_THREAD_PER_CALL`, patch-145) сверяется по постоянному id.
 */
function hasOwnCeiling(request: unknown): boolean {
  const { threadId, maxTokens } = (request ?? {}) as Partial<ModelRequest>;
  return (
    typeof threadId === 'string' &&
    CEILED_THREAD_IDS.has(baseThreadIdOf(threadId)) &&
    maxTokens !== undefined
  );
}

/**
 * Температура запросов по тредам (patch-144, `PRICE_RELEVANCE_TEMPERATURE`): тред -> значение.
 * `ModelRequest` платформы температуры не знает, а алиас шлюза общий у всех ботов, поэтому поле
 * ставится здесь, в той же обёртке тела, что и потолок вывода, и только своему треду: маршрут,
 * псевдонимизация, адрес и ключ - прежние. Нет записи - тело прежнее байт в байт.
 */
const threadTemperatures = new Map<string, number>();

/** Задать (или снять при `undefined`) температуру запросов треда. */
export function setThreadTemperature(threadId: string, value: number | undefined): void {
  if (value === undefined) threadTemperatures.delete(threadId);
  else threadTemperatures.set(threadId, value);
}

/**
 * Тело запроса с температурой треда; у треда без настройки - то же тело. Тред вызова
 * `<id>:<uuid>` (patch-145) получает температуру своего постоянного id.
 */
export function withThreadTemperature(
  body: Record<string, unknown>,
  request: unknown,
): Record<string, unknown> {
  const { threadId } = (request ?? {}) as Partial<ModelRequest>;
  const value =
    typeof threadId === 'string' ? threadTemperatures.get(baseThreadIdOf(threadId)) : undefined;
  return value === undefined ? body : { ...body, temperature: value };
}

/** Основной маршрут модели: на нём guard предел ответа не ограничивает. */
const MAIN_MESSAGES_PATH = '/v1/messages';

/** Метка на прототипе: обёртка уже стоит. */
const INSTALLED = Symbol.for('pragmatika.answerLimits.installed');

/** Треды, в которых последний ответ агента оборван пределом. */
const limited = new Set<string>();

/** Забыть отметку треда (начало и конец хода). */
export function clearAnswerLimit(threadId: string): void {
  limited.delete(threadId);
}

/** Оборван ли пределом последний ответ агента в треде. */
export function isAnswerLimited(threadId: string): boolean {
  return limited.has(threadId);
}

/** Запомнить итог ответа. Служебные вызовы (у них свой `maxTokens`) к ходу не относятся. */
function noteStop(request: ModelRequest, reason: ModelResponse['stopReason']): void {
  if (request.maxTokens !== undefined || request.threadId === undefined) return;
  if (reason === 'max_tokens') limited.add(request.threadId);
  else limited.delete(request.threadId);
}

/** Тело запроса с пределом не ниже границы; тело без предела не меняется. */
export function withAnswerFloor(body: Record<string, unknown>): Record<string, unknown> {
  const current = body['max_tokens'];
  if (typeof current !== 'number' || current >= MIN_ANSWER_TOKENS) return body;
  return { ...body, max_tokens: MIN_ANSWER_TOKENS };
}

/**
 * Тело для маршрута с проверкой формы: предел ровно `GUARDED_ROUTE_MAX_TOKENS` (меньший
 * поднимается, больший опускается - иначе guard отклонит запрос); тело без предела не меняется.
 */
export function withRouteLimit(body: Record<string, unknown>): Record<string, unknown> {
  const current = body['max_tokens'];
  if (typeof current !== 'number' || current === GUARDED_ROUTE_MAX_TOKENS) return body;
  return { ...body, max_tokens: GUARDED_ROUTE_MAX_TOKENS };
}

/**
 * Идёт ли шлюз модели основным маршрутом. Тот же класс шлюза платформа берёт и для маршрута
 * страниц (`messagesPath` = `/webpage/v1/messages`, настройка `WEB_PAGE_MODEL_ROUTE`): ему нужна
 * граница маршрута, а не общая. Поле `messagesPath` проверяет тест: при его переименовании в
 * платформе тест маршрута страниц падает.
 */
function isMainRoute(gateway: unknown): boolean {
  const path = (gateway as { messagesPath?: unknown }).messagesPath;
  return path === undefined || path === MAIN_MESSAGES_PATH;
}

type AnyMethod = (this: unknown, ...args: unknown[]) => unknown;
type Patchable = Record<string | symbol, unknown>;

/** Метод прототипа; пропал после обновления платформы - сборка падает, а не молчит. */
function methodOf(proto: Patchable, name: string): AnyMethod {
  const method = proto[name];
  if (typeof method !== 'function') {
    throw new Error(`Пределы ответа: в платформе нет метода ${name}.`);
  }
  return method as AnyMethod;
}

/**
 * Поставить предел клиентам, которые сами собирают тело и отдают его в `request`. Все они идут
 * маршрутами с проверкой формы: зрение - `/vision/v1/messages`, поиск и чтение сайтов -
 * `/search/v1/messages`.
 */
function patchRequest(proto: Patchable): void {
  const request = methodOf(proto, 'request');
  proto['request'] = function limitedRequest(this: unknown, ...args: unknown[]): unknown {
    const [body, ...rest] = args;
    return request.call(this, withRouteLimit(body as Record<string, unknown>), ...rest);
  };
}

/** Поставить границу и отметку обрыва шлюзу модели (основной маршрут и маршрут страниц). */
function patchGateway(proto: Patchable): void {
  const buildBody = methodOf(proto, 'buildBody');
  const complete = methodOf(proto, 'complete');
  const stream = methodOf(proto, 'stream');
  proto['buildBody'] = function limitedBody(this: unknown, ...args: unknown[]): unknown {
    const body = buildBody.apply(this, args) as Record<string, unknown>;
    const main = isMainRoute(this);
    noteBodyBytes(args[0], body);
    if (hasOwnCeiling(args[0])) return withThreadTemperature(withOwnCeiling(body, main), args[0]);
    // Температура треда и без своего потолка (patch-145, прямой маршрут плана запросов,
    // классификации выдачи и правки текстов сайта); у треда без настройки тело прежнее.
    return withThreadTemperature(main ? withAnswerFloor(body) : withRouteLimit(body), args[0]);
  };
  proto['complete'] = async function trackedComplete(
    this: unknown,
    request: unknown,
    ...rest: unknown[]
  ): Promise<ModelResponse> {
    const response = (await complete.call(this, request, ...rest)) as ModelResponse;
    noteStop(request as ModelRequest, response.stopReason);
    return response;
  };
  proto['stream'] = async function* trackedStream(
    this: unknown,
    request: unknown,
    ...rest: unknown[]
  ): AsyncGenerator<ModelStreamEvent> {
    const events = stream.call(this, request, ...rest) as AsyncIterable<ModelStreamEvent>;
    // Диагностика обрыва: числа и коды в журнал (без текстов), исключение идёт дальше как было.
    const diag = startStreamDiag(request);
    try {
      for await (const event of events) {
        diag.note(event);
        if (event.type === 'stop') noteStop(request as ModelRequest, event.reason);
        yield event;
      }
    } catch (error) {
      diag.fail(error);
      throw error;
    }
  };
}

/** Поставить обёртки (один раз за процесс). */
export function installAnswerLimits(): void {
  const gateway = PlatformModelGateway.prototype as unknown as Patchable;
  if (gateway[INSTALLED] === true) return;
  patchGateway(gateway);
  for (const client of [PlatformWebSearch, PlatformWebPageReader, PlatformImageReader]) {
    patchRequest(client.prototype as unknown as Patchable);
  }
  gateway[INSTALLED] = true;
}
