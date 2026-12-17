# Патч 200, пакет .63: координаты и вырезка фото из PDF-каталогов

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и ДВА образа: `documents` и `app`. Шлюз не
меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 200 (шаг 3): новые образы `documents` (первым) и `app`. Строк `.env` и новых
   переменных нет.
3. Проверка (шаг 4): переменные у `app`, каталог с фото.

Ставится **только поверх боя после patch-199** (`images.lock` `1.3.3-pragmatika.62`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-199 (а до него patch-146).

## 1. Что меняется

Образы `documents` и `app` `1.3.3-pragmatika.63`, собранные на тех же основах 1.3.4, что и .62
(`bai-documents` и `app-base`). В `images.lock` меняются два ключа образов - `BAI_IMAGE_DOCUMENTS`
и `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_DOCUMENTS_BASE` и `BAI_IMAGE_APP_BASE` прежние.
Пересоздаются два сервиса по очереди: `documents`, затем `app` (новый `app` зовёт новые маршруты
`documents` `/docx/pdf-layout` и `/docx/pdf-crop`). Платформа не меняется (копия 1.3.4). Миграций нет, база не
меняется. Прочие образы (`pseudonymizer` от patch-146, `mask` и остальные) - из lock боя.

Суть (в .63 есть и всё из .14-.62):

- `documents`: два новых маршрута для каталогов с фото товаров, где снимки лежат одной
  картинкой на страницу, а подписи - текстом поверх неё: `POST /docx/pdf-layout` (строки текста
  и рамки картинок страницы) и `POST /docx/pdf-crop` (вырезка области страницы). Контракт - файл
  `services/documents-docx/CONTRACT-63.md`. Существующие маршруты `/docx/*` не меняются;
- `app`: по этим маршрутам берёт координаты и вырезает фото товаров из PDF-каталога.

- **Контроль паузы ботов перед пересозданием** (`tools/check-bots-idle.sh` и
  `lib/bots-idle-gate.sh` в пакете; только чтение). Подробности - раздел 6.1.

Файлы дерева: только `images.lock`. `compose.project.yml` и `.env` не меняются (патч всё равно
делает копию `.env` - `env-before-patch200`).

Не меняется: строки `.env` и переменные прошлых патчей у `app` - patch-141, patch-144,
patch-145 (`CONTRACT_OFFER_KIND_MATCH`, `MODEL_DIRECT_ROUTE_THREADS`,
`PSEUDONYMIZER_THREAD_PER_CALL`), patch-147 (`DOCUMENTS_FILL_REPORT_MODE`,
`SUPPLIER_DIGEST_AGENTIC`, `SUPPLIER_DIGEST_SHORTLIST`, `REPLY_REASONING_GUARD_ENABLED`,
`STEP_TEXT_ALL_AGENTS_ENABLED`, `CHAT_DRAFT_STREAMING`), patch-182 (`YANDEX_SEARCH_DAILY_MAX`,
`WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW`), patch-183 (`SHORTLIST_REASON_MODEL_ENABLED`); флаги
псевдонимизатора patch-146. После замены `app` патч проверяет, что значения прежние (по хэшам и
`printenv`), иначе автооткат.

## 2. Простой

Два пересоздания: `documents` (сборка документов недоступна 30-60 с) и `app` (30-60 с бот не
отвечает). Весь запуск с проверками и выдержкой 2 мин - несколько минут.

## 3. Шаг 0 на Fornex: пакет и образы

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образы в пакет не входят: у боевого
сервера нет входа в cr.yandex, они переносятся одним архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-200 && tar -xzf "$R/patch-package.tgz" -C ~/patch-200 --strip-components=1
cd ~/patch-200 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.63
ls reference/                                        # 1.3.3-pragmatika.62 (бой после patch-199)
bash transfer-images-200.sh --images-tar "$R/patch200-images.tar"
```

`transfer-images-200.sh` скачивает два образа (`documents` и `app`) по digest (вход в реестр
только во временный каталог настроек, ключ не печатается), ставит метки `:xfer-200` и пишет
оба одним архивом (600); подписи обоих образов сверяет `patch.sh` на preflight. В конце
печатает его sha256. Основы
(`bai-documents`, `app-base`) не переносятся: они не меняются и нужны только для сборки,
контейнеры из них не запускаются, `patch.sh` их наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-200.tgz
scp "$R/patch200-images.tar" pragmatika-ru:~/patch200-images.tar
for pair in "$R/patch-package.tgz:patch-200.tgz" "$R/patch200-images.tar:patch200-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-199 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-200 && tar -xzf ~/patch-200.tgz -C ~/patch-200 --strip-components=1
cd ~/patch-200 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.62/images.lock) >/dev/null \
  && echo "бой после patch-199" || echo "НЕ после patch-199"
```

Ожидается `бой после patch-199`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch200`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-200-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-200-$T/"
sudo ls -l "/root/backups/before-200-$T"
```

## 6. Шаг 3 на бою: патч 200 (preflight и применение)

```bash
cd ~/patch-200
I=/home/prag/patch200-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образы из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.63`
меняет только `documents` и `app`, платформа 1.3.4, `compose.project.yml` не меняется, строк
`.env` нет); подписи всех образов lock (оба новых в том числе); `прежнее состояние` (lock
patch-199); `боевые файлы compose`; `переменные до замены` (переменные patch-135, 141, 144,
145, 147, 182, 183 у `app` есть, переменные `DOCUMENTS_*` у `documents` запомнены); `бой здоров`
(`documents` healthy, `/health` из сети `app` 200, пробы
`/docx/pdf-layout` и `/docx/pdf-crop` до замены не обязательны (прежний образ - 404)); `конфигурация compose` (отличается от боевой только образами `documents` и `app`);
`канал MAX`; `ресурсы`; новые и откатные образы обоих сервисов.

