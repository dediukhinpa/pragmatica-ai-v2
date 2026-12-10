# Патч 154, пакет .17: анкета поставщика и поиск для базы - обязательный вызов инструмента

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app`. Шлюз не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 154 (шаг 3): новый образ `app`. Строк `.env` и новых переменных нет.
3. Проверка (шаг 4): переменные у `app`, анкета поставщика (и повторная отправка), поиск
   поставщиков для базы, учёт расхода по ценам DeepSeek V4 Pro.

Ставится **только поверх боя после patch-153** (`images.lock` `1.3.3-pragmatika.16`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-153 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.17`, собранный на той же основе `app-base` 1.3.4, что и .16. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents`, `pseudonymizer` от patch-146, `mask` и остальные)
- из lock боя.

Суть (в .17 есть и всё из .14-.16): модель отвечала итогом инструмента, не вызвав его. На
«анкета» (и «отправь повторно») она писала, что файлы отправлены, без вызова
`issueSupplierUpdateForm` - файлов не было; на «найди поставщиков … для базы» давала одну
концовку без вызова `findSuppliersForBase` - без списка и сводок. В .17:

- если сообщение просит анкету или её повторную отправку - модель обязана вызвать
  `issueSupplierUpdateForm` (категорию передаёт, только если сотрудник её назвал);
- если код видит в сообщении запрос поиска для базы - модель обязана вызвать
  `findSuppliersForBase`;
- страховка итога без вызова: ответ с итогом поиска для базы или шорт-листа, когда инструмент
  в ходе не звался, не отправляется - один повтор хода с принуждением, затем честное «не
  получилось» (событие журнала `tool_summary_without_call`). Флаг
  `TOOL_SUMMARY_GUARD_ENABLED` - по умолчанию включён кодом; compose его `app` не передаёт, в
  `.env` его писать не нужно (в `.env.example` он описан как выключатель на будущее);
- таблица цен `src/model-prices.json` (её путь задаёт строка `.env` patch-152
  `MODEL_PRICES_FILE`): `agent-main` по ценам DeepSeek V4 Pro - вход 0.49, выход 1.5, чтение
  кэша 0.23 USD за 1 млн токенов (владелец переключил модель шлюза на V4 Pro 10.12 в 04:57).

Известно: до выкатки .17 расход V4 Pro в `operation_metrics.cost_usd` считается по ценам
V4.1 Flash из .16 (0.12/0.48/0.0024) - стоимость с 04:57 до выкатки занижена (в 3-100 раз по
статьям); токены при этом верные, пересчитать можно по ним.

Файлы дерева: только `images.lock`. `compose.project.yml` и `.env` не меняются (патч всё равно
делает копию `.env` - `env-before-patch154`); строка `MODEL_PRICES_FILE` от patch-152 остаётся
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
mkdir ~/patch-154 && tar -xzf "$R/patch-package.tgz" -C ~/patch-154 --strip-components=1
cd ~/patch-154 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.17
ls reference/                                        # 1.3.3-pragmatika.16 (бой после patch-153)
bash transfer-images-154.sh --images-tar "$R/patch154-images.tar"
```

`transfer-images-154.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-154` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-154.tgz
scp "$R/patch154-images.tar" pragmatika-ru:~/patch154-images.tar
for pair in "$R/patch-package.tgz:patch-154.tgz" "$R/patch154-images.tar:patch154-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-153 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-154 && tar -xzf ~/patch-154.tgz -C ~/patch-154 --strip-components=1
cd ~/patch-154 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.16/images.lock) >/dev/null \
  && echo "бой после patch-153" || echo "НЕ после patch-153"
