# Патч 144: проверка строк прайса без ложных отсевов

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`). Шлюз (`pragmatika-gw`) не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 144 (шаг 3): новый `app`, новый `compose.project.yml` (три новые переменные) и строки
   `.env` `PRICE_RELEVANCE_TEMPERATURE=0` и `PRICE_RELEVANCE_DIRECT_ROUTE=true` - одним
   пересозданием `app`.
3. Проверка (шаг 4): переменные у `app` (`printenv`), запрос на живом боте, замер 5ц - 10
   прогонов проверки строк с `--expect`, приёмка `relevanceExpectFailedRuns=0`.

Ставится **только поверх боя после patch-141** (`images.lock` `1.3.3-pragmatika.7`, сумма ключей
`BAI_*` закреплена в патче, платформа 1.3.3). На боях после patch-139 и раньше патч откажет с
кодом 3: сначала patch-141.

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.8` (из `fix/price-relevance-144`; прочие образы - от patch-141).
Проверка строк прайса моделью (`src/kit/adapters/litellm/price-relevance-model.ts`,
`src/agents/order-calc/price-relevance.ts`) на бою (.7) нестабильно отсеивала настоящие
вариации товара (для «кружки с логотипом»: термокружки, стеклянные, с крышкой, с ложкой, двойные
стенки - от 23 до 37 строк из 44 оставались) и иногда оставляла явно другой товар. В .8:

- (а) «сомнение - оставить» (`src/kit/adapters/litellm/price-relevance-model.ts`): `wrong` -
  только явно другой товар (другое изделие или назначение) или другое значение числового
  признака, названного в позиции или требованиях (год, объём, ёмкость, размер, вес - правило
  patch-142 остаётся); вариации того же товара (материал, крышка, термо, стекло, двойные
  стенки, накладка, трубочка, ложка или блюдце в комплекте, набор тех же штук) - `exact` или
  `analog`; тираж заявки («300 шт») - не признак товара;
- (б) температура запроса - только треду `price-relevance` (проверка и повтор) за переменной
  `PRICE_RELEVANCE_TEMPERATURE` (0..1; пусто - поле в запрос не добавляется, тело прежнее байт
  в байт), той же обёрткой тела, что потолок вывода (`src/assembly/answer-limits.ts`); алиас
  `agent-main` и прочие боты не затронуты;
- (в) повторная проверка отсеянных строк за `PRICE_RELEVANCE_RECHECK_DROPPED` (по умолчанию
  `false`): строки `wrong` уходят модели ещё раз коротким вопросом «тот же товар или вариация /
  явно другой товар»; строка остаётся (`analog`), если повтор не подтвердил отсев; сбой повтора -
  отсев как был и событие `price_relevance_recheck_failed` (warning);
- (г) замер `eval/model-answers/measure.ts`: `--expect` (эталон keep/drop связного),
  `--temperature`, `--recheck`, `--direct-route` (`docs/RUNBOOK.md`, 5ц);
- (д) вид товара: модель сначала называет вид товара позиции и строки и сверяет их по смыслу
  (синонимы и составные названия того же изделия - тот же вид, не только для кружек);
- (е) сверка ответа с ключом: в каждой оценке модель повторяет начало названия строки (поле `n`
  схемы ответа, `src/kit/domain/price-relevance-answer.ts`); не совпало - оценка не принята,
  ключ переспрашивается малой пачкой, снова чужой - строка идёт непроверенной; событие
  `price_relevance_echo_mismatch` (warning);
- (ж) прямой маршрут проверки строк за `PRICE_RELEVANCE_DIRECT_ROUTE` (умолчание compose
  `false`; патч включает его строкой `.env` - «да» владельца 09.12, раздел 3.1): тред
  `price-relevance` идёт маршрутом страниц сайтов без псевдонимизатора, вход очищается от ПДн по
  `WEB_PAGE_PII_STRIP`; нет маршрута страниц - основной шлюз и событие
  `price_relevance_direct_route_unavailable` (warning).

