# Патч 145: оценка поставщика, ссылка на карточку артикула, подбор предложений по виду товара

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`). Шлюз (`pragmatika-gw`) не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 145 (шаг 3): новый `app` - одно пересоздание. `compose.project.yml` заменяется (новая
   переменная `CONTRACT_OFFER_KIND_MATCH`, по умолчанию `false`). Строк `.env` в .9 нет
   (`ENV_LINES=()`): `.env` патч не меняет, оба флага - `CONTRACT_OFFER_KIND_MATCH` и схема
   сводки `v2` - остаются выключенными, `printenv` у нового `app` это проверяет (раздел 3).
3. Проверка (шаг 4): `CONTRACT_OFFER_KIND_MATCH=false` и переменные прошлых патчей у `app`
   (`printenv`), шорт-лист на живом боте: блок «Оценка поставщика» в файле карточек, ссылка
   «карточка на сайте» в строках артикулов, событие `shortlist_web_details` с полем `links`.

Ставится **только поверх боя после patch-144** (`images.lock` `1.3.3-pragmatika.8`, сумма ключей
`BAI_*` закреплена в патче, платформа 1.3.3). На боях после patch-141 и раньше патч откажет с
кодом 3: сначала patch-144.

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.9` (из `feature/patch-145`; прочие образы - от patch-144).
Миграций нет.

- (а) п.4, блок «Оценка поставщика» (решение владельца 09.12): в конце листа «Карточки» файла
  карточек шорт-листа - 9 колонок (`SHORTLIST_EVALUATION_FIELDS`): сильные и слабые стороны,
  процент брака и работа с рекламациями, конкурентные преимущества, заказчики, оборот (по годам,
  иначе прежняя сумма), основной ОКВЭД, численность. Колонки есть всегда, нет данных - пустая
  ячейка. Тот же блок - в анкете поставщиков (лист «Карточки», «Как заполнить», «Справочник
  колонок»); загрузка анкеты пишет его в карточку. Столбцы уже в `suppliers` - миграции нет
  (`src/agents/order-calc/shortlist-cards-file.ts`, `src/agents/suppliers/update-form-guide.ts`);
- (б) п.7, ссылка на карточку артикула на сайте поставщика: в строке артикула шорт-листа (чат и
  Excel) - «карточка на сайте: <адрес>». Адрес - из строки прайса или со страницы сайта
  поставщика, где нашёлся номер артикула; годится только домен сайта из карточки и его
  поддомены, метки `utm_*` и подобные снимаются (`src/kit/domain/article-link.ts`). Сайт
  поставщика готовой продукции с артикулами без ссылки теперь читается проверкой и при полной
  строке: одно чтение, без платных поисков. Событие `shortlist_web_details` считает найденные
  ссылки (`links`);
- (в) п.5, подбор контрактных предложений карточек по виду товара за флагом
  `CONTRACT_OFFER_KIND_MATCH` (новая переменная `app`, по умолчанию `false` - поведение как на
  .8): предложение, не подошедшее по словам («кружки керамические» для «кружка с логотипом»),
  решает модель - тот же ли вид товара; только прямой маршрут страниц сайтов (нужен
  `WEB_PAGE_MODEL_ROUTE=true`), вход очищается от ПДн, температура 0. События журнала:
  `contract_offer_kind_match` (итог хода), `contract_offer_kind_failed` и
  `contract_offer_kind_route_unavailable` (warning). Включение - строкой `.env` по замеру
  связного (`docs/RUNBOOK.md`, 5ш; раздел 3);
- (г) потолок времени сводок сайтов схемы v2 (`src/supplier-discovery.ts`): сводки всех
  кандидатов вызова строятся сразу, вызову - не больше 60 с; кандидат, не успевший к потолку,
  остаётся без сводки (в списке - «Сводки нет»), событие `supplier_digest_time_out` (warning).
  Работает только при `SUPPLIER_DIGEST_SCHEME=v2` (на бою `current` - поведение как на .8), новых
  переменных нет (раздел 3);
- (д) инструменты замеров: порча названий псевдонимизатором (`eval/pseudonymizer-damage`,
  `docs/RUNBOOK.md`, 5ч), подбор по виду товара (`eval/contract-offer-kind`, 5ш) и
  синтетический прогон времени сводок (`eval/site-digest/discovery-timing.ts`) - разовые шаги
  разработчика и связного, к выкатке не относятся (раздел 8.3).

