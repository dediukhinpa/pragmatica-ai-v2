# Патч 216, пакет .79: кнопки файлов диска К, портфолио, пометка об удалённом прайсе

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`): две миграции базы (`app/031`, `app/032`), новый
образ `app`, две новые переменные в `compose.project.yml` и две строки `.env`:
`DISK_FILE_BUTTONS_ENABLED=true` (кнопки файлов диска К) и `PORTFOLIO_DISK_SYNC_ENABLED=true`
(автоматический перенос портфолио). Изменений шлюза нет. Платных вызовов патч не добавляет.

Порядок (миграции ДО образа):

1. Бэкап (шаг 2): `.env` и файлы compose; копию базы патч снимает сам.
2. Патч 216 (шаг 3): контроль паузы ботов, копия базы (`pg_dump`), миграции 031 и 032,
   замена `images.lock` и `compose.project.yml`, две строки `.env` и новый образ `app`.
3. Проверка (шаг 4): переменные у `app`, кнопка, пометка прайса, портфолио.

Ставится **только поверх боя после patch-215** (`images.lock` `1.3.3-pragmatika.78`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-215.

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.79`, собранный на той же основе `app-base` 1.3.4, что и .78. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Прочие образы
(`documents` от patch-200, `pseudonymizer` от patch-146, `mask` и остальные) - из lock боя.

Образ собирается с шагом `apply-adapters-patch.ts` в Dockerfile `app` (патч пакета
`@business-ai/adapters` 1.3.4: без него кнопки `dfile:` не работают). Без патча `app` с
`DISK_FILE_BUTTONS_ENABLED=true` на старте падает с ошибкой конфигурации; тогда проверка
здоровья не проходит и патч сам откатывает образ (раздел 8).

### 1.1. Миграции (порядок строгий: 031, затем 032, ДО нового образа)

- `app/031_disk_file_links.sql`: таблицы `disk_file_links` (связь «идентификатор кнопки - файл
  диска - сотрудник - чат») и `disk_file_deliveries` (журнал выдачи: кто, какой файл, когда, без
  содержимого).
- `app/032_price_items_source_state.sql`: столбец `price_items.source_state` (файла прайса нет
  на диске: `deleted` или `archived`; пусто - файл на месте).

Обе миграции аддитивны и идемпотентны (`IF NOT EXISTS`). Код .79 без 032 падает на выборках
цен, поэтому патч применяет миграции ДО замены `app`; при сбое миграции `app` не заменяется.
Перед миграциями патч снимает копию базы (`pg_dump -Fc`, файл `db-before-patch216-*.dump` в
бэкапе) и проверяет: в `schema_migrations` есть `app/030_supplier_bitrix_company_id`; новых таблиц
и столбца в базе ещё нет; после раннера обе версии записаны, таблицы и столбец созданы, роль
приложения (та же, что у раннера и базы, явных `GRANT` в проекте нет) владеет таблицами и имеет
SELECT, INSERT, UPDATE, DELETE, USAGE и UPDATE на последовательность
`disk_file_deliveries_id_seq`, SELECT и UPDATE на столбец `source_state`; число строк
`price_items` не изменилось. Блокировки ждут не дольше 30 с. Значения из базы не печатаются.

Код .78 работает на базе с этими миграциями (новые таблицы и столбец он не читает): откат образа
базу НЕ откатывает. Откат базы - отдельная команда (раздел 8).

### 1.2. Что меняется в .79

- **Кнопка файла диска К** (`DISK_FILE_BUTTONS_ENABLED=true`). Под ответом бота о материалах
  поставщика появляются до 5 кнопок `dfile:<16 знаков hex>`; по нажатию (или просьбе «пришли этот
  файл») бот присылает файл вложением в чат.
  - Файл получает только тот сотрудник, которому он показан, и только в том же чате (треде):
    связь хранится в `disk_file_links` и проверяется при КАЖДОМ нажатии, чужая кнопка (другой
    сотрудник, другой чат, подделанный идентификатор) - отказ.
  - Сотрудник должен быть действующим в Битрикс24 на момент нажатия (статус запрашивается заново,
    мимо кэша каталога); портал не ответил - отказ, файл не уходит.
  - Срока давности у кнопки нет: она работает и после «Нового диалога», чистки состояния и
    перезапуска (связь в базе). Если файл на диске обновили после
    показа, бот присылает нынешнюю версию с пометкой и датой; переименованный или перенесённый
    файл находится по хэшу; удалён - отказ с понятным текстом.
  - Только изнутри Битрикс24 (чат портала): своего адреса скачивания нет, файл не выдаётся по
    ссылке и вне чата.
  - Отдаются файлы только из корневой папки `produkciya`; не отдаются временные файлы Office
    (`~$...`), секреты, договоры, реестры и отчётность (то же закрытие, что у «Поиска
    поставщика»), размер вложения не больше 100 МБ. Каждая выдача пишется в
    `disk_file_deliveries`.