Меняется `compose.project.yml`: в окружение `app` добавлены три строки (`patch.sh` сверяет, что
других отличий от боевого файла нет):
`PRICE_RELEVANCE_RECHECK_DROPPED: ${PRICE_RELEVANCE_RECHECK_DROPPED:-false}`,
`PRICE_RELEVANCE_TEMPERATURE: ${PRICE_RELEVANCE_TEMPERATURE:-}` и
`PRICE_RELEVANCE_DIRECT_ROUTE: ${PRICE_RELEVANCE_DIRECT_ROUTE:-false}`. Умолчания - выключено
(без строки `.env` код работает как раньше); патч пишет в `.env` две строки:
`PRICE_RELEVANCE_TEMPERATURE=0` и `PRICE_RELEVANCE_DIRECT_ROUTE=true` (раздел 3), повтор
отсеянных не включает: у нового `app` `PRICE_RELEVANCE_TEMPERATURE=0`,
`PRICE_RELEVANCE_DIRECT_ROUTE=true` и `PRICE_RELEVANCE_RECHECK_DROPPED=false` (патч проверяет это
`printenv`, иначе автооткат). Откат возвращает `.env` из копии - прямой маршрут снова выключен.

Не меняется:

- платформа 1.3.3, образы `documents`, `pseudonymizer`, `mask` и прочие (как в lock patch-141);
- база: миграций нет, патч к базе не обращается;
- переменные patch-141 у `app` (`SESSION_SUMMARY_WAIT_MS`, `PRICE_RELEVANCE_MAX_NAMES`,
  `WEB_FETCH_MAX_PER_TURN`, `WEB_SEARCH_MAX_PER_TURN`, `WEB_SEARCH_USER_MAX_PER_WINDOW`,
  `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED`, `SUPPLIER_AUTO_ENRICH_ENABLED`,
  `SUPPLIER_DIGEST_SCHEME`): патч их не задаёт и не меняет; после замены `app` проверяет, что
  значения прежние (по хэшам и `printenv`), иначе автооткат.

## 2. Простой

Не замерялся: репетиции на стенде не было. Ориентир: ответы ботов недоступны 30-60 с на замену
`app`; весь запуск с проверками и выдержкой 2 мин - несколько минут.

## 3. Строки `.env` патча (решения 09.12)

Патч пишет в `.env` две строки (есть ключ - заменит на месте, нет - допишет в конец):
`PRICE_RELEVANCE_TEMPERATURE=0` и `PRICE_RELEVANCE_DIRECT_ROUTE=true`. Температура - по замеру
связного 5ц на бою 09.12 (образ .7 с новым кодом, `docs/RUNBOOK.md`, 5ц, варианты на тех же
входах):

- новый промпт с `--temperature 0` - 0 ложных отсевов, ответов 400 нет: строка включена;
- плюс `--recheck` (повтор отсеянных) - хуже: `PRICE_RELEVANCE_RECHECK_DROPPED` не задаётся,
  у `app` остаётся умолчание `false` (патч это проверяет).

Прямой маршрут - решение владельца 09.12 (раздел 3.1).

Строки заданы в `ENV_LINES` патча (`deploy/patch-144/patch.sh` и
`tools/build-patch-144-package.sh`, списки обязаны совпадать); в `ENV_EXPECT_DEFAULT` (ожидаемые
умолчания) - только `PRICE_RELEVANCE_RECHECK_DROPPED=false`. Патч копирует `.env`
(`env-before-patch144`), вписывает строки, проверяет `printenv` у нового `app` и при сбое
возвращает `.env`. Выключить позже без нового патча: убрать строку из `.env` (или поставить
`false`) и пересоздать `app` (раздел 9, «только переменные проверки строк»).

### 3.1. `PRICE_RELEVANCE_DIRECT_ROUTE=true`: «да» владельца 09.12

