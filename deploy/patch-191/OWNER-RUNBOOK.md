# Патч 191, пакет .54: подбор поставщиков, связь с Битрикс24 по ИНН, повторное открытие книги

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app`. Строк `.env`, новых
переменных и изменений шлюза нет; есть одна миграция базы (`app/030`). Новых платных вызовов
патч не добавляет.

Порядок:

1. Бэкап (шаг 2): `.env`, файлы compose и копия базы.
2. Патч 191 (шаг 3): копия базы, миграция `app/030`, затем новый образ `app`.
3. Проверка (шаг 4): переменные у `app`, подбор поставщиков, Битрикс24, потеря книги.

Ставится **только поверх боя после patch-190** (`images.lock` `1.3.3-pragmatika.53`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-190 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.54`, собранный на той же основе `app-base` 1.3.4, что и .53. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Прочие образы
(`documents` от patch-184, `pseudonymizer` от patch-146, `mask` и остальные) - из lock боя.

**Миграция `app/030`**: столбец `suppliers.bitrix_company_id` (номер компании в Битрикс24) и
индекс по нему; добавляется пустым, данные поставщиков не меняет, повторное применение безопасно.
Прежний `app` столбец не читает и не пишет, поэтому откат образа без отката миграции безопасен.
Новый `app` без столбца не работает с поставщиками, поэтому сначала миграция, потом замена; при
сбое миграции `app` не меняется. Перед миграцией патч снимает копию базы (`pg_dump -Fc`).
Обратная миграция - `db/app/rollback/030_down.sql` (убирает индекс, столбец и запись учёта
`schema_migrations`); при откате её применяет `patch.sh`, вручную - раздел 8.

Что меняется для сотрудников:

- шорт-лист: отклонённые поставщики запоминаются в заявке и при повторном подборе
  исключаются; «найди N поставщиков» сразу даёт шорт-лист, без встречного вопроса;
  «похожий товар» не ставится без подтверждения вида товара; уточнения сотрудника
  записываются в заявку;
- Битрикс24 (только чтение на портале): суточный проход `crm-sync` привязывает поставщиков
  базы к компаниям портала по ИНН (столбец `bitrix_company_id`); в шорт-листе у привязанных
  метка «в Битрикс24» (со ссылкой на компанию, если задан `BITRIX24_WEBHOOK_URL`); фильтр
  «только из Битрикса» оставляет только привязанных; инструмент `readBitrixCompanyCard`
  читает карточку компании и её реквизиты («покажи юрлица по ИНН ...»). На портале патч
  ничего не пишет;
- потеря книги: если сотрудник просит продолжить, а последняя книга потеряна из хода,
  `reopenLastWorkbook` открывает её заново, и бот не требует шаблон повторно; при отказе по
  шаблону пишется событие `template_refusal`.

События в журнале `app`: `supplier_bitrix_link` (привязка), `supplier_bitrix_link_skipped`,
`supplier_bitrix_link_ambiguous` (у ИНН несколько компаний - не привязывается),
`supplier_bitrix_link_failed`, `shortlist_bitrix_only_failed` (связь не проверена, список не
ограничен), `template_refusal`.

Расход. Новых вызовов модели патч не добавляет; чтения портала Битрикс24 - по одному проходу в
сутки и по запросу сотрудника. Сумма не измерена.

Файлы дерева: `images.lock`; в дерево миграций боя кладутся `db/app/030_supplier_bitrix_company_id.sql`
и `db/app/rollback/030_down.sql`. `.env` патч не меняет (копия `env-before-patch191` всё равно
делается). Новых переменных `app` нет.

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
mkdir ~/patch-191 && tar -xzf "$R/patch-package.tgz" -C ~/patch-191 --strip-components=1
cd ~/patch-191 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.54
ls reference/                                        # 1.3.3-pragmatika.53 (бой после patch-190)
bash transfer-images-191.sh --images-tar "$R/patch191-images.tar"
```

`transfer-images-191.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-191` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-191.tgz
scp "$R/patch191-images.tar" pragmatika-ru:~/patch191-images.tar
for pair in "$R/patch-package.tgz:patch-191.tgz" "$R/patch191-images.tar:patch191-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-190 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-191 && tar -xzf ~/patch-191.tgz -C ~/patch-191 --strip-components=1
cd ~/patch-191 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.53/images.lock) >/dev/null \
  && echo "бой после patch-190" || echo "НЕ после patch-190"
```

Ожидается `бой после patch-190`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch191`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-191-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-191-$T/"
sudo ls -l "/root/backups/before-191-$T"
```

## 6. Шаг 3 на бою: патч 191 (preflight и применение)

