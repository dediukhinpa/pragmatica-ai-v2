# Патч 145: оценка поставщика, ссылка на карточку, подбор по виду, сводка v2, прямой путь

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`). Шлюз (`pragmatika-gw`) не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 145 (шаг 3): новый `app` - одно пересоздание. `compose.project.yml` заменяется (три
   новые переменные `app`, умолчания - выключено); в `.env` - четыре строки по решениям
   владельца (раздел 3): схема сводки `v2`, подбор по виду товара, прямой путь четырёх тредов,
   свой тред псевдонимизатора на вызов. `printenv` у нового `app` проверяет все четыре.
3. Проверка (шаг 4): переменные у `app` (`printenv`), шорт-лист на живом боте (блок «Оценка
   поставщика», ссылки на карточки), события журнала: `supplier_digest_time_out`,
   `contract_offer_kind_match`, `model_direct_route` и `model_direct_route_unavailable`; затем раз
   в неделю - размер тома псевдонимизатора (раздел 8.4).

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
- (в) п.5, подбор контрактных предложений карточек по виду товара (`CONTRACT_OFFER_KIND_MATCH`,
  новая переменная `app`, умолчание `false`, строкой `.env` - `true`): модель решает, тот же ли
  вид товара у пары «товар заявки - предложение карточки»: не подошедшую по словам
  («кружки керамические» для «кружка с логотипом») может принять, подошедшую по словам -
  подтвердить или снять (принадлежности, формы, уроки). Пары без ответа модели (сбой, предел) -
  по прежнему правилу слов. Только прямой маршрут страниц сайтов (нужен
  `WEB_PAGE_MODEL_ROUTE=true`), вход очищается от ПДн, температура 0. События:
  `contract_offer_kind_match` (итог хода, только числа), `contract_offer_kind_failed` и
  `contract_offer_kind_route_unavailable` (warning);
- (г) схема сводки сайтов `v2` (`SUPPLIER_DIGEST_SCHEME`, ключ patch-141: `current` -> `v2`
  строкой `.env` по явному разрешению, раздел 3) с потолком времени сводок
  (`src/supplier-discovery.ts`): сводки всех кандидатов вызова строятся сразу, вызову - не больше
  60 с; кандидат, не успевший к потолку, остаётся без сводки (в списке - «Сводки нет»), событие
  `supplier_digest_time_out` (warning);
- (д) прямой путь (шлюз страниц сайтов и очистка ПДн `enforce`, температура 0, сверка эха
  ключей) для тредов `shortlist-compare`, `web-query-plan`, `web-hit-classify`, `site-text-edit`
  (`MODEL_DIRECT_ROUTE_THREADS`, новая переменная `app`, умолчание пусто - прежний путь через
  псевдонимизатор). Нужен маршрут страниц (`WEB_PAGE_MODEL_ROUTE=true`); без него тред идёт
  прежним путём, при старте `app` - `model_direct_route_unavailable` (warning, по каждому
  треду). На каждый вызов - событие `model_direct_route` (поля `thread`, `route` и числа эха),
  расхождение эха - `model_direct_route_echo_mismatch` (warning);
- (е) свой тред псевдонимизатора на каждый вызов (`PSEUDONYMIZER_THREAD_PER_CALL`, новая
  переменная `app`, умолчание `false`) у тредов `supplier-rating`, `price-file-suppliers`,
  `price-file-dates`, `supplier-mail-classification`, `price-mail-assessment`,
  `supplier-reply-match`: товарное слово, однажды принятое сервисом за ФИО, не маскируется
  дальше во всех вызовах постоянного треда. Id треда журнал `app` не пишет (сервис - только хэш);
  на бою видно `printenv` и рост тома сервиса (`docs/RUNBOOK.md`, 5э; раздел 8.4);
- (ж) инструменты замеров: порча названий псевдонимизатором (`eval/pseudonymizer-damage`,
  `docs/RUNBOOK.md`, 5ч - не запускать, раздел 8.3), подбор по виду товара
  (`eval/contract-offer-kind`, 5ш) и синтетический прогон времени сводок
  (`eval/site-digest/discovery-timing.ts`) - к выкатке не относятся.

`compose.project.yml` заменяется файлом пакета: три новые строки (список `PROJECT_APP_NEW_VARS`
патча) - `CONTRACT_OFFER_KIND_MATCH: ${CONTRACT_OFFER_KIND_MATCH:-false}`,
`MODEL_DIRECT_ROUTE_THREADS: ${MODEL_DIRECT_ROUTE_THREADS:-}`,
`PSEUDONYMIZER_THREAD_PER_CALL: ${PSEUDONYMIZER_THREAD_PER_CALL:-false}`; прочие строки - как на
бою после patch-144 (иначе отказ до изменений).

Не меняется:

- платформа 1.3.3, образы `documents`, `pseudonymizer`, `mask` и прочие (как в lock patch-144);
- база: миграций нет, патч к базе не обращается;
- переменные прошлых патчей у `app`: patch-141 (`SESSION_SUMMARY_WAIT_MS`,
  `PRICE_RELEVANCE_MAX_NAMES`, `WEB_FETCH_MAX_PER_TURN`, `WEB_SEARCH_MAX_PER_TURN`,
  `WEB_SEARCH_USER_MAX_PER_WINDOW`, `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED`,
  `SUPPLIER_AUTO_ENRICH_ENABLED`) и patch-144 (`PRICE_RELEVANCE_TEMPERATURE=0`,
  `PRICE_RELEVANCE_DIRECT_ROUTE=true`, `PRICE_RELEVANCE_RECHECK_DROPPED=false` на бою после .8):
  патч их не задаёт и не меняет; после замены `app` проверяет, что значения прежние (по хэшам и
  `printenv`), иначе автооткат. Исключение - `SUPPLIER_DIGEST_SCHEME` (раздел 3).

## 2. Простой

Не замерялся: репетиции на стенде не было. Ориентир: ответы ботов недоступны 30-60 с на замену
`app`; весь запуск с проверками и выдержкой 2 мин - несколько минут.

## 3. Строки `.env` патча

Решения владельца (через связного): в .9 всё включается строками `.env` (`ENV_LINES`, четыре
строки; ожидаемых умолчаний `ENV_EXPECT_DEFAULT` нет):

```text
SUPPLIER_DIGEST_SCHEME=v2
CONTRACT_OFFER_KIND_MATCH=true
MODEL_DIRECT_ROUTE_THREADS=shortlist-compare,web-query-plan,web-hit-classify,site-text-edit
PSEUDONYMIZER_THREAD_PER_CALL=true
```

Патч копирует `.env` (`env-before-patch145`), вписывает строки (ключ есть - заменит на месте,
нет - допишет в конец; значение со списком через запятые пишется целиком), проверяет
`printenv` у нового `app` (значение целиком, иначе автооткат) и при сбое возвращает `.env` из
копии. Ключ ни в одной строке не должен быть задан в `secrets.env` и других env-файлах после
`.env` (иначе отказ: строка не подействует).

`SUPPLIER_DIGEST_SCHEME` - переменная patch-141: строки `.env` патча не вправе менять переменные
прошлых патчей, кроме явно разрешённых (`ENV_LINES_PAST_ALLOWED` в `patch.sh` и сборщике:
`SUPPLIER_DIGEST_SCHEME=current`). До патча у `app` должно быть ровно `current` (на бою .8 так и
есть; `v2`, включённая руками до .9, - расхождение с эталоном: отказ, код 3, разобрать до
выкатки), после - `printenv` `v2` (иначе автооткат); откат возвращает строку из копии `.env` -
снова `current`. Прочие переменные прошлых патчей сверяются как раньше.

Для `v2` (синтетика `eval/site-digest/discovery-timing.ts`, код .9): при 20% таймаутов страниц
вызов поиска поставщиков со сводками `v2` шёл 171-199 с, с потолком 60 с (раздел 1 (г)) -
75-81 с, сводок 9,5 из 10. Одновременных вызовов модели сводки - до 10 (все кандидаты вызова
сразу). Живая проверка - раздел 8.2.

Выключить что-то до выкатки: разработчик убирает строку из `ENV_LINES` (`deploy/patch-145/patch.sh`
и `tools/build-patch-145-package.sh`, списки обязаны совпадать), вписывает ту же переменную с
выключенным значением в `ENV_EXPECT_DEFAULT` (`SUPPLIER_DIGEST_SCHEME=current`,
`CONTRACT_OFFER_KIND_MATCH=false`, `MODEL_DIRECT_ROUTE_THREADS=`,
`PSEUDONYMIZER_THREAD_PER_CALL=false`) и пересобирает пакет; образ `app` не меняется. После
выкатки - строка в `.env` боя и пересоздание `app`
(`sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app` в `/opt/pragmatika-v2/deploy`)
или `--rollback` патча.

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
  строки `.env` (четыре, раздел 3), миграций нет;
- `прежнее состояние` - `images.lock` боя по всем ключам `BAI_*` - lock patch-144;
- `строки .env` - `дописать: SUPPLIER_DIGEST_SCHEME CONTRACT_OFFER_KIND_MATCH
  MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL; заменить: нет; уже так: нет` (если
  владелец вписывал что-то из них руками - в `заменить` или `уже так`);
- `боевые файлы compose` - равны эталону после patch-144 (предупреждение `комментарии в боевых
  файлах` допустимо);
- `переменные до замены` - флаги прошлых патчей, переменные patch-135, patch-141 и patch-144 у
  `app` есть (значения не печатаются); `меняются по разрешению: SUPPLIER_DIGEST_SCHEME: current
  -> v2`;
- `конфигурация compose` - отличается от боевой только образом `app` и переменными патча (четыре
  строки раздела 3). Примерка идёт на копии дерева и копии `.env`, копия сразу удаляется, бой
  не меняется;
- `канал MAX` - выключен; `ресурсы` - места хватает на бэкап.

Preflight откажет (код 3, бой не тронут), если бой не после patch-144 (lock, платформа, образы
`app` и `documents`, переменные patch-135, patch-141 и patch-144 у `app`) - в сообщении
«сначала patch-144»; патч уже применён; боевые файлы compose правлены по существу;
`compose.project.yml` пакета отличается от боевого не только тремя новыми строками (или их
умолчания не выключены); `SUPPLIER_DIGEST_SCHEME` у `app` не `current` (на бою .8 - `current`;
`v2`, включённая руками до .9, - расхождение с эталоном: разобрать до выкатки, патч его не
перезаписывает); ключ строки `.env` патча задан в `secrets.env`; нет подписей, нового или
прежнего образа `app`; бой нездоров; мало диска или памяти; в пакете есть каталоги `deploy`,
`migration` или `db`.

Применение: бэкап `deploy` и списка контейнеров -> одна копия `.env` (`env-before-patch145`) ->
четыре строки в `.env` -> замена `images.lock` и `compose.project.yml` -> новый `app` (одно
пересоздание). Проверки: образ равен lock; `docker compose ... exec app printenv <ИМЯ>`: четыре
строки раздела 3 - ровно эти значения (список тредов - целиком), переменные patch-141 (кроме
схемы сводки) и patch-144 - значения прежние; переменные ПДн (кроме новой
`PSEUDONYMIZER_THREAD_PER_CALL` - её проверяет `printenv`), флаги прошлых патчей и
переменные patch-135, patch-141 и patch-144 прежние (по хэшам); канал MAX выключен; `/ready` и
боты; `documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой - автооткат
(`images.lock`, `compose.project.yml` и `.env` из бэкапа, `app` на прежнем образе без новых
переменных, схема сводки снова `current`, проверка переменных у `app` - как до патча).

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
  PRICE_RELEVANCE_DIRECT_ROUTE PRICE_RELEVANCE_RECHECK_DROPPED CONTRACT_OFFER_KIND_MATCH \
  MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается: patch-141 - как до патча (`SESSION_SUMMARY_WAIT_MS=3000`,
`PRICE_RELEVANCE_MAX_NAMES=40`, `WEB_FETCH_MAX_PER_TURN=60`, `WEB_SEARCH_MAX_PER_TURN=60`,
`WEB_SEARCH_USER_MAX_PER_WINDOW=200`, `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=true`,
`SUPPLIER_AUTO_ENRICH_ENABLED=true`), кроме `SUPPLIER_DIGEST_SCHEME=v2`; patch-144 - как до
патча (`PRICE_RELEVANCE_TEMPERATURE=0`, `PRICE_RELEVANCE_DIRECT_ROUTE=true`,
`PRICE_RELEVANCE_RECHECK_DROPPED=false`); новые - `CONTRACT_OFFER_KIND_MATCH=true`,
`PSEUDONYMIZER_THREAD_PER_CALL=true` и список тредов целиком:

```text
MODEL_DIRECT_ROUTE_THREADS=shortlist-compare,web-query-plan,web-hit-classify,site-text-edit
```

### 8.2. Живой бот (выполняет связной)

Запрос с шорт-листом поставщиков готовой продукции (например, «кружки с логотипом 300 шт»), затем
файл карточек шорт-листа (приходит после списка тому, кто ведёт заявку):

- в файле карточек на листе «Карточки» после прежних колонок - блок «Оценка поставщика»
  (9 колонок, раздел 1 (а)); нет данных - пустые ячейки, колонки есть всегда;
- в строках артикулов шорт-листа (чат и Excel) - «карточка на сайте: <адрес>», если ссылка
  нашлась; адрес - только на домене сайта поставщика из карточки (или его поддомене), не
  маркетплейс и не реестр, без меток `utm_*`;
- в анкете поставщиков (шаблон для заполнения) - тот же блок «Оценка поставщика».

Журнал `app` после запросов (имена событий и полей - по коду .9):

```bash
L() { sudo docker logs --since 1h pragmatika-app-1 2>&1; }
# ссылки на карточки: поле links
L | grep '"event":"shortlist_web_details"' | grep -o '"links":[0-9]*' | sort | uniq -c
# v2: сводки, не успевшие к потолку 60 с
L | grep -c '"event":"supplier_digest_time_out"'
# п.5: итог подбора по виду товара - строка на ход, в событии только числа
L | grep '"event":"contract_offer_kind_match"'
# прямой путь: вызовы по тредам и маршруту (ожидается route=direct у четырёх тредов)
L | grep '"event":"model_direct_route"' \
  | sed -E 's/.*"thread":"([^"]*)".*"route":"([^"]*)".*/\1 route=\2/' | sort | uniq -c
# прямой путь: маршрута нет (с момента старта app) и расхождения эха
sudo docker logs pragmatika-app-1 2>&1 | grep -c '"event":"model_direct_route_unavailable"'
L | grep -c '"event":"model_direct_route_echo_mismatch"'
```

