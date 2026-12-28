# Патч 231, пакет .84l: правка прайса xlsx в коротком режиме и по словам сотрудника

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только `app`: новый образ. Строк `.env`, файлов
compose и новых миграций базы нет; в базу патч не заходит. Платных вызовов патч не добавляет.
`documents` и соседние контейнеры `pragmatika-dashboard-*` патч не трогает; `docker prune` и
перезапуска Docker нет. Перед установкой и после неё сообщить сопровождающему дашборда.

Порядок:

1. Данные: скриптов правки данных в этом выпуске нет (раздел 1.1).
2. Бэкап (шаг 2): `.env` и файлы compose.
3. Патч 231 (шаг 3): контроль паузы ботов, замена `images.lock` и новый образ `app`.
4. Проверка (шаг 4): переменные у `app` и живая проверка.

Ставится **только поверх боя после patch-230** (`images.lock` `1.3.3-pragmatika.84k`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-230.

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.84l`, собранный на той же основе `app-base` 1.3.4, что и .84k. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Новых миграций
нет: `app/031` и `app/032` в учёте с patch-216, `app/033_supplier_unclear_name` - с patch-226;
база остаётся как есть, 033 остаётся в учёте после установки и после отката. Образ по-прежнему собран
с шагом `apply-adapters-patch.ts` (кнопки файлов диска К, `dfile:`).

### 1.1. Что меняется в .84l для сотрудников

- **Ответ на вопрос о строках прайса применяет код.** Бот спросил, какие строки удалить,
  сотрудник ответил «все 13 позиций» - удаляются строки из заданного вопроса, что бы ни
  передала модель.
- **Названия, которых нет в файле, больше не предлагаются как варианты** и не сбивают уже
  заданный вопрос.
- Текст вопроса составляет код, служебных слов в нём нет.
- **Правка xlsx и xls идёт в коротком режиме**: краткая инструкция, семь инструментов, на первом
  шаге бот обязан обратиться к файлу. Остальные просьбы идут как раньше. Режим
  включён умолчанием кода, compose переменную не передаёт: вернуть прежнее - `rollback 231`.
- **Удаление, цены и новые строки сверяются со словами сотрудника.** Непонятое целиком ведёт к
  вопросу со списком строк; процент и округление бот сам не выбирает.
- **Цену можно менять только у названных позиций**, остальные строки столбца не трогаются.
- Правка без нового вложения идёт в последний отправленный файл.
- Шорт-листы, расчёт заказа и остальные агенты не меняются.

Скриптов правки данных в этом выпуске нет, новых миграций нет. Строки прайсов в базе,
загруженные раньше, остаются как есть.

Файлы дерева: меняется только `images.lock`. `.env`, `compose.yml` и `compose.project.yml` патч
не меняет.

Опоры (проверяются на preflight до любых изменений и после замены, значения не печатаются, только
имена): у `app` `DISK_FILE_BUTTONS_ENABLED=true`, `PORTFOLIO_DISK_SYNC_ENABLED=true`,
`SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=true`, `SUPPLIER_MAIL_PROPOSALS_ENABLED=true`,
`SUPPLIER_FILES_ENABLED=true`, `BITRIX24_LARGE_UPLOAD_MODE=link`; заданы (непусты)
`BITRIX24_WEBHOOK_URL`, `BITRIX24_LARGE_UPLOAD_FOLDER_ID`, `CRM_SUPPLIERS_REPORT_THREAD_ID`,
`INFO_MAILBOX_ENRICH_ADDRESS`. Любое расхождение - отказ (код 3), бой не тронут: значит, бой не
после patch-230.

Не меняются: строки `.env` и переменные прошлых патчей у `app`, в том числе лимиты patch-182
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
mkdir ~/patch-231 && tar -xzf "$R/patch-package.tgz" -C ~/patch-231 --strip-components=1
cd ~/patch-231 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.84l
ls reference/                                        # 1.3.3-pragmatika.84k (бой после patch-230)
bash transfer-images-231.sh --images-tar "$R/patch231-images.tar"
```

`transfer-images-231.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-231` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-231.tgz
scp "$R/patch231-images.tar" pragmatika-ru:~/patch231-images.tar
for pair in "$R/patch-package.tgz:patch-231.tgz" "$R/patch231-images.tar:patch231-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-230 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-231 && tar -xzf ~/patch-231.tgz -C ~/patch-231 --strip-components=1
cd ~/patch-231 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.84k/images.lock) >/dev/null \
  && echo "бой после patch-230" || echo "НЕ после patch-230"
```

Ожидается `бой после patch-230`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch231`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-231-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-231-$T/"
sudo ls -l "/root/backups/before-231-$T"
```

## 6. Шаг 3 на бою: патч 231 (preflight и применение)

```bash
cd ~/patch-231
I=/home/prag/patch231-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.84l`
меняет только `app`, платформа 1.3.4, строк `.env` нет, файл compose не меняется); `переменные
до замены` (опоры раздела 1 и переменные patch-135, 141, 144, 145, 147, 182, 183, 215 у `app`
на месте); `прежнее состояние` (lock patch-230); `боевые файлы compose` (файлы compose боя
прежние); `состав пакета` называет контроль паузы ботов; `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-230 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; не выполнены опоры раздела 1 (имена переменных в отказе, значения не
печатаются); lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе `app-base`);
нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти. Контроль
паузы ботов на `--preflight-only` не запускается (только проверка, что его файлы есть в
пакете).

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
cd ~/patch-231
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