- **Пометка об удалённом прайсе** (миграция 032, включается кодом, отдельной переменной нет).
  Проход прайсов по диску после УСПЕШНОГО чтения диска записывает `price_items.source_state`:
  `deleted` (файла нет ни по записанному пути, ни по хэшу, ни под другим именем) или `archived`
  (перенесён в папку «Архив»). Пометка «файл прайса удалён с диска К, поэтому уточните цену у
  поставщика» (для архива - «прайс перенесён в архив, ...») ставится у цены в шорт-листе, Excel
  и ответе о ценах кодом, не моделью; поставщику и клиенту она не уходит. **Пометка «удалён»
  появляется только со второго прохода подряд**: первый проход лишь запоминает кандидата в
  журнале, а переименованный или перенесённый файл за это время находится по хэшу и пометки не
  получает. Пока диск не читается или корень пропал (в нём осталось меньше половины файлов
  прошлого прохода), пометки не ставятся и не снимаются. Файл вернулся на место - признак снят.
- **Отбор портфолио** (`PORTFOLIO_DISK_SYNC_ENABLED=true`). Служба раз в 6 часов переносит с
  диска К в портфолио карточек поставщиков презентации (pptx, ppt, key, odp) и PDF с признаком
  портфолио в имени файла или папки (презентация, каталог, портфолио, коллекция, бренд и т. п.);
  не более 20 загрузок за проход (константа кода, настройкой не меняется, патч её не трогает).
  Не берутся: PDF без признака («спорно»), документы учёта и личные документы (паспорт,
  реквизиты, счёт, акт, устав, доверенность, договор, оферта, резюме и т. п.), сертификаты,
  прайсы, требования к макету, отчёты, временные файлы Office, архивные папки, копии и старые
  версии при наличии оригинала. Корни `zakupki` и `sait` автоматически не берутся: оттуда файлы
  идут только командой `portfolio-disk-fill --folder=<путь> --supplier=<id>` (вручную, по одной
  папке; сухой прогон по умолчанию, запись с `--apply`).
- Остальное из .78 (порядок списка поставщиков, одна строка на поставщика, закрытые разделы,
  обзор info@ `SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=true`) остаётся как есть.
- **Контроль паузы ботов перед пересозданием `app`** (`tools/check-bots-idle.sh` и
  `lib/bots-idle-gate.sh` в пакете; только чтение). Подробности - раздел 6.1.

Файлы дерева: `images.lock` и `compose.project.yml` (у `app` добавлены две переменные:
`DISK_FILE_BUTTONS_ENABLED` и `PORTFOLIO_DISK_SYNC_ENABLED`, умолчание обеих `false`). В `.env`
патч пишет две строки: `DISK_FILE_BUTTONS_ENABLED=true` и `PORTFOLIO_DISK_SYNC_ENABLED=true`
(заменить, если ключ есть, иначе дописать в конец); копия `env-before-patch216` делается до
правки.

Опоры строк (проверяются на preflight до любых изменений, значения не печатаются, только
имена): у `app` `SUPPLIER_FILES_ENABLED=true` (поиск файлов поставщика),
`BITRIX24_LARGE_UPLOAD_MODE=link` и заданы `BITRIX24_WEBHOOK_URL` и
`BITRIX24_LARGE_UPLOAD_FOLDER_ID` (непустые: вебхук портала и папка Диска для загрузок
портфолио). Без них `app` с включёнными флагами не стартовал бы или
перенос портфолио молча не работал бы, поэтому preflight откажет (код 3, бой не тронут).

