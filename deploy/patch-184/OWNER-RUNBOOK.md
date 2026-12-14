# Патч 184, пакет .47: блок подписей в договорах и NDA

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и ДВА образа: `documents` и `app`. Шлюз не
меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 184 (шаг 3): новые образы `documents` (первым) и `app`. Строк `.env` и новых
   переменных нет.
3. Проверка (шаг 4): переменные у `app`, договор и NDA без блока подписей.

Ставится **только поверх боя после patch-183** (`images.lock` `1.3.3-pragmatika.46`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-183 (а до него patch-146).

## 1. Что меняется

Образы `documents` и `app` `1.3.3-pragmatika.47`, собранные на тех же основах 1.3.4, что и .46
(`bai-documents` и `app-base`). В `images.lock` меняются два ключа образов - `BAI_IMAGE_DOCUMENTS`
и `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_DOCUMENTS_BASE` и `BAI_IMAGE_APP_BASE` прежние.
Пересоздаются два сервиса по очереди: `documents`, затем `app` (новый `app` зовёт новый маршрут
`documents` `/docx/signature-block`). Платформа не меняется (копия 1.3.4). Миграций нет, база не
меняется. Прочие образы (`pseudonymizer` от patch-146, `mask` и остальные) - из lock боя.

Суть (в .47 есть и всё из .14-.46):

- часть шаблонов договоров и NDA кончается абзацем «Подписи Сторон», под которым пусто. Теперь
  в заполненный договор или NDA добавляется блок подписей: две колонки (роль стороны,
  организация, должность, строка подписи с фамилией, «М.П.»). Названия сторон берутся из самого
  документа, значения нашей стороны - из записи юрлица шаблона, другой - из заполненных полей;
  чего нет - маркер пропуска и строка в сводке;
- блок уже есть (таблица, черта, «М.П.», реквизиты и т. п.) - документ не меняется: лучше не
  добавить, чем задвоить;
- сервис документов не ответил - сотрудник получает файл и предупреждение, что блок подписей не
  проверен;
- просьба убрать «М.П.» у поставщика действует и на добавленный блок.

Файлы дерева: только `images.lock`. `compose.project.yml` и `.env` не меняются (патч всё равно
делает копию `.env` - `env-before-patch184`).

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
mkdir ~/patch-184 && tar -xzf "$R/patch-package.tgz" -C ~/patch-184 --strip-components=1
cd ~/patch-184 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.47
ls reference/                                        # 1.3.3-pragmatika.46 (бой после patch-183)
bash transfer-images-184.sh --images-tar "$R/patch184-images.tar"
```

`transfer-images-184.sh` скачивает два образа (`documents` и `app`) по digest (вход в реестр
только во временный каталог настроек, ключ не печатается), ставит метки `:xfer-184` и пишет
оба одним архивом (600); подписи обоих образов сверяет `patch.sh` на preflight. В конце
печатает его sha256. Основы
(`bai-documents`, `app-base`) не переносятся: они не меняются и нужны только для сборки,
контейнеры из них не запускаются, `patch.sh` их наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-184.tgz
scp "$R/patch184-images.tar" pragmatika-ru:~/patch184-images.tar
for pair in "$R/patch-package.tgz:patch-184.tgz" "$R/patch184-images.tar:patch184-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-183 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-184 && tar -xzf ~/patch-184.tgz -C ~/patch-184 --strip-components=1
cd ~/patch-184 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.46/images.lock) >/dev/null \
  && echo "бой после patch-183" || echo "НЕ после patch-183"
```

Ожидается `бой после patch-183`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch184`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-184-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-184-$T/"
sudo ls -l "/root/backups/before-184-$T"
```

## 6. Шаг 3 на бою: патч 184 (preflight и применение)

```bash
cd ~/patch-184
I=/home/prag/patch184-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образы из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.47`
меняет только `documents` и `app`, платформа 1.3.4, `compose.project.yml` не меняется, строк
`.env` нет); подписи всех образов lock (оба новых в том числе); `прежнее состояние` (lock
patch-183); `боевые файлы compose`; `переменные до замены` (переменные patch-135, 141, 144,
145, 147, 182, 183 у `app` есть, переменные `DOCUMENTS_*` у `documents` запомнены); `бой здоров`
(`documents` healthy, `/health` из сети `app` 200, проба `/docx/signature-block` до замены -
`404 -`); `конфигурация compose` (отличается от боевой только образами `documents` и `app`);
`канал MAX`; `ресурсы`; новые и откатные образы обоих сервисов.