`compose.project.yml` заменяется файлом пакета: одна новая строка
`CONTRACT_OFFER_KIND_MATCH: ${CONTRACT_OFFER_KIND_MATCH:-false}` (список `PROJECT_APP_NEW_VARS`
патча), прочие строки - как на бою после patch-144 (иначе отказ до изменений).

Не меняется:

- платформа 1.3.3, образы `documents`, `pseudonymizer`, `mask` и прочие (как в lock patch-144);
- база: миграций нет, патч к базе не обращается;
- переменные прошлых патчей у `app`: patch-141 (`SESSION_SUMMARY_WAIT_MS`,
  `PRICE_RELEVANCE_MAX_NAMES`, `WEB_FETCH_MAX_PER_TURN`, `WEB_SEARCH_MAX_PER_TURN`,
  `WEB_SEARCH_USER_MAX_PER_WINDOW`, `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED`,
  `SUPPLIER_AUTO_ENRICH_ENABLED`, `SUPPLIER_DIGEST_SCHEME`) и patch-144
  (`PRICE_RELEVANCE_TEMPERATURE=0`, `PRICE_RELEVANCE_DIRECT_ROUTE=true`,
  `PRICE_RELEVANCE_RECHECK_DROPPED=false` на бою после .8): патч их не задаёт и не меняет; после
  замены `app` проверяет, что значения прежние (по хэшам и `printenv`), иначе автооткат.
  Исключение - ключ, который владелец разрешит сменить строкой `.env` (раздел 3).

## 2. Простой

Не замерялся: репетиции на стенде не было. Ориентир: ответы ботов недоступны 30-60 с на замену
`app`; весь запуск с проверками и выдержкой 2 мин - несколько минут.

## 3. Строки `.env` патча

Список строк `.env` патча (`ENV_LINES`) пуст: `.env` патч не меняет (копию
`env-before-patch145` всё равно делает), у нового `app` ожидаются выключенные флаги
(`ENV_EXPECT_DEFAULT`: `SUPPLIER_DIGEST_SCHEME=current`, `CONTRACT_OFFER_KIND_MATCH=false`).
С выключенными флагами пакет и выкатывается. Кандидаты на включение:

- `CONTRACT_OFFER_KIND_MATCH=true` - по боевому замеру связного (`docs/RUNBOOK.md`, 5ш; приёмку
  решает владелец); до него ожидается `CONTRACT_OFFER_KIND_MATCH=false`.
  Переменная новая (не прошлого патча): разрешение не нужно. Действует только при
  `WEB_PAGE_MODEL_ROUTE=true` на бою (иначе - прежнее правило слов и warning);
- `SUPPLIER_DIGEST_SCHEME=v2` - по «да» владельца; до него ожидается
  `SUPPLIER_DIGEST_SCHEME=current`.

Включение - перенос строки из `ENV_EXPECT_DEFAULT` в `ENV_LINES` одним коммитом в `deploy/` и
`tools/` (абзац «Куда вписать» ниже) и пересборка пакета; образ `app` при этом не меняется.

`SUPPLIER_DIGEST_SCHEME` - переменная patch-141: строки `.env` патча не вправе менять переменные
прошлых патчей, кроме явно разрешённых (`ENV_LINES_PAST_ALLOWED` в `patch.sh` и сборщике:
`SUPPLIER_DIGEST_SCHEME=current`). Если строку впишут: до патча у `app` должно быть ровно
`current` (иначе отказ, код 3), после - `printenv` `v2` (иначе автооткат); откат возвращает
строку из копии `.env` - снова `current`. Прочие переменные прошлых патчей сверяются как раньше.

Для решения о `v2` (синтетика `eval/site-digest/discovery-timing.ts`, код .9): при 20%
таймаутов страниц вызов поиска поставщиков со сводками `v2` шёл 171-199 с, с потолком 60 с
(раздел 1 (г)) - 75-81 с, сводок 9,5 из 10. Одновременных вызовов модели сводки - до 10 (все
кандидаты вызова сразу). Живая проверка после включения `v2`: запрос, который ищет новых
поставщиков, и число событий `supplier_digest_time_out` (у каждого - `candidates` и `late`,
сколько кандидатов остались без сводки):

```bash
sudo docker logs --since 1h pragmatika-app-1 2>&1 | grep -c '"event":"supplier_digest_time_out"'
sudo docker logs --since 1h pragmatika-app-1 2>&1 | grep '"event":"supplier_digest_time_out"' \
  | grep -o '"late":[0-9]*' | sort | uniq -c
```

