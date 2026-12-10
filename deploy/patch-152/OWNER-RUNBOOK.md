# Патч 152, пакет .15: учёт расхода модели и защита от повторов вызовов

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`): образ `app` и одна строка `.env`. Шлюз не
меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 152 (шаг 3): новый образ `app` и строка `.env`
   `MODEL_PRICES_FILE=/app/project/src/model-prices.json`. Новых переменных в compose нет.
3. Проверка (шаг 4): переменные у `app`, учёт расхода в `operation_metrics`, ход «мёд» без
   цикла повторов.

Ставится **только поверх боя после patch-150** (`images.lock` `1.3.3-pragmatika.14`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-150 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.15`, собранный на той же основе `app-base` 1.3.4, что и .14. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents`, `pseudonymizer` от patch-146, `mask` и остальные)
- из lock боя.

Суть - два исправления в одном образе (.14 с исправлением сводки сайта уже на бою, оно в .15
тоже есть):

- **Учёт расхода модели.** С 07.12 алиас `agent-main` шлюза идёт в OpenRouter
  (`deepseek/deepseek-v4.1-flash`), и ответы шлюза приходят в другом виде: входные токены
  каждого вызова учитывались как 0, у обычных (не потоковых) ответов не было стоимости, а
  оценка шла по встроенной цене прежней модели. В .15 ответ шлюза поправляется до разбора
  (`src/assembly/model-usage.ts`): настоящие входные токены и стоимость по таблице цен
  `src/model-prices.json` (в образе `app`; вход 0.12, выход 0.48, чтение кэша 0.0024 USD за
  1 млн токенов). Таблицу включает строка `.env` патча `MODEL_PRICES_FILE`.
- **Защита от повторов.** «Найди поставщиков меда, 200 штук» давало 60 одинаковых вызовов
  `saveIntakeRequest` с одним и тем же отказом, пока ход не упирался в предел шагов. В .15
  одинаковый неудачный вызов инструмента на третьем повторе останавливается, и ход кончается
  уточняющим вопросом (события журнала `agent_repeated_call_asked`,
  `agent_repeated_call_stopped`; для всех агентов); товар и тираж без списка позиций заявка
  принимает как одну позицию.

Файлы дерева: `images.lock` и одна строка `.env`
`MODEL_PRICES_FILE=/app/project/src/model-prices.json` (заменить, если ключ есть, иначе
дописать; до правки - одна копия `.env`, `env-before-patch152`). Переменную `app` передаёт
`compose.base.yml` платформы (`MODEL_PRICES_FILE: ${MODEL_PRICES_FILE:-}`), `compose.project.yml`
не меняется.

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
mkdir ~/patch-152 && tar -xzf "$R/patch-package.tgz" -C ~/patch-152 --strip-components=1
cd ~/patch-152 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.15
ls reference/                                        # 1.3.3-pragmatika.14 (бой после patch-150)
bash transfer-images-152.sh --images-tar "$R/patch152-images.tar"
```

`transfer-images-152.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-152` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-152.tgz
scp "$R/patch152-images.tar" pragmatika-ru:~/patch152-images.tar
for pair in "$R/patch-package.tgz:patch-152.tgz" "$R/patch152-images.tar:patch152-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-150 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-152 && tar -xzf ~/patch-152.tgz -C ~/patch-152 --strip-components=1
cd ~/patch-152 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.14/images.lock) >/dev/null \
  && echo "бой после patch-150" || echo "НЕ после patch-150"
