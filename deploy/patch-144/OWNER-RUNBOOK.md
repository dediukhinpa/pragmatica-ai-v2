# Патч 144: проверка строк прайса без ложных отсевов

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`). Шлюз (`pragmatika-gw`) не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 144 (шаг 3): новый `app` - одним пересозданием `app`.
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

- «сомнение - оставить»: отсеивается только явно другой товар или явное расхождение числового
  признака, названного в позиции (год, объём, ёмкость, размер, вес - правило patch-142
  остаётся); вариация того же товара - аналог;
- `уточнить по итоговой ветке`: что ещё вошло из `fix/price-relevance-144` (повторная проверка
  отсеянных строк за `PRICE_RELEVANCE_RECHECK_DROPPED`, `temperature 0` за
  `PRICE_RELEVANCE_TEMPERATURE` - сделано или нет), числа тестов.

Не меняется:

- платформа 1.3.3, образы `documents`, `pseudonymizer`, `mask` и прочие (как в lock patch-141);
- база: миграций нет, патч к базе не обращается;
- `compose.project.yml`: в дереве .8 он тот же, что в .7 - патч его не заменяет (в пакете его
  нет);
- переменные patch-141 у `app` (`SESSION_SUMMARY_WAIT_MS`, `PRICE_RELEVANCE_MAX_NAMES`,
  `WEB_FETCH_MAX_PER_TURN`, `WEB_SEARCH_MAX_PER_TURN`, `WEB_SEARCH_USER_MAX_PER_WINDOW`,
  `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED`, `SUPPLIER_AUTO_ENRICH_ENABLED`,
  `SUPPLIER_DIGEST_SCHEME`): патч их не задаёт и не меняет; после замены `app` проверяет, что
  значения прежние (по хэшам и `printenv`), иначе автооткат.

## 2. Простой

Не замерялся: репетиции на стенде не было. Ориентир: ответы ботов недоступны 30-60 с на замену
`app`; весь запуск с проверками и выдержкой 2 мин - несколько минут.

## 3. Строки `.env` патча (решение по замеру до выкатки)

Новые переменные проверки строк по умолчанию выключены: без строк в `.env` образ .8 работает с
новым промптом и без повторной проверки. Задавать ли `PRICE_RELEVANCE_RECHECK_DROPPED=true`
(и `PRICE_RELEVANCE_TEMPERATURE`, если он есть в итоговом коде) - решается по замеру связного
до выкатки (`docs/RUNBOOK.md`, 5ц: три варианта на образе .7 с новым кодом).

`уточнить по итоговой ветке`: итог замера и решение. Если строки нужны - их вписывает
разработчик в `ENV_LINES` патча (`deploy/patch-144/patch.sh` и
`tools/build-patch-144-package.sh`; при новой переменной в `compose.project.yml` - и списки
`PROJECT_APP_*`) и пересобирает пакет; патч сам скопирует `.env` (`env-before-patch144`), впишет
строки, проверит их `printenv` у нового `app` и при сбое вернёт `.env`. Сейчас список пуст:
`.env` патч не меняет (копию всё равно делает).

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
  только `images.lock` (`compose.project.yml` не меняется) и строки `.env` (нет), миграций нет;
- `прежнее состояние` - `images.lock` боя по всем ключам `BAI_*` - lock patch-141;
- `строки .env` - `дописать: нет; заменить: нет; уже так: нет (список строк патча пуст)`;
- `боевые файлы compose` - равны эталону после patch-141 (предупреждение `комментарии в боевых
  файлах` допустимо: `compose.project.yml` отличается только комментариями);
- `переменные до замены` - флаги прошлых патчей, переменные patch-135 и patch-141 у `app` есть
  (значения не печатаются);
- `конфигурация compose` - отличается от боевой только образом `app`;
- `канал MAX` - выключен; `ресурсы` - места хватает на бэкап.

Preflight откажет (код 3, бой не тронут), если бой не после patch-141 (lock, платформа, образы
`app` и `documents`, переменные patch-135 и patch-141 у `app`) - в сообщении «сначала
patch-141»; патч уже применён; боевые файлы compose правлены по существу; нет подписей, нового
или прежнего образа `app`; бой нездоров; мало диска или памяти; в пакете есть каталоги
`deploy`, `migration` или `db` или лишний `compose.project.yml`.

Применение: бэкап `deploy` и списка контейнеров -> одна копия `.env` (`env-before-patch144`) ->
строки `.env` (сейчас нет) -> замена `images.lock` -> новый `app` (одно пересоздание).
Проверки: образ равен lock; `docker compose ... exec app printenv <ИМЯ>` для каждой переменной
patch-141 (значения прежние); переменные ПДн, флаги прошлых патчей и переменные patch-135 и
patch-141 прежние (по хэшам); канал MAX выключен; `/ready` и боты; `documents` здоров;
маршруты стека; выдержка 2 минуты. Любой сбой - автооткат (`images.lock`, `compose.project.yml`
и `.env` из бэкапа, `app` на прежнем образе, проверка переменных у `app` - как до патча).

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
  SUPPLIER_AUTO_ENRICH_ENABLED SUPPLIER_DIGEST_SCHEME PRICE_RELEVANCE_RECHECK_DROPPED; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается: переменные patch-141 - как до патча (`SESSION_SUMMARY_WAIT_MS=3000`,
`PRICE_RELEVANCE_MAX_NAMES=40`, `WEB_FETCH_MAX_PER_TURN=60`, `WEB_SEARCH_MAX_PER_TURN=60`,
`WEB_SEARCH_USER_MAX_PER_WINDOW=200`, `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED=true`,
`SUPPLIER_AUTO_ENRICH_ENABLED=true`, `SUPPLIER_DIGEST_SCHEME` - `current` или `v2`, как было);
`PRICE_RELEVANCE_RECHECK_DROPPED` - пусто (строк `.env` патч не задаёт, раздел 3).

### 8.2. Живой бот (выполняет связной)

Тот же запрос, что в замере на .7 («кружки с логотипом 300 шт»): в шорт-листе остались
термокружки, стеклянные, с крышкой, с ложкой, двойные стенки; визитки, ленты, бумага, ложки и
матрёшки отсеяны.

### 8.3. Замер 5ц: 10 прогонов с `--expect` (выполняет связной)

Команда - `docs/RUNBOOK.md`, раздел 5ц, на образе работающего `app` .8 (новый код уже в
образе), только вызов проверки строк, эталон связного `expect.tsv` (`keep|drop<TAB>название`;
в пакет не входит, переносит связной):

```bash
APP="$(sudo docker ps -q --filter label=com.docker.compose.project=pragmatika \
  --filter label=com.docker.compose.service=app)"