Не меняются: прочие строки `.env` и переменные прошлых патчей у `app`, в том числе
`SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=true` (patch-215), лимиты patch-182
(`WEB_FETCH_MAX_PER_TURN=600`, `WEB_SEARCH_MAX_PER_TURN=600`, `YANDEX_SEARCH_DAILY_MAX=10000`,
`WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW=2000`), `SHORTLIST_REASON_MODEL_ENABLED=true` (patch-183),
patch-141, patch-144, patch-145 (`CONTRACT_OFFER_KIND_MATCH`, `MODEL_DIRECT_ROUTE_THREADS`,
`PSEUDONYMIZER_THREAD_PER_CALL`), patch-147 (`DOCUMENTS_FILL_REPORT_MODE`,
`SUPPLIER_DIGEST_AGENTIC`, `SUPPLIER_DIGEST_SHORTLIST`, `REPLY_REASONING_GUARD_ENABLED`,
`STEP_TEXT_ALL_AGENTS_ENABLED`, `CHAT_DRAFT_STREAMING`); флаги псевдонимизатора patch-146. После
замены `app` патч проверяет значения (по хэшам и `printenv`), иначе автооткат.

## 2. Простой

Одно пересоздание `app`: 30-60 с бот не отвечает. Весь запуск с проверками и выдержкой 2 мин -
несколько минут.

## 3. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит: у боевого
сервера нет входа в cr.yandex, он переносится архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-216 && tar -xzf "$R/patch-package.tgz" -C ~/patch-216 --strip-components=1
cd ~/patch-216 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.79
ls reference/                                        # 1.3.3-pragmatika.78 (бой после patch-215)
bash transfer-images-216.sh --images-tar "$R/patch216-images.tar"
```

`transfer-images-216.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-216` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-216.tgz
scp "$R/patch216-images.tar" pragmatika-ru:~/patch216-images.tar
for pair in "$R/patch-package.tgz:patch-216.tgz" "$R/patch216-images.tar:patch216-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-215 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-216 && tar -xzf ~/patch-216.tgz -C ~/patch-216 --strip-components=1
cd ~/patch-216 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.78/images.lock) >/dev/null \
  && echo "бой после patch-215" || echo "НЕ после patch-215"
```

Ожидается `бой после patch-215`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch216`) и список контейнеров. Копию базы патч снимает
сам (`pg_dump`). Своя копия файлов:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-216-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-216-$T/"
sudo ls -l "/root/backups/before-216-$T"
```

## 6. Шаг 3 на бою: патч 216 (preflight и применение)

```bash
cd ~/patch-216
I=/home/prag/patch216-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.79`
меняет только `app`, платформа 1.3.4, две строки `.env`, миграции 031 и 032); `строки .env`;
`переменные до замены` (опоры: `SUPPLIER_FILES_ENABLED=true`, `BITRIX24_LARGE_UPLOAD_MODE=link`,
`BITRIX24_WEBHOOK_URL` и `BITRIX24_LARGE_UPLOAD_FOLDER_ID` заданы; переменные patch-135, 141,
144, 145, 147, 182, 183, 215 у `app` есть); `прежнее состояние` (lock patch-215); `база` (в
учёте `app/030_supplier_bitrix_company_id`, новых таблиц и столбца нет, место под копию базы);
`боевые файлы compose`; `состав пакета` называет контроль паузы ботов; `конфигурация compose`
(отличается от боевой только образом `app` и двумя переменными); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-215 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; миграции 031 или 032
уже есть в учёте или таблицы и столбец уже есть в базе без учёта (состояние не от patch-216);
боевые файлы compose правлены по существу; `compose.project.yml` пакета отличается от боевого не
только двумя новыми переменными; не заданы опоры строк `.env` (имена в отказе, значения не
печатаются); lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе `app-base`);
нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти. Контроль
паузы ботов на `--preflight-only` не запускается.

Миграции при применении: после копии базы, до замены `app`. Сбой миграций: раннер идемпотентен,
`app` не заменяется, патч откатывает файлы (образ не менялся), код 1; базу в этом случае
патч откатывает только командой раздела 8.

### 6.1. Контроль паузы ботов (gate)

