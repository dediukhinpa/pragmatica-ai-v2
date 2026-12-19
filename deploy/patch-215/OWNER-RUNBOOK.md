# Патч 215, пакет .78: правки кода app

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только `app`: новый образ, одна новая переменная
в `compose.project.yml` и одна строка `.env`: `SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=true` (обзор
ящика info@ раз в 3 суток, решение владельца). Миграций и изменений шлюза нет. Платные вызовы
добавляет только эта строка (оценка писем info@ моделью в том же проходе, не больше 40 оценок за
сутки на все ящики).

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 215 (шаг 3): контроль паузы ботов, затем замена `images.lock` и `compose.project.yml`,
   строка `.env` и новый образ `app`.
3. Проверка (шаг 4): переменные у `app` и живая проверка.

Ставится **только поверх боя после patch-214** (`images.lock` `1.3.3-pragmatika.77`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-214.

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.78`, собранный на той же основе `app-base` 1.3.4, что и .77. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents` от patch-200, `pseudonymizer` от patch-146, `mask`
и остальные) - из lock боя.

Что меняется в .78 (правки по жалобам сотрудников 18-19.12; состав - в описании PR пакета):

- Порядок списка поставщиков: «точное выше похожего». Точное совпадение с критериями запроса
  стоит выше похожего, дальше - по источнику.
- Одна строка на поставщика, если его сайт найден в интернете: находка из сети объединяется с
  карточкой по домену сайта, а не показывается второй строкой.
- «Поиск поставщика» не берёт договоры, реестры, отчётность и «Маркетинговый бонус»: эти
  разделы закрыты для поиска поставщиков.
- Прайсы не пишутся на карточки-папки (папки разделов и категорий диска не становятся
  поставщиком); переименованный на диске прайс обновляет путь у прежней записи, а не создаёт
  новую.
- Загрузка папки бланков в портфолио карточки командой `portfolio-disk-fill` (режим
  `--folder=<путь от корня диска> --supplier=<id карточки>`): вручную, по одной папке; сухой
  прогон по умолчанию, запись - с `--apply`. Автоматический перенос портфолио
  (`PORTFOLIO_DISK_SYNC_ENABLED`) остаётся ВЫКЛЮЧЕННЫМ, патч его не включает.
- Обзор ящика info@: `SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=true`. Тот же проход обзора почты
  раз в 3 суток читает общий ящик info@ за последние 7 суток и присылает предложения
  поставщиков руководителю закупок в тот же личный тред, что отчёт CRM
  (`CRM_SUPPLIERS_REPORT_THREAD_ID`). Поставщик, уже предложенный сотруднику с ящиком, повторно
  не присылается; письма старше окна не возвращаются.

- **Контроль паузы ботов перед пересозданием `app`** (`tools/check-bots-idle.sh` и
  `lib/bots-idle-gate.sh` в пакете; только чтение). Подробности - раздел 6.1.
- Выключатель сводки (`orders-digest-switch`, с .64) патч не затрагивает; признак для заявки
  2508 уже записан на .64.

Файлы дерева: `images.lock` и `compose.project.yml` (у `app` добавлена одна переменная:
`SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED`, умолчание `false`; `stop_grace_period: 60s` у `app` уже на
бою, патч проверяет его у нового контейнера). В `.env` патч пишет одну строку:
`SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=true` (заменить, если ключ есть, иначе дописать в конец);
копия `env-before-patch215` делается до правки.

Опоры строки (проверяются на preflight до любых изменений, значения не печатаются, только
имена): у `app` `SUPPLIER_MAIL_PROPOSALS_ENABLED=true` (обзор почты включён), заданы
`CRM_SUPPLIERS_REPORT_THREAD_ID` и `INFO_MAILBOX_ENRICH_ADDRESS` (непустые). Без них `app` с
включённым info@ не стартовал бы (ошибка конфигурации), поэтому preflight откажет (код 3, бой не
тронут). Журнал хода чата (`CHAT_TURN_JOURNAL_ENABLED=true`
с .64) и поиск файлов поставщика (`SUPPLIER_FILES_ENABLED=true` с .58) остаются как есть.

Не меняются: прочие строки `.env` и переменные прошлых патчей у `app`, в том числе лимиты patch-182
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
mkdir ~/patch-215 && tar -xzf "$R/patch-package.tgz" -C ~/patch-215 --strip-components=1
cd ~/patch-215 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.78
ls reference/                                        # 1.3.3-pragmatika.77 (бой после patch-214)
bash transfer-images-215.sh --images-tar "$R/patch215-images.tar"
```

`transfer-images-215.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-215` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-215.tgz
scp "$R/patch215-images.tar" pragmatika-ru:~/patch215-images.tar
for pair in "$R/patch-package.tgz:patch-215.tgz" "$R/patch215-images.tar:patch215-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-214 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-215 && tar -xzf ~/patch-215.tgz -C ~/patch-215 --strip-components=1
cd ~/patch-215 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.77/images.lock) >/dev/null \
  && echo "бой после patch-214" || echo "НЕ после patch-214"
```