```

Ожидается `бой после patch-150`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch152`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-152-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-152-$T/"
sudo ls -l "/root/backups/before-152-$T"
```

## 6. Шаг 3 на бою: патч 152 (preflight и применение)

```bash
cd ~/patch-152
I=/home/prag/patch152-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.15`
меняет только `app`, платформа 1.3.4, `compose.project.yml` не меняется, строка `.env`
`MODEL_PRICES_FILE`);
`прежнее состояние` (lock patch-150); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-150 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе
`app-base`); нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> строка `MODEL_PRICES_FILE` в `.env` -> замена
`images.lock` -> новый `app` (одно пересоздание). Проверки: образ равен lock;
`docker compose ... exec app printenv <ИМЯ>`: `MODEL_PRICES_FILE` - ровно значение строки
патча, переменные прошлых патчей - прежние; переменные ПДн и флаги прошлых патчей прежние
(по хэшам); канал MAX выключен;
`/ready` и боты; `documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой - автооткат.

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Бэкап: `/root/backups/pragmatika-patch152-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-152-latest`; архив результата `/root/patch152-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-152` и прежний образ `app` на бою не удалять, `docker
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

Ожидается `/app/project/src/model-prices.json`, `таблица цен есть`; прочие - как до патча
(строки `.env` .10: `reply`, `true`, `true`, `true`, `true`, `false`;
`CONTRACT_OFFER_KIND_MATCH=true`, список тредов целиком, `PSEUDONYMIZER_THREAD_PER_CALL=true`).

### 7.2. Учёт расхода (выполняет связной)

Сделать боту 2-3 обычных запроса на тестовом сотруднике, затем (только чтение базы):

```bash
PG="$(sudo docker ps -q --filter label=com.docker.compose.project=pragmatika \
  --filter label=com.docker.compose.service=postgres)"
sudo docker exec "$PG" psql -U pragmatika pragmatika -c \
  "SELECT agent, model, steps, input_tokens, output_tokens, cache_read_input_tokens, cost_usd
   FROM operation_metrics WHERE started_at > now() - interval '15 minutes'
   ORDER BY started_at DESC LIMIT 10"
```

Ожидается: у операций после патча `input_tokens` не 0 и не пусто (до патча было 0), `cost_usd`
заполнен и у операций без потока. Стоимость - по цене DeepSeek из `src/model-prices.json`:
примерно `(input_tokens - cache_read_input_tokens) * 0.12 + cache_read_input_tokens * 0.0024 +
output_tokens * 0.48`, делённое на 1 000 000 (USD); порядок - доли цента на ход, а не центы
(по встроенной цене прежней модели выход был бы в 20-30 раз дороже). Для сверки - те же числа
за час до патча: там `input_tokens` 0.

### 7.3. Ход без цикла повторов (выполняет связной)

На тестовом сотруднике запрос боту: «Найди поставщиков меда, 200 штук».

- ход кончается шорт-листом поставщиков или уточняющим вопросом (например, о позициях заявки);
  нет минуты молчания и упора в предел шагов (на .14 - 60 одинаковых шагов);
- журнал `app` за время запроса:

```bash
sudo docker logs --since 15m pragmatika-app-1 2>&1 \
  | grep -E 'agent_repeated_call_(asked|stopped)|saveIntakeRequest' | tail -20
```

  одинаковых вызовов `saveIntakeRequest` - не больше трёх подряд; если сработала защита -
  событие `agent_repeated_call_asked` или `agent_repeated_call_stopped` (имя агента и
  инструмента, без текста).

Повтор проверки сводки сайта .14 не нужен (исправление в .15 то же).

Если `input_tokens` по-прежнему 0 или ход снова идёт десятками одинаковых шагов - исправление
не подействовало: числа и время запроса - разработчику; откат по разделу 8 - по решению
владельца.

## 8. Откат к .14

```bash
ssh -t pragmatika-ru 'cd ~/patch-152 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `.env` из копии `env-before-patch152` (без строки
`MODEL_PRICES_FILE`), поднимает `app` на прежнем образе, проверяет `/ready`, боты, образы и
переменные
прошлых патчей у `app`. Повторный `--rollback` безопасен. База патчем не менялась - откат её
не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-152-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-152.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .14; закреплённая сумма
  сверена с настоящим lock пакета 150.
- Учёт расхода и защита от повторов проверены тестами на синтетических ответах шлюза и
  подменённой модели; живые проверки 7.2 и 7.3 - первые на бою с настоящим OpenRouter.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
