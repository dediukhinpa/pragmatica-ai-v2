# Патч 182, пакет .45: лимиты интернета x10, все строки шорт-листа проверяются, один файл

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`): образ `app`, `compose.project.yml` и три строки
`.env`. База и шлюз не меняются.

**Патч увеличивает платные расходы:** поисков Яндекса в сутки до 10000 вместо 1000 (раздел 1).

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 182 (шаг 3): новый образ `app`, новый `compose.project.yml`, строки `.env`.
3. Проверка (шаг 4): переменные у `app`, шорт-лист из 10 строк, один файл, обе ссылки.

Ставится **только поверх боя после patch-181** (`images.lock` `1.3.3-pragmatika.44`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-181 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.45`, собранный на той же основе `app-base` 1.3.4, что и .44. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents`, `pseudonymizer` от patch-146, `mask` и остальные)
- из lock боя.

Что чинится (жалоба на проверку строк шорт-листа):

- «проверка прервана» у строк 8-10: страницы сайтов при проверке строк тратили общий счётчик
  чтений по адресу (12 за ход), а на 10 строк их нужно до 20. Теперь у них свой счётчик (до 60
  за ход), а общие лимиты подняты в 10 раз;
- файл карточек на показ шорт-листа - **один файл**, после дозаполнения из интернета (ждём не
  дольше 120 с; не успело или упало - тот же один файл без дополнений). Файл может прийти через
  пару минут после списка. Перезапуск `app` в эти минуты отложенный файл теряет: сотрудник
  просит карточки ещё раз;
- у позиции без карточки товара прямо написано «ссылка на артикул: нет данных» (ссылка на сайт
  поставщика остаётся);
- на чтение сайта одной строки даётся 45 с вместо 30.

Что «не починено»: «сайт не удалось прочитать» зависит от самого сайта; карточки артикулов
чаще не находятся (это следующий пакет).

Лимиты (было -> стало):

| Что | Было | Стало | Где |
|---|---|---|---|
| чтений сайтов за ход | 60 | 600 | `.env` `WEB_FETCH_MAX_PER_TURN=600` |
| чтений сайтов сотрудника за 10 мин | 60 | 600 | код |
| чтений по адресу за ход / за 10 мин | 12 / 60 | 120 / 600 | код |
| поисков за ход | 60 | 600 | `.env` `WEB_SEARCH_MAX_PER_TURN=600` |
| поисков сотрудника за 10 мин | 200 | 2000 | `compose.project.yml`, новая переменная |
| поисков Яндекса в сутки (все) | 1000 | 10000 | `.env` `YANDEX_SEARCH_DAILY_MAX=10000` |
| ночное дообогащение: поисков / чтений | 100 / 400 | 1000 / 4000 | код |

Новая переменная `app` - `WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW=2000` (умолчание
`compose.project.yml`, строку в `.env` патч не пишет). Старая `WEB_SEARCH_USER_MAX_PER_WINDOW`
(на бою 200) остаётся как есть и на поиски агентов проекта больше не влияет. **Выше 1000 её не
ставить: `app` не запустится.**

Расход в сутки. Платные здесь поиски Яндекса, около 0,49 руб. за запрос (цена из комментария в
коде, не из счёта): в худшем случае около 4900 руб в сутки вместо 490 руб. Ночные 1000 поисков
(до 490 руб) входят в этот же суточный предел. Обычный показ 10 строк - до 20 поисков (около
10 руб). Прямое чтение страниц бесплатно; вызовы модели на прочитанном тарифицируются шлюзом,
их цены в репозитории нет. Меньше расход - поставить свой `YANDEX_SEARCH_DAILY_MAX` в `.env`
после патча и пересоздать `app`.

Не менялись: паузы и капча реестров, robots, интервал запросов к Яндексу, суточный предел
Checko, модели.

Файлы дерева: `images.lock` и `compose.project.yml`. В `.env` - три строки; копия `.env` -
`env-before-patch182`.

Патч меняет две строки patch-141: `WEB_FETCH_MAX_PER_TURN` и `WEB_SEARCH_MAX_PER_TURN` - только
если у `app` до патча ровно `60` (другое значение - отказ: сообщить разработчику). Прочие
переменные прошлых патчей у `app` - patch-141, patch-144, patch-145
(`CONTRACT_OFFER_KIND_MATCH`, `MODEL_DIRECT_ROUTE_THREADS`, `PSEUDONYMIZER_THREAD_PER_CALL`),
patch-147 (`DOCUMENTS_FILL_REPORT_MODE`, `SUPPLIER_DIGEST_AGENTIC`, `SUPPLIER_DIGEST_SHORTLIST`,
`REPLY_REASONING_GUARD_ENABLED`, `STEP_TEXT_ALL_AGENTS_ENABLED`, `CHAT_DRAFT_STREAMING`);
флаги псевдонимизатора patch-146 - остаются. После замены `app` патч проверяет значения (по
хэшам и `printenv`), иначе автооткат.

## 2. Простой

Одно пересоздание `app`: 30-60 с бот не отвечает. Весь запуск с проверками и выдержкой 2 мин -
несколько минут.

## 3. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит: у боевого
сервера нет входа в cr.yandex, он переносится архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-182 && tar -xzf "$R/patch-package.tgz" -C ~/patch-182 --strip-components=1
cd ~/patch-182 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.45
ls reference/                                        # 1.3.3-pragmatika.44 (бой после patch-181)
bash transfer-images-182.sh --images-tar "$R/patch182-images.tar"
```