Ожидается `бой после patch-214`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch215`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-215-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-215-$T/"
sudo ls -l "/root/backups/before-215-$T"
```

## 6. Шаг 3 на бою: патч 215 (preflight и применение)

```bash
cd ~/patch-215
I=/home/prag/patch215-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.78`
меняет только `app`, платформа 1.3.4, строка `.env` `SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=true`);
`строки .env` (дописать или заменить одну строку); `переменные до замены` (опоры: у `app`
`SUPPLIER_MAIL_PROPOSALS_ENABLED=true`, `CRM_SUPPLIERS_REPORT_THREAD_ID` и
`INFO_MAILBOX_ENRICH_ADDRESS` заданы);
`прежнее состояние` (lock patch-214); `боевые файлы compose` (файлы compose боя прежние);
`состав пакета` называет контроль паузы ботов; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147, 182, 183 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-214 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; `compose.project.yml` пакета отличается от боевого не только новой
переменной `SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED`; не заданы опоры строки `.env` (раздел 1: имена
переменных в отказе, значения не печатаются); lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе
`app-base`); нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.
Контроль паузы ботов на `--preflight-only` не запускается (только проверка, что его файлы есть
в пакете).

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
cd ~/patch-215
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

Бэкап: `/root/backups/pragmatika-patch215-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-215-latest`; архив результата `/root/patch215-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-215` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

Строка патча (ожидается `true`) и её опора (ожидается `true`); непустоту двух других опор
проверяем без вывода значений (ожидается `ok` дважды):

```bash
sudo docker exec pragmatika-app-1 printenv SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED \
  SUPPLIER_MAIL_PROPOSALS_ENABLED
for v in CRM_SUPPLIERS_REPORT_THREAD_ID INFO_MAILBOX_ENRICH_ADDRESS; do
  sudo docker exec pragmatika-app-1 sh -c "test -n \"\$$v\" && echo ok $v"
done
sudo docker exec pragmatika-app-1 printenv PORTFOLIO_DISK_SYNC_ENABLED || echo "не задана (выключена)"
```

`PORTFOLIO_DISK_SYNC_ENABLED` должна остаться выключенной (не задана или `false`).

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

2. Контроль паузы ботов: в журнале запуска (`/root/.pragmatika-cutover/patch-215-latest/`)
   есть отметка, что контроль пройден; при занятых ботах патч ждёт (раздел 6.1), а не
   пересоздаёт `app` под ходом.
3. Смоук: написать боту «найди 10 поставщиков ...» - ответ приходит, без имён инструментов.
4. В журнале `app` нет новых ошибок за время проверки.
5. Журнал хода и поиск файлов по-прежнему включены: значения из 7.1.
6. Поиск поставщиков: в списке один ряд на поставщика (не два с тем же сайтом), точное
   совпадение выше похожего; в «Поиске поставщика» нет договоров, реестров, отчётности и
   «Маркетингового бонуса» как поставщиков.
7. Обзор info@ срабатывает в окне обзора почты (раз в 3 суток, не раньше 10:00 по времени
   бизнеса): в журнале `app` нет ошибки старта по `SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED`; письма
   руководителю закупок приходят в его личный тред. Пока окно не наступило, достаточно пункта 4.
8. Загрузку папки бланков (`portfolio-disk-fill --folder=... --supplier=...`) на бою сначала
   запускать без `--apply` (сухой прогон: поставщик, файл, размер) и только потом по решению
   владельца с `--apply`.

Не так (патч отказал по BUSY, `StopTimeout` не 60, ход оборван без следа) - время, вывод
команд и журнал запуска разработчику; откат по разделу 8 - по решению владельца.

## 8. Откат к .77

Через развёртыватель (возвращает бой на .77): `sudo pragmatika-deploy rollback 215`. Либо вручную:

```bash
ssh -t pragmatika-ru 'cd ~/patch-215 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml`, `.env` - из копии `env-before-patch215`
(строка `SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED` убирается: обзор info@ снова выключен),
поднимает `app` на прежнем образе, проверяет `/ready`, боты, образы и переменные у `app`.
Повторный `--rollback` безопасен. База патчем не менялась - откат её не трогает. Автооткат при
сбое применения делает то же. Остальные строки `.env` откат не меняет.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-215-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-215.test.sh`, в том
  числе контроль паузы ботов: IDLE, BUSY, исчерпание ожидания, пропуск владельцем), сборщике
  пакета и переносе образа. Стенд теста - синтетический lock .77; закреплённая сумма сверена с
  настоящим lock пакета 214.
- Контроль паузы ботов на настоящем журнале и базе боя не прогонялся: скрипт видит приём и ход
  по журналу `app` и очереди в базе; ход без строк в журнале и без журнала хода он не видит
  (счётчик ходов живёт в памяти процесса). Поэтому он - страховка, а не гарантия.
- Правки .78 на живых данных боя не проверены: проверка 7.2 (пункты 3-4) - первая. Первый
  настоящий проход обзора info@ с включённым флагом - ближайшее окно обзора почты после
  применения: до него поведение info@ на бою не проверялось.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
