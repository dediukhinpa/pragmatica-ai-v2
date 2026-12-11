# Патч 171, пакет .34: ответ «да, все» по карточкам и вид списка поставщиков

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app`. Шлюз не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 171 (шаг 3): новый образ `app`. Строк `.env` и новых переменных нет.
3. Проверка (шаг 4): переменные у `app`, ответ по карточкам и вид списка поставщиков.

Ставится **только поверх боя после patch-170** (`images.lock` `1.3.3-pragmatika.33`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-170 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.34`, собранный на той же основе `app-base` 1.3.4, что и .33. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents`, `pseudonymizer` от patch-146, `mask` и остальные)
- из lock боя.

Суть (в .34 есть и всё из .14-.33):

- ответ на показанные карточки поставщиков («да, все», «сохрани все», «добавь все», «отмени
  все») относится ко всем карточкам последнего показа (не старше 45 минут); если ждут и другие
  карточки, бот ничего не пишет, а перечисляет все и спрашивает; в ответе - «Записано в базу:
  k из n»; несколько правок разных карточек не сливаются в одну; сомнительный ответ (отрицание,
  вопрос, «всё хорошо») уходит модели, без записи;
- список поставщиков и кандидаты: названия жирным, подписи полей, разделитель между
  поставщиками, поиск одним сообщением; длинные адреса показываются коротко, ссылка остаётся
  полной.

Файлы дерева: только `images.lock`. `compose.project.yml` и `.env` не меняются (патч всё равно
делает копию `.env` - `env-before-patch171`). Выключатель дозаполнения
`SUPPLIER_LIST_FILL_ENABLED` от patch-170 остаётся как есть.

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
mkdir ~/patch-171 && tar -xzf "$R/patch-package.tgz" -C ~/patch-171 --strip-components=1
cd ~/patch-171 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.34
ls reference/                                        # 1.3.3-pragmatika.33 (бой после patch-170)
bash transfer-images-171.sh --images-tar "$R/patch171-images.tar"
```

`transfer-images-171.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-171` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-171.tgz
scp "$R/patch171-images.tar" pragmatika-ru:~/patch171-images.tar
for pair in "$R/patch-package.tgz:patch-171.tgz" "$R/patch171-images.tar:patch171-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-170 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-171 && tar -xzf ~/patch-171.tgz -C ~/patch-171 --strip-components=1
cd ~/patch-171 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.33/images.lock) >/dev/null \
  && echo "бой после patch-170" || echo "НЕ после patch-170"
```

Ожидается `бой после patch-170`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch171`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-171-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-171-$T/"
sudo ls -l "/root/backups/before-171-$T"
```

## 6. Шаг 3 на бою: патч 171 (preflight и применение)

```bash
cd ~/patch-171
I=/home/prag/patch171-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.34`
меняет только `app`, платформа 1.3.4, `compose.project.yml` не меняется, строк `.env` нет);
`прежнее состояние` (lock patch-170); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-170 (lock, платформа, образы `app`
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

Бэкап: `/root/backups/pragmatika-patch171-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-171-latest`; архив результата `/root/patch171-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-171` и прежний образ `app` на бою не удалять, `docker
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
Меньше 60000 - сказать разработчику до живой проверки 7.2. `SUPPLIER_LIST_FILL_ENABLED`
от patch-170 - `true` или значение строки `.env`.

### 7.2. Карточки и список поставщиков (выполняет связной)

На тестовом сотруднике; поставщикам ничего не отправлять, записанное тестом потом удалить
обычным порядком.

1. Список из шорт-листа или поиска: «добавь в базу с 1 по 3», затем «да, все» - ответ
   «Записано в базу: 3 из 3», все три карточки в базе.
2. Показать карточки, подождать, не отвечая, и написать другую реплику, затем «сохрани все» -
   бот перечисляет ждущие и спрашивает; «да» записывает перечисленные.
3. «нет, всё хорошо, спасибо» после показа - ничего не записано и не отменено.
4. Список поставщиков в чате: названия жирным, поставщики разделены, длинный адрес короткий и
   открывается целиком.
5. В ответах бота за весь тест - без имён инструментов.

Если записано не то или не всё без объяснения - время и реплику разработчику; откат по
разделу 8 - по решению владельца.

## 8. Откат к .33

```bash
ssh -t pragmatika-ru 'cd ~/patch-171 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `.env` - из копии `env-before-patch171` (патч его не
меняет; строка `MODEL_PRICES_FILE` остаётся), поднимает `app` на прежнем образе, проверяет
`/ready`, боты, образы и переменные прошлых патчей у `app`. Повторный `--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-171-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-171.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .33; закреплённая сумма
  сверена с настоящим lock пакета 170.
- Разбор ответа по карточкам проверен тестами на синтетике; живая проверка 7.2 - первая на бою.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
