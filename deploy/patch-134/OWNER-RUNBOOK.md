# Патч 134: платформа 1.3.3 (таблицы до 500 МБ)

Красная зона: все шаги на бою выполняет только владелец. Меняется только РФ-сервер
(`pragmatika-ru`). Шлюз (`pragmatika-gw`) не меняется.

Порядок: бэкап (шаг 2) -> патч 134 (шаг 3) -> проверка (шаг 4) -> новые переменные по разделу 5з
RUNBOOK (шаг 5). Ставится **только поверх боя после patch-133** (`images.lock`
`1.3.2-pragmatika.1`). На боях после G9y или G10a патч откажет с кодом 3: сначала patch-133.

## 1. Что меняется

- Два образа: `documents` и `app` (образы проекта `1.3.3-pragmatika.1` на основах выпуска
  платформы 1.3.3). Digest - в `images.lock` пакета. `pseudonymizer`, `mask` и прочие образы
  остаются от patch-133.
- В `/opt/pragmatika-v2/deploy` заменяются `images.lock`, `platform/PLATFORM-VERSION`,
  `platform/compose.base.yml` и `compose.project.yml`:
  - в `compose.base.yml` 1.3.3 у `app` и `documents` новые переменные таблиц до 500 МБ;
  - в `compose.project.yml` у `app` переменные `BITRIX24_MAX_TABLE_FILE_BYTES` и
    `B24_ATTACHMENT_MAX_TABLE_BYTES`.
- Все новые переменные по умолчанию дают прежнее поведение: канал и вложения принимают таблицы
  до прежних пределов, отправка через Диск выключена (`off`), очередь не меняет работу файлов до
  100 МиБ.
- Патч НЕ меняет: `.env` и секреты (новые переменные задаются потом, шаг 5), БД (миграций в
  переходе нет), `compose.yml`, `compat.env`, `pseudonymizer`, `mask`, `postgres` и прочие
  сервисы, файл прав, шлюз.
- Сервисы пересоздаются по одному: `up -d --no-deps`, без `down` и без `--remove-orphans`.
  Порядок: `documents` -> `app`. После каждого - ожидание здоровья и проверки.

## 2. Простой

Не замерялся: репетиции на стенде не было. Ориентир: ответы ботов недоступны по 30-60 с на
замену `documents` и `app`; весь запуск с проверками и выдержкой 2 мин - несколько минут.
Ставить в нерабочее время.

## 3. Шаг 0 на Fornex: пакет и образы

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образы в пакет не входят: у боевого
сервера нет входа в cr.yandex, они переносятся архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-134 && tar -xzf "$R/patch-package.tgz" -C ~/patch-134 --strip-components=1
cd ~/patch-134 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.1
ls reference/                                        # 1.3.2-pragmatika.1 (бой после patch-133)
bash transfer-images-134.sh --images-tar "$R/patch134-images.tar"
```

`transfer-images-134.sh` скачивает два образа (`app`, `documents`) по digest (вход в реестр
только во временный каталог настроек, ключ не печатается), ставит метку `:xfer-134` и пишет один
архив (600). В конце печатает его sha256.

Перенос и сверка (у `ssh` в цикле стоит `-n`, иначе цикл оборвётся после первого файла):

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-134.tgz
scp "$R/patch134-images.tar" pragmatika-ru:~/patch134-images.tar
for pair in "$R/patch-package.tgz:patch-134.tgz" "$R/patch134-images.tar:patch134-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

Оба файла должны дать `ok`.

## 4. Шаг 1 на бою: бой после patch-133 и переменные не заданы (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-134 && tar -xzf ~/patch-134.tgz -C ~/patch-134 --strip-components=1
cd ~/patch-134 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.2-pragmatika.1/images.lock) >/dev/null \
  && echo "бой после patch-133" || echo "НЕ после patch-133"
# Новые переменные в .env не заданы: печатаются только имена заданных, без значений.
V='BITRIX24_MAX_TABLE_FILE_BYTES|INTAKE_MAX_TOTAL_BYTES|INTAKE_LARGE_FILE_RETENTION_DAYS'
V+='|LARGE_FILE_BYTES|LARGE_FILE_MAX_CONCURRENT|BITRIX24_LARGE_UPLOAD_MODE'
V+='|BITRIX24_LARGE_UPLOAD_FOLDER_ID|DOCUMENTS_MAX_TABLE_UPLOAD_BYTES'
V+='|B24_ATTACHMENT_MAX_TABLE_BYTES'
sudo awk -F= -v re="^($V)\$" '$1 ~ re && $2 != "" { print "задано: " $1 }' \
  /opt/pragmatika-v2/deploy/.env
```

