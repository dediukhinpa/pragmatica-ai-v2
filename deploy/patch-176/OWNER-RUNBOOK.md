# Патч 176, пакет .39: найденное в интернете - в карточки поставщиков с пометкой

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`): образ `app`, `compose.project.yml` и база приложения
(миграция 029). Шлюз не меняется.

Порядок:

1. Бэкап (шаг 2): `.env`, файлы compose; копию базы патч снимает сам.
2. Патч 176 (шаг 3): миграция `app/029`, затем новый образ `app` и новая переменная
   `SUPPLIER_CARD_FILL_WRITE_ENABLED`. Строк `.env` нет.
3. Проверка (шаг 4): переменные у `app`, запись из интернета в карточки с пометкой.

Ставится **только поверх боя после patch-175** (`images.lock` `1.3.3-pragmatika.38`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-175 (а до него patch-146).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.39`, собранный на той же основе `app-base` 1.3.4, что и .38. В
`images.lock` меняется один ключ образа - `BAI_IMAGE_APP` (и `BAI_VERSION`). Пересоздаётся один
сервис, `app`. Платформа не меняется (копия 1.3.4). Прочие образы (`documents`,
`pseudonymizer` от patch-146, `mask` и остальные) - из lock боя.

Суть (в .39 есть и всё из .14-.38):

- дозаполнение списка поставщиков (файл карточек шорт-листа, досье) теперь не только
  показывает найденное в интернете, но и пишет телефон, почту, сайт и срок в ПУСТЫЕ поля
  карточки с пометкой «из интернета, не проверено», адресом страницы и датой; заполненное не
  меняется, реквизиты не пишутся;
- пишется только надёжное: сайт - если на его страницах ИНН карточки; телефон, почта, срок - со
  страниц на сайте карточки; сайт другой карточки, площадки и порталы не берутся;
- такой контакт не становится адресом письма и не идёт в договор, пока сотрудник не поправит
  его в карточке; пометка видна в карточке, выгрузке, шорт-листе, сравнении и досье; повторная
  загрузка выгрузки не делает значение проверенным;
- номера служб доставки, надзора и сервисов звонков из подвала сайта и сроки третьих лиц
  (партнёра, чужого завода) поставщику не приписываются.

**Миграция `app/029`**: столбец `suppliers.web_marks` (пометки у сайта и срока), добавляется
пустым, данные карточек не меняет. Без него новый `app` не читает карточки, поэтому сначала
миграция, потом замена; при сбое миграции `app` не меняется.

Файлы дерева: `images.lock` и `compose.project.yml` (одна строка -
`SUPPLIER_CARD_FILL_WRITE_ENABLED`, умолчание `true`); в дерево миграций боя кладутся
`db/app/029_supplier_web_marks.sql` и `db/app/rollback/029_down.sql`. `.env` не меняется (патч
всё равно делает копию - `env-before-patch176`).

**Выключатель записи**: строка `SUPPLIER_CARD_FILL_WRITE_ENABLED=false` в `.env` боя и
пересоздание `app` - найденное только показывается. До выкатки такой строки быть не должно
(preflight откажет). `SUPPLIER_LIST_FILL_ENABLED=false` выключает и дозаполнение, и запись.

Не меняется: строки `.env` и переменные прошлых патчей у `app` - patch-141, patch-144,
patch-145 (`CONTRACT_OFFER_KIND_MATCH`, `MODEL_DIRECT_ROUTE_THREADS`,
`PSEUDONYMIZER_THREAD_PER_CALL`), patch-147 (`DOCUMENTS_FILL_REPORT_MODE`,
`SUPPLIER_DIGEST_AGENTIC`, `SUPPLIER_DIGEST_SHORTLIST`, `REPLY_REASONING_GUARD_ENABLED`,
`STEP_TEXT_ALL_AGENTS_ENABLED`, `CHAT_DRAFT_STREAMING`); флаги псевдонимизатора patch-146.
После замены `app` патч проверяет, что значения прежние (по хэшам и `printenv`), иначе
автооткат.

## 2. Простой

Миграция добавляет пустой столбец (секунды, прежний `app` работает). Затем одно
пересоздание `app`: 30-60 с бот не отвечает. Весь запуск с проверками и выдержкой 2 мин -
несколько минут.

