# Патч 177, пакет .40: проверка спорных карточек моделью (выключена)

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`): образ `app` и `compose.project.yml`. База и шлюз
не меняются.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 177 (шаг 3): новый образ `app` и новая переменная `SUPPLIER_CARD_FIT_MODEL_ENABLED`
   (`false`). Строк `.env` и миграций нет.
3. Проверка (шаг 4): переменные у `app`, подбор поставщиков из базы работает как раньше.

Ставится **только поверх боя после patch-176** (`images.lock` `1.3.3-pragmatika.39`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-176 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.40`, собранный на той же основе `app-base` 1.3.4, что и .39. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_APP_BASE`
прежний. Пересоздаётся один сервис, `app`. Платформа не меняется (копия 1.3.4). Миграций нет,
база не меняется. Прочие образы (`documents`, `pseudonymizer` от patch-146, `mask` и остальные)
- из lock боя. Образ `documents` - от .39 (маршрут `/docx/remove-seal` в нём уже есть),
патч его не трогает: `documents` только проверяется на здоровье и маршруты.

Суть (в .40 есть и всё из .14-.39):

- **проверка спорных карточек моделью** при подборе поставщиков из базы: у записи карточки есть
  назначение или материал, а в позиции их нет - модель отвечает, тот ли это товар. Выкатывается
  **выключенной** (`SUPPLIER_CARD_FIT_MODEL_ENABLED=false`): подбор работает как в .39, лишних
  вызовов модели нет;
- доделки отката патча 176: команда `supplier-card-fill-cli.ts rollback` при сбое на отдельной
  карточке снимает остальные и в конце называет неснятые.

Файлы дерева: `images.lock` и `compose.project.yml` (одна строка -
`SUPPLIER_CARD_FIT_MODEL_ENABLED`, умолчание `false`). `.env` не меняется (патч всё равно делает
копию - `env-before-patch177`). Миграция 029 уже применена патчем 176, база не меняется.
Переменные `SUPPLIER_LIST_FILL_ENABLED` и `SUPPLIER_CARD_FILL_WRITE_ENABLED` остаются как есть.
До выкатки строки `SUPPLIER_CARD_FIT_MODEL_ENABLED=true` в `.env` быть не должно (preflight
откажет).

**Включать проверку решает владелец**, отдельно после выкатки. До этого надо знать:

- боевая модель на этой проверке **не мерена**: сколько лишних карточек она отсеет и сколько
  настоящих поставщиков потеряет, неизвестно;
- в запрос модели идут позиция и спорные записи карточки. Карточка с замеченными ПДн или
  названием фирмы не отправляется, но фильтр пропускает: имя с фамилией без отчества; адрес;
  название чужой фирмы без правовой формы; полную форму в косвенном падеже; название из 1-2
  знаков. Дальше запрос всё равно идёт через шлюз псевдонимизации.

Включение: строка `SUPPLIER_CARD_FIT_MODEL_ENABLED=true` в `.env` боя и пересоздание `app`;
выключение - убрать строку и пересоздать `app`.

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
mkdir ~/patch-177 && tar -xzf "$R/patch-package.tgz" -C ~/patch-177 --strip-components=1
cd ~/patch-177 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.40
ls reference/                                        # 1.3.3-pragmatika.39 (бой после patch-176)
bash transfer-images-177.sh --images-tar "$R/patch177-images.tar"
```

`transfer-images-177.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-177` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-177.tgz
scp "$R/patch177-images.tar" pragmatika-ru:~/patch177-images.tar
for pair in "$R/patch-package.tgz:patch-177.tgz" "$R/patch177-images.tar:patch177-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-176 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-177 && tar -xzf ~/patch-177.tgz -C ~/patch-177 --strip-components=1
cd ~/patch-177 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.39/images.lock) >/dev/null \
  && echo "бой после patch-176" || echo "НЕ после patch-176"