Единичные события - норма (медленные сайты); если они в большинстве вызовов или `late` близко к
`candidates` - сообщить разработчику (откат `v2` - строкой `SUPPLIER_DIGEST_SCHEME=current` в
`.env` и пересозданием `app`: `sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app` в
`/opt/pragmatika-v2/deploy`, либо `--rollback` патча).

Куда вписать: разработчик добавляет выбранные строки в `ENV_LINES` (`deploy/patch-145/patch.sh`
и `tools/build-patch-145-package.sh`, списки обязаны совпадать) и убирает ту же переменную из
`ENV_EXPECT_DEFAULT`, затем пересобирает пакет. Патч копирует `.env`, вписывает строки (есть -
заменит, нет - допишет), проверяет `printenv` у нового `app` и при сбое возвращает `.env`.

## 4. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит: у боевого
сервера нет входа в cr.yandex, он переносится архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-145 && tar -xzf "$R/patch-package.tgz" -C ~/patch-145 --strip-components=1
cd ~/patch-145 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.9
ls reference/                                        # 1.3.3-pragmatika.8 (бой после patch-144)
bash transfer-images-145.sh --images-tar "$R/patch145-images.tar"
```

`transfer-images-145.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-145` и пишет архив (600).
В конце печатает его sha256.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-145.tgz
scp "$R/patch145-images.tar" pragmatika-ru:~/patch145-images.tar
for pair in "$R/patch-package.tgz:patch-145.tgz" "$R/patch145-images.tar:patch145-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

Оба файла должны дать `ok`.

## 5. Шаг 1 на бою: бой после patch-144 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-145 && tar -xzf ~/patch-145.tgz -C ~/patch-145 --strip-components=1
cd ~/patch-145 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.8/images.lock) >/dev/null \
  && echo "бой после patch-144" || echo "НЕ после patch-144"
```

Ожидается `бой после patch-144`. Иначе дальше не идти: сначала patch-144 (его OWNER-RUNBOOK),
или прислать разработчику вывод
`sudo grep -E '^BAI_VERSION=' /opt/pragmatika-v2/deploy/images.lock`. Ту же проверку делает
`patch.sh` (и на `--preflight-only`) и откажет с кодом 3.

## 6. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch145`) и список контейнеров. База не меняется: дамп не нужен. Своя копия
`.env` и файлов compose до патча (на случай, если понадобится вернуть их без `patch.sh`):

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-145-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-145-$T/"
sudo ls -l "/root/backups/before-145-$T"
```

## 7. Шаг 3 на бою: патч 145 (preflight и применение)

```bash
cd ~/patch-145
I=/home/prag/patch145-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`:

- `состав пакета` - lock `1.3.3-pragmatika.9`, платформа 1.3.3 (не меняется), из файлов дерева
  только `images.lock` (`compose.project.yml` заменяется: переменные app `PROJECT_APP_*`) и
  строки `.env` (нет), миграций нет;
- `прежнее состояние` - `images.lock` боя по всем ключам `BAI_*` - lock patch-144;
- `строки .env` - `дописать: нет; заменить: нет; уже так: нет (список строк патча пуст)`;
- `боевые файлы compose` - равны эталону после patch-144 (предупреждение `комментарии в боевых
  файлах` допустимо);
- `переменные до замены` - флаги прошлых патчей, переменные patch-135, patch-141 и patch-144 у
  `app` есть (значения не печатаются);
- `конфигурация compose` - отличается от боевой только образом `app` и переменными патча
  (новая `CONTRACT_OFFER_KIND_MATCH=false`; схема сводки сайтов прежняя -
  `SUPPLIER_DIGEST_SCHEME=current`). Примерка идёт на копии дерева и копии `.env`,
  копия сразу удаляется, бой не меняется;
- `канал MAX` - выключен; `ресурсы` - места хватает на бэкап.

Preflight откажет (код 3, бой не тронут), если бой не после patch-144 (lock, платформа, образы
`app` и `documents`, переменные patch-135, patch-141 и patch-144 у `app`) - в сообщении
«сначала patch-144»; патч уже применён; боевые файлы compose правлены по существу;
`compose.project.yml` пакета отличается от боевого не только строкой
`CONTRACT_OFFER_KIND_MATCH` (или её умолчание не `false`); `SUPPLIER_DIGEST_SCHEME` у `app`
не `current` (на бою .8 - `current`; `v2`, включённая руками до .9, - расхождение с
эталоном: разобрать до выкатки, патч его не перезаписывает); нет подписей, нового или
прежнего образа `app`; бой нездоров; мало диска или памяти; в пакете есть каталоги `deploy`,
`migration` или `db`.

Применение: бэкап `deploy` и списка контейнеров -> одна копия `.env` (`env-before-patch145`) ->
замена `images.lock` и `compose.project.yml` -> новый `app` (одно пересоздание). Проверки:
образ равен lock; `docker compose ... exec app printenv <ИМЯ>`: `SUPPLIER_DIGEST_SCHEME=current`,
`CONTRACT_OFFER_KIND_MATCH=false`, переменные
patch-141 и patch-144 - значения прежние; переменные ПДн, флаги прошлых патчей и переменные
patch-135, patch-141 и patch-144 прежние (по хэшам); канал MAX выключен; `/ready` и боты;
`documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой - автооткат (`images.lock`,
`compose.project.yml` и `.env` из бэкапа, `app` на прежнем образе без
`CONTRACT_OFFER_KIND_MATCH`, проверка переменных у `app` - как до патча).

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Где что лежит (домашний каталог `/root`):