IMG="$(sudo docker inspect -f '{{.Image}}' "$APP")"
OUT="/srv/pragmatika-eval/price-relevance-144-$(date -u +%Y%m%dT%H%M)"
sudo install -d -m 700 "$OUT"
sudo docker run --rm --network "container:$APP" --memory 512m -e HOME=/tmp \
  --env-file /opt/pragmatika-v2/deploy/.env --env-file /opt/pragmatika-v2/deploy/secrets.env \
  -v "<каталог эталона>/expect.tsv:/expect/expect.tsv:ro" -v "$OUT:/out" \
  --entrypoint bun "$IMG" eval/model-answers/measure.ts --out /out --runs 10 \
  --expect /expect/expect.tsv --max-cost-usd 1
```

`уточнить по итоговой ветке`: точные ключи (`--calls`, `--recheck`, `--temperature`) и тома -
по 5ц итоговой ветки и решению раздела 3.

Приёмка: `relevanceExpectFailedRuns=0` (ни в одном из 10 прогонов нет ложного отсева keep-строки
и ложного оставления drop-строки). Иначе - числа и `$OUT/expect-errors.tsv` (названия с
частотами ошибок, 600) разработчику; откат - по решению владельца (раздел 9). После разбора:
`sudo rm -rf "$OUT"`.

## 9. Откат к .7

Весь патч (образ `app` `.7`, `images.lock` и `.env` из бэкапа):

```bash
ssh -t pragmatika-ru 'cd ~/patch-144 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml` (побайтно, с прежними правами) и
строки `.env` патча (сейчас их нет: `.env` патч не менял, правки после патча остаются).
Поднимает `app` на прежнем образе (patch-141), проверяет `/ready`, боты, образы и переменные
patch-141 у `app`. Шагов с базой нет. Повторный `--rollback` безопасен. Откат откажет (код 3),
если после патча 144 на бой поставили другой патч: тогда сначала откатить тот.

Без `patch.sh` (если он недоступен) - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-144-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" images.lock
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
sudo docker inspect -f '{{.Config.Image}}' pragmatika-app-1   # образ app из lock .7
```

Если код 4: не запускать повторно вслепую. Прислать архив результата. Файлы до патча - в
каталоге бэкапа (`deploy/`, `env-before-patch144`), список контейнеров и образов -
`containers-before.tsv`.

## 10. Что не проверено заранее

- Репетиции на стенде нет. Патч проверен только на заглушке docker
  (`tools/patch-144.test.sh`), сборщике пакета (`tools/build-patch-144-package.test.sh`) и
  переносе образа (`tools/transfer-images-144.test.sh`), не на настоящем Docker и не на бою.
- Механизм строк `.env` (копия, правка, `printenv`, откат) и замена `compose.project.yml`
  проверены на заглушке с заполненными списками (группа `filled` теста); в этом пакете списки
  пусты.
- Поведение модели на боевых строках - только замер 5ц и живой бот (шаг 4).