Владелец сказал «да» на прямой маршрут 09.12 (12:15 UTC, через связного). Зачем: псевдонимизатор
заменяет первое слово с заглавной буквы и слова в кавычках на `[PERSON]` - в названиях строк
прайса это часто вид товара, и модель его не видит (замер 09.12). С флагом проверка строк идёт
маршрутом страниц сайтов без псевдонимизатора. Что это значит для данных:

- в модель уходят позиция, требования (`requirements`) из задачи сотрудника и названия строк
  прайсов - без псевдонимизатора;
- при `WEB_PAGE_PII_STRIP=enforce` почта, телефоны, ФИО и адреса в этом тексте маскируются
  локально (в ядре) до отправки; при `log_only` или `off` текст уходит открытым;
- флаг требует `WEB_PAGE_MODEL_ROUTE=true`; иначе проверка идёт основным шлюзом (с
  псевдонимизатором, как без флага) и в журнал пишется предупреждение
  `price_relevance_direct_route_unavailable`.

Замер `direct` 09.12 (архив v4; 10 прогонов, температура 0): `relevanceRoute=webpage`;
`falseDrops` 0, `falseKeeps` 0, `relevanceExpectFailedRuns=0`; `echoMismatch` 0, доля принятых
оценок 1; 30 ответов 200, `end_turn`, без рассуждений; $0,016. В телах запросов названия без
замен, токенов `[..]` нет.

До шага 3 сверить в `.env` боя `WEB_PAGE_PII_STRIP=enforce` и `WEB_PAGE_MODEL_ROUTE=true` (патч
их не меняет). Умолчание compose остаётся `false`: включает только строка `.env`, откат по копии
`.env` её убирает.

## 4. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит: у боевого
сервера нет входа в cr.yandex, он переносится архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-144 && tar -xzf "$R/patch-package.tgz" -C ~/patch-144 --strip-components=1
cd ~/patch-144 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.8
ls reference/                                        # 1.3.3-pragmatika.7 (бой после patch-141)
bash transfer-images-144.sh --images-tar "$R/patch144-images.tar"
```

`transfer-images-144.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-144` и пишет архив (600).
В конце печатает его sha256.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-144.tgz
scp "$R/patch144-images.tar" pragmatika-ru:~/patch144-images.tar
for pair in "$R/patch-package.tgz:patch-144.tgz" "$R/patch144-images.tar:patch144-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

Оба файла должны дать `ok`.

## 5. Шаг 1 на бою: бой после patch-141 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-144 && tar -xzf ~/patch-144.tgz -C ~/patch-144 --strip-components=1
cd ~/patch-144 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.7/images.lock) >/dev/null \
  && echo "бой после patch-141" || echo "НЕ после patch-141"
```

Ожидается `бой после patch-141`. Иначе дальше не идти: сначала patch-141 (его OWNER-RUNBOOK),
или прислать разработчику вывод
`sudo grep -E '^BAI_VERSION=' /opt/pragmatika-v2/deploy/images.lock`. Ту же проверку делает
`patch.sh` (и на `--preflight-only`) и откажет с кодом 3.