Запускается при применении (не на `--preflight-only`) ПЕРЕД любыми изменениями: бэкапом,
заменой файлов и пересозданием `app`. Скрипт `tools/check-bots-idle.sh` (только чтение) смотрит
журнал `app` за 5 минут (события приёма и хода) и в базе открытые или свежие записи очереди
входящих и журнала ходов; проверка выполняется дважды с паузой 20 с. Последняя строка его вывода
- `IDLE: ...` или `BUSY: ...`.

- **IDLE** - патч продолжает: бэкап, замена, пересоздание.
- **BUSY** (или нет ответа от docker/psql - считается занятым) - патч ждёт 30 с и повторяет, пока
  не истекло `--idle-wait-min` минут (по умолчанию 10). Попытки пишутся в журнал запуска
  (`боты заняты или нет ответа ...`). Ожидание исчерпано - отказ с кодом 3
  (`боты заняты: пересоздание app отменено, бой не тронут`): ничего не заменено.
- **Что делать при BUSY.** Повторить позже в паузу ботов (ночью, в обед): снова
  `sudo bash patch.sh --images-tar "$I"`; можно дать больше времени: `--idle-wait-min 30`.
  Проверить вручную можно так (только чтение, ничего не пишет):

```bash
cd ~/patch-216
sudo bash tools/check-bots-idle.sh --local --docker docker | tail -3
```

- **Пропуск контроля - только по решению владельца**, отдельным явным шагом, и только если
  работа с сообщениями сотрудников в этот момент допустима к прерыванию:

```bash
sudo env OWNER_CONFIRMED_SKIP_IDLE=yes bash patch.sh --skip-idle-check --images-tar "$I"
```

  Флаг `--skip-idle-check` без `OWNER_CONFIRMED_SKIP_IDLE=yes` в окружении патч не принимает
  (код 2). Пропуск срабатывает не сразу, а после того, как ожидание `--idle-wait-min` исчерпано
  (занято остаётся занято), и пишется в журнал словами `ПРОПУСК контроля паузы ботов по решению
  владельца`.

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 8) |

Бэкап: `/root/backups/pragmatika-patch216-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-216-latest`; архив результата `/root/patch216-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-216` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

Две строки патча (ожидается `true` дважды) и опоры (`true`, `link`); непустоту двух других
опор проверяем без вывода значений (ожидается `ok` дважды):

```bash
sudo docker exec pragmatika-app-1 printenv DISK_FILE_BUTTONS_ENABLED PORTFOLIO_DISK_SYNC_ENABLED \
  SUPPLIER_FILES_ENABLED BITRIX24_LARGE_UPLOAD_MODE SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED
for v in BITRIX24_WEBHOOK_URL BITRIX24_LARGE_UPLOAD_FOLDER_ID; do
  sudo docker exec pragmatika-app-1 sh -c "test -n \"\$$v\" && echo ok $v"
done
```

Миграции в учёте и схема (значения не выводятся, ожидается `2` и `3`):

```bash
sudo docker exec pragmatika-postgres-1 psql -U pragmatika -d pragmatika -Atc \
  "SELECT count(*) FROM schema_migrations WHERE version IN \
   ('app/031_disk_file_links','app/032_price_items_source_state')"
sudo docker exec pragmatika-postgres-1 psql -U pragmatika -d pragmatika -Atc \
  "SELECT (SELECT count(*) FROM information_schema.tables \
     WHERE table_name IN ('disk_file_links','disk_file_deliveries')) \
   + (SELECT count(*) FROM information_schema.columns \
     WHERE table_name='price_items' AND column_name='source_state')"
```

Остальные переменные прошлых патчей:

```bash
sudo docker exec pragmatika-app-1 printenv MODEL_PRICES_FILE
sudo docker exec pragmatika-app-1 sh -c 'test -s "$MODEL_PRICES_FILE" && echo "таблица цен есть"'
for v in SHORTLIST_REASON_MODEL_ENABLED CONTRACT_REGISTRY_PATH \
  WEB_FETCH_MAX_PER_TURN WEB_SEARCH_MAX_PER_TURN YANDEX_SEARCH_DAILY_MAX \
  WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW WEB_SEARCH_USER_MAX_PER_WINDOW \
  DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
  REPLY_REASONING_GUARD_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED CHAT_DRAFT_STREAMING \
  CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL \
  EMBEDDINGS_TIMEOUT_MS SUPPLIER_LIST_FILL_ENABLED SUPPLIER_CARD_FILL_WRITE_ENABLED \
  SUPPLIER_CARD_FIT_MODEL_ENABLED DIRECT_TOOL_CALL_ENABLED; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Журнал хода чата (с .64; ожидается `true`) и поиск файлов (с .58; ожидается `true`):

```bash
sudo docker exec pragmatika-app-1 printenv CHAT_TURN_JOURNAL_ENABLED SUPPLIER_FILES_ENABLED
```

Прочее: `SHORTLIST_REASON_MODEL_ENABLED=true` (patch-183), `CONTRACT_REGISTRY_PATH` - как до патча,
`WEB_FETCH_MAX_PER_TURN=600`, `WEB_SEARCH_MAX_PER_TURN=600`,
`YANDEX_SEARCH_DAILY_MAX=10000`, `WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW=2000`,
`WEB_SEARCH_USER_MAX_PER_WINDOW=200`; `/app/project/src/model-prices.json` (строка `.env`
patch-152), `таблица цен есть`; прочие - как до патча
(строки `.env` .10: `reply`, `true`, `true`, `true`, `true`, `false`;
`CONTRACT_OFFER_KIND_MATCH=true`, список тредов целиком, `PSEUDONYMIZER_THREAD_PER_CALL=true`);
`EMBEDDINGS_TIMEOUT_MS` не меньше 60000 (пусто - умолчание платформы 60000, тоже годится).
Меньше 60000 - сказать разработчику до живой проверки 7.2. `SUPPLIER_LIST_FILL_ENABLED` -
`true` или значение строки `.env`, как до патча; так же `SUPPLIER_CARD_FILL_WRITE_ENABLED`;
`SUPPLIER_CARD_FIT_MODEL_ENABLED` - как до патча (`false`, пока владелец не включил).
Для проверки сроков по строкам шорт-листа `DIRECT_TOOL_CALL_ENABLED` и `SUPPLIER_LIST_FILL_ENABLED`
должны быть `true` или пустыми (пусто - включено).

### 7.2. Живая проверка (выполняет связной)

На тестовом сотруднике; писем поставщикам не отправлять.

1. Ожидание остановки у нового контейнера `app` (число, секунды); ожидается `60`:

```bash
sudo docker inspect -f '{{.Config.StopTimeout}}' pragmatika-app-1
```

2. Контроль паузы ботов: в журнале запуска (`/root/.pragmatika-cutover/patch-216-latest/`)
   есть отметка, что контроль пройден.
3. Смоук: написать боту «найди 10 поставщиков ...» - ответ приходит, без имён инструментов.
4. В журнале `app` нет новых ошибок за время проверки, в том числе нет ошибки старта по
   `DISK_FILE_BUTTONS_ENABLED` (она означала бы, что в образе нет патча adapters).
5. Кнопка: спросить материалы поставщика, у которого есть файл в `produkciya`; под ответом
   есть кнопка (`dfile:...`); нажать - файл приходит вложением в тот же чат. Нажать повторно в
   течение 30 с - второй раз файл не уходит. Кнопку из чужого чата или от другого сотрудника
   нажать нельзя (отказ); проверить на втором тестовом сотруднике.
6. Пометка прайса: после первого прохода прайсов `source_state` ещё пуст; «удалён» появится
   со второго прохода подряд. До этого проверка - только что цены по-прежнему отвечают без
   ошибок (запрос цены идёт по столбцу 032).
7. Портфолио: в журнале `app` после ближайшего тика (раз в 6 ч) нет ошибок службы переноса;
   число загрузок за проход не больше 20; в карточке поставщика появился файл портфолио.
   Загрузку папки (`portfolio-disk-fill --folder=... --supplier=...`) сначала запускать без
   `--apply` (сухой прогон) и только потом по решению владельца с `--apply`.

Не так (патч отказал по BUSY, `StopTimeout` не 60, ход оборван без следа, ошибка старта) - время,
вывод команд и журнал запуска разработчику; откат по разделу 8 - по решению владельца.

## 8. Откат к .78

Откат образа и откат базы - РАЗНЫЕ команды: .78 работает на базе с миграциями.

### 8.1. Откат образа и настроек (базу не трогает)

Через развёртыватель (возвращает бой на .78): `sudo pragmatika-deploy rollback 216`. Либо вручную:

```bash
ssh -t pragmatika-ru 'cd ~/patch-216 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml`, `.env` - из копии `env-before-patch216`
(строки `DISK_FILE_BUTTONS_ENABLED` и `PORTFOLIO_DISK_SYNC_ENABLED` убираются: кнопки и перенос
портфолио снова выключены), поднимает `app` на прежнем образе, проверяет `/ready`, боты, образы и
переменные. Базу НЕ меняет: миграции 031 и 032 остаются в учёте, таблицы и столбец на месте
(прежний `app` их не читает); файлы миграций остаются в дереве боя. Если миграции в учёт не
попали - файлы из дерева убираются. Повторный `--rollback` безопасен. Автооткат при сбое
применения делает то же. Данные кнопок (`disk_file_links`, журнал выдачи) и пометки прайса
остаются в базе и снова пригодятся при повторной установке .79.

