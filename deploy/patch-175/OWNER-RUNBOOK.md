# Патч 175, пакет .38: город поставщика и соответствие карточки товару

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app`. Шлюз не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 175 (шаг 3): новый образ `app`. Строк `.env` и новых переменных нет.
3. Проверка (шаг 4): переменные у `app`, город поставщиков и шорт-лист по товару.

Ставится **только поверх боя после patch-174** (`images.lock` `1.3.3-pragmatika.37`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-174 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.38`, собранный на той же основе `app-base` 1.3.4, что и .37. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents`, `pseudonymizer` от patch-146, `mask` и остальные)
- из lock боя. Образ `documents` - от .37 (маршрут `/docx/remove-seal` в нём уже есть),
патч его не трогает: `documents` только проверяется на здоровье и маршруты.

Суть (в .38 есть и всё из .14-.37):

- город поставщика: в поиске с названным городом или регионом город фирмы подтверждается
  только её адресом или телефоном на сайте (отзывы и списки доставки не в счёт); сначала
  идут подтверждённые, у остальных пометка «другой город» или «город не подтверждён»; при
  названном регионе на один платный поиск за вызов больше прежнего, предел поисков на
  запрос и чтений страниц прежний;
- «обязательно в <город>» в заявке - требование и в шорт-листе, на всех его страницах;
- карточка базы подходит позиции по всей фразе товара (предмет, назначение, материал), а не
  по одному общему слову.

Файлы дерева: только `images.lock`. `compose.project.yml` и `.env` не меняются (патч всё равно
делает копию `.env` - `env-before-patch175`). Выключатель дозаполнения
`SUPPLIER_LIST_FILL_ENABLED` остаётся как есть.

Не меняется: строки `.env` и переменные прошлых патчей у `app` - patch-141, patch-144,
patch-145 (`CONTRACT_OFFER_KIND_MATCH`, `MODEL_DIRECT_ROUTE_THREADS`,
`PSEUDONYMIZER_THREAD_PER_CALL`), patch-147 (`DOCUMENTS_FILL_REPORT_MODE`,
`SUPPLIER_DIGEST_AGENTIC`, `SUPPLIER_DIGEST_SHORTLIST`, `REPLY_REASONING_GUARD_ENABLED`,
`STEP_TEXT_ALL_AGENTS_ENABLED`, `CHAT_DRAFT_STREAMING`); флаги псевдонимизатора patch-146.
После замены `app` патч проверяет, что значения прежние (по хэшам и `printenv`), иначе
автооткат.

## 2. Простой

Одно пересоздание `app`: 30-60 с бот не отвечает. Весь запуск с проверками и выдержкой 2 мин -
несколько минут.

## 3. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит: у боевого
сервера нет входа в cr.yandex, он переносится архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-175 && tar -xzf "$R/patch-package.tgz" -C ~/patch-175 --strip-components=1
cd ~/patch-175 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.38
ls reference/                                        # 1.3.3-pragmatika.37 (бой после patch-174)
bash transfer-images-175.sh --images-tar "$R/patch175-images.tar"
```

`transfer-images-175.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-175` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-175.tgz
scp "$R/patch175-images.tar" pragmatika-ru:~/patch175-images.tar
for pair in "$R/patch-package.tgz:patch-175.tgz" "$R/patch175-images.tar:patch175-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-174 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-175 && tar -xzf ~/patch-175.tgz -C ~/patch-175 --strip-components=1
cd ~/patch-175 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.37/images.lock) >/dev/null \
  && echo "бой после patch-174" || echo "НЕ после patch-174"
```

Ожидается `бой после patch-174`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch175`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-175-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-175-$T/"
sudo ls -l "/root/backups/before-175-$T"
```

## 6. Шаг 3 на бою: патч 175 (preflight и применение)

```bash
cd ~/patch-175
I=/home/prag/patch175-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.38`
меняет только `app`, платформа 1.3.4, `compose.project.yml` не меняется, строк `.env` нет);
`прежнее состояние` (lock patch-174); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-174 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе
`app-base`); нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `images.lock` -> новый `app`
(одно пересоздание).
Проверки: образ равен lock; `docker compose ... exec app printenv <ИМЯ>`: переменные прошлых
патчей - прежние; переменные ПДн и флаги прошлых патчей прежние
(по хэшам); канал MAX выключен;
`/ready` и боты; `documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой - автооткат.

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Бэкап: `/root/backups/pragmatika-patch175-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-175-latest`; архив результата `/root/patch175-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-175` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

```bash
sudo docker exec pragmatika-app-1 printenv MODEL_PRICES_FILE
sudo docker exec pragmatika-app-1 sh -c 'test -s "$MODEL_PRICES_FILE" && echo "таблица цен есть"'
for v in DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
  REPLY_REASONING_GUARD_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED CHAT_DRAFT_STREAMING \
  CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL \
  EMBEDDINGS_TIMEOUT_MS SUPPLIER_LIST_FILL_ENABLED; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается `/app/project/src/model-prices.json` (строка `.env` patch-152), `таблица цен есть`;
прочие - как до патча
(строки `.env` .10: `reply`, `true`, `true`, `true`, `true`, `false`;
`CONTRACT_OFFER_KIND_MATCH=true`, список тредов целиком, `PSEUDONYMIZER_THREAD_PER_CALL=true`);
`EMBEDDINGS_TIMEOUT_MS` не меньше 60000 (пусто - умолчание платформы 60000, тоже годится).
Меньше 60000 - сказать разработчику до живой проверки 7.2. `SUPPLIER_LIST_FILL_ENABLED` -
`true` или значение строки `.env`, как до патча.

### 7.2. Город поставщиков и шорт-лист по товару (выполняет связной)

На тестовом сотруднике; поставщикам ничего не отправлять, записанное тестом потом удалить
обычным порядком.

1. «найди поставщиков <товар> в <город>»: подтверждённые в городе идут первыми под
   заголовком, у остальных - другой город или «город не найден»; выборочно по трём сайтам
   проверить, что адрес принадлежит самой фирме.
2. Заявка с «обязательно в <город>», затем «вышли шорт-лист» и «покажи ещё»: пометки города
   есть на обеих страницах, чужой город местным не назван.
3. Шорт-лист по товару из двух и более слов («<предмет> для <назначение>»): в выдаче нет
   карточек с тем же предметом другого назначения.
4. В ответах бота за весь тест - без имён инструментов.

Если чужой город назван подтверждённым или нужный поставщик пропал из шорт-листа - время
и реплику разработчику; откат по разделу 8 - по решению владельца.

## 8. Откат к .37

```bash
ssh -t pragmatika-ru 'cd ~/patch-175 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `.env` - из копии `env-before-patch175` (патч его не
меняет; строка `MODEL_PRICES_FILE` остаётся), поднимает `app` на прежнем образе, проверяет
`/ready`, боты, образы и переменные прошлых патчей у `app`. Повторный `--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-175-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-175.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .37; закреплённая сумма
  сверена с настоящим lock пакета 174.
- Город и соответствие товару проверены тестами на синтетике и замером товара на
  отложенной половине до последней правки (найдено 796 -> 785, ложных 1474 -> 1441); после
  неё замер не повторялся. Места вне справочника не проверяются. Живая проверка 7.2 -
  первая на бою.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
