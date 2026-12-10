# Патч 169, пакет .32: дозаполнение из интернета, замены товаров, .xls, ответ без инструментов

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app`. Шлюз не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 169 (шаг 3): новый образ `app` и `compose.project.yml` с выключателем дозаполнения
   `SUPPLIER_LIST_FILL_ENABLED` (умолчание `true`). Строк `.env` нет.
3. Проверка (шаг 4): переменные у `app`, дозаполнение досье и второй файл карточек, замены
   товаров, шаблон .xls, ответы без имён инструментов.

Ставится **только поверх боя после patch-168** (`images.lock` `1.3.3-pragmatika.31`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-168 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.32`, собранный на той же основе `app-base` 1.3.4, что и .31. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents`, `pseudonymizer` от patch-146, `mask` и остальные)
- из lock боя.

Суть (в .32 есть и всё из .14-.31, в том числе досье и файл карточек по всему списку и прямые
команды по строгому повелению из .31). В .32 (код e98e41e):

- дозаполнение показанного списка из интернета: недостающие сайт, телефон, почта, срок и
  описание - цитатой с адресом страницы и пометкой «из интернета, не проверено» - в досье и во
  втором файле карточек (второй файл карточек приходит после первого); шорт-лист не
  задерживается (первый файл карточек - сразу, дозаполнение - до 90 с на список); в карточки
  базы ничего не пишется;
- замены товаров: фарфор и фаянс - керамика, точные строки не отсеиваются, пластилин не
  пластик (беглые гласные и синонимы одежды учитываются);
- шаблон .xls открывается и заполняется как .xlsx (таблицы переносятся, оформление .xls - нет);
- ответ сотруднику напрямую, без имён инструментов (точные имена вычищаются из ответа).

Выключатель дозаполнения - `SUPPLIER_LIST_FILL_ENABLED`: новая переменная `app` в
`compose.project.yml` (`PROJECT_APP_NEW_VARS`, умолчание `true`, как в коде; описана в
`.env.example`). Строку `.env` патч не пишет: без неё дозаполнение включено. Выключить (по
решению владельца, без нового патча):

```bash
cd /opt/pragmatika-v2/deploy
sudo cp -a .env ".env.before-list-fill-off-$(date +%Y%m%d-%H%M%S)"
echo 'SUPPLIER_LIST_FILL_ENABLED=false' | sudo tee -a .env >/dev/null
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
sudo docker exec pragmatika-app-1 printenv SUPPLIER_LIST_FILL_ENABLED   # false
```

Включить обратно - убрать эту строку из `.env` (или `=true`) и пересоздать `app` так же.

Файлы дерева: `images.lock` и `compose.project.yml` (одна новая строка переменной `app`,
прочее как на бою). `.env` не меняется (патч всё равно делает копию `.env` -
`env-before-patch169`); строка `MODEL_PRICES_FILE` от patch-152 остаётся
в `.env` как есть.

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
mkdir ~/patch-169 && tar -xzf "$R/patch-package.tgz" -C ~/patch-169 --strip-components=1
cd ~/patch-169 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.32
ls reference/                                        # 1.3.3-pragmatika.31 (бой после patch-168)
bash transfer-images-169.sh --images-tar "$R/patch169-images.tar"
```

`transfer-images-169.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-169` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-169.tgz
scp "$R/patch169-images.tar" pragmatika-ru:~/patch169-images.tar
for pair in "$R/patch-package.tgz:patch-169.tgz" "$R/patch169-images.tar:patch169-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-168 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-169 && tar -xzf ~/patch-169.tgz -C ~/patch-169 --strip-components=1
cd ~/patch-169 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.31/images.lock) >/dev/null \
  && echo "бой после patch-156" || echo "НЕ после patch-156"