Ожидается `бой после patch-133` и ни одной строки `задано:`. `НЕ после patch-133` - дальше не
идти: сначала patch-133 (его OWNER-RUNBOOK), или прислать разработчику вывод
`sudo grep -E '^BAI_VERSION=' /opt/pragmatika-v2/deploy/images.lock`. Строка `задано:` -
закомментировать эту переменную в `.env` (шаг 2, после копии `.env`): её задают после патча
(шаг 5). Те же проверки делает `patch.sh` (в том числе на `--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env`) перед заменой и не трогает БД. Копии ниже - на случай
ручного разбора и для правки `.env` на шаге 5.

```bash
PG="$(sudo docker ps -q --filter label=com.docker.compose.project=pragmatika \
  --filter label=com.docker.compose.service=postgres)"
T="$(date -u +%Y%m%dT%H%M%SZ)"
sudo sh -c "umask 077 && docker exec $PG pg_dump -Fc -U pragmatika pragmatika \
  >/root/backups/pragmatika-db-before-134-$T.dump"
sudo sh -c "docker exec -i $PG pg_restore --list \
  </root/backups/pragmatika-db-before-134-$T.dump | tail -3"
sudo cp -a /opt/pragmatika-v2/deploy/.env "/root/backups/env-before-134-$T"
```

Если в `.env` заданы другие `POSTGRES_USER` или `POSTGRES_DB`, подставить их. Копия базы не
читается - дальше не идти.

## 6. Шаг 3 на бою: патч 134 (preflight и применение)