## 3. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит: у боевого
сервера нет входа в cr.yandex, он переносится архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-176 && tar -xzf "$R/patch-package.tgz" -C ~/patch-176 --strip-components=1
cd ~/patch-176 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.39
ls reference/                                        # 1.3.3-pragmatika.38 (бой после patch-175)
bash transfer-images-176.sh --images-tar "$R/patch176-images.tar"
```

`transfer-images-176.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-176` и пишет архив (600).
В конце печатает его sha256. `app-base` не переносится: он не меняется и нужен только для
сборки `app`, контейнеры из него не запускаются, `patch.sh` его наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-176.tgz
scp "$R/patch176-images.tar" pragmatika-ru:~/patch176-images.tar
for pair in "$R/patch-package.tgz:patch-176.tgz" "$R/patch176-images.tar:patch176-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-175 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-176 && tar -xzf ~/patch-176.tgz -C ~/patch-176 --strip-components=1
cd ~/patch-176 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.38/images.lock) >/dev/null \
  && echo "бой после patch-175" || echo "НЕ после patch-175"
```

Ожидается `бой после patch-175`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch176`), файлы миграции и список контейнеров и снимает копию базы приложения
`db-before-176.dump` (`pg_dump -Fc`, проверка `pg_restore --list`). Своя копия файлов:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-176-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-176-$T/"
sudo ls -l "/root/backups/before-176-$T"
```

## 6. Шаг 3 на бою: патч 176 (preflight и применение)

```bash
cd ~/patch-176
I=/home/prag/patch176-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.39`,
платформа 1.3.4, `compose.project.yml` заменяется, строк `.env` нет, миграция
`app/029_supplier_web_marks`); `прежнее состояние` (lock patch-175); `боевые файлы compose`;
`переменные до замены`; `база и миграции` (ожидающих нет, 029 не применена); `конфигурация
compose` (отличается от боевой только образом `app` и переменной
`SUPPLIER_CARD_FILL_WRITE_ENABLED=true`); `план миграций` (на примерке ровно 029); `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-175 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; 029 уже применена или её
файлы лежат в дереве миграций боя; `migrate --plan` боя не пуст; боевые файлы compose правлены
по существу; в `.env` `SUPPLIER_CARD_FILL_WRITE_ENABLED` не `true`; lock пакета не меняет `app`
или меняет что-то кроме `app`; нет подписей, нового или прежнего образа `app`; бой нездоров;
мало диска (с учётом копий базы) или памяти.

Применение: бэкап и копия базы -> файлы миграции -> `migrate --plan` -> `migrate` -> копия
`.env` -> `compose.project.yml` и `images.lock` -> новый `app` (одно пересоздание).
Проверки: план миграций пуст; образ равен lock; `docker compose ... exec app printenv <ИМЯ>`:
`SUPPLIER_CARD_FILL_WRITE_ENABLED=true`, переменные прошлых патчей прежние; переменные ПДн (по
хэшам); канал MAX выключен; `/ready` и боты; `documents` здоров; маршруты стека; выдержка
2 минуты. Любой сбой - автооткат (раздел 8 - что он делает).

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 8) |

Бэкап: `/root/backups/pragmatika-patch176-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-176-latest`; архив результата `/root/patch176-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-176` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

```bash
sudo docker exec pragmatika-app-1 printenv MODEL_PRICES_FILE
sudo docker exec pragmatika-app-1 sh -c 'test -s "$MODEL_PRICES_FILE" && echo "таблица цен есть"'
for v in DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
  REPLY_REASONING_GUARD_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED CHAT_DRAFT_STREAMING \
  CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL \
  EMBEDDINGS_TIMEOUT_MS SUPPLIER_LIST_FILL_ENABLED SUPPLIER_CARD_FILL_WRITE_ENABLED; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается `/app/project/src/model-prices.json` (строка `.env` patch-152), `таблица цен есть`;
прочие - как до патча
(строки `.env` .10: `reply`, `true`, `true`, `true`, `true`, `false`;
`CONTRACT_OFFER_KIND_MATCH=true`, список тредов целиком, `PSEUDONYMIZER_THREAD_PER_CALL=true`);
`EMBEDDINGS_TIMEOUT_MS` не меньше 60000 (пусто - умолчание платформы 60000, тоже годится).
Меньше 60000 - сказать разработчику до живой проверки 7.2. `SUPPLIER_LIST_FILL_ENABLED` -
`true` или значение строки `.env`, как до патча; `SUPPLIER_CARD_FILL_WRITE_ENABLED=true`.

### 7.2. Запись из интернета в карточки (выполняет связной)

На тестовом сотруднике; **писем поставщикам не отправлять** (черновики не подтверждать). Запись
идёт в настоящие карточки базы - это и есть новое поведение; записанное тестом снимается
командой ниже.