```

Ожидается `бой после patch-153`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch154`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-154-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-154-$T/"
sudo ls -l "/root/backups/before-154-$T"
```

## 6. Шаг 3 на бою: патч 154 (preflight и применение)

```bash
cd ~/patch-154
I=/home/prag/patch154-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.17`
меняет только `app`, платформа 1.3.4, `compose.project.yml` не меняется, строк `.env` нет);
`прежнее состояние` (lock patch-153); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-153 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе
`app-base`); нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `images.lock` -> новый `app` (одно пересоздание).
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

Бэкап: `/root/backups/pragmatika-patch154-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-154-latest`; архив результата `/root/patch154-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-154` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

```bash
sudo docker exec pragmatika-app-1 printenv MODEL_PRICES_FILE
sudo docker exec pragmatika-app-1 sh -c 'test -s "$MODEL_PRICES_FILE" && echo "таблица цен есть"'
for v in DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
  REPLY_REASONING_GUARD_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED CHAT_DRAFT_STREAMING \
  CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается `/app/project/src/model-prices.json` (строка `.env` patch-152), `таблица цен есть`;
прочие - как до патча
(строки `.env` .10: `reply`, `true`, `true`, `true`, `true`, `false`;
`CONTRACT_OFFER_KIND_MATCH=true`, список тредов целиком, `PSEUDONYMIZER_THREAD_PER_CALL=true`).

### 7.2. Анкета поставщика (выполняет связной)

На тестовом сотруднике, вымышленный поставщик; анкету реальным поставщикам не отправлять.

- «анкета» (запрос анкеты поставщика) - бот присылает файлы анкеты, а не только текст «файлы
  отправлены»;
- затем «отправь повторно» - снова файлы;
- журнал `app` за время запроса - вызов `issueSupplierUpdateForm` на каждый из двух ходов:

```bash
sudo docker logs --since 15m pragmatika-app-1 2>&1 \
  | grep -E 'issueSupplierUpdateForm|findSuppliersForBase|tool_summary_' | tail -20
```

### 7.3. Поиск поставщиков для базы (выполняет связной)

- запрос вида «найди поставщиков кружек с логотипом для базы» - в журнале (команда 7.2) вызов
  `findSuppliersForBase`; в ответе список поставщиков и сводки по ним, а не одна концовка;
- если модель всё же сочинила итог без вызова - в журнале событие `tool_summary_without_call`
  (страховка сработала: повтор хода или честное «не получилось»), а не выдуманный список.

### 7.4. Учёт расхода по ценам V4 Pro (только чтение базы)

После ходов 7.2-7.3:

```bash
PG="$(sudo docker ps -q --filter label=com.docker.compose.project=pragmatika \
  --filter label=com.docker.compose.service=postgres)"
sudo docker exec "$PG" psql -U pragmatika pragmatika -c \
  "SELECT agent, model, input_tokens, output_tokens, cache_read_input_tokens, cost_usd
   FROM operation_metrics WHERE started_at > now() - interval '15 minutes'
   ORDER BY started_at DESC LIMIT 10"
```

Ожидается `cost_usd` по ценам V4 Pro, а не Flash: примерно `((input_tokens -
cache_read_input_tokens) * 0.49 + cache_read_input_tokens * 0.23 + output_tokens * 1.5) /
1 000 000` USD. Для сверки: та же формула с ценами Flash (0.12/0.48/0.0024) даёт в разы меньше -
так считались операции до выкатки .17.

Если файлов анкеты нет при «файлы отправлены» или поиск для базы снова без вызова
`findSuppliersForBase` и без события `tool_summary_` - исправление не подействовало: время и
текст запроса - разработчику; откат по разделу 8 - по решению владельца.

## 8. Откат к .16

```bash
ssh -t pragmatika-ru 'cd ~/patch-154 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` (и `.env` из копии `env-before-patch154`, патч его не
меняет; строка `MODEL_PRICES_FILE` остаётся), поднимает `app` на прежнем образе, проверяет
`/ready`, боты, образы и переменные прошлых патчей у `app`. Повторный `--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-154-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-154.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .16; закреплённая сумма
  сверена с настоящим lock пакета 153.
- Обязательные вызовы и страховка итога без вызова проверены тестами на подменённой модели;
  живые проверки 7.2 и 7.3 - первые на бою с настоящей моделью (V4 Pro).
- Цены V4 Pro взяты из каталога OpenRouter на 10.12; расход с 04:57 до выкатки .17 занижен
  (раздел 1) и патчем не пересчитывается.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