- бэкап: `/root/backups/pragmatika-patch145-<время>` (700): `deploy/`, `env-before-patch145`
  (`.env` до патча, 600), `containers-before.tsv`;
- каталог запуска: `/root/.pragmatika-cutover/patch-145-latest`;
- архив результата: `/root/patch145-<время>.tgz` - журнал и проверки, без секретов. Вернуть
  разработчику.

**Метку `:xfer-145` и прежний образ `app` на бою не удалять, `docker image prune` не
запускать** до конца срока отката.

## 8. Шаг 4: проверка после применения

### 8.1. Переменные у `app`

Патч это уже проверил; повтор - для записи связного:

```bash
for v in SESSION_SUMMARY_WAIT_MS PRICE_RELEVANCE_MAX_NAMES WEB_FETCH_MAX_PER_TURN \
  WEB_SEARCH_MAX_PER_TURN WEB_SEARCH_USER_MAX_PER_WINDOW SUPPLIER_CONTACTS_AUTOSAVE_ENABLED \
  SUPPLIER_AUTO_ENRICH_ENABLED SUPPLIER_DIGEST_SCHEME PRICE_RELEVANCE_TEMPERATURE \
  PRICE_RELEVANCE_DIRECT_ROUTE PRICE_RELEVANCE_RECHECK_DROPPED CONTRACT_OFFER_KIND_MATCH; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается - как до патча: patch-141 (`SESSION_SUMMARY_WAIT_MS=3000`,
`PRICE_RELEVANCE_MAX_NAMES=40`, `WEB_FETCH_MAX_PER_TURN=60`, `WEB_SEARCH_MAX_PER_TURN=60`,
`WEB_SEARCH_USER_MAX_PER_WINDOW=200`, `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=true`,
`SUPPLIER_AUTO_ENRICH_ENABLED=true`, `SUPPLIER_DIGEST_SCHEME=current`) и patch-144
(`PRICE_RELEVANCE_TEMPERATURE=0`, `PRICE_RELEVANCE_DIRECT_ROUTE=true`,
`PRICE_RELEVANCE_RECHECK_DROPPED=false`); новая переменная п.5 - `CONTRACT_OFFER_KIND_MATCH=false`.

### 8.2. Живой бот (выполняет связной)

Запрос с шорт-листом поставщиков готовой продукции (например, «кружки с логотипом 300 шт»), затем
файл карточек шорт-листа (приходит после списка тому, кто ведёт заявку):

- в файле карточек на листе «Карточки» после прежних колонок - блок «Оценка поставщика»
  (9 колонок, раздел 1 (а)); нет данных - пустые ячейки, колонки есть всегда;
- в строках артикулов шорт-листа (чат и Excel) - «карточка на сайте: <адрес>», если ссылка
  нашлась; адрес - только на домене сайта поставщика из карточки (или его поддомене), не
  маркетплейс и не реестр, без меток `utm_*`;
- в анкете поставщиков (шаблон для заполнения) - тот же блок «Оценка поставщика».

Журнал `app` после запроса: событие `shortlist_web_details` с полем `links` (число найденных
ссылок на карточки):

```bash
sudo docker logs --since 30m pragmatika-app-1 2>&1 \
  | grep '"event":"shortlist_web_details"' | grep -o '"links":[0-9]*' | sort | uniq -c