```bash
cd ~/patch-134
I=/home/prag/patch134-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образы из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

Загрузка образов из архива идёт уже на preflight и работающие контейнеры не затрагивает.

В выводе preflight должны быть строки `ok`:

- `состав пакета` - lock `1.3.3-pragmatika.1`, платформа 1.3.3, миграций нет;
- `прежнее состояние` - `images.lock` боя по всем ключам `BAI_*` - lock patch-133;
- `канал MAX` - выключен;
- `переменные таблиц` - новые переменные не заданы (значения не печатаются);
- `боевые файлы compose` - равны эталону после patch-133, прочие файлы копии платформы 1.3.2 и
  1.3.3 одинаковы;
- `конфигурация compose` - отличается от боевой только образами `documents` и `app`,
  `BAI_APP_BASE` и новыми переменными (их имена перечислены, значения - умолчания).

Предупреждение `комментарии в боевых файлах` допустимо: боевой `compose.project.yml` отличается
от эталона только комментариями, он всё равно заменяется, прежний - в бэкапе.

Preflight откажет (код 3, бой не тронут), если:

- бой не после patch-133: `images.lock` боя по ключам `BAI_*` не равен lock patch-133 (бой после
  G9y или G10a, чужой lock той же версии), платформа не 1.3.2, `app` или `documents` не на образах
  этого lock. В сообщении - «сначала patch-133»;
- патч уже применён (lock или платформа боя уже 1.3.3);
- в `.env`, `secrets.env` или `secrets.mask.env` задана новая переменная таблиц (названы только
  имена) или канал MAX включён;
- боевые `compose.yml`, `compat.env`, `compose.base.yml`, `compose.project.yml` правлены по
  существу;
- нет подписей, новых или прежних образов; в пакете есть каталоги `db` или `migration`;
- бой нездоров (`/ready`, боты, `documents`, пробы `documents`); переменных прошлых патчей у
  `app` или `documents` нет; мало диска или памяти.

Что делает применение: бэкап всего `deploy`, списка контейнеров и образов -> замена четырёх
файлов дерева -> `documents` -> `app`. Потом проверки: образы равны lock, переменные ПДн и флаги
прошлых патчей прежние (по хэшам), новые переменные у `app` и `documents` - умолчания, в новом
`app` канал MAX выключен, `/ready` и боты, пробы `documents`, маршруты стека, выдержка 2 минуты.
В конце - подсказка: какие переменные задать и где (раздел 5з RUNBOOK); значений нет.

Коды выхода:

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Где что лежит (пути для запуска через `sudo`, домашний каталог `/root`):

- бэкап: `/root/backups/pragmatika-patch134-<время>` (`deploy/`, `containers-before.tsv`),
  каталог 700;
- каталог запуска: `/root/.pragmatika-cutover/patch-134-latest`;
- архив результата: `/root/patch134-<время>.tgz` - журнал и проверки, без секретов. Вернуть
  разработчику.

**Метки `:xfer-134` и прежние образы на бою не удалять, `docker image prune` не запускать** до
конца срока отката.

## 7. Шаг 4: проверка после применения

Поведение прежнее, новые переменные ещё не заданы.

1. Боту `prices` задать вопрос о цене - ответ приходит.
2. Боту `documents` прислать небольшой `.xlsx` или `.docx` и попросить разбор - ответ приходит.
3. Таблица больше 100 МиБ (если есть под рукой) по-прежнему получает отказ канала с пределом.

Что-то не так - откат (раздел 9) и архив результата разработчику.

## 8. Шаг 5: новые переменные - по разделу 5з RUNBOOK

Патч `.env` не меняет. Переменные задаются по `docs/RUNBOOK.md`, раздел 5з «Таблицы до 500 МБ»,
«Порядок включения»: шаг 1 там - этот патч, дальше шаги 2-5 по одному, с проверкой после
каждого. Значения и проверки - там же, здесь они не повторяются. Перед каждой правкой - копия
`.env` (как в шаге 2). Откат переменных - там же («Откат»): закомментировать и пересоздать
сервис.

## 9. Откат патча

```bash
ssh -t pragmatika-ru 'cd ~/patch-134 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `PLATFORM-VERSION`, `compose.base.yml` и
`compose.project.yml` (побайтно, с прежними правами и владельцем), затем пересоздаёт `app` и
`documents` на прежних образах (patch-133) и проверяет `/ready`. Повторный `--rollback`
безопасен. `.env` откат не трогает: если новые переменные уже заданы (шаг 5), прежние файлы
compose их в сервисы не передают (поведение patch-133). Вернуть `.env` - из копии шага 2.

Откат откажет (код 3), если после патча 134 на бой поставили другой патч: тогда сначала откатить
тот.

Если код 4: не запускать повторно вслепую. Прислать архив результата. Файлы до патча - в
каталоге бэкапа (`deploy/`), список контейнеров и образов - `containers-before.tsv` там же.

## 10. Что не проверено заранее

- Репетиции на стенде нет: патч проверен только на заглушке docker (`tools/patch-134.test.sh`) и
  сборщике пакета (`tools/build-patch-134-package.test.sh`), не на настоящем Docker и не на бою.
- Выпуска 1.3.3 на момент написания нет: digest, lock выпуска и копия платформы попадают в пакет
  только при сборке; проверки сборщика и патча написаны по ветке платформы
  `feature/large-table-files`.
- Память `documents` и `app` на таблицах 500 МБ не замерялась (план п.8, «Замер памяти»):
  `mem_limit` патч не меняет.