Preflight откажет (код 3, бой не тронут): бой не после patch-199 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `documents` или `app` или меняет что-то кроме них
(в том числе основы); нет подписей, нового или прежнего образа `documents` или `app`; бой
нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `images.lock` -> новый `documents` -> проверки
`documents` -> новый `app` (два пересоздания).
Проверки: образы равны lock; `documents`: healthy и `/health` из сети `app`, переменные
`DOCUMENTS_*` прежние, пробы `/docx/pdf-layout` и `/docx/pdf-crop` с телом не-PDF - `422 unsupported_format`
(маршрут есть; прежний образ отвечал 404); `docker compose ... exec app printenv <ИМЯ>`: переменные прошлых
патчей - прежние; переменные ПДн и флаги прошлых патчей прежние
(по хэшам); канал MAX выключен;
`/ready` и боты; оба сервиса не перезапускались; маршруты стека (в том числе
`/docx/pdf-layout`, `/docx/pdf-crop`); выдержка 2 минуты. Любой сбой - автооткат (`app`, затем `documents` на
прежних образах).

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Бэкап: `/root/backups/pragmatika-patch200-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-200-latest`; архив результата `/root/patch200-<время>.tgz` -
вернуть разработчику. **Метки `:xfer-200` и прежние образы `documents` и `app` на бою не
удалять, `docker image prune` не запускать** до конца срока отката.

### 6.1. Контроль паузы ботов (gate)

Запускается при применении (не на `--preflight-only`) ПЕРЕД любыми изменениями: бэкапом,
заменой файлов и пересозданием `app`. Скрипт `tools/check-bots-idle.sh` (только чтение) смотрит
журнал `app` за 5 минут (события приёма и хода) и в базе открытые или свежие записи очереди
входящих и журнала ходов; проверка выполняется дважды с паузой 20 с. Последняя строка его вывода
- `IDLE: ...` или `BUSY: ...`.