1. Заявка на товар, где в шорт-листе есть поставщики базы без телефона, почты или сайта;
   «вышли карточки файлом» (или досье). В ответе - строка «Найденное в интернете записано в
   карточки у N из M поставщиков» или «не записано» с причинами в файле.
2. Открыть карточку поставщика, которому записано: значение с пометкой «из интернета, не
   проверено», у контакта - адрес страницы и дата; по ссылке убедиться, что номер или почта
   принадлежат самой фирме (выборочно по трём), а не службе доставки или чужому сайту.
3. Поля, заполненные раньше, не изменились. Выгрузка карточки показывает пометку.
4. Просьба подготовить запрос такому поставщику: непроверенная почта адресатом не становится.
   Письмо не отправлять.
5. В ответах бота за весь тест - без имён инструментов.

Посмотреть и снять записанное тестом (подставить время начала теста, UTC):

```bash
sudo docker exec pragmatika-app-1 bun run src/supplier-card-fill-cli.ts list --since <время>
sudo docker exec pragmatika-app-1 bun run src/supplier-card-fill-cli.ts rollback --since <время>
sudo docker exec pragmatika-app-1 bun run src/supplier-card-fill-cli.ts rollback --since <время> \
  --apply
```

`rollback` без `--apply` - пробный проход. Поле, которое после записи изменил человек, не
трогается. Если чужой контакт записан как свой или заполненное раньше изменилось - выключатель
записи (раздел 1), время и реплику разработчику; откат по разделу 8 - по решению владельца.

## 8. Откат к .38

```bash
ssh -t pragmatika-ru 'cd ~/patch-176 && sudo bash patch.sh --rollback'
```

Прежний `app` считает записанные из интернета контакты проверенными, поэтому откат (и
автооткат после запуска нового `app`) идёт так: остановка `app` -> новым образом
`supplier-card-fill-cli.ts rollback --since <время запуска нового app> --apply` (снимаются ВСЕ
записи из интернета с этого времени; отчёт `card-fill-rollback-*.txt` в каталоге бэкапа) ->
`images.lock`, `compose.project.yml`, `.env` из бэкапа -> копия базы, обратная миграция
`029_down` одной транзакцией, файлы 029 из дерева боя убираются -> `app` на прежнем образе,
проверки `/ready`, ботов, образов и переменных. Повторный `--rollback` безопасен. Обратная миграция ждёт чужую блокировку не больше 30 с (как и
прямая в раннере `migrate`), затем откат кончается кодом 4 - повторить позже.

Сбой на отдельной карточке снятие не прерывает: остальные снимаются, в конце отчёта - строка
«НЕ СНЯТО записей» с перечнем (id поставщика и поле, без значений), команда даёт ненулевой код.

**Код 4 и строка «записи из интернета в карточках НЕ сняты»**: прежний `app` поднят, столбец
029 оставлен. Повторить `sudo bash patch.sh --rollback` - он снова снимет записи и уберёт
миграцию. Не выходит - выключать ничего не нужно (прежний образ в карточки не пишет), но до
снятия записей не готовить писем новым поставщикам; архив результата - разработчику.

Без `patch.sh` (порядок строгий: сначала снять записи, пока в `images.lock` новый образ):

```bash
S="$(sudo sed -n 's/^APP_UP_AT=//p' /root/.pragmatika-cutover/patch-176-latest/state.env)"
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-176-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh stop app
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh run --rm --no-deps -T app \
  bun run src/supplier-card-fill-cli.ts rollback --since "$S" --apply   # обязано дать код 0
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

Столбец 029 при таком откате остаётся - прежний образ его не читает.

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker, в том числе миграция, копии базы
  и снятие записей (`tools/patch-176.test.sh`), сборщике пакета и переносе образа. Стенд
  теста - синтетический lock .38; закреплённая сумма сверена с настоящим lock пакета 175.
- Запуск `supplier-card-fill-cli.ts` через `compose run` на настоящем Docker не проверялся.
- Миграция 029 и `029_down` проверены на временном локальном Postgres 16 поверх схемы .38
  (все миграции до 028): `--plan`, применение, повтор, откат одной транзакцией, повтор отката;
  CLI `rollback --apply` и `list` на этой схеме без записей отработали. На копии боевой базы с
  данными миграция не прогонялась.
- Отбор контактов и сроков проверен тестами на синтетике, на настоящих сайтах после правок не
  замерялся. Название службы без слова о её виде («СДЭК: 8-800…») не отсеивается. Живая
  проверка 7.2 - первая на бою.
- Сбой отката (код 4): журнал из архива результата и раздел 8.