## 6. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch144`) и список контейнеров. База не меняется: дамп не нужен. Своя копия
`.env` и файлов compose до патча (на случай, если понадобится вернуть их без `patch.sh`):

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-144-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-144-$T/"
sudo ls -l "/root/backups/before-144-$T"
```

## 7. Шаг 3 на бою: патч 144 (preflight и применение)

```bash
cd ~/patch-144
I=/home/prag/patch144-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`:

- `состав пакета` - lock `1.3.3-pragmatika.8`, платформа 1.3.3 (не меняется), из файлов дерева
  только `images.lock`, `compose.project.yml` (переменные app `PROJECT_APP_*`) и строки `.env`
  (нет), миграций нет;
- `прежнее состояние` - `images.lock` боя по всем ключам `BAI_*` - lock patch-141;
- `строки .env` - `дописать: PRICE_RELEVANCE_TEMPERATURE PRICE_RELEVANCE_DIRECT_ROUTE` (ключ,
  который в `.env` уже есть, - в `заменить` или `уже так`);
- `боевые файлы compose` - равны эталону после patch-141 (предупреждение `комментарии в боевых
  файлах` допустимо: `compose.project.yml` отличается только комментариями - патч заменит его
  файлом пакета, боевой останется в бэкапе);
- `переменные до замены` - флаги прошлых патчей, переменные patch-135 и patch-141 у `app` есть
  (значения не печатаются);
- `конфигурация compose` - отличается от боевой только образом `app` и тремя новыми
  переменными app (`PRICE_RELEVANCE_TEMPERATURE=0`, `PRICE_RELEVANCE_DIRECT_ROUTE=true`,
  `PRICE_RELEVANCE_RECHECK_DROPPED=false`).
  Примерка идёт на копии дерева и копии `.env`, копия сразу удаляется, бой не меняется;
- `канал MAX` - выключен; `ресурсы` - места хватает на бэкап.

Preflight откажет (код 3, бой не тронут), если бой не после patch-141 (lock, платформа, образы
`app` и `documents`, переменные patch-135 и patch-141 у `app`) - в сообщении «сначала
patch-141»; патч уже применён; боевые файлы compose правлены по существу; `compose.project.yml`
пакета отличается от эталона не только тремя переменными патча; `PRICE_RELEVANCE_TEMPERATURE`
или `PRICE_RELEVANCE_DIRECT_ROUTE` задан в `secrets.env` или `secrets.mask.env` (их compose
читает после `.env` - убрать ключ оттуда); `PRICE_RELEVANCE_RECHECK_DROPPED` уже задан в `.env`
не `false`; нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или
памяти; в пакете есть каталоги `deploy`, `migration` или `db`.

Применение: бэкап `deploy` и списка контейнеров -> одна копия `.env` (`env-before-patch144`) ->
строки `.env` `PRICE_RELEVANCE_TEMPERATURE=0` и `PRICE_RELEVANCE_DIRECT_ROUTE=true` -> замена
`compose.project.yml` и `images.lock` ->
новый `app` (одно пересоздание). Проверки: образ равен lock; `docker compose ... exec app
printenv <ИМЯ>`: `PRICE_RELEVANCE_TEMPERATURE=0`, `PRICE_RELEVANCE_DIRECT_ROUTE=true`,
`PRICE_RELEVANCE_RECHECK_DROPPED=false`, переменные patch-141 - значения прежние; переменные ПДн,
флаги прошлых патчей и переменные patch-135 и patch-141 прежние (по хэшам); канал MAX
выключен; `/ready` и боты; `documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой -
автооткат (`images.lock`, `compose.project.yml` и `.env` из бэкапа, `app` на прежнем образе,
проверка переменных у `app` - как до патча).

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Где что лежит (домашний каталог `/root`):

- бэкап: `/root/backups/pragmatika-patch144-<время>` (700): `deploy/`, `env-before-patch144`
  (`.env` до патча, 600), `containers-before.tsv`;
- каталог запуска: `/root/.pragmatika-cutover/patch-144-latest`;
- архив результата: `/root/patch144-<время>.tgz` - журнал и проверки, без секретов. Вернуть
  разработчику.

**Метку `:xfer-144` и прежний образ `app` на бою не удалять, `docker image prune` не
запускать** до конца срока отката.

## 8. Шаг 4: проверка после применения

### 8.1. Переменные у `app`

Патч это уже проверил; повтор - для записи связного:

