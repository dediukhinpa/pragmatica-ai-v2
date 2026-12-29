import type { Severity } from '@business-ai/adapters';

/**
 * Классы событий журнала, которые пишет код проекта (агенты, адаптеры, сборка). События
 * платформы здесь не повторяются: их класс задаёт сама платформа. Исключение - события из
 * `PROJECT_EVENT_SEVERITY_OVERRIDES`: проект вправе заменить их класс (платформа 1.0.1,
 * `eventSeverityOverrides` манифеста).
 * Событие без записи получает класс `info`, поэтому новое событие агента обязано попасть сюда
 * (это проверяет `tests/project/event-severity.test.ts`). Таблица снята с прежнего ядра
 * Прагматики; события платформы отсюда исключены.
 */
export const PROJECT_EVENT_SEVERITY: Readonly<Record<string, Severity>> = {
  // D19: чтение реплики моделью. Сбой чтения не ломает ход (идёт запасной путь), поэтому
  // события обычные; сбой записи слов голосового сообщения - предупреждение.
  incoming_reading: 'info',
  incoming_reading_call: 'info',
  incoming_reading_checked: 'info',
  voice_incoming_hook_failed: 'warning',
  voice_incoming_hook_unavailable: 'warning',
  // .79: файл диска К по кнопке. Выдача - обычное событие; сбой журнала, выдачи идентификатора
  // или кнопок файл не отменяет (путь остаётся текстом), но человеку стоит увидеть.
  disk_file_delivery: 'info',
  disk_file_issue_failed: 'warning',
  disk_file_journal_failed: 'warning',
  disk_file_buttons_failed: 'warning',
  // Лимит чтений страниц - штатная защита, а не сбой: в прежнем ядре `info` (в платформе
  // `warning`, из-за чего разбор считал бы работу «с проблемами»). Замена разрешена ниже.
  web_fetch_rate_limited: 'info',
  // Этап 8z: «ещё 10» и пополнение базы. Сбои источников (повторный поиск по базе, интернет,
  // проверка карточек) не останавливают ответ: он честно говорит, что поиск не завершён.
  // Этап 9p: раскладка docx по страницам - подсказка, сбой сервиса не останавливает чтение файла
  // (страница «не определена»).
  docx_pages_unavailable: 'warning',
  // Задача .63: вырезка фото по координатам недоступна - идёт прежняя нарезка с предупреждением.
  catalog_photo_crop_unavailable: 'warning',
  // Этап 9t: файл docx крупнее предела сервиса - раскладку по страницам не запрашиваем (или
  // сервис отказал по размеру): штатная деградация, страница «не определена», чтение идёт.
  docx_pages_skipped: 'info',
  // Этап 9t: ход сотрудника закончился без текста даже после автоповтора платформы, вместо
  // пустого сообщения сотруднику ушло сообщение об ошибке. Ответа сотрудник не получил - serious.
  empty_reply_guarded: 'serious',
  // П.11: файл или список «заполнено / осталось» не дошёл до сотрудника. Список потом
  // дописывается к ответу (`fill_report_appended`), поэтому его сбой - warning, а файла - serious.
  document_not_sent: 'serious',
  fill_report_not_sent: 'warning',
  fill_report_appended: 'info',
  // patch-147, режим reply: модель упустила места «осталось», код дописал их к её ответу.
  fill_report_reply_completed: 'info',
  answer_limit_reached: 'serious',
  // Суточный забор реестра Минпромторга: успех - счётчики (info); осечка хрупкого забора -
  // warning (индекс не обновился, повтор завтра по расписанию, оповещение владельцу).
  minpromtorg_refresh: 'info',
  minpromtorg_refresh_failed: 'warning',
  // Этап 9q: карта чисел вне таблиц pptx - подсказка, сбой сервиса оставляет правку по таблицам.
  price_spots_unavailable: 'warning',
  shortlist_paging: 'info',
  shortlist_paging_base_research: 'info',
  shortlist_paging_channel: 'info',
  shortlist_paging_web_step: 'info',
  shortlist_paging_base_unavailable: 'warning',
  // .83: оценка кандидатов моделью. Сбой пачки и памяти не ломает подбор (кандидаты `unknown`).
  candidate_verdict_failed: 'warning',
  candidate_verdict_memory_failed: 'warning',
  candidate_verdict_split: 'info',
  candidate_verdict_retry_missing: 'info',
  candidate_verdict_summary: 'info',
  // S2 (21.12): «тот же» с признаком contradicts понижен до «похожего» (число понижений).
  candidate_verdict_same_contradicted: 'info',
  // F23: «тот же» без подтверждённого товара (карточка без цены) стал unknown.
  candidate_verdict_same_unconfirmed: 'info',
  // E26: запись о модели оценки кривая, берётся ORDER_CALC_MODEL.
  candidate_verdict_model_invalid: 'info',
  // .84 F1: повтор оценки сильной моделью перенёс «похожих» - обычный ход, не сбой.
  candidate_verdict_recheck: 'info',
  candidate_verdict_recheck_model_invalid: 'info',
  recheck_candidate_verdict_failed: 'warning',
  recheck_candidate_verdict_memory_failed: 'warning',
  recheck_candidate_verdict_split: 'info',
  recheck_candidate_verdict_retry_missing: 'info',
  // .85 F21: проверяющий вызов после сохранения заявки; сбой заявку не меняет (деградация).
  intake_verify_applied: 'info',
  intake_verify_failed: 'warning',
  intake_verify_skipped: 'info',
  intake_verify_link_mismatch: 'info',
  intake_verify_drop_ignored: 'info',
  // F12: «похожие» ушли в «ещё 10», в первой десятке только «те же».
  shortlist_similar_moved: 'info',
  // Главный склад не вошёл в предел входа оценки и не показан (находка D).
  main_stock_not_evaluated: 'warning',
  // .84 F3: смысловой поиск поставщиков не сработал, подбор идёт по словам (деградация).
  supplier_semantic_degraded: 'warning',
  // E7: настройка главных складов не записана при установке.
  main_stock_suppliers_missing: 'info',
  shortlist_paging_card_lookup_failed: 'warning',
  shortlist_paging_web_failed: 'warning',
  supplier_discovery: 'info',
  supplier_discovery_prepare: 'info',
  // patch-147: вызов пополнения базы без просьбы о базе в реплике хода - штатный отказ маршрута
  // (модель уводится в заявку), только причина без текста.
  supplier_discovery_not_base_request: 'info',
  // patch-152: петля одинаковых вызовов с той же ошибкой остановлена кодом. «Остановитесь» модели -
  // warning (модель зациклилась), вопрос сотруднику вместо ответа - serious (ход не довели).
  agent_repeated_call_stopped: 'warning',
  agent_repeated_call_asked: 'serious',
  // patch-152, часть 2: отметка прерванного хода по заявке не записалась - следующий ход может
  // продолжить заявку молча; ход сотрудника при этом не меняется.
  interrupted_turn_mark_failed: 'warning',
  // patch-198: приостановленный тред не возобновлялся (инструмент удалён из декларации): spec
  // обновлён и тред продолжен (warning); приостановка снята (warning); conflict, который не
  // вылечен, - serious (сотрудник получил отказ); сбой починки и отсутствие обёрток - serious.
  thread_spec_tools_dropped: 'warning',
  suspended_thread_released: 'warning',
  thread_conflict: 'serious',
  suspended_thread_fix_failed: 'serious',
  suspended_release_not_installed: 'serious',
  // patch-199: найдены застрявшие приостановленные или зависшие треды (числа); часть уже снята.
  stale_threads_found: 'info',
  // patch-208: неснятые остались - serious и сигнал оператору (успешное снятие - info, молча).
  stale_threads_pending: 'serious',
  // patch-199: сообщение сотрудника закончилось отказом (serious); повтор подряд - critical.
  // patch-210: список диска не прочитан, карточка показана без файлов.
  supplier_disk_materials_failed: 'warning',
  chat_message_failed: 'serious',
  chat_message_failed_repeat: 'critical',
  // patch-154: модель выдала итог инструмента без вызова - ход повторён или честный отказ.
  tool_summary_without_call: 'warning',
  tool_summary_required_failed: 'warning',
  // patch-157: ход с просьбой о поиске для базы отдан коду (инструмент и исход).
  direct_tool_call: 'info',
  // patch-163: запись аудита показа контактов не удалась (контакты уже у сотрудника).
  supplier_contacts_audit_failed: 'warning',
  supplier_dossier_audit_failed: 'warning',
  supplier_dossier_web_failed: 'warning',
  // patch-167: итог дозаполнения списка из интернета - только числа.
  supplier_list_fill: 'info',
  supplier_card_fill_write: 'info',
  supplier_card_fill_write_failed: 'warning',
  // patch-147, фильтр 2а: поиск по прайсам в отборе списка/анкеты не удался - отбор идёт по
  // категориям, сотруднику сказано «прайсы проверить не удалось»: деградация, не потеря ответа.
  supplier_filter_prices_failed: 'warning',
  supplier_site_contacts: 'info',
  // .72 №10: model query без новых слов проигнорирован кодом - счётчик, не ошибка.
  search_query_ignored: 'info',
  knowledge_search_done: 'info',
  // .74: из ответа сотруднику убран служебный код - счётчик, не ошибка.
  reply_internal_code_dropped: 'info',
  // П.4 и 5: сводка по кандидатам и отраслевые сайты. Сбой не мешает пополнению базы, сводки
  // просто нет. Отброшенные адреса списка - ошибка в настройке, её должен увидеть владелец.
  contact_autosave: 'info',
  contact_autosave_failed: 'warning',
  contact_autosave_audit_failed: 'warning',
  // patch-143: итог запроса к ЕГРЮЛ (только статус) и страница реестра, закрытая robots.txt.
  contact_autosave_egrul: 'info',
  registry_robots_disallowed: 'info',
  // patch-143, Z4: итог тика ночного дообогащения (только числа) и тик, пропущенный из-за
  // идущего; сбой источника или старая ошибка карточки - warning (карточка ждёт повтора).
  supplier_auto_enrich: 'info',
  supplier_auto_enrich_busy: 'info',
  supplier_auto_enrich_failed: 'warning',
  supplier_auto_enrich_audit_failed: 'warning',
  supplier_digest: 'info',
  supplier_digest_failed: 'warning',
  // patch-140, схема v2 чтения сайта для сводки: числа хода и сбои её шагов. Сбой шага не
  // мешает сводке - схема идёт запасным путём (слова, прежние страницы).
  supplier_digest_pages: 'info',
  supplier_digest_pages_failed: 'warning',
  supplier_digest_pick_failed: 'warning',
  // patch-147: сбой шага агентного чтения - прежний второй проход по словам.
  supplier_digest_next_failed: 'warning',
  // patch-150: шаг агентного чтения (числа: предложено, выбрано, прочитано) и его итог.
  supplier_digest_next_step: 'info',
  supplier_digest_next_done: 'info',
  supplier_digest_embed_failed: 'warning',
  supplier_digest_page_failed: 'info',
  // patch-145: сводки схемы v2 не успели к потолку времени вызова (только числа); список
  // показан, у части кандидатов «Сводки нет». С patch-147 - по кандидату (этап и хэш хоста).
  supplier_digest_time_out: 'warning',
  // patch-147: чтение страницы оборвано потолком сводки - не сбой сайта (`web_fetch_error`).
  supplier_digest_read_cancelled: 'info',
  industry_sites: 'info',
  industry_sites_search_failed: 'warning',
  industry_sites_read_failed: 'warning',
  industry_sites_rejected: 'warning',
  supplier_discovery_base_scan_capped: 'warning',
  // Этап 230: наши реквизиты как данные. Нет записи юрлица - договор не собран (fail closed);
  // печатный блок шаблона расходится с записью - тоже отказ; запись изменена сотрудником
  // (в поле только юрлицо и названия полей); чтение записей для фильтра не удалось - остаётся env.
  own_requisites_not_filled: 'warning',
  own_requisites_template_mismatch: 'warning',
  own_signatory_refused: 'warning',
  own_signatory_not_found: 'warning',
  own_signatory_substituted: 'info',
  // «М.П.» поставщика по просьбе сотрудника: отказ (нет просьбы, сервис не смог) - документ не
  // собран, модель отвечает сотруднику; убрано - только числа.
  seller_seal_refused: 'warning',
  seller_seal_removed: 'info',
  channel_cards: 'info',
  channel_cards_failed: 'warning',
  web_site_cards: 'info',
  web_site_cards_failed: 'warning',
  signature_block: 'info',
  signature_block_failed: 'warning',
  // Этап 8y: подписант нашей стороны назван сотрудником для одного договора (запись юрлица не
  // меняется); файл с неподставленными значениями не отправлен (fail closed, значений в поле нет);
  // в тексте инструмента найдены слова «токен/метка» (только счётчик, текст не меняется).
  own_signatory_override: 'info',
  contract_number_edited: 'info',
  outgoing_file_refused: 'warning',
  reply_language_flagged: 'info',
  own_requisites_updated: 'info',
  own_requisites_read_failed: 'warning',
  // Запись реквизитов прошла, а закрыть заявку подтверждения не удалось (повтор её закроет).
  own_requisites_close_failed: 'warning',
  // Этап 232: шаблон договора для признака «договор поставщика» не прочитан с шары (сравнить не
  // с чем: код спросит сотрудника, а не объявит файл чужим).
  contract_kind_template_unreadable: 'warning',
  // Этап 219: текст вложения не сохранён - дополнение карточки из договора/сайта не пройдёт сверку.
  attachment_text_not_saved: 'warning',
  // Этап 108: у каждого сбоя есть откат на прежнее поведение, ответ сотруднику не теряется.
  order_calc_document_search_failed: 'warning',
  // Этап 226: справка об ответе на напоминание не записана или не прочитана. Сводка ушла и
  // ход идёт, теряется только связка ответа с заявками (было serious, но это не отказ).
  order_digest_shown_failed: 'warning',
  order_reminder_context_failed: 'warning',
  web_page_read_failed: 'warning',
  // Этап 158: шаблон заказчика. Запись пакета позиций и выдача файла сотруднику (только числа).
  site_template_filled: 'info',
  site_template_sent: 'info',
  site_template_held_no_photos: 'info',
  site_template_send_failed: 'serious',
  // Этап 167: повторная выдача той же версии в том же ходе пропущена.
  site_template_send_skipped: 'info',
  // patch-147: в пустом шаблоне после замены меток остались `{{`/`}}` - файл не ушёл, сотрудник
  // шаблона не получил (serious, как не дошедший документ). Рендер сборки не дотянулся до поля,
  // пустой шаблон собрал код по тем же правилам - файл ушёл (warning).
  template_blank_tags_left: 'serious',
  template_blank_render_fallback: 'warning',
  // patch-147: CHAT_DRAFT_STREAMING=false - ответ без черновика одним сообщением (при старте).
  chat_draft_streaming_off: 'info',
  // patch-186: шлюз модели занят - ждём (warning); не дождались - ход не удался (serious).
  // Ответ дослан после сбоя портала (warning) или потерян: сотрудник его не получил (serious).
  model_busy_wait: 'warning',
  model_busy_gave_up: 'serious',
  chat_reply_redelivered: 'warning',
  chat_reply_lost: 'serious',
  // patch-147: из итога вырезаны рассуждения модели на латинице - ответ исправлен, но модель
  // нарушила правило промпта (warning). Ответ целиком на латинице оставлен как есть: сотрудник
  // получил непонятный ответ (serious).
  reply_foreign_paragraph_dropped: 'warning',
  reply_foreign_reply_kept: 'serious',
  web_hit_classify_implausible: 'warning',
  intake_task_read_denied: 'warning',
  intake_deal_read_denied: 'warning',
  saved_script_run: 'info',
  script_items_staged: 'info',
  order_calc_card_search_failed: 'serious',
  order_digest_mailbox_unreadable: 'serious',
  order_digest_order_failed: 'serious',
  order_digest_send_failed: 'serious',
  order_reply_replace_offer_failed: 'serious',
  order_reply_replay_failed: 'serious',
  order_reply_reread_failed: 'serious',
  price_mail_assess_failed: 'serious',
  price_stale_files_send_failed: 'serious',
  supplier_batch_storage_unavailable: 'serious',
  supplier_export_audit_failed: 'serious',
  supplier_import_failed: 'serious',
  supplier_rating_cache_read_failed: 'serious',
  supplier_rating_cache_write_failed: 'serious',
  supplier_rating_model_failed: 'serious',
  supplier_update_form_audit_failed: 'serious',
  supplier_template_failed: 'serious',
  supplier_template_file_unavailable: 'serious',
  order_reply_held_overflow: 'warning',
  order_state_scan_limit: 'warning',
  price_file_date_fallback: 'warning',
  supplier_rating_model_limit: 'warning',
  shortlist_compare_failed: 'warning',
  shortlist_compare_partial: 'info',
  // П.2 от 07.12: вид запроса (числа и вид, без текста заявки) и сбой чтения видов пула -
  // шорт-лист собирается без группировки по виду.
  shortlist_supply_kind: 'info',
  shortlist_pool_kinds_failed: 'warning',
  // patch-143 Z6: вид карточек без вида при шорт-листе (числа), сбой определения и журнала.
  shortlist_kind_detect: 'info',
  shortlist_kind_detect_failed: 'warning',
  shortlist_kind_audit_failed: 'warning',
  // Веб-поиск с моделью: сбой не ломает ход, есть запасной путь (запросы по названиям позиций,
  // кандидат без обогащения), поэтому warning, а не serious.
  web_enrich_model_failed: 'warning',
  // Отказ шлюза на маршруте страниц сайтов: факты взяты разбором кодом, ход не ломается.
  web_enrich_page_fallback: 'warning',
  web_enrich_search_failed: 'warning',
  web_query_plan_failed: 'warning',
  web_query_planner_fallback: 'warning',
  // .84 (F22): сводка выдачи сильной моделью не удалась, отбор хитов - прежним классификатором.
  web_aggregate_fallback: 'warning',
  // Повтор веб-поиска (R7) оборван лимитом или сбоем поиска: проверяется найденное, ход цел.
  web_retry_search_stopped: 'warning',
  // Классификация хитов: сбой модели оставляет кандидатов как есть (название по домену).
  web_hit_classify_failed: 'warning',
  // Этап 121: гибридный поиск по прайсам. Сбой эмбеддингов - поиск по словам, импорт цел.
  price_embeddings_failed: 'warning',
  price_search_embed_failed: 'warning',
  // Проверка строк прайсов моделью: сбой пачки - деление пополам; не ответившие строки идут
  // непроверенными, не как «тот же товар» (patch-142).
  price_relevance_failed: 'warning',
  // Сбой повторной проверки отсеянных строк (patch-144): строки остаются отсеянными (первая
  // оценка), ход идёт дальше.
  price_relevance_recheck_failed: 'warning',
  // Повтор начала названия в ответе не совпал с названием ключа (patch-144): оценка не принята,
  // ключ переспрашивается малой пачкой, снова чужой - идёт непроверенным.
  price_relevance_echo_mismatch: 'warning',
  // Прямой маршрут проверки строк запрошен, а маршрута страниц нет (patch-144): проверка идёт
  // основным шлюзом.
  price_relevance_direct_route_unavailable: 'warning',
  // Подбор контрактных предложений по виду (patch-145): сбой пачки - её пары решает прежнее
  // правило слов; чужой повтор начала названия - переспрос, затем правило слов; подбор включён,
  // а маршрута страниц нет - только правило слов.
  contract_offer_kind_failed: 'warning',
  contract_offer_kind_echo_mismatch: 'warning',
  contract_offer_kind_route_unavailable: 'warning',
  supplier_card_fit_failed: 'warning',
  // Подтверждение вида изделия у строк прайса (order/60): карточки поставщиков не прочитались.
  row_kind_cards_failed: 'warning',
  // Итог сверки вида изделия с категориями поставщика (16.12): сколько строк убрано и оставлено
  // без подтверждения; только числа, текста карточек нет.
  row_kind_verdicts: 'info',
  row_kind_unknown: 'info',
  // Прямой маршрут тредов (patch-145, MODEL_DIRECT_ROUTE_THREADS): тред в списке, а маршрута
  // страниц нет - основной шлюз; эхо ключа не совпало - переспрос, затем прежний путь треда.
  model_direct_route_unavailable: 'warning',
  model_direct_route_echo_mismatch: 'warning',
  // info
  price_embeddings_filled: 'info',
  price_relevance_check: 'info',
  // Итог подбора контрактных предложений за ход: решено словами / моделью / откатом (patch-145).
  contract_offer_kind_match: 'info',
  supplier_card_fit: 'info',
  // Вызов треда прямым маршрутом (patch-145): тред, маршрут и числа сверки эха.
  model_direct_route: 'info',
  // Итог пачек проверки цен (patch-142): ответившие, деления, непроверенные строки - числа.
  price_relevance_batches: 'info',
  // Этап 121: обогащение карточек поставщиков через интернет; сбой не убирает поставщика из списка.
  supplier_enrich: 'info',
  supplier_enrich_failed: 'warning',
  // Проверка сайтов показанных поставщиков: счётчики и сбой читателя (строка остаётся).
  shortlist_site_check: 'info',
  shortlist_site_check_failed: 'warning',
  // Этап 220: разовый проход по ящику-источнику. Сбой модели или записи - пропуск письма без
  // записи, прогон идёт дальше.
  supplier_mail_enrich_classify_failed: 'warning',
  supplier_mail_enrich_rejected: 'warning',
  supplier_mail_enrich_audit_failed: 'warning',
  // Письмо закрыто после предела повторов оценки: потеря сведений письма, на это смотрит человек.
  supplier_mail_enrich_abandoned: 'warning',
  // Этап 221: синхронизация карточек поставщиков с CRM. Сбой записи компании - пропуск без
  // остановки прохода; нет прав вебхука на CRM - ошибка настройки, на неё смотрит владелец.
  supplier_crm_sync: 'info',
  supplier_crm_sync_rejected: 'warning',
  supplier_crm_sync_audit_failed: 'warning',
  // Список 01.12, п. 7-8: тип или вид уже записан в карточку, не записалась строка аудита.
  supplier_classify_audit_failed: 'warning',
  supplier_crm_sync_access_denied: 'warning',
  // Ревью 221: расхождение связи компании с карточкой решает человек; фильтр признака
  // «поставщик» на портале, скорее всего, не сработал или не нашёл ни одной компании.
  supplier_crm_sync_link_mismatch: 'warning',
  supplier_crm_sync_filter_suspect: 'warning',
  crm_suppliers_sync_ignored: 'warning',
  bitrix24_crm_suppliers: 'info',
  // П.12 от 01.12: ночной проход. Занятая блокировка - штатно (идёт ручной проход, тик
  // повторится). Незаконченный проход, потеря блокировки, непрочитанные части карточек и
  // подозрительная пропажа означают неполные сведения: на них смотрит владелец.
  supplier_crm_sync_busy: 'info',
  supplier_crm_sync_incomplete: 'warning',
  supplier_crm_sync_lock_lost: 'warning',
  supplier_crm_sync_unlock_failed: 'warning',
  supplier_crm_sync_unread: 'warning',
  supplier_crm_sync_missing_suspect: 'warning',
  // Задача 201: привязка к компаниям Битрикс24 по ИНН. Неоднозначные ИНН не привязываются, их
  // число смотрит владелец; сбой чтения портала повторится следующим тиком.
  supplier_bitrix_link: 'info',
  supplier_bitrix_link_ambiguous: 'warning',
  supplier_bitrix_link_failed: 'warning',
  supplier_bitrix_link_skipped: 'info',
  // Задача 201: «только из Битрикса» не смог прочитать карточки - список остался без ограничения.
  shortlist_bitrix_only_failed: 'warning',
  shortlist_bitrix_flag_ignored: 'info',
  // Пункты отчёта не потеряны, но их никто не видит: ждут получателя или следующей отправки.
  supplier_crm_report_no_recipient: 'warning',
  supplier_crm_report_failed: 'warning',
  // Разовая разметка типов по Bitrix24 (08.12.2026): карточка не записана, повтор запуска.
  supplier_types_bitrix_write_failed: 'warning',
  // patch-137: итог разовой сборки файла соответствия слитых карточек (только счётчики).
  crm_merged_map: 'info',
  // Этап 222: обзор почты сотрудников и предложения завести карточки. Сбой оценки письма или
  // ящика одного сотрудника - пропуск без остановки прохода; закрытое после предела повторов
  // письмо и сбой записи ответа - потеря сведений, на неё смотрит человек. Итог прохода и ответ
  // сотрудника - штатное; отключённая почта - предупреждение.
  supplier_mail_proposals: 'info',
  // Разбор 18.12: портфолио с диска К и письма info@ (выключены флагами).
  portfolio_disk_tick: 'info',
  portfolio_disk_sync: 'info',
  portfolio_disk_fill: 'info',
  portfolio_disk_judge: 'info',
  portfolio_disk_no_link: 'warning',
  mail_proposals_info_ignored: 'warning',
  supplier_mail_proposals_classify_failed: 'warning',
  supplier_mail_proposals_abandoned: 'warning',
  supplier_mail_proposals_employee_failed: 'warning',
  supplier_mail_proposal_decision: 'info',
  supplier_mail_proposal_item_skipped: 'warning',
  // Этап 233: реквизиты из письма не применены автоматически, ждут подтверждения человека.
  supplier_mail_requisites_withheld: 'warning',
  // Этап 233: правку с реквизитами письма показать не удалось, осталась пометка на карточке.
  supplier_mail_requisites_offer_failed: 'warning',
  // Этап 233: в обследовании доверия не удалось прочитать один из ящиков.
  mail_trust_survey_mailbox_failed: 'warning',
  supplier_mail_proposal_audit_failed: 'warning',
  supplier_mail_auto_enrich_audit_failed: 'warning',
  supplier_mail_auto_enrich_failed: 'warning',
  supplier_mail_proposal_unavailable: 'warning',
  supplier_mail_proposal_letters_unavailable: 'warning',
  mail_proposals_ignored: 'warning',
  // Этап 220b: сбой аудита при применении подтверждённого пункта отчёта (запись уже сделана).
  supplier_mail_backfill_audit_failed: 'warning',
  // Этап 163: названный поставщик без карточки - предложение, ответ сотрудника и заведённая
  // карточка по сайту; все три - обычный ход работы, не сбой.
  supplier_card_offer: 'info',
  supplier_card_offer_decision: 'info',
  supplier_card_from_site: 'info',
  // Этап 182: поиск поставщика по базе у остальных агентов; только коды и счётчики, без названий.
  supplier_lookup: 'info',
  supplier_lookup_offer: 'info',
  supplier_lookup_decision: 'info',
  supplier_lookup_unavailable: 'warning',
  web_query_plan: 'info',
  web_aggregate_done: 'info',
  web_hit_classify: 'info',
  web_hit_classify_done: 'info',
  web_hits_refined: 'info',
  // .84 F25: включён ли широкий плановый поиск (100 результатов) при сборке
  wide_web_search: 'info',
  shortlist_ranked: 'info',
  // Названные сотрудником поставщики в шорт-листе: только числа итогов по названиям.
  shortlist_named_suppliers: 'info',
  // Этап 141: прежние плановые проверки срока ответа сняты, старые задачи завершаются молча.
  sla_check_retired: 'info',
  bitrix24_user_contact: 'info',
  price_disk_sync: 'info',
  price_disk_run_retried: 'info',
  price_disk_run_failed: 'serious',
  price_disk_run_file_missing: 'warning',
  price_disk_run_settle_failed: 'warning',
  background_settle_failed: 'warning',
  // П.5 от 07.12: второй проход по диску, пока идёт первый, пропускается.
  price_disk_pass_busy: 'info',
  // П.4 от 07.12: сверка имени файла моделью; сбой и предел - вопрос сотруднику, не авария.
  price_disk_supplier_model: 'info',
  // Тема 4 этапа 151: акционное вложение письма пропущено при индексации.
  price_mail_promo_skipped: 'info',
  price_disk_supplier_failed: 'warning',
  price_disk_unloaded_report_failed: 'warning',
  // Пометка «файла прайса нет на диске» (D9): итог прохода и сбой сверки источников.
  price_source_state: 'info',
  price_source_state_failed: 'warning',
  price_disk_ask_recipient_failed: 'warning',
  // Этап 155: координаты цен не сохранены, правка в исходном файле для импорта недоступна.
  price_source_cells_failed: 'warning',
  order_digest_mailbox_not_connected: 'info',
  order_digest_sent: 'info',
  // Выключенный тред пропущен сводкой по команде оператора: штатно, не сбой.
  order_digest_thread_off_skipped: 'info',
  // Цена поставщика не проверена моделью (этап 66): сотрудник видит её без отметки проверки.
  price_relevance_unverified: 'warning',
  order_mail_index_backfilled: 'info',
  order_reply_legacy_sent_skipped: 'info',
  order_reply_mailbox_not_connected: 'info',
  // patch-141 N: привязка ответа поставщика без метки - сбой и неразборчивый ответ модели
  // (письмо уходит сотруднику на выбор заявки), пропуск и итог сверки по смыслу.
  order_reply_match_failed: 'warning',
  order_reply_match_unparsed: 'warning',
  order_reply_match_skipped: 'info',
  order_reply_content_match: 'info',
  order_reply_unknown_sender_skipped: 'info',
  order_request_text_prepared: 'info',
  order_selection_index_backfilled: 'info',
  price_file_authorship: 'info',
  price_stale_files_opened_redirected: 'info',
  price_file_year_anchor: 'info',
  price_mail_assessment: 'info',
  price_mail_scan: 'info',
  price_stale_content_check: 'info',
  // Без класса в таблице с этапов 120-127: сбои вложений и выгрузки - агент ответил без файла,
  // сбои поиска на сайте - карточка осталась без части данных; итог выбора страниц - событие.
  intake_attachments_failed: 'warning',
  shortlist_xlsx_unavailable: 'warning',
  shortlist_xlsx_failed: 'warning',
  shortlist_xlsx_note_failed: 'warning',
  shortlist_profiles_failed: 'warning',
  shortlist_cards_failed: 'warning',
  shortlist_cards_superseded: 'info',
  // patch-167: дозаполнение файла карточек после показа не удалось (файл уходит без него).
  shortlist_cards_fill_failed: 'warning',
  shortlist_cards_audit_failed: 'warning',
  // Дополнение с сайтов и запас времени хода: список уходит и без них, с пометкой.
  shortlist_web_details: 'info',
  shortlist_web_details_failed: 'warning',
  shortlist_site_product: 'info',
  shortlist_site_fact: 'info',
  card_site_proof: 'info',
  card_site_proof_limited: 'info',
  shortlist_site_host_swapped: 'info',
  // patch-147: SUPPLIER_DIGEST_SHORTLIST включён, а схема v2 не собрана - прежнее чтение.
  shortlist_site_scheme_missing: 'warning',
  shortlist_time_reserve: 'warning',
  supplier_site_model_failed: 'warning',
  supplier_contacts_search_failed: 'warning',
  site_pages_pick_failed: 'warning',
  site_pages_read_failed: 'warning',
  site_pages_picked: 'info',
  web_enrich_prices: 'info',
  // Этап 216: Telegram-канал как источник шорт-листа. Сбой одного поста или всего источника
  // не ломает ход: остальные источники отработали, поэтому warning, а не serious.
  telegram_post_failed: 'warning',
  telegram_source: 'info',
  telegram_source_unavailable: 'warning',
  telegram_source_failed: 'warning',
  // Этап 9s: архив файлов чатов. Сбой записи не ломает ход сотрудника (файл просто не
  // сохранён), вытеснение по пределу объёма - сигнал владельцу, остальное - штатные события.
  chat_attachment_saved: 'info',
  chat_attachment_skipped: 'info',
  chat_attachment_failed: 'warning',
  chat_attachments_evicted: 'warning',
  chat_attachments_purged: 'info',
  // Бой 16.12: отмена запроса к модели нашей стороной (таймаут сводки сессии 3 с) не авария.
  model_request_cancelled: 'warning',
  model_format_retry: 'warning',
  model_format_retry_unavailable: 'warning',
  model_failure_salvaged: 'warning',
  site_budget_finalized: 'warning',
  model_cancel_quiet_unavailable: 'warning',
};

/**
 * События платформы, чей класс проект заменяет своим (передаётся в манифест как
 * `eventSeverityOverrides`; каждое событие обязано быть в `PROJECT_EVENT_SEVERITY`).
 */
export const PROJECT_EVENT_SEVERITY_OVERRIDES: readonly string[] = ['web_fetch_rate_limited'];
