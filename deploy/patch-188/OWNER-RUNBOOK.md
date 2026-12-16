# Патч 188, пакет .51: длинные заполнения порциями, частичный файл при сбое, меньше вопросов

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app`. Строк `.env`, новых
переменных, миграций и изменений шлюза нет. Новых платных вызовов патч не добавляет, кроме
одного повтора шага при ошибке формата ответа модели (раздел 1).

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 188 (шаг 3): новый образ `app`.
3. Проверка (шаг 4): переменные у `app`, три проверки раздела 7.2.

Ставится **только поверх боя после patch-187** (`images.lock` `1.3.3-pragmatika.50`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-187 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.51`, собранный на той же основе `app-base` 1.3.4, что и .50. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents` от patch-184, `pseudonymizer` от patch-146, `mask` и
остальные) - из lock боя.

Что меняется для сотрудников:

- сбой модели посреди заполнения больше не теряет работу: уже заполненное сохраняется и
  приходит частичным файлом «... - не дописано.xlsx» с честным текстом о том, что не дописано;
  при ошибке формата ответа модели шаг повторяется один раз (событие `model_format_retry`);
  спасённый при сбое файл - событие `model_failure_salvaged`; отменённый запрос модели -
  `model_request_cancelled`;
- заполнение шаблона идёт порциями по 50-100 строк (`fillTemplateRows`) с компактным вводом
  таблицы, поэтому ~200 строк заполняются несколькими крупными шагами, а не мелкими;
- шум уровня critical от таймаута сводки понижен до warning;
- вопросы задаются одним сообщением или берутся умолчания; ответ «все» не переспрашивается;
- файл, присланный в чат, ищется в прайсах по имени или хэшу; присланный прайс `.xlsx`
  считается источником данных, а не «не шаблоном»; шаблон берётся с диска;
- «пересчитай цены на K» выполняется одной операцией percent.

Расход. Один дополнительный вызов модели - только при повторе шага после ошибки формата;
остальное снижает число вызовов. Сумма не измерена.

Файлы дерева: только `images.lock`. `.env` патч не меняет (копия `env-before-patch188` всё равно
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
mkdir ~/patch-188 && tar -xzf "$R/patch-package.tgz" -C ~/patch-188 --strip-components=1
cd ~/patch-188 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.51
ls reference/                                        # 1.3.3-pragmatika.50 (бой после patch-187)
bash transfer-images-188.sh --images-tar "$R/patch188-images.tar"
```

`transfer-images-188.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-188` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-188.tgz
scp "$R/patch188-images.tar" pragmatika-ru:~/patch188-images.tar
for pair in "$R/patch-package.tgz:patch-188.tgz" "$R/patch188-images.tar:patch188-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-187 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-188 && tar -xzf ~/patch-188.tgz -C ~/patch-188 --strip-components=1
cd ~/patch-188 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.50/images.lock) >/dev/null \
  && echo "бой после patch-187" || echo "НЕ после patch-187"
```

Ожидается `бой после patch-187`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch188`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-188-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-188-$T/"
sudo ls -l "/root/backups/before-188-$T"
```

## 6. Шаг 3 на бою: патч 188 (preflight и применение)

```bash
cd ~/patch-188
I=/home/prag/patch188-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.51`
меняет только `app`, платформа 1.3.4, файлы compose и `.env` не меняются);
`прежнее состояние` (lock patch-187); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147, 182, 183 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-187 (lock, платформа, образы `app`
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

Бэкап: `/root/backups/pragmatika-patch188-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-188-latest`; архив результата `/root/patch188-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-188` и прежний образ `app` на бою не удалять, `docker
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

1. «заполни ~200 строк чайных пар» (другую категорию тоже): бот идёт крупными порциями; при
   сбое модели приходит файл «... - не дописано.xlsx» и честный текст, что дописано, а что нет.
2. Прислать прайс `.xlsx`: бот не называет его «не шаблон», использует как источник данных.
3. «пересчитай цены на 1,7» -> на вопрос ответить «все»: второго вопроса нет, пересчёт идёт
   одной операцией.
4. В ответах бота за весь тест - без имён инструментов.

События (только числа и коды):

```bash
sudo docker logs --since 30m pragmatika-app-1 2>&1 \
  | grep -cE 'model_format_retry|model_failure_salvaged|model_request_cancelled'
```

Они допустимы и означают, что сработали повтор, спасение файла или отмена запроса; число
разработчику.

Не так - время, реплику и число из журнала разработчику; откат по разделу 8 - по решению
владельца.

## 8. Откат к .50

```bash
ssh -t pragmatika-ru 'cd ~/patch-188 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `.env` - из копии `env-before-patch188` (патч его не
меняет), поднимает `app` на прежнем образе, проверяет `/ready`, боты, образы и переменные у
`app`. Повторный `--rollback` безопасен. База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-188-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-188.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .50; закреплённая сумма
  сверена с настоящим lock пакета 187.
- Крупные порции на настоящей модели и частичный файл при настоящем сбое вживую не проверены:
  живая проверка 7.2 - первая.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
