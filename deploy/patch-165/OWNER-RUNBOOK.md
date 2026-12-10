# Патч 165, пакет .28: контакты и повтор шорт-листа кодом, близкая карточка при опечатке

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app`. Шлюз не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 165 (шаг 3): новый образ `app`. Строк `.env` и новых переменных нет.
3. Проверка (шаг 4): переменные у `app`, контакты поставщика, повтор шорт-листа, опечатка в
   названии поставщика при договоре.

Ставится **только поверх боя после patch-164** (`images.lock` `1.3.3-pragmatika.27`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-164 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.28`, собранный на той же основе `app-base` 1.3.4, что и .27. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents`, `pseudonymizer` от patch-146, `mask` и остальные)
- из lock боя.

Суть (в .28 есть и всё из .14-.27, в том числе описание артикула с его карточки и отсев
похожих по материалу из .27): модель пересказывала контакты поставщика с масками «(скрыт)» и
говорила, что они видны только в CRM; на повтор того же товара пересказывала шорт-лист и цены
по памяти; опечатка в одну букву в названии поставщика давала договор с пустыми реквизитами,
хотя карточка есть. В .28 (код 2578e8b):

- «контакты поставщика X» - `showSupplierContacts` вызывает КОД с проверкой прав на
  карточку; контакты из карточки - в сообщении, в ответе бота без масок «(скрыт)»;
- повтор того же товара («нужны вазы фарфоровые») при собранном шорт-листе - тот же список
  показывает код (событие `direct_tool_call`), без пересказа по памяти;
- опечатка в названии поставщика при сборке договора - взята близкая карточка, и бот прямо
  говорит, какая; если близких несколько - документ не собирается, бот спрашивает.

Новых переменных и флагов нет.

Файлы дерева: только `images.lock`. `compose.project.yml` и `.env` не меняются (патч всё равно
делает копию `.env` - `env-before-patch165`); строка `MODEL_PRICES_FILE` от patch-152 остаётся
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
mkdir ~/patch-165 && tar -xzf "$R/patch-package.tgz" -C ~/patch-165 --strip-components=1
cd ~/patch-165 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.28
ls reference/                                        # 1.3.3-pragmatika.27 (бой после patch-164)
bash transfer-images-165.sh --images-tar "$R/patch165-images.tar"
```

`transfer-images-165.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-165` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-165.tgz
scp "$R/patch165-images.tar" pragmatika-ru:~/patch165-images.tar
for pair in "$R/patch-package.tgz:patch-165.tgz" "$R/patch165-images.tar:patch165-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-164 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-165 && tar -xzf ~/patch-165.tgz -C ~/patch-165 --strip-components=1
cd ~/patch-165 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.27/images.lock) >/dev/null \
  && echo "бой после patch-156" || echo "НЕ после patch-156"
```

Ожидается `бой после patch-164`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch165`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-165-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-165-$T/"
sudo ls -l "/root/backups/before-165-$T"
```

## 6. Шаг 3 на бою: патч 165 (preflight и применение)

```bash
cd ~/patch-165
I=/home/prag/patch165-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.28`
меняет только `app`, платформа 1.3.4, `compose.project.yml` не меняется, строк `.env` нет);
`прежнее состояние` (lock patch-164); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app`); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-164 (lock, платформа, образы `app`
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

Бэкап: `/root/backups/pragmatika-patch165-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-165-latest`; архив результата `/root/patch165-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-165` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

```bash
sudo docker exec pragmatika-app-1 printenv MODEL_PRICES_FILE
sudo docker exec pragmatika-app-1 sh -c 'test -s "$MODEL_PRICES_FILE" && echo "таблица цен есть"'
for v in DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
  REPLY_REASONING_GUARD_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED CHAT_DRAFT_STREAMING \
  CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL \
  EMBEDDINGS_TIMEOUT_MS; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается `/app/project/src/model-prices.json` (строка `.env` patch-152), `таблица цен есть`;
прочие - как до патча
(строки `.env` .10: `reply`, `true`, `true`, `true`, `true`, `false`;
`CONTRACT_OFFER_KIND_MATCH=true`, список тредов целиком, `PSEUDONYMIZER_THREAD_PER_CALL=true`);
`EMBEDDINGS_TIMEOUT_MS` не меньше 60000 (пусто - умолчание платформы 60000, тоже годится).
Меньше 60000 - сказать разработчику до живой проверки 7.2.

### 7.2. Контакты, повтор шорт-листа, опечатка (выполняет связной)

На тестовом сотруднике; поставщикам ничего не отправлять, договор не отправлять.

- Под руководителем закупок: «контакты поставщика X» (поставщик из базы) - сообщение с
  контактами из карточки (в журнале вызов `showSupplierContacts`), в ответе бота нет масок
  «(скрыт)» и нет «видны только в CRM»;
- при собранном шорт-листе повторно «нужны вазы фарфоровые» - тот же список (в журнале
  `direct_tool_call`), цены и поставщики те же, что в первом ответе;
- договор с поставщиком, в названии которого опечатка в одну букву, - близкая карточка
  взята (реквизиты в документе не пустые), бот прямо пишет, какая карточка взята.

```bash
sudo docker logs --since 15m pragmatika-app-1 2>&1 \
  | grep -E 'direct_tool_call|showSupplierContacts|askManagerToChoose|tool_summary_' \
  | tail -40
```

Если в контактах «(скрыт)», шорт-лист пересказан с другими ценами без `direct_tool_call`, или
при опечатке реквизиты пустые и не сказано, какая карточка взята, - исправление не
подействовало: время и текст запроса - разработчику; откат по разделу 8 - по решению
владельца.

## 8. Откат к .27

```bash
ssh -t pragmatika-ru 'cd ~/patch-165 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` (и `.env` из копии `env-before-patch165`, патч его не
меняет; строка `MODEL_PRICES_FILE` остаётся), поднимает `app` на прежнем образе, проверяет
`/ready`, боты, образы и переменные прошлых патчей у `app`. Повторный `--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-165-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-165.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .27; закреплённая сумма
  сверена с настоящим lock пакета 164.
- Контакты кодом, повтор шорт-листа и близкая карточка проверены тестами на подменённой
  модели; живая проверка 7.2 - первая на бою с настоящей моделью.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
