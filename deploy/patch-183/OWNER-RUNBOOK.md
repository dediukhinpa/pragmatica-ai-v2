# Патч 183, пакет .46: оформление ответов, сайт поставщика, «Почему в списке»

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`): образ `app`, `compose.project.yml` и одна строка
`.env`. База и шлюз не меняются.

**Патч добавляет платный вызов модели:** «Почему в списке» - около 0,005-0,01 $ на страницу
шорт-листа (раздел 1).

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 183 (шаг 3): новый образ `app`, новый `compose.project.yml`, строка `.env`.
3. Проверка (шаг 4): переменные у `app`, шорт-лист, оформление, договоры.

Ставится **только поверх боя после patch-182** (`images.lock` `1.3.3-pragmatika.45`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-182 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.46`, собранный на той же основе `app-base` 1.3.4, что и .45. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents`, `pseudonymizer` от patch-146, `mask` и остальные)
- из lock боя.

Что меняется для сотрудников:

- ответы оформлены списками, заголовками и пустыми строками вместо перечней через «;»;
- в шорт-листе поля поставщика зависят от вида (готовая продукция, изготовление, нанесение);
- «Почему в списке» пишет модель по полям строки; каждая фраза проверяется кодом, не прошла
  проверку или не успела за **20 с** на страницу - остаётся строка, собранная кодом. Названий и
  контактов в запросе нет, вызов идёт через псевдонимизатор;
- остаток показан с датой прайса и проверяется на странице товара сайта поставщика; доставка,
  оплата и минимальный заказ берутся с сайта. Для этого **страницы сайта читаются у каждой
  строки** шорт-листа (прямое чтение бесплатно, ход может стать дольше);
- в контрактном подборе цена из прайса подписана «готовое изделие из прайса»;
- реестры договоров: если задана `CONTRACT_REGISTRY_PATH`, читается **только эта папка** (имена
  как на диске), ошибка списка папки называется прямо. Пусто - поиск папки, как прежде. Патч эту
  переменную не задаёт и не меняет.

Расход. Один вызов модели на страницу шорт-листа (10 строк) - около 0,005-0,01 $; это оценка,
а не счёт. Новых платных поисков патч не добавляет. Выключить вызов модели:
`SHORTLIST_REASON_MODEL_ENABLED=false` в `.env` и пересоздать `app`.

Файлы дерева: `images.lock` и `compose.project.yml`. В `.env` - одна строка
`SHORTLIST_REASON_MODEL_ENABLED=true` (решение владельца; умолчание compose и кода - `false`);
копия `.env` - `env-before-patch183`.

Не меняются: все строки `.env` и переменные прошлых патчей у `app`, в том числе лимиты .45
(`WEB_FETCH_MAX_PER_TURN=600`, `WEB_SEARCH_MAX_PER_TURN=600`, `YANDEX_SEARCH_DAILY_MAX=10000`,
`WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW=2000`), patch-141, patch-144, patch-145
(`CONTRACT_OFFER_KIND_MATCH`, `MODEL_DIRECT_ROUTE_THREADS`, `PSEUDONYMIZER_THREAD_PER_CALL`),
patch-147 (`DOCUMENTS_FILL_REPORT_MODE`, `SUPPLIER_DIGEST_AGENTIC`, `SUPPLIER_DIGEST_SHORTLIST`,
`REPLY_REASONING_GUARD_ENABLED`, `STEP_TEXT_ALL_AGENTS_ENABLED`, `CHAT_DRAFT_STREAMING`);
флаги псевдонимизатора patch-146. После замены `app` патч проверяет значения (по хэшам и
`printenv`), иначе автооткат.

## 2. Простой

Одно пересоздание `app`: 30-60 с бот не отвечает. Весь запуск с проверками и выдержкой 2 мин -
несколько минут.

## 3. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит: у боевого
сервера нет входа в cr.yandex, он переносится архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-183 && tar -xzf "$R/patch-package.tgz" -C ~/patch-183 --strip-components=1
cd ~/patch-183 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.46
ls reference/                                        # 1.3.3-pragmatika.45 (бой после patch-182)
bash transfer-images-183.sh --images-tar "$R/patch183-images.tar"
```

