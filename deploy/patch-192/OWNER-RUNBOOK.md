# Патч 192, пакет .55: перезапуск app ждёт начатых ходов (контроль паузы ботов, stop_grace_period)

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app` плюс одна строка в
`compose.project.yml`. Строк `.env`, новых переменных, миграций и изменений шлюза нет. Новых
платных вызовов патч не добавляет.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 192 (шаг 3): контроль паузы ботов, затем замена `images.lock` и `compose.project.yml` и
   новый образ `app`.
3. Проверка (шаг 4): переменные и ожидание остановки у `app`, живая проверка рестарта.

Ставится **только поверх боя после patch-191** (`images.lock` `1.3.3-pragmatika.54`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-191 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.55`, собранный на той же основе `app-base` 1.3.4, что и .54. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents` от patch-184, `pseudonymizer` от patch-146, `mask`
и остальные) - из lock боя. Код `app` по сравнению с .54 функционально не меняется (в дереве
добавлен только тест остановки службы `tests/project/chat-drain-202.test.ts`); образ собран из
итогового кода ветки.

Что меняется:

- **`stop_grace_period: 60s` у `app`** (`compose.project.yml`, одна строка). Остановка и
  пересоздание `app` теперь ждут до 60 с, а не 10 с Docker по умолчанию. Насос чата при
  остановке ждёт начатые ходы до 30 с (drain), затем отменяет их и пишет след; при 10 с SIGKILL
  приходил раньше конца ожидания, и ход обрывался без следа. Файл заменяется целиком: от
  боевого он отличается только этой строкой (комментарии не в счёт), иначе патч откажет.
- **Контроль паузы ботов перед пересозданием `app`** (`tools/check-bots-idle.sh` и
  `lib/bots-idle-gate.sh` в пакете; только чтение: `docker logs` и SELECT в транзакции только на
  чтение). Подробности - раздел 6.1.

- **Разовая привязка поставщиков к Битрикс24** (код образа, добавлен после .54): команда
  `crm-suppliers-link` привязывает поставщиков к компаниям по ИНН без полного суточного прохода;
  по умолчанию пробная (портал читается, в базу не пишет), с `--apply` пишет только столбец
  `suppliers.bitrix_company_id`. Патч её не запускает (раздел 7.4: пробный запуск и запись по слову владельца).

Журнал хода чата `CHAT_TURN_JOURNAL_ENABLED` патч **не включает**: он остаётся `false`, как до
патча. Включение - решение владельца, отдельный шаг 7.3, только по слову владельца.

Файлы дерева: `images.lock` и `compose.project.yml` (строка `stop_grace_period`); `.env` патч не
меняет (копия `env-before-patch192` всё равно делается).

Не меняются: все строки `.env` и переменные прошлых патчей у `app`, в том числе лимиты patch-182
(`WEB_FETCH_MAX_PER_TURN=600`, `WEB_SEARCH_MAX_PER_TURN=600`, `YANDEX_SEARCH_DAILY_MAX=10000`,
`WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW=2000`), `SHORTLIST_REASON_MODEL_ENABLED=true` (patch-183),
patch-141, patch-144, patch-145 (`CONTRACT_OFFER_KIND_MATCH`, `MODEL_DIRECT_ROUTE_THREADS`,
`PSEUDONYMIZER_THREAD_PER_CALL`), patch-147 (`DOCUMENTS_FILL_REPORT_MODE`,
`SUPPLIER_DIGEST_AGENTIC`, `SUPPLIER_DIGEST_SHORTLIST`, `REPLY_REASONING_GUARD_ENABLED`,
`STEP_TEXT_ALL_AGENTS_ENABLED`, `CHAT_DRAFT_STREAMING`); флаги псевдонимизатора patch-146. После
замены `app` патч проверяет значения (по хэшам и `printenv`), иначе автооткат.

## 2. Простой

Одно пересоздание `app`: 30-60 с бот не отвечает. Весь запуск с проверками и выдержкой 2 мин -
несколько минут.

## 3. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит: у боевого
сервера нет входа в cr.yandex, он переносится архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-192 && tar -xzf "$R/patch-package.tgz" -C ~/patch-192 --strip-components=1
cd ~/patch-192 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.55
ls reference/                                        # 1.3.3-pragmatika.54 (бой после patch-191)
bash transfer-images-192.sh --images-tar "$R/patch192-images.tar"
```

