# Патч 189, пакет .52: зависшие треды, сигнал о сбоях ответов чата, вопросы про юрлица

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app`. Строк `.env`, новых
переменных, миграций и изменений шлюза нет. Платных вызовов патч не добавляет.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 189 (шаг 3): новый образ `app`.
3. Проверка (шаг 4): переменные у `app`, вопрос про юрлица, журнал за сутки.

Ставится **только поверх боя после patch-188** (`images.lock` `1.3.3-pragmatika.51`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-188 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.52`, собранный на той же основе `app-base` 1.3.4, что и .51. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents` от patch-184, `pseudonymizer` от patch-146, `mask` и
остальные) - из lock боя.

Что меняется:

- самоисцеление тредов: раз в час (`monitoring_tick`) приостановки старше 24 часов и зависшие
  в состоянии running старше 6 часов закрываются; найденные пишутся событием
  `stale_threads_found` и сигналом оператору (`signalDutyFailure`);
- сигнал о сбоях ответов чата: ответ `chat.message` с результатом не ok пишется событием
  `chat_message_failed`; повтор подряд - `chat_message_failed_repeat` (уровень critical) и
  сообщение оператору;
- страж контактов: вопрос про юрлица или ИНН больше не получает общий отказ «не получилось
  показать контакты»;
- в репозитории `tools/check-thread-specs.sh` - проверка только чтением: набор инструментов в
  сохранённых тредах против текущего реестра. В пакет он не входит; запускает связной.

Расход. Новых вызовов модели и поисков патч не добавляет; закрытие тредов раз в час - работа с
базой без вызовов модели.

Файлы дерева: только `images.lock`. `.env` патч не меняет (копия `env-before-patch189` всё равно
делается).

Не меняются: все строки `.env` и переменные прошлых патчей у `app`, в том числе лимиты patch-182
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
mkdir ~/patch-189 && tar -xzf "$R/patch-package.tgz" -C ~/patch-189 --strip-components=1
cd ~/patch-189 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.52
ls reference/                                        # 1.3.3-pragmatika.51 (бой после patch-188)
bash transfer-images-189.sh --images-tar "$R/patch189-images.tar"
```

`transfer-images-189.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-189` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-189.tgz
scp "$R/patch189-images.tar" pragmatika-ru:~/patch189-images.tar
for pair in "$R/patch-package.tgz:patch-189.tgz" "$R/patch189-images.tar:patch189-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-188 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-189 && tar -xzf ~/patch-189.tgz -C ~/patch-189 --strip-components=1
cd ~/patch-189 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.51/images.lock) >/dev/null \
  && echo "бой после patch-188" || echo "НЕ после patch-188"
```

Ожидается `бой после patch-188`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch189`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-189-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-189-$T/"
sudo ls -l "/root/backups/before-189-$T"
```

## 6. Шаг 3 на бою: патч 189 (preflight и применение)

```bash
cd ~/patch-189
I=/home/prag/patch189-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.52`
меняет только `app`, платформа 1.3.4, файлы compose и `.env` не меняются);
`прежнее состояние` (lock patch-188); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147, 182, 183 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-188 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе
`app-base`); нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `images.lock` ->
новый `app` (одно пересоздание).
Проверки: образ равен lock; `docker compose ... exec app printenv <ИМЯ>`: переменные прошлых
патчей - прежние;
переменные ПДн и флаги прошлых патчей прежние (по хэшам); канал MAX выключен;
`/ready` и боты; `documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой - автооткат.

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 8) |

Бэкап: `/root/backups/pragmatika-patch189-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-189-latest`; архив результата `/root/patch189-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-189` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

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

Ожидается: `SHORTLIST_REASON_MODEL_ENABLED=true` (patch-183), `CONTRACT_REGISTRY_PATH` - как до патча,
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

На тестовом сотруднике; писем поставщикам не отправлять, записанное тестом потом удалить
обычным порядком.

1. Боту поиска поставщиков: «есть ли у ИП ... с ИНН ... ещё юрлица?» (данные тестовые): ответ
   по существу, без «не получилось показать контакты».
2. Через сутки после выкатки журнал (только числа и коды):

```bash
sudo docker logs --since 24h pragmatika-app-1 2>&1 \
  | grep -cE 'stale_threads_found|chat_message_failed'
```

   Ожидается 0 или `stale_threads_found` с числом закрытых тредов; `chat_message_failed_repeat`
   - сразу разработчику вместе с сообщением оператору.
3. `tools/check-thread-specs.sh` (запускает связной из репозитория, только чтение): расхождений
   нет.
4. В ответах бота за весь тест - без имён инструментов.

Не так - время, реплику и число из журнала разработчику; откат по разделу 8 - по решению
владельца.

## 8. Откат к .51

```bash
ssh -t pragmatika-ru 'cd ~/patch-189 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `.env` - из копии `env-before-patch189` (патч его не
меняет), поднимает `app` на прежнем образе, проверяет `/ready`, боты, образы и переменные у
`app`. Повторный `--rollback` безопасен. База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-189-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-189.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .51; закреплённая сумма
  сверена с настоящим lock пакета 188.
- Часовой проход самоисцеления и сигналы о сбоях чата на настоящем бою вживую не проверены:
  проверка 7.2 - первая.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