`transfer-images-183.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-183` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-183.tgz
scp "$R/patch183-images.tar" pragmatika-ru:~/patch183-images.tar
for pair in "$R/patch-package.tgz:patch-183.tgz" "$R/patch183-images.tar:patch183-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-182 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-183 && tar -xzf ~/patch-183.tgz -C ~/patch-183 --strip-components=1
cd ~/patch-183 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.45/images.lock) >/dev/null \
  && echo "бой после patch-182" || echo "НЕ после patch-182"
```

Ожидается `бой после patch-182`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch183`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-183-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-183-$T/"
sudo ls -l "/root/backups/before-183-$T"
```

## 6. Шаг 3 на бою: патч 183 (preflight и применение)

```bash
cd ~/patch-183
I=/home/prag/patch183-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.46`
меняет только `app`, платформа 1.3.4, `compose.project.yml` заменяется, одна строка `.env`);
`прежнее состояние` (lock patch-182); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147, 182 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app` и переменными патча); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-182 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе
`app-base`); нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> строки `.env` -> замена `images.lock` и
`compose.project.yml` -> новый `app` (одно пересоздание).
Проверки: образ равен lock; `docker compose ... exec app printenv <ИМЯ>`: переменные патча -
новые, прочие переменные прошлых патчей - прежние;
переменные ПДн и флаги прошлых патчей прежние (по хэшам); канал MAX выключен;
`/ready` и боты; `documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой - автооткат.

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 8) |

Бэкап: `/root/backups/pragmatika-patch183-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-183-latest`; архив результата `/root/patch183-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-183` и прежний образ `app` на бою не удалять, `docker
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

Ожидается: `SHORTLIST_REASON_MODEL_ENABLED=true`, `CONTRACT_REGISTRY_PATH` - как до патча,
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

На тестовом сотруднике, без писем поставщикам: черновики не подтверждать и не отправлять.
Карточки не заводить и не править.

1. Попросить подобрать поставщиков (10 строк). Ожидается: списки с пустыми строками, без
   перечней через «;»; у строк «Почему в списке» связной фразой; один файл карточек; у позиций
   остаток с датой или «нет данных»; условия с сайта, где они есть; ни одной строки «проверка
   прервана» (допустимы «сайт не удалось прочитать» и «не хватило времени»).
2. В контрактном подборе у цены из прайса - «готовое изделие из прайса».
3. «Ещё» - следующая страница в том же оформлении.
4. Боту «Подготовка документов»: спросить про договор из реестра. Ожидается ответ по реестру
   или прямое сообщение, что папку не удалось прочитать.
5. В ответах бота за весь тест - без имён инструментов и без разметки в текстах писем.

Вызовы модели видны в логе (только числа и коды):

```bash
sudo docker logs --since 30m pragmatika-app-1 2>&1 | grep -c shortlist_reason_model
```

Не так - время, реплику и это число разработчику; откат по разделу 8 - по решению владельца.
Только «Почему в списке» выключается без отката: `SHORTLIST_REASON_MODEL_ENABLED=false`.

## 8. Откат к .45

```bash
ssh -t pragmatika-ru 'cd ~/patch-183 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml`, а строку `.env` - из копии
`env-before-patch183` (прочие строки `.env` не трогает), поднимает `app` на прежнем образе,
проверяет `/ready`, боты, образы и переменные у `app`. Повторный `--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-183-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-183.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .45; закреплённая сумма
  сверена с настоящим lock пакета 182.
- Живых вызовов боевой модели для «Почему в списке» не было: качество фраз, доля отклонённых
  проверкой и цена 0,005-0,01 $ не проверены; живая проверка 7.2 - первая.
- Остаток и условия с настоящих сайтов поставщиков не проверены (только синтетика). Чтение
  страниц у каждой строки может заметно удлинить ход.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