```

Ссылок нет ни у одного поставщика - не сбой (у прайса и сайта может не быть страниц артикулов);
сообщить разработчику названия поставщиков с сайтами, где ссылка ожидалась.

Подбор по виду товара (п.5) выключен: событий `contract_offer_kind_*` в журнале нет - так и
должно быть. После включения (строка `CONTRACT_OFFER_KIND_MATCH=true` по замеру 5ш, раздел 3) -
тот же запрос с шорт-листом и журнал:

```bash
sudo docker logs --since 30m pragmatika-app-1 2>&1 | grep '"event":"contract_offer_kind_match"' \
  | grep -o '"byModel":[0-9]*' | sort | uniq -c
sudo docker logs pragmatika-app-1 2>&1 | grep -c '"event":"contract_offer_kind_route_unavailable"'
```

Ожидается: событие `contract_offer_kind_match` есть и `byModel` больше 0 хотя бы в одном;
`contract_offer_kind_route_unavailable` - 0 (иначе маршрута страниц нет:
`WEB_PAGE_MODEL_ROUTE` не `true`, работает прежнее правило слов). Отдельные
`contract_offer_kind_failed` (warning) - не сбой (прежнее правило слов), частые - сообщить
разработчику.

### 8.3. Замеры 5ч и 5ш (разовые шаги связного, к выкатке не относятся)

Замер подбора по виду товара - `docs/RUNBOOK.md`, раздел 5ш (инструмент
`eval/contract-offer-kind`, на образе .8 с новым кодом поверх, по разрешению владельца на траты,
в базу ничего не пишется). По итогу приёмки (решает владелец) - строка
`CONTRACT_OFFER_KIND_MATCH=true` в `.env` пакета .9 (раздел 3).

Замер порчи товарных слов псевдонимизатором - `docs/RUNBOOK.md`, раздел 5ч (инструмент
`eval/pseudonymizer-damage`, вечером или в выходной; траты модели 0, в базу ничего не пишется).
Треды замера `eval-pd145-*` в хранилище сервиса псевдонимизации к выкатке не относятся.
Вопрос владельцу до запуска 5ч - что с ними делать:

- оставить до срока хранения - сервис удалит их через `PSEUDONYMIZER_RETENTION_DAYS=90` суток
  без обращений; или
- включить на время `DELETE /threads` (`PSEUDONYMIZER_ENABLE_DELETE_THREADS`, перезапуск сервиса
  псевдонимизации), удалить треды из `$out/service-threads.txt` и выключить обратно.

## 9. Откат к .8

Весь патч (образ `app` `.8`, `images.lock`, `compose.project.yml` и `.env` из бэкапа):

```bash
ssh -t pragmatika-ru 'cd ~/patch-145 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml` (побайтно, с прежними правами) и
строки `.env` патча (сейчас их нет: `.env` патч не менял, правки после патча остаются). У `app`
пропадает `CONTRACT_OFFER_KIND_MATCH`. Поднимает `app` на прежнем образе
(patch-144), проверяет `/ready`, боты, образы и переменные прошлых патчей у `app`. Шагов с базой
нет. Повторный `--rollback` безопасен. Откат откажет (код 3), если после патча 145 на бой
поставили другой патч: тогда сначала откатить тот.

Без `patch.sh` (если он недоступен) - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-145-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" images.lock
sudo cp -a "$B/compose.project.yml" compose.project.yml
sudo cp -a "$B/.env" .env
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
sudo docker inspect -f '{{.Config.Image}}' pragmatika-app-1   # образ app из lock .8
```

Если код 4: не запускать повторно вслепую. Прислать архив результата. Файлы до патча - в
каталоге бэкапа (`deploy/`, `env-before-patch145`), список контейнеров и образов -
`containers-before.tsv`.

## 10. Что не проверено заранее

- Репетиции на стенде нет. Патч проверен только на заглушке docker
  (`tools/patch-145.test.sh`), сборщике пакета (`tools/build-patch-145-package.test.sh`) и
  переносе образа (`tools/transfer-images-145.test.sh`), не на настоящем Docker и не на бою.
- Смена ключа прошлого патча строкой `.env` (`ENV_LINES_PAST_ALLOWED`) проверена только на
  заглушке (вариант `SUPPLIER_DIGEST_SCHEME=v2`).
- Ссылки на карточки и блок «Оценка поставщика» на боевых данных - только живой бот (шаг 4).
- Подбор по виду товара на боевых данных - только замер 5ш и живой бот после включения.