- **IDLE** - патч продолжает: бэкап, замена, пересоздание.
- **BUSY** (или нет ответа от docker/psql - считается занятым) - патч ждёт 30 с и повторяет, пока
  не истекло `--idle-wait-min` минут (по умолчанию 10). Попытки пишутся в журнал запуска
  (`боты заняты или нет ответа ...`). Ожидание исчерпано - отказ с кодом 3
  (`боты заняты: пересоздание app отменено, бой не тронут`): ничего не заменено.
- **Что делать при BUSY.** Повторить позже в паузу ботов (ночью, в обед): снова
  `sudo bash patch.sh --images-tar "$I"`; можно дать больше времени: `--idle-wait-min 30`.
  Проверить вручную можно так (только чтение, ничего не пишет):

```bash
cd ~/patch-200
sudo bash tools/check-bots-idle.sh --local --docker docker | tail -3
```

- **Пропуск контроля - только по решению владельца**, отдельным явным шагом, и только если
  работа с сообщениями сотрудников в этот момент допустима к прерыванию:

```bash
sudo env OWNER_CONFIRMED_SKIP_IDLE=yes bash patch.sh --skip-idle-check --images-tar "$I"
```

  Флаг `--skip-idle-check` без `OWNER_CONFIRMED_SKIP_IDLE=yes` в окружении патч не принимает
  (код 2). Пропуск срабатывает не сразу, а после того, как ожидание `--idle-wait-min` исчерпано
  (занято остаётся занято), и пишется в журнал словами `ПРОПУСК контроля паузы ботов по решению
  владельца`.

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 8) |

Бэкап: `/root/backups/pragmatika-patch200-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-200-latest`; архив результата `/root/patch200-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-200` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

```bash
sudo docker exec pragmatika-app-1 printenv MODEL_PRICES_FILE
sudo docker exec pragmatika-app-1 sh -c 'test -s "$MODEL_PRICES_FILE" && echo "таблица цен есть"'
for v in SHORTLIST_REASON_MODEL_ENABLED YANDEX_SEARCH_DAILY_MAX \
  WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW DOCUMENTS_FILL_REPORT_MODE \
  SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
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
от patch-172 - `true` или значение строки `.env`.
`SHORTLIST_REASON_MODEL_ENABLED=true` (patch-183).

### 7.2. Каталог с фото (выполняет связной)

На тестовом сотруднике; поставщикам ничего не отправлять, писем поставщикам не слать.

1. Загрузить PDF-каталог, где фото товаров - одна картинка на страницу, подписи - текст поверх.
2. Попросить взять из него товары с фото: у товаров появились фото, подписанные своим названием.
3. Загрузить обычный PDF с отдельными картинками товаров: результат как раньше.
4. Договор по шаблону собирается как раньше (существующие `/docx/*` целы).

Фото не те, не появились или сервис документов недоступен - время и реплику разработчику;
откат по разделу 8 - по решению владельца.

## 8. Откат к .62

```bash
ssh -t pragmatika-ru 'cd ~/patch-200 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `.env` - из копии `env-before-patch200` (патч его не
меняет; строка `MODEL_PRICES_FILE` остаётся), поднимает `app`, затем `documents` на прежних
образах, проверяет здоровье обоих, `/ready`, боты, образы и переменные прошлых патчей у `app`.
Прежний `app` новые маршруты не зовёт, так что порядок безопасен. Повторный
`--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app` и `documents`:

```bash
B="$(sudo sh -c 'ls -d /root/backups/before-200-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps documents
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-200.test.sh`),
  сборщике пакета и переносе образов. Стенд теста - синтетический lock .62; закреплённая сумма
  сверена с настоящим lock пакета 199. Замена двух образов последний раз шла в patch-184.
- Маршруты проверены тестами `services/documents-docx` на платформе 1.3.4; на настоящих
  каталогах клиента не проверены: живая проверка 7.2 - первая на бою.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