```

Ожидается `бой после patch-176`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch177`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-177-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-177-$T/"
sudo ls -l "/root/backups/before-177-$T"
```

## 6. Шаг 3 на бою: патч 177 (preflight и применение)

```bash
cd ~/patch-177
I=/home/prag/patch177-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.40`
меняет только `app`, платформа 1.3.4, `compose.project.yml` заменяется, строк `.env` нет);
`прежнее состояние` (lock patch-176); `боевые файлы compose`; `переменные до замены`
(переменные patch-135, 141, 144, 145, 147 у `app` есть); `конфигурация compose` (отличается от
боевой только образом `app` и переменной `SUPPLIER_CARD_FIT_MODEL_ENABLED=false`);
`канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-176 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `app` или меняет что-то кроме `app` (в том числе
`app-base`); нет подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `compose.project.yml` и `images.lock` -> новый `app`
(одно пересоздание).
Проверки: образ равен lock; `docker compose ... exec app printenv <ИМЯ>`:
`SUPPLIER_CARD_FIT_MODEL_ENABLED=false`, переменные прошлых патчей - прежние; переменные ПДн и флаги прошлых патчей прежние
(по хэшам); канал MAX выключен;
`/ready` и боты; `documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой - автооткат.

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 8) |

Бэкап: `/root/backups/pragmatika-patch177-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-177-latest`; архив результата `/root/patch177-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-177` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

```bash
sudo docker exec pragmatika-app-1 printenv MODEL_PRICES_FILE
sudo docker exec pragmatika-app-1 sh -c 'test -s "$MODEL_PRICES_FILE" && echo "таблица цен есть"'
for v in DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
  REPLY_REASONING_GUARD_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED CHAT_DRAFT_STREAMING \
  CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL \
  EMBEDDINGS_TIMEOUT_MS SUPPLIER_LIST_FILL_ENABLED SUPPLIER_CARD_FILL_WRITE_ENABLED \
  SUPPLIER_CARD_FIT_MODEL_ENABLED; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается `/app/project/src/model-prices.json` (строка `.env` patch-152), `таблица цен есть`;
прочие - как до патча
(строки `.env` .10: `reply`, `true`, `true`, `true`, `true`, `false`;
`CONTRACT_OFFER_KIND_MATCH=true`, список тредов целиком, `PSEUDONYMIZER_THREAD_PER_CALL=true`);
`EMBEDDINGS_TIMEOUT_MS` не меньше 60000 (пусто - умолчание платформы 60000, тоже годится).
Меньше 60000 - сказать разработчику до живой проверки 7.2. `SUPPLIER_LIST_FILL_ENABLED` -
`true` или значение строки `.env`, как до патча; так же `SUPPLIER_CARD_FILL_WRITE_ENABLED`;
`SUPPLIER_CARD_FIT_MODEL_ENABLED=false`.

### 7.2. Подбор поставщиков работает как раньше (выполняет связной)

На тестовом сотруднике; поставщикам ничего не отправлять (черновики писем не подтверждать).

1. «найди поставщиков <товар> в <город>» - выдача как в .39: поставщики базы и из интернета,
   пометки города.
2. Заявка с позицией из базы, «вышли шорт-лист» и «покажи ещё»: шорт-лист собирается, на обеих
   страницах поставщики есть.
3. В ответах бота за весь тест - без имён инструментов.

Подбор перестал отвечать или поставщики базы пропали - время и реплику разработчику; откат по
разделу 8 - по решению владельца.

## 8. Откат к .39

```bash
ssh -t pragmatika-ru 'cd ~/patch-177 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` и `compose.project.yml`, `.env` - из копии
`env-before-patch177` (патч его не меняет), поднимает `app` на прежнем образе, проверяет
`/ready`, боты, образы и переменные прошлых патчей у `app`. Повторный `--rollback` безопасен.
База патчем не менялась - откат её не трогает; записи из интернета в карточках не снимаются:
прежний `app` .39 пометки знает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-177-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-177.test.sh`),
  сборщике пакета и переносе образа. Стенд теста - синтетический lock .39; закреплённая сумма
  сверена с настоящим lock пакета 176.
- Проверка спорных карточек проверена тестами на синтетике; боевая модель не мерена. Пока
  выключатель `false`, она не вызывается.
- Живая проверка 7.2 - первая на бою.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
