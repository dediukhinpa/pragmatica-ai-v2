import type { AccessRestrictions } from '@business-ai/core';
import {
  ACTION_CONFIRM_SUPPLIER_CARD,
  ACTION_EXPORT_SUPPLIERS,
  ACTION_UPDATE_OWN_REQUISITES,
} from './kit/domain/access.owned';

/**
 * Действия доступа проекта. Платформа знает свои (`chat.message`, `chat.button`, `chat.file`,
 * `mail.send_draft`); здесь остальные, которые проверяет код агентов и кнопок. Имена совпадают
 * с эталоном прежнего реестра (`stage-0/baseline/config/access-actions.txt`): правила в файле
 * политики доступа ссылаются на них по имени, переименование сломало бы боевые правила.
 */

/** Выбор поставщиков для рассылки запросов (кнопки «отметить» и «Готово»). */
export const ACTION_CONFIRM_SELECTION = 'orders.confirm_selection';
/** Отнесение письма поставщика к заявке и замена КП ответом. */
export const ACTION_ROUTE_MAIL = 'orders.route_mail';
/** Подтверждение скачка цен кнопкой. Снято (цены вносятся только с диска), имя принимается. */
export const ACTION_CONFIRM_JUMP = 'prices.confirm_jump';
/** Подтверждение публикации на сайт. Снято, имя принимается: старые правила не должны падать. */
export const ACTION_CONFIRM_PUBLISH = 'site.confirm_publish';

/**
 * Запись карточек поставщиков менеджерами закупок (этап 8y): отдел и личный список доступа
 * задаёт правило политики (`actions["suppliers.manage_cards"].allow`). Действие закрыто, пока
 * правила нет (fail closed); руководители отделов по-прежнему проходят по `suppliers.confirm_card`.
 */
export const ACTION_MANAGE_SUPPLIER_CARDS = 'suppliers.manage_cards';

/**
 * Запись цен в общую базу (`price_items`) по просьбе сотрудника: правка цены в файле с записью
 * в базу, загрузка прайса с диска из чата, ответ «чей это прайс». Доступ к боту прайсов права не
 * даёт: нужен явный `actions["prices.write_base"].allow` у бота `prices`, без него запись
 * закрыта (fail closed). Плановая синхронизация диска идёт без человека и правом не управляется.
 */
export const ACTION_WRITE_PRICE_BASE = 'prices.write_base';

export {
  ACTION_CONFIRM_SUPPLIER_CARD,
  ACTION_EXPORT_SUPPLIERS,
  ACTION_UPDATE_OWN_REQUISITES,
};

/** Действия проекта в порядке, в котором они перечислены в эталоне (по алфавиту имён). */
export const PROJECT_ACCESS_ACTIONS: readonly string[] = [
  ACTION_UPDATE_OWN_REQUISITES,
  ACTION_CONFIRM_SELECTION,
  ACTION_ROUTE_MAIL,
  ACTION_CONFIRM_JUMP,
  ACTION_WRITE_PRICE_BASE,
  ACTION_CONFIRM_PUBLISH,
  ACTION_CONFIRM_SUPPLIER_CARD,
  ACTION_EXPORT_SUPPLIERS,
  ACTION_MANAGE_SUPPLIER_CARDS,
];

/**
 * Ограничения действий. Запись карточек и выгрузка базы поставщиков - только руководителям
 * отделов (этап 234); правка наших реквизитов, запись карточек менеджерами закупок
 * (`suppliers.manage_cards`, этап 8y) и запись цен в базу (`prices.write_base`) требуют явного
 * правила с `allow`, наследования допуска бота здесь нет (fail closed).
 */
export const PROJECT_ACCESS_RESTRICTIONS: AccessRestrictions = {
  headOnlyActions: [ACTION_CONFIRM_SUPPLIER_CARD, ACTION_EXPORT_SUPPLIERS],
  ruleRequiredActions: [
    ACTION_UPDATE_OWN_REQUISITES,
    ACTION_MANAGE_SUPPLIER_CARDS,
    ACTION_WRITE_PRICE_BASE,
  ],
};
