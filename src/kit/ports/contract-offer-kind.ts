import {
  PRICE_RECHECK_GRADES,
  type PriceRelevanceInput,
  type PriceRelevanceOptions,
} from './price-relevance';

/**
 * Подбор контрактных предложений карточки по виду товара (patch-145, `CONTRACT_OFFER_KIND_MATCH`).
 * Прежнее правило слов требует все значимые слова товара в предложении, поэтому «Кружки
 * керамические» не подходили к «кружка с логотипом». Модель называет вид товара заявки и вид
 * каждого предложения и отвечает, тот же ли это вид. Вход - та же форма, что у проверки строк
 * прайсов (позиция = товар заявки, названия = названия предложений под ключами `p1`, `p2`...):
 * слой вызовов со схемой, очистка от ПДн и сверка повтора начала названия общие.
 */

/**
 * Ответы по предложению: `same` - тот же вид товара (форма слова, материал, «с логотипом» не
 * важны), `other` - другой вид. Совпадают с ответами повтора проверки строк (patch-144).
 */
export const CONTRACT_OFFER_KIND_GRADES = PRICE_RECHECK_GRADES;
export type ContractOfferKindGrade = (typeof CONTRACT_OFFER_KIND_GRADES)[number];

/** Одним вызовом сравнивает виды названий с видом каждого товара из входа. */
export interface ContractOfferKindChecker {
  /**
   * Сырой объект `{results: [{item, kind, grades: [{key, n, kind, grade}]}]}` от модели;
   * проверяет вызывающий код (Zod): неизвестные ключи отбрасываются, у ключа с чужим повтором
   * начала названия (`n`) оценка не принимается, пропущенные ключи решает прежнее правило слов.
   */
  check(input: PriceRelevanceInput, options: PriceRelevanceOptions): Promise<unknown>;
}