- ссылки: ни у одного поставщика нет - не сбой (у прайса и сайта может не быть страниц
  артикулов); сообщить разработчику названия поставщиков с сайтами, где ссылка ожидалась;
- `v2`: число `supplier_digest_time_out` (у каждого - `candidates` и `late`, сколько кандидатов
  остались без сводки). Единичные - норма (медленные сайты); в большинстве вызовов или `late`
  близко к `candidates` - сообщить разработчику;
- п.5: событие `contract_offer_kind_match` есть, `byModel` больше 0 хотя бы в одном; записать
  все числа. Поля: `byWords` - пары, оставленные по словам без ответа модели; `byModel` - решённые
  моделью, из них `modelMatched` подошли; `byFallback` - не подошедшие по словам и без ответа
  модели; `wordsConfirmed` и `wordsRejected` - подошедшие по словам, которые модель подтвердила и
  сняла; `overLimit` - пары сверх предела на ход; `calls` и `failedCalls` - вызовы модели и сбои;
  `echoMismatch` - чужой повтор ключа в ответе. `contract_offer_kind_route_unavailable` - 0 (иначе
  нет маршрута страниц: `WEB_PAGE_MODEL_ROUTE` не `true`, работает прежнее правило слов);
  отдельные `contract_offer_kind_failed` (warning) - не сбой, частые - сообщить разработчику;