```

Ожидается `бой после patch-168`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch169`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-169-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-169-$T/"
sudo ls -l "/root/backups/before-169-$T"
```

## 6. Шаг 3 на бою: патч 169 (preflight и применение)

```bash
cd ~/patch-169
I=/home/prag/patch169-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.32`
меняет только `app`, платформа 1.3.4, `compose.project.yml` заменяется: новая переменная
`SUPPLIER_LIST_FILL_ENABLED`, строк `.env` нет);
`прежнее состояние` (lock patch-168); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-168 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе
`app-base`); нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `images.lock` и `compose.project.yml` -> новый `app`
(одно пересоздание).
Проверки: образ равен lock; `docker compose ... exec app printenv <ИМЯ>`: переменные прошлых
патчей - прежние, `SUPPLIER_LIST_FILL_ENABLED` - `true` (или значение строки `.env`, если она
уже есть); переменные ПДн и флаги прошлых патчей прежние
(по хэшам); канал MAX выключен;
`/ready` и боты; `documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой - автооткат.

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Бэкап: `/root/backups/pragmatika-patch169-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-169-latest`; архив результата `/root/patch169-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-169` и прежний образ `app` на бою не удалять, `docker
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
Меньше 60000 - сказать разработчику до живой проверки 7.2. `SUPPLIER_LIST_FILL_ENABLED=true`
(новая переменная `.32`; пусто или другое значение - сказать разработчику).

### 7.2. Дозаполнение, замены, .xls, ответы (выполняет связной)

На тестовом сотруднике; поставщикам ничего не отправлять, в базу записанное тестом потом
удалить обычным порядком.

1. Шорт-лист, где у части поставщиков нет сайта, телефона или почты: шорт-лист и первый файл
   карточек приходят без задержки; затем второй файл карточек с дозаполненными полями с
   пометкой «из интернета, не проверено» (цитата с адресом страницы).
2. «Досье» по тому же списку - недостающее дозаполнено с той же пометкой «не проверено».
3. «Вазы фарфоровые для базы» - среди замен есть фаянс и другая керамика; точные строки
   «фарфор» не отсеяны.
4. Запрос с пластиком (например, «пластиковые контейнеры») - пластилин не подставлен как
   пластик.
5. Шаблон .xls (заявка или прайс от клиента) - бот открывает и заполняет его как .xlsx;
   оформление .xls не переносится (так и задумано).
6. В ответах бота за весь тест - без имён инструментов (нет `findSuppliersForBase`,
   `showSupplierContacts` и т.п. в тексте сотруднику).

Итого - ничего не отправлять поставщикам ни на одном шаге.

```bash
sudo docker logs --since 20m pragmatika-app-1 2>&1 \
  | grep -E 'list_fill|direct_tool_call|tool_summary_|xls' | tail -60
```

Если шорт-лист ждёт дозаполнения, второго файла карточек нет, дозаполненное без пометки «не
проверено», фарфоровые строки отсеяны, пластилин подставлен, .xls не открылся или в ответе
имена инструментов - время и текст запроса - разработчику; откат по разделу 8 - по решению
владельца.

## 8. Откат к .31

```bash
ssh -t pragmatika-ru 'cd ~/patch-169 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml` (у `app` снова нет
`SUPPLIER_LIST_FILL_ENABLED`), `.env` - из копии `env-before-patch169` (патч его не меняет;
строка `MODEL_PRICES_FILE` остаётся; строку `SUPPLIER_LIST_FILL_ENABLED`, если её дописали
после патча, удалить вручную - на .31 она ни на что не влияет), поднимает `app` на прежнем образе, проверяет
`/ready`, боты, образы и переменные прошлых патчей у `app`. Повторный `--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-169-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-169.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .31; закреплённая сумма
  сверена с настоящим lock пакета 168.
- Дозаполнение (с подменённым интернетом), замены товаров, чтение .xls и вычистка имён
  инструментов проверены тестами; живая проверка 7.2 - первая на бою с настоящими сайтами и
  моделью.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