```bash
for v in SESSION_SUMMARY_WAIT_MS PRICE_RELEVANCE_MAX_NAMES WEB_FETCH_MAX_PER_TURN \
  WEB_SEARCH_MAX_PER_TURN WEB_SEARCH_USER_MAX_PER_WINDOW SUPPLIER_CONTACTS_AUTOSAVE_ENABLED \
  SUPPLIER_AUTO_ENRICH_ENABLED SUPPLIER_DIGEST_SCHEME PRICE_RELEVANCE_RECHECK_DROPPED \
  PRICE_RELEVANCE_TEMPERATURE PRICE_RELEVANCE_DIRECT_ROUTE; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается: переменные patch-141 - как до патча (`SESSION_SUMMARY_WAIT_MS=3000`,
`PRICE_RELEVANCE_MAX_NAMES=40`, `WEB_FETCH_MAX_PER_TURN=60`, `WEB_SEARCH_MAX_PER_TURN=60`,
`WEB_SEARCH_USER_MAX_PER_WINDOW=200`, `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=true`,
`SUPPLIER_AUTO_ENRICH_ENABLED=true`, `SUPPLIER_DIGEST_SCHEME` - `current` или `v2`, как было);
`PRICE_RELEVANCE_TEMPERATURE=0` (строка `.env` патча, раздел 3),
`PRICE_RELEVANCE_DIRECT_ROUTE=true` (строка `.env` патча, раздел 3.1),
`PRICE_RELEVANCE_RECHECK_DROPPED=false` (повтор отсеянных не включён). Сверить и
`WEB_PAGE_MODEL_ROUTE=true`, `WEB_PAGE_PII_STRIP=enforce` (раздел 3.1).

### 8.2. Живой бот (выполняет связной)

Тот же запрос, что в замере на .7 («кружки с логотипом 300 шт»): в шорт-листе остались
термокружки, стеклянные, с крышкой, с ложкой, двойные стенки; визитки, ленты, бумага, ложки и
матрёшки отсеяны.

Журнал `app` после запроса: проверка строк шла прямым маршрутом (в событиях
`price_relevance_batches` поле `route` - `direct`; `main` - основной шлюз), событий
`price_relevance_direct_route_unavailable` нет:

```bash
sudo docker logs --since 30m pragmatika-app-1 2>&1 \
  | grep '"event":"price_relevance_batches"' | grep -o '"route":"[a-z]*"' | sort | uniq -c
sudo docker logs --since 30m pragmatika-app-1 2>&1 \
  | grep -c '"event":"price_relevance_direct_route_unavailable"'   # должно быть 0
```

Есть `"route":"main"` или событие `price_relevance_direct_route_unavailable` - маршрута страниц
нет (`WEB_PAGE_MODEL_ROUTE` не `true` или шлюз без маршрута страниц): проверка идёт с
псевдонимизатором, как на .7. Сообщить разработчику; откат не нужен.

### 8.3. Замер 5ц: 10 прогонов с `--expect` (выполняет связной)

Команда - `docs/RUNBOOK.md`, раздел 5ц (функция `measure`), с двумя отличиями после выкатки:

- образ - работающий `app` .8: новый код приложения уже в образе, поэтому тома `src/...` не
  нужны. Их список в `eval/model-answers/mounts.ts` посчитан от `RELEVANCE_IMAGE_COMMIT`
  (`e5fff82`, коммит образа .7) и нужен только замеру «до выкатки» на образе .7;
- монтируется только каталог инструмента `eval/model-answers` (`:ro`) из копии ветки
  `feature/patch-144` на сервере, эталон связного `expect.tsv` (`keep|drop<TAB>название`, 600;
  в пакет не входит) и каталог результата.

```bash
APP="$(sudo docker ps -q --filter label=com.docker.compose.project=pragmatika \
  --filter label=com.docker.compose.service=app)"
IMG="$(sudo docker inspect -f '{{.Image}}' "$APP")"
SRC=<копия ветки feature/patch-144 на сервере>
EXPECT=<эталон связного expect.tsv на сервере, права 600>
OUT="/srv/pragmatika-eval/relevance-144-after-$(date -u +%Y%m%dT%H%M)"
sudo install -d -m 700 "$OUT"
sudo docker run --rm --network "container:$APP" --memory 512m -e HOME=/tmp \
  --env-file /opt/pragmatika-v2/deploy/.env --env-file /opt/pragmatika-v2/deploy/secrets.env \
  -v "$SRC/eval/model-answers:/app/project/eval/model-answers:ro" \
  -v "$EXPECT:/expect.tsv:ro" -v "$OUT:/out" --entrypoint bun "$IMG" \
  eval/model-answers/measure.ts --out /out --calls relevance --runs 10 \
  --expect /expect.tsv --max-cost-usd 1