`transfer-images-192.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-192` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-192.tgz
scp "$R/patch192-images.tar" pragmatika-ru:~/patch192-images.tar
for pair in "$R/patch-package.tgz:patch-192.tgz" "$R/patch192-images.tar:patch192-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-191 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-192 && tar -xzf ~/patch-192.tgz -C ~/patch-192 --strip-components=1
cd ~/patch-192 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.54/images.lock) >/dev/null \
  && echo "бой после patch-191" || echo "НЕ после patch-191"
```

Ожидается `бой после patch-191`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch192`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-192-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-192-$T/"
sudo ls -l "/root/backups/before-192-$T"
```

## 6. Шаг 3 на бою: патч 192 (preflight и применение)

```bash
cd ~/patch-192
I=/home/prag/patch192-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.55`
меняет только `app`, платформа 1.3.4, файлы compose и `.env` не меняются);
`прежнее состояние` (lock patch-191); `боевые файлы compose` (`compose.project.yml` пакета
отличается от боевого только строкой `stop_grace_period: 60s`); `состав пакета` называет контроль
паузы ботов; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147, 182, 183 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app` и ожиданием остановки `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-191 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; `compose.project.yml` пакета отличается от боевого чем-то, кроме строки
`stop_grace_period: 60s`; lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе
`app-base`); нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.
Контроль паузы ботов на `--preflight-only` не запускается (только проверка, что его файлы есть
в пакете).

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
cd ~/patch-192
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

Бэкап: `/root/backups/pragmatika-patch192-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-192-latest`; архив результата `/root/patch192-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-192` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

```bash
sudo docker exec pragmatika-app-1 printenv MODEL_PRICES_FILE
sudo docker exec pragmatika-app-1 sh -c 'test -s "$MODEL_PRICES_FILE" && echo "таблица цен есть"'
for v in SHORTLIST_REASON_MODEL_ENABLED CONTRACT_REGISTRY_PATH \
  WEB_FETCH_MAX_PER_TURN WEB_SEARCH_MAX_PER_TURN YANDEX_SEARCH_DAILY_MAX \
  WEB_SEARCH_PROJECT_USER_MAX_PER_WINDOW WEB_SEARCH_USER_MAX_PER_WINDOW \
  DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
  REPLY_REASONING_GUARD_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED CHAT_DRAFT_STREAMING \
  CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL \
  EMBEDDINGS_TIMEOUT_MS SUPPLIER_LIST_FILL_ENABLED SUPPLIER_CARD_FILL_WRITE_ENABLED \
  SUPPLIER_CARD_FIT_MODEL_ENABLED DIRECT_TOOL_CALL_ENABLED; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается: `SHORTLIST_REASON_MODEL_ENABLED=true` (patch-183), `CONTRACT_REGISTRY_PATH` - как до патча,
`WEB_FETCH_MAX_PER_TURN=600`, `WEB_SEARCH_MAX_PER_TURN=600`,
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

На тестовом сотруднике; писем поставщикам не отправлять.

1. Ожидание остановки у нового контейнера `app` (число, секунды):

```bash
sudo docker inspect -f '{{.Config.StopTimeout}}' pragmatika-app-1
```

   Ожидается `60`. Патч проверяет то же сам и откатывается, если не 60.
2. Контроль паузы ботов: в журнале запуска (`/root/.pragmatika-cutover/patch-192-latest/`)
   есть строка `боты свободны`, а в выводе - `ok: пауза ботов`. Применение в паузу ботов
   проходит контроль с первой попытки; при занятых ботах патч ждёт (раздел 6.1), а не
   пересоздаёт `app` под ходом.
3. Рестарт не теряет сообщения (при выключенном журнале хода, как сейчас): в паузу написать
   боту, дождаться ответа, затем штатный `restart app`-проход не нужен - достаточно того, что
   патч уже пересоздал `app` с ожиданием 60 с. Признак успеха в журнале `app` за время
   рестарта: у начатых ходов есть закрытие (ответ или след), а не обрыв.

```bash
sudo docker logs --since 30m pragmatika-app-1 2>&1 | grep -c 'Сервис перезапускается'
```

   Число - сообщения, пришедшие ровно во время остановки и получившие «Сервис перезапускается»
   (без журнала хода такое сообщение теряется, раздел 7.3). Единицы в окне рестарта допустимы;
   потерянный ход без следа - нет: время и реплику разработчику.
4. Смоук: сообщение боту «найди 10 поставщиков ...» - ответ приходит, без имён инструментов.
5. По желанию - пробная привязка поставщиков к Битрикс24 (портал только читается, в базу не
   пишет; подробно - раздел 7.4):

```bash
sudo docker exec pragmatika-app-1 bun run src/background-cli.ts crm-suppliers-link
```

   Вывод - число компаний и привязок (`было бы привязано N`). Запись - только 7.4.