```bash
cd ~/patch-191
I=/home/prag/patch191-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.54`
меняет только `app`, платформа 1.3.4, файлы compose и `.env` не меняются);
`прежнее состояние` (lock patch-190); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147, 182, 183 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-190 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе
`app-base`); нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `images.lock` ->
новый `app` (одно пересоздание).
Проверки: образ равен lock; `docker compose ... exec app printenv <ИМЯ>`: переменные прошлых
патчей - прежние;
переменные ПДн и флаги прошлых патчей прежние (по хэшам); канал MAX выключен;
`/ready` и боты; `documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой - автооткат.

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 8) |

Бэкап: `/root/backups/pragmatika-patch191-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-191-latest`; архив результата `/root/patch191-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-191` и прежний образ `app` на бою не удалять, `docker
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

На тестовом сотруднике; писем поставщикам не отправлять, записанное тестом потом удалить
обычным порядком.

1. Столбец на месте (число, не значения):

```bash
cd /opt/pragmatika-v2/deploy
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh exec -T postgres psql -U pragmatika -d pragmatika -Atc \
  "SELECT count(*) FROM information_schema.columns WHERE table_name='suppliers' \
   AND column_name='bitrix_company_id'"
```

   Ожидается `1` (пользователь и база - как в `patch.sh`; не подошли - взять из его журнала).
2. «найди 10 поставщиков ...» (товар из базы): шорт-лист выдан сразу, без встречного вопроса.
   Отклонить двух («этот не подходит») и подобрать ещё раз: отклонённых в новом списке нет.
   «похожий товар» без названия вида - бот уточняет вид, а не ставит его сам.
3. Метка Битрикс24 появляется ПОСЛЕ первого суточного прохода `crm-sync`, а не сразу после
   патча: до него привязок нет, и фильтр «только из Битрикса» честно скажет, что привязка ещё
   не выполнялась (список не ограничен). Дождаться прохода (или попросить разработчика
   запустить его разовой командой) и повторить: у привязанных метка «в Битрикс24», «только из
   Битрикса» оставляет только их.
4. «покажи юрлица по ИНН ...» (ИНН известной компании): бот читает карточку компании и
   реквизиты, ничего не записывая в Битрикс24.
5. Потеря книги: в ходе с файлом попросить продолжить после паузы/нового сообщения - бот
   открывает последнюю книгу, а не просит шаблон заново.
6. Журнал (только числа):

```bash
sudo docker logs --since 30m pragmatika-app-1 2>&1 | grep -c supplier_bitrix_link
sudo docker logs --since 30m pragmatika-app-1 2>&1 | grep -c supplier_bitrix_link_failed
sudo docker logs --since 30m pragmatika-app-1 2>&1 | grep -c template_refusal
```

   Первое число - не 0 после прохода `crm-sync`; второе - 0; третье - 0 при нормальной работе.
7. В ответах бота за весь тест - без имён инструментов.

Не так (бот спросил вместо шорт-листа, отклонённый вернулся, метка не появилась после
прохода, карточка не читается) - время, реплику и числа из журнала разработчику; откат по
разделу 8 - по решению владельца.

## 8. Откат к .53

```bash
ssh -t pragmatika-ru 'cd ~/patch-191 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `.env` - из копии `env-before-patch191` (патч его не
меняет). Если миграция успела примениться: снимает копию базы (`db-before-rollback-*.dump`),
останавливает `app`, применяет `030_down.sql` одной транзакцией (с ожиданием чужой блокировки
до 30 с), убирает файлы 030 из дерева миграций боя; затем поднимает `app` на прежнем образе и
проверяет `/ready`, боты, образы и переменные. Повторный `--rollback` безопасен. Автооткат при
сбое применения делает то же. Связи с Битрикс24 при откате теряются; их восстановит первый
суточный проход `crm-sync` после повторной установки. Не удалась копия базы или обратная
миграция - код 4: прежний `app` поднят (он работает и с новой схемой), столбец остаётся;
повторить `--rollback` позже.

Без `patch.sh` (порядок строгий: копия базы, остановка `app`, миграция назад, прежний образ):

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-191-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh stop app
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh exec -T postgres psql -U pragmatika -d pragmatika \
  --single-transaction -v ON_ERROR_STOP=1 \
  <"/opt/pragmatika-v2/db/app/rollback/030_down.sql"
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

Если миграцию назад не делать, столбец остаётся - прежний образ его не читает.

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker, в том числе миграция и копии базы
  (`tools/patch-191.test.sh`), сборщике пакета и переносе образа. Стенд теста - синтетический
  lock .53; закреплённая сумма сверена с настоящим lock пакета 190.
- Миграция 030 и `030_down` на настоящем Postgres пакетными тестами не выполняются (миграция
  небольшая: столбец и индекс; на боевых данных не прогонялась).
- Привязка по ИНН, метка Битрикс24 и чтение карточки с настоящим порталом вживую не проверены:
  проверка 7.2 (пункты 3 и 4) - первая. Сколько поставщиков привяжется и сколько ИНН окажется
  неоднозначными, неизвестно до первого прохода.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