```

Без `--temperature`, без `--direct-route` и без `--recheck`: температура 0 и прямой маршрут
уже в `.env` `app`, и замер берёт их из окружения контейнера (`--env-file .env`, тот же путь,
что у `app`); повтор отсеянных не включён. Это замер `direct` после выкатки. В итоге
`relevanceRoute=webpage`; `main` - маршрута страниц нет (событие
`price_relevance_direct_route_unavailable`), проверить `WEB_PAGE_MODEL_ROUTE`.

Приёмка: `relevanceExpectFailedRuns=0` (ни в одном из 10 прогонов нет ложного отсева keep-строки
и ложного оставления drop-строки). Иначе - числа и `$OUT/expect-errors.tsv` (названия с
частотами ошибок, 600) разработчику; откат - по решению владельца (раздел 9). После разбора:
`sudo rm -rf "$OUT"`.

## 9. Откат к .7

Весь патч (образ `app` `.7`, `images.lock` и `.env` из бэкапа):

```bash
ssh -t pragmatika-ru 'cd ~/patch-144 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml` (побайтно, с прежними правами; три
новые переменные у прежнего `app` пропадают) и строки `.env` патча: если `.env` после патча не
правили - копия `env-before-patch144` целиком; если правили - только строки
`PRICE_RELEVANCE_TEMPERATURE` и `PRICE_RELEVANCE_DIRECT_ROUTE` (как в копии), прочие правки
остаются.
Поднимает `app` на прежнем образе (patch-141), проверяет `/ready`, боты, образы и переменные
patch-141 у `app`. Шагов с базой нет. Повторный `--rollback` безопасен. Откат откажет (код 3),
если после патча 144 на бой поставили другой патч: тогда сначала откатить тот.

Без `patch.sh` (если он недоступен) - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-144-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" images.lock
sudo cp -a "$B/compose.project.yml" compose.project.yml
sudo cp -a "$B/.env" .env
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
sudo docker inspect -f '{{.Config.Image}}' pragmatika-app-1   # образ app из lock .7
```

Только переменные проверки строк (новый `app` остаётся): поправить или убрать строку
`PRICE_RELEVANCE_TEMPERATURE` / `PRICE_RELEVANCE_RECHECK_DROPPED` /
`PRICE_RELEVANCE_DIRECT_ROUTE` в `.env` (или вернуть копию
`env-before-patch144` из каталога бэкапа патча, если `.env` после патча не правили) и
пересоздать `app`:

```bash
cd /opt/pragmatika-v2/deploy
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
for v in PRICE_RELEVANCE_TEMPERATURE PRICE_RELEVANCE_RECHECK_DROPPED \
  PRICE_RELEVANCE_DIRECT_ROUTE; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Если код 4: не запускать повторно вслепую. Прислать архив результата. Файлы до патча - в
каталоге бэкапа (`deploy/`, `env-before-patch144`), список контейнеров и образов -
`containers-before.tsv`.

## 10. Что не проверено заранее

- Репетиции на стенде нет. Патч проверен только на заглушке docker
  (`tools/patch-144.test.sh`), сборщике пакета (`tools/build-patch-144-package.test.sh`) и
  переносе образа (`tools/transfer-images-144.test.sh`), не на настоящем Docker и не на бою.
- Правка `.env` проверена на синтетических `.env` (ключа нет, есть, уже как надо, правки после
  патча); боевой `.env` патч видит только на preflight. Ответ шлюза на температуру 0 проверен
  только замером 5ц 09.12 на .7.
- Прямой маршрут (`PRICE_RELEVANCE_DIRECT_ROUTE=true`) на настоящем маршруте страниц шлюза
  проверен только замером `direct` 09.12 на .7 (архив v4); на .8 - живой бот и замер (шаг 4).
- Поведение модели на боевых строках - только замер 5ц и живой бот (шаг 4).