Бэкап: `/root/backups/pragmatika-patch231-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-231-latest`; архив результата `/root/patch231-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-231` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

Флаги, которые патч не меняет, но они обязаны остаться (ожидается `true` во всех шести):
`DISK_FILE_BUTTONS_ENABLED`, `PORTFOLIO_DISK_SYNC_ENABLED`, `SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED`,
`SUPPLIER_MAIL_PROPOSALS_ENABLED`, `SUPPLIER_FILES_ENABLED`; `BITRIX24_LARGE_UPLOAD_MODE` -
`link`. Непустоту четырёх опор проверяем без вывода значений (ожидается `ok` четырежды):

```bash
sudo docker exec pragmatika-app-1 printenv DISK_FILE_BUTTONS_ENABLED PORTFOLIO_DISK_SYNC_ENABLED \
  SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED SUPPLIER_MAIL_PROPOSALS_ENABLED SUPPLIER_FILES_ENABLED \
  BITRIX24_LARGE_UPLOAD_MODE
for v in BITRIX24_WEBHOOK_URL BITRIX24_LARGE_UPLOAD_FOLDER_ID CRM_SUPPLIERS_REPORT_THREAD_ID \
  INFO_MAILBOX_ENRICH_ADDRESS; do
  sudo docker exec pragmatika-app-1 sh -c "test -n \"\$$v\" && echo ok $v"
done
```

Миграции в учёте (ожидается `3`, в том числе 033; запрос только читает). Та же команда - после
отката:

```bash
sudo docker exec pragmatika-postgres-1 psql -U pragmatika -d pragmatika -Atc \
  "SELECT count(*) FROM schema_migrations WHERE version IN \
   ('app/031_disk_file_links','app/032_price_items_source_state',\
   'app/033_supplier_unclear_name')"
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

2. Контроль паузы ботов: в журнале запуска (`/root/.pragmatika-cutover/patch-231-latest/`)
   есть отметка, что контроль пройден; при занятых ботах патч ждёт (раздел 6.1), а не
   пересоздаёт `app` под ходом.
3. Смоук: написать боту «найди 10 поставщиков ...» - ответ приходит, без имён инструментов.
4. В журнале `app` нет новых ошибок за время проверки.
5. Журнал хода и поиск файлов по-прежнему включены: значения из 7.1.
6. Прайс: прислать боту прайс xlsx и написать «удали позиции с весом в 1 кг из прайса».
   Ожидается один вопрос с числом строк по каждому варианту.
7. Ответить «все N позиций» (N из вопроса). Ожидается файл, где удалено ровно N строк, без
   второго вопроса.
8. Следом «подними цены в столбце Цена на 10%» - правка внесена в последний файл: удалённые
   строки не вернулись, цены умножены на 1,1.
9. Критерии сотрудника: подбор с цветом, бюджетом и городом сохраняет все три. Точный товар:
   «кто в <город> делает подвесы и обвесы» - изготовители, без «подвесных» товаров.
10. Флаги `SUPPLIER_CARD_FIT_MODEL_ENABLED` и `SUPPLIER_LIST_FILL_ENABLED`, кнопка файла, пометка
    «удалён» и перенос портфолио - как после patch-230; загрузку папки (`portfolio-disk-fill
    --folder=... --supplier=...`) по-прежнему сначала без `--apply`. Новых ошибок в журнале `app`
    нет.

Не так (патч отказал по BUSY, `StopTimeout` не 60, ход оборван без следа) - время, вывод
команд и журнал запуска разработчику; откат по разделу 8 - по решению владельца.

## 8. Откат к .84k

Через развёртыватель (возвращает бой на .84k): `sudo pragmatika-deploy rollback 231`. Либо вручную:

```bash
ssh -t pragmatika-ru 'cd ~/patch-231 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` (файлы compose и `.env` патч не менял, откат их тоже не
меняет), поднимает `app` на прежнем образе, проверяет `/ready`, боты, образы и переменные у
`app`. Повторный `--rollback` безопасен. База патчем не менялась - откат её не трогает.
Автооткат при сбое применения делает то же.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-231-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-231.test.sh`, в том
  числе контроль паузы ботов: IDLE, BUSY, исчерпание ожидания, пропуск владельцем), сборщике
  пакета и переносе образа. Стенд теста - синтетический lock .84k; закреплённая сумма сверена с
  настоящим lock пакета 230 (`lock-230.lock`, .84k).
- Контроль паузы ботов на настоящем журнале и базе боя не прогонялся: скрипт видит приём и ход
  по журналу `app` и очереди в базе; ход без строк в журнале и без журнала хода он не видит
  (счётчик ходов живёт в памяти процесса). Поэтому он - страховка, а не гарантия.
- Ответ на вопрос о строках на самом бою не проверен: проверка 7.2 (пункты 6-8) - первая.
  Открытие получившегося файла в самом Excel пакетными тестами не проверяется.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