- прямой путь: события `model_direct_route` с `route=direct` по всем четырём тредам
  (`shortlist-compare`, `web-query-plan`, `web-hit-classify`, `site-text-edit`; тред, не
  вызванный за час, - повторить запрос), `model_direct_route_unavailable` - 0 с момента старта
  `app` (иначе нет маршрута страниц, треды идут прежним путём). Отдельные
  `model_direct_route_echo_mismatch` (warning) - не сбой, частые - сообщить разработчику;
- свой тред псевдонимизатора: в журнале его не видно (id треда `app` не пишет, сервис хранит
  только хэш); проверка - `PSEUDONYMIZER_THREAD_PER_CALL=true` в разделе 8.1 и рост тома
  сервиса (раздел 8.4).

### 8.3. Замеры 5ч и 5ш (к выкатке не относятся)

Замер 5ч (порча товарных слов псевдонимизатором, `eval/pseudonymizer-damage`) - не запускать:
решение владельца - не оставлять ФИО в хранилище сервиса псевдонимизации (треды замера
`eval-pd145-*`).

Замер 5ш (подбор по виду товара, `eval/contract-offer-kind`, `docs/RUNBOOK.md`, раздел 5ш) - по
желанию связного и с разрешения владельца на траты, после выкатки; в базу ничего не пишет.