### 8.2. Откат базы (отдельно, по решению владельца)

Нужен, только если миграции надо убрать из базы совсем. Теряются данные новых таблиц (связи
кнопок и журнал выдачи) и пометки `source_state`. Только ПОСЛЕ 8.1 (боевой lock обязан быть .78,
иначе команда откажет):

```bash
ssh -t pragmatika-ru 'cd ~/patch-216 && \
  sudo OWNER_CONFIRMED_DB_ROLLBACK=yes bash patch.sh --rollback-db'
```

Команда снимает копию базы (`pg_dump`, `db-before-rollback-db-*.dump`), останавливает `app`,
применяет `app/rollback/032_down.sql`, затем `app/rollback/031_down.sql` (каждую одной
транзакцией, блокировки ждёт до 30 с), проверяет, что версий нет в `schema_migrations`, а
таблиц и столбца нет в базе, убирает файлы 031 и 032 из дерева миграций боя и поднимает `app` на
прежнем образе. Без `OWNER_CONFIRMED_DB_ROLLBACK=yes` команда откажет. Сбой - код 4: прежний
`app` поднят (он работает и с новой, и со старой схемой), повторить позже.

Без `patch.sh` (порядок строгий: копия базы, остановка `app`, 032 назад, затем 031):

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-216-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app    # образ .78 (8.1)
# затем, только по решению владельца, откат базы:
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh stop app
for f in 032_down 031_down; do
  sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh exec -T postgres psql -U pragmatika -d pragmatika \
    --single-transaction -v ON_ERROR_STOP=1 <"/opt/pragmatika-v2/db/app/rollback/$f.sql"
done
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

После ручного отката базы удалить из `schema_migrations` версии `app/032_price_items_source_state`
и `app/031_disk_file_links` (их удаляют сами файлы `*_down.sql`; проверить запросами из
7.1: ожидается `0` и `0`).

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker и базы (`tools/patch-216.test.sh`, в
  том числе миграции, копия базы, права, откат образа и отдельный откат базы, контроль паузы
  ботов), сборщике пакета и переносе образа. Стенд теста - синтетический lock .78; закреплённая
  сумма сверена с настоящим lock пакета 215 (вносится после сборки образа .78).
- Миграции 031, 032 и их `*_down` на настоящем Postgres пакетными тестами не выполняются
  (миграции небольшие: две таблицы и столбец; на боевых данных не прогонялись).
- Образ .79 собирается с шагом `apply-adapters-patch.ts`; наличие патча проверено чтением
  Dockerfile, сам образ на момент пакета не собран. Что в образе работают кнопки `dfile:`,
  покажет проверка 7.2 (пункты 4-5).
- Значения опор (`BITRIX24_LARGE_UPLOAD_MODE=link`, вебхук, папка загрузок) на бою заранее не
  видны: если они не те, preflight откажет, бой не тронут.
- Кнопка, пометка «удалён» и перенос портфолио на живых данных боя не проверены: проверка 7.2
  (пункты 5-7) - первая. Сколько файлов попадёт в портфолио и сколько прайсов получит пометку, до
  первых проходов неизвестно.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
