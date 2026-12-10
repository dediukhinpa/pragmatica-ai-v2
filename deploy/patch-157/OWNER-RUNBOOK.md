# Патч 157, пакет .20: поиск для базы вызывает код, сводки сайтов в лимитах 180/300 с

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app`. Шлюз не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 157 (шаг 3): новый образ `app`. Строк `.env` и новых переменных нет.
3. Проверка (шаг 4): переменные у `app`, «…для базы» и «повторно» в треде с прошлыми
   ответами, сводки сайтов не пустые.

Ставится **только поверх боя после patch-156** (`images.lock` `1.3.3-pragmatika.19`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-156 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.20`, собранный на той же основе `app-base` 1.3.4, что и .19. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents`, `pseudonymizer` от patch-146, `mask` и остальные)
- из lock боя.

Суть (в .20 есть и всё из .14-.19, в том числе обязательные вызовы из .17, «ещё в интернете
/ из канала» из .18 и первый запрос с источником из .19): в треде, где уже были ответы, модель
на «…для базы» опиралась на прошлые ответы и выдавала концовку без вызова
`findSuppliersForBase` (бой 05:57: «новых подходящих нет» без поиска); сводки сайтов
приходили пустыми (8 сводок разом ждали эмбеддинги, лимит 45 с). В .20:

- «…для базы» и «повторно» по списку базы - `findSuppliersForBase` вызывает КОД, модель только
  извлекает товар (событие `direct_tool_call`), в ответе полный список поставщиков;
- страховка итога без вызова (честный отказ) остаётся для прочих случаев;
- лимиты сводок сайтов 180/300 с (кандидат / весь вызов), сводки не пустые.

Флаг `DIRECT_TOOL_CALL_ENABLED` - новое имя в `.env.example`, только описание умолчания кода
(по умолчанию включено; compose его `app` не передаёт, строку `.env` патч не пишет; `false` -
выключатель на будущее).

Файлы дерева: только `images.lock`. `compose.project.yml` и `.env` не меняются (патч всё равно
делает копию `.env` - `env-before-patch157`); строка `MODEL_PRICES_FILE` от patch-152 остаётся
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
mkdir ~/patch-157 && tar -xzf "$R/patch-package.tgz" -C ~/patch-157 --strip-components=1
cd ~/patch-157 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.20
ls reference/                                        # 1.3.3-pragmatika.19 (бой после patch-156)
bash transfer-images-157.sh --images-tar "$R/patch157-images.tar"
```

`transfer-images-157.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-157` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-157.tgz
scp "$R/patch157-images.tar" pragmatika-ru:~/patch157-images.tar
for pair in "$R/patch-package.tgz:patch-157.tgz" "$R/patch157-images.tar:patch157-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-156 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-157 && tar -xzf ~/patch-157.tgz -C ~/patch-157 --strip-components=1
cd ~/patch-157 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.19/images.lock) >/dev/null \
  && echo "бой после patch-156" || echo "НЕ после patch-156"
```

Ожидается `бой после patch-156`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch157`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-157-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-157-$T/"
sudo ls -l "/root/backups/before-157-$T"
```

## 6. Шаг 3 на бою: патч 157 (preflight и применение)

```bash
cd ~/patch-157
I=/home/prag/patch157-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.20`
меняет только `app`, платформа 1.3.4, `compose.project.yml` не меняется, строк `.env` нет);
`прежнее состояние` (lock patch-156); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-156 (lock, платформа, образы `app`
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

Бэкап: `/root/backups/pragmatika-patch157-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-157-latest`; архив результата `/root/patch157-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-157` и прежний образ `app` на бою не удалять, `docker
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

### 7.2. Тред с прошлыми ответами и сводки (выполняет связной)

На тестовом сотруднике, в треде, где уже были шорт-листы и ответы (не новый тред); поставщикам
ничего не отправлять.

- «найди поставщиков ежедневников для базы» - в журнале событие `direct_tool_call` и вызов
  `findSuppliersForBase`, в ответе полный список поставщиков со сводками;
- затем «повторно» (или «ещё») - снова `direct_tool_call`, вызов и список;
- «вазы фарфоровые для базы» - сводки сайтов не пустые (сводки не пустые у каждого сайта
  списка; лимиты 180/300 с), без пустых сводок по таймауту.

```bash
sudo docker logs --since 15m pragmatika-app-1 2>&1 \
  | grep -E 'direct_tool_call|findSuppliersForBase|tool_summary_|digest' | tail -40
```

Если на «…для базы» или «повторно» нет `direct_tool_call` и вызова, пришёл выдуманный итог,
или сводки пустые - исправление не подействовало: время и текст запроса - разработчику; откат
по разделу 8 - по решению владельца.

## 8. Откат к .19

```bash
ssh -t pragmatika-ru 'cd ~/patch-157 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` (и `.env` из копии `env-before-patch157`, патч его не
меняет; строка `MODEL_PRICES_FILE` остаётся), поднимает `app` на прежнем образе, проверяет
`/ready`, боты, образы и переменные прошлых патчей у `app`. Повторный `--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-157-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-157.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .19; закреплённая сумма
  сверена с настоящим lock пакета 156.
- Прямой вызов поиска кодом и страховка итога проверены тестами на подменённой модели
  (`tests/project/direct-tool-call-157.test.ts`, `tool-summary-guard-157.test.ts`); лимиты
  сводок - на подменённых сайтах. Живая проверка 7.2 - первая на бою с настоящей моделью и
  сайтами.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