Preflight откажет (код 3, бой не тронут): бой не после patch-183 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `documents` или `app` или меняет что-то кроме них
(в том числе основы); нет подписей, нового или прежнего образа `documents` или `app`; бой
нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `images.lock` -> новый `documents` -> проверки
`documents` -> новый `app` (два пересоздания).
Проверки: образы равны lock; `documents`: healthy и `/health` из сети `app`, переменные
`DOCUMENTS_*` прежние, проба `/docx/signature-block` - `422 bad_request` (маршрут есть; прежний
образ отвечал 404); `docker compose ... exec app printenv <ИМЯ>`: переменные прошлых
патчей - прежние; переменные ПДн и флаги прошлых патчей прежние
(по хэшам); канал MAX выключен;
`/ready` и боты; оба сервиса не перезапускались; маршруты стека (в том числе
`/docx/signature-block`); выдержка 2 минуты. Любой сбой - автооткат (`app`, затем `documents` на
прежних образах).

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Бэкап: `/root/backups/pragmatika-patch184-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-184-latest`; архив результата `/root/patch184-<время>.tgz` -
вернуть разработчику. **Метки `:xfer-184` и прежние образы `documents` и `app` на бою не
удалять, `docker image prune` не запускать** до конца срока отката.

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

### 7.2. Блок подписей в договоре и NDA (выполняет связной)

На тестовом сотруднике; поставщикам ничего не отправлять, писем поставщикам не слать,
записанное тестом потом удалить обычным порядком.

1. Собрать договор по шаблону, который кончается «Подписи Сторон» без блока под ним: в файле
   появился блок из двух колонок, наша сторона и поставщик на своих местах, шрифт как в тексте.
2. То же для NDA без блока подписей.
3. Собрать договор по шаблону, где блок подписей уже есть: второго блока нет, документ как
   раньше.
4. «убери М.П. у поставщика» по договору из шага 1: в добавленном блоке у поставщика отметки
   нет, у нас есть.
5. В ответах бота за весь тест - без имён инструментов.

Блок не появился, задвоился, стороны перепутаны или чужие значения - время и реплику
разработчику; откат по разделу 8 - по решению владельца.

## 8. Откат к .46

```bash
ssh -t pragmatika-ru 'cd ~/patch-184 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `.env` - из копии `env-before-patch184` (патч его не
меняет; строка `MODEL_PRICES_FILE` остаётся), поднимает `app`, затем `documents` на прежних
образах, проверяет здоровье обоих, `/ready`, боты, образы и переменные прошлых патчей у `app`.
Прежний `app` маршрут `/docx/signature-block` не зовёт, так что порядок безопасен. Повторный
`--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app` и `documents`:

```bash
B="$(sudo sh -c 'ls -d /root/backups/before-184-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps documents
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-184.test.sh`),
  сборщике пакета и переносе образов. Стенд теста - синтетический lock .46; закреплённая сумма
  сверена с настоящим lock пакета 183. Замена двух образов последний раз шла в patch-173.
- Маршрут `/docx/signature-block` проверен тестами `services/documents-docx` на платформе 1.3.4
  (синтетические шаблоны); на настоящих шаблонах клиента не проверен: живая проверка 7.2 -
  первая на бою.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