### 8.4. Рост хранилища псевдонимизатора (`docs/RUNBOOK.md`, 5э)

Со своим тредом на вызов сервис хранит тред на каждый вызов с найденными ПДн (около 1 КБ на
находку, удаляется через `PSEUDONYMIZER_RETENTION_DAYS` = 90 суток без обращений). Оценка по
коду - до ~1,8 МБ в сутки, предел около 160 МБ. Размер тома - сразу после выкатки (точка
отсчёта) и затем раз в неделю:

```bash
sudo du -sh "$(sudo docker volume inspect -f '{{.Mountpoint}}' pragmatika_pseudonymizer-data)"
```

Рост больше ~15 МБ в неделю - сообщить владельцу: выключить `PSEUDONYMIZER_THREAD_PER_CALL`
(строка `false` в `.env` и пересоздание `app`, раздел 3) или сократить срок хранения.

## 9. Откат к .8

Весь патч (образ `app` `.8`, `images.lock`, `compose.project.yml` и строки `.env` из бэкапа):

```bash
ssh -t pragmatika-ru 'cd ~/patch-145 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml` (побайтно, с прежними правами) и
четыре строки `.env` патча из копии `env-before-patch145` (не правленный после патча `.env` -
целиком; правки владельца после патча остаются). У `app` снова `SUPPLIER_DIGEST_SCHEME=current`,
новых переменных нет. Поднимает `app` на прежнем образе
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
- Смена ключа прошлого патча строкой `.env` (`ENV_LINES_PAST_ALLOWED`,
  `SUPPLIER_DIGEST_SCHEME=v2`) и запись списка тредов через запятые проверены только на
  заглушке.
- Ссылки на карточки, блок «Оценка поставщика», подбор по виду товара, сводки `v2` и прямой
  путь на боевых данных - только живой бот (шаг 4). Свой тред псевдонимизатора на бою виден
  только по `printenv` и росту тома сервиса (раздел 8.4).