`transfer-images-182.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-182` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-182.tgz
scp "$R/patch182-images.tar" pragmatika-ru:~/patch182-images.tar
for pair in "$R/patch-package.tgz:patch-182.tgz" "$R/patch182-images.tar:patch182-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-181 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-182 && tar -xzf ~/patch-182.tgz -C ~/patch-182 --strip-components=1
cd ~/patch-182 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.44/images.lock) >/dev/null \
  && echo "бой после patch-181" || echo "НЕ после patch-181"
```

Ожидается `бой после patch-181`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch182`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-182-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-182-$T/"
sudo ls -l "/root/backups/before-182-$T"
```

## 6. Шаг 3 на бою: патч 182 (preflight и применение)

```bash
cd ~/patch-182
I=/home/prag/patch182-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.45`
меняет только `app`, платформа 1.3.4, `compose.project.yml` заменяется, три строки `.env`);
`прежнее состояние` (lock patch-181); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app` и переменными патча); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-181 (lock, платформа, образы `app`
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

Бэкап: `/root/backups/pragmatika-patch182-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-182-latest`; архив результата `/root/patch182-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-182` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

```bash
sudo docker exec pragmatika-app-1 printenv MODEL_PRICES_FILE
sudo docker exec pragmatika-app-1 sh -c 'test -s "$MODEL_PRICES_FILE" && echo "таблица цен есть"'
for v in WEB_FETCH_MAX_PER_TURN WEB_SEARCH_MAX_PER_TURN YANDEX_SEARCH_DAILY_MAX \
  WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW WEB_SEARCH_USER_MAX_PER_WINDOW \
  DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
  REPLY_REASONING_GUARD_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED CHAT_DRAFT_STREAMING \
  CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL \
  EMBEDDINGS_TIMEOUT_MS SUPPLIER_LIST_FILL_ENABLED SUPPLIER_CARD_FILL_WRITE_ENABLED \
  SUPPLIER_CARD_FIT_MODEL_ENABLED DIRECT_TOOL_CALL_ENABLED; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается: `WEB_FETCH_MAX_PER_TURN=600`, `WEB_SEARCH_MAX_PER_TURN=600`,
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
Проверка тратит платные поиски (десятки запросов).

1. Попросить подобрать поставщиков так, чтобы в шорт-листе было 10 строк. Ожидается: ни у
   одной строки нет «проверка прервана» (допустимы «сайт не удалось прочитать» и, при долгом
   ходе, «не хватило времени»).
2. Файл карточек приходит один раз (не позже пары минут после списка), не два и не ноль.
3. У позиций с артикулом есть ссылка на карточку или «ссылка на артикул: нет данных»; ссылка
   на сайт поставщика на месте (в чате и в Excel шорт-листа).
4. «Ещё» - следующая страница со своим одним файлом. В ответах бота - без имён инструментов.

В логе `app` после проверки не должно быть `web_fetch_rate_limited` по этому ходу:

```bash
sudo docker logs --since 30m pragmatika-app-1 2>&1 | grep -c web_fetch_rate_limited
```

Не так - время, реплику и это число разработчику; откат по разделу 8 - по решению владельца.

## 8. Откат к .44

```bash
ssh -t pragmatika-ru 'cd ~/patch-182 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml`, а три строки `.env` - из копии
`env-before-patch182` (прочие строки `.env` не трогает), поднимает `app` на прежнем образе,
проверяет `/ready`, боты, образы и переменные у `app`. Повторный `--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-182-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-182.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .44; закреплённая сумма
  сверена с настоящим lock пакета 181.
- Живых запросов к Яндексу и сайтам не было: расход и отсутствие отказов на 10 строках
  проверены только тестами; живая проверка 7.2 - первая. Цена 0,49 руб со счётом не сверена.
- Увеличенные пределы не проверены под нагрузкой: при одном запросе к Яндексу в секунду за ход
  (до 600 с) больше примерно 600 поисков не сделать.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