Не так (патч отказал по BUSY, `StopTimeout` не 60, ход оборван без следа) - время, вывод
команд и журнал запуска разработчику; откат по разделу 8 - по решению владельца.

### 7.3. Журнал хода чата (включает ТОЛЬКО владелец, отдельным шагом)

Патч 192 `CHAT_TURN_JOURNAL_ENABLED` не трогает: значение остаётся `false`. Без журнала
сообщение, пришедшее во время остановки службы, получает ответ «Сервис перезапускается.
Повторите запрос через минуту.» и источником считается доставленным; с журналом насос отказывается
его принять, источник выдаёт его снова после старта, и оно обрабатывается один раз (после
падения процесса ход один раз повторяется сам). Журнал пишет в базу записи хода (текст до
закрытия, не дольше суток), миграций не требует.

Включение - ТОЛЬКО по слову владельца, после патча 192 и его живой проверки, отдельным шагом (не
внутри патча). Порядок: строка `CHAT_TURN_JOURNAL_ENABLED=true` в `.env` боя (копия `.env`
перед правкой), затем пересоздание `app` в паузу ботов (сначала контроль 6.1:
`bash tools/check-bots-idle.sh --local --docker docker` должен дать `IDLE`) командой
`sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app` из `/opt/pragmatika-v2/deploy`.
Выключение - вернуть строку `=false` (или убрать) и так же пересоздать `app`.

### 7.4. Разовая привязка поставщиков к Битрикс24 (отдельный шаг владельца, патч её не выполняет)

Команда `crm-suppliers-link` привязывает поставщиков базы к компаниям Битрикс24 по ИНН без
ожидания суточного прохода `crm-sync`. Портал она только читает; карточек не создаёт и не
дополняет; блокировка `suppliers-crm-sync` та же, что у суточного прохода (идёт другой проход -
код 2).

1. Пробный запуск (без записи; безопасен, можно сразу после патча):

```bash
sudo docker exec pragmatika-app-1 bun run src/background-cli.ts crm-suppliers-link
```

2. Запись - ТОЛЬКО по слову владельца и после свежей копии базы приложения (сам патч 192 копию
   базы не снимает). Единственное, что пишет `--apply`, - столбец `suppliers.bitrix_company_id`:

```bash
PG="$(sudo docker ps --filter label=com.docker.compose.service=postgres --format '{{.Names}}' | head -1)"
T="$(date -u +%Y%m%dT%H%M%SZ)"
sudo sh -c "umask 077 && docker exec $PG pg_dump -Fc -U pragmatika pragmatika \
  >/root/backups/pragmatika-db-before-link-$T.dump"
sudo docker exec -i "$PG" pg_restore --list </root/backups/pragmatika-db-before-link-$T.dump \
  >/dev/null && echo "копия базы читается"
sudo docker exec pragmatika-app-1 bun run src/background-cli.ts crm-suppliers-link --apply
```

   Выход 0 - список компаний прочитан целиком; 2 - идёт другой проход или чтение оборвалось
   (повторить позже). События в журнале `app`: `supplier_bitrix_link`,
   `supplier_bitrix_link_ambiguous`, `supplier_bitrix_link_skipped`.

## 8. Откат к .54

```bash
ssh -t pragmatika-ru 'cd ~/patch-192 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml` (вместе с ним уходит
`stop_grace_period: 60s`), `.env` - из копии `env-before-patch192` (патч его не меняет),
поднимает `app` на прежнем образе, проверяет `/ready`, боты, образы и переменные у `app`.
Повторный `--rollback` безопасен. База патчем не менялась - откат её не трогает. Автооткат при
сбое применения делает то же. Журнал хода чата откат не затрагивает (патч его не включал). Если
журнал уже включён вручную (7.3), строка `.env` остаётся - выключить отдельно.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-192-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-192.test.sh`, в том
  числе контроль паузы ботов: IDLE, BUSY, исчерпание ожидания, пропуск владельцем), сборщике
  пакета и переносе образа. Стенд теста - синтетический lock .54; закреплённая сумма сверена с
  настоящим lock пакета 191.
- Контроль паузы ботов на настоящем журнале и базе боя не прогонялся: скрипт видит приём и ход
  по журналу `app` и очереди в базе; ход без строк в журнале и без журнала хода он не видит
  (счётчик ходов живёт в памяти процесса). Поэтому он - страховка, а не гарантия.
- Что рестарт с `stop_grace_period: 60s` не обрывает начатый ход, вживую не проверено: проверка
  7.2 (пункт 3) - первая.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
