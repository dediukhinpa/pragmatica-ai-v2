# Патч 137: профиль поставщика из Битрикс24 (часть B), сверка слитых карточек, виды

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения). Меняется
только РФ-сервер (`pragmatika-ru`). Шлюз (`pragmatika-gw`) не меняется.

Порядок:

1. Бэкап (шаг 2).
2. Патч 137 (шаг 3): новый `app`.
3. Проверка (шаг 4).
4. Соответствие слитых карточек на сервере (шаг 5).
5. Сверка 5е со слитыми карточками: пробный прогон с `--merged-map`, решение владельца,
   `--apply` (шаг 6).
6. Виды поставщиков эвристикой - только пустые (шаг 7).
7. Ночная сверка 5е - отдельно и только по решению владельца (шаг 8).

Шаги 5-8 патч не запускает. Ставится **только поверх боя после patch-136** (`images.lock`
`1.3.3-pragmatika.3`, сумма ключей `BAI_*` закреплена в патче, платформа 1.3.3). На боях после
patch-135, patch-134, patch-133, G9y или G10a патч откажет с кодом 3: сначала patch-136.

## 1. Что меняется

- Один образ: `app` (образ проекта `1.3.3-pragmatika.4`, та же платформа 1.3.3). Digest - в
  `images.lock` пакета. `documents`, `pseudonymizer`, `mask` и прочие образы остаются от
  patch-136 (код `services/` не менялся).
- В новом `app` - доработки части B: поля профиля поставщика из Битрикс24 (один контракт для
  чтения CRM и заполнения карточки), сверка 5е с учётом слитых карточек (`--merged-map`),
  эвристика видов. Подробно - RUNBOOK 5е и его подраздел «Слитые при чистке 26.11: файл
  соответствия» (сверка), RUNBOOK 5к (виды).
- В `/opt/pragmatika-v2/deploy` заменяется только `images.lock`. Миграций нет, новых переменных
  нет, `compose.project.yml` и `.env` прежние (три переменные patch-135 остаются как есть).
- Патч НЕ меняет: `.env` и секреты, `compose.yml`, `compose.project.yml`, `compat.env`, копию
  платформы, дерево миграций и базу, прочие сервисы, файл прав, шлюз. Сверку, виды и ночной
  проход патч не запускает и не включает: это шаги 5-8.
- `app` пересоздаётся один раз: `up -d --no-deps app`, без `down` и `--remove-orphans`.

## 2. Простой

Не замерялся: репетиции на стенде не было. Ориентир: ответы ботов недоступны 30-60 с на замену
`app`; весь запуск с проверками и выдержкой 2 мин - несколько минут. Ставить в нерабочее время.
Шаги 5-7 идут без простоя, но читают Битрикс24 и пишут в базу: их тоже лучше вне рабочих часов.

## 3. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит: у боевого
сервера нет входа в cr.yandex, он переносится архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-137 && tar -xzf "$R/patch-package.tgz" -C ~/patch-137 --strip-components=1
cd ~/patch-137 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.4
ls reference/                                        # 1.3.3-pragmatika.3 (бой после patch-136)
bash transfer-images-137.sh --images-tar "$R/patch137-images.tar"
```

`transfer-images-137.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-137` и пишет архив (600).
В конце печатает его sha256.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-137.tgz
scp "$R/patch137-images.tar" pragmatika-ru:~/patch137-images.tar
for pair in "$R/patch-package.tgz:patch-137.tgz" "$R/patch137-images.tar:patch137-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

Оба файла должны дать `ok`.

## 4. Шаг 1 на бою: бой после patch-136 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-137 && tar -xzf ~/patch-137.tgz -C ~/patch-137 --strip-components=1
cd ~/patch-137 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.3/images.lock) >/dev/null \
  && echo "бой после patch-136" || echo "НЕ после patch-136"
```

Ожидается `бой после patch-136`. Иначе дальше не идти: сначала patch-136 (его OWNER-RUNBOOK),
или прислать разработчику вывод
`sudo grep -E '^BAI_VERSION=' /opt/pragmatika-v2/deploy/images.lock`. Ту же проверку делает
`patch.sh` (и на `--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env`) и список контейнеров. Базу патч не трогает, копия
базы не нужна. Копия `.env` - на случай ручного разбора:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
sudo cp -a /opt/pragmatika-v2/deploy/.env "/root/backups/env-before-137-$T"
```

## 6. Шаг 3 на бою: патч 137 (preflight и применение)

```bash
cd ~/patch-137
I=/home/prag/patch137-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`:

- `состав пакета` - lock `1.3.3-pragmatika.4`, платформа 1.3.3 (не меняется), из файлов дерева
  только `images.lock`, миграций нет;
- `прежнее состояние` - `images.lock` боя по всем ключам `BAI_*` - lock patch-136;
- `боевые файлы compose` - равны эталону после patch-136 (предупреждение `комментарии в боевых
  файлах` допустимо: `compose.project.yml` отличается только комментариями, патч его не меняет);
- `переменные до замены` - флаги прошлых патчей и три переменные patch-135 у `app` есть
  (значения не печатаются);
- `конфигурация compose` - отличается от боевой только образом `app`;
- `канал MAX` - выключен; `ресурсы` - места хватает на бэкап.

Preflight откажет (код 3, бой не тронут), если бой не после patch-136 (lock, платформа, образы
`app` и `documents`, переменные patch-135 у `app`) - в сообщении «сначала patch-136»; патч уже
применён; боевые файлы compose правлены по существу; нет подписей, нового или прежнего образа
`app`; бой нездоров; мало диска или памяти; в пакете есть каталоги `deploy`, `migration` или
`db`.

Применение: бэкап `deploy` и списка контейнеров -> замена `images.lock` -> новый `app`.
Проверки: образ равен lock, переменные ПДн, флаги прошлых патчей и переменные patch-135 прежние
(по хэшам), канал MAX выключен, `/ready` и боты, `documents` здоров, маршруты стека, выдержка 2
минуты. Любой сбой - автооткат (`images.lock` из бэкапа, `app` на прежнем образе).

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 12) |

Где что лежит (домашний каталог `/root`):

- бэкап: `/root/backups/pragmatika-patch137-<время>` (700): `deploy/`, `containers-before.tsv`;
- каталог запуска: `/root/.pragmatika-cutover/patch-137-latest`;
- архив результата: `/root/patch137-<время>.tgz` - журнал и проверки, без секретов. Вернуть
  разработчику.

**Метку `:xfer-137` и прежний образ `app` на бою не удалять, `docker image prune` не
запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

1. Боту `prices` задать вопрос о цене - ответ приходит.
2. В журнале `app` после старта нет ошибок конфигурации.

Новые команды проверяются пробными прогонами шагов 5-6. Что-то не так - откат (раздел 12) и
архив результата разработчику. Шаги 5-8 - только после успешной проверки.

**Файлы из `/tmp` контейнера `app`** (файл соответствия, отчёты сверки, файл Word, если команда
его пишет) `docker cp` не видит: `/tmp` в `app` - tmpfs. Забирать так:

```bash
(umask 077 && docker exec pragmatika-app-1 cat <путь в контейнере> > ~/<файл>)
```

По той же причине файл соответствия пропадает при пересоздании `app`: шаги 5 и 6 делать подряд,
без перезапуска `app` между ними. Если `app` пересоздавался - повторить шаг 5.

## 8. Шаг 5: файл соответствия слитых карточек (на сервере)

Порядок, проверка чисел и коды выхода - RUNBOOK 5е, подраздел «Слитые при чистке 26.11: файл
соответствия». Выполняет владелец на сервере; дамп с сервера не выносится, на экране только
числа.

1. **Первый дамп** - `~/backup-pre-dedup-1126/db.dump`; сначала сверить его `.sha256`
   (`sha256sum -c`). Затем:

   ```bash
   PG="$(sudo docker ps -q --filter label=com.docker.compose.project=pragmatika \
     --filter label=com.docker.compose.service=postgres)"
   TABLES=(-t suppliers -t price_items -t supplier_contacts -t supplier_notes
     -t supplier_legal_entities)
   DUMP=/home/<пользователь>/backup-pre-dedup-1126/db.dump
   sudo sh -c "docker exec -i $PG pg_restore -a -f - ${TABLES[*]} <'$DUMP'" \
     | sudo docker exec -i pragmatika-app-1 bun run src/background-cli.ts crm-merged-map
   ```

   `-f -` обязателен: без `-d` и `-f` этот `pg_restore` отказывает (RUNBOOK 5е). Если
   `pg_restore` пишет «could not find block ID ... non-seekable», дамп читается не с начала:
   положить его в контейнер базы, прочитать оттуда и сразу убрать:

   ```bash
   sudo docker cp "$DUMP" "$PG":/tmp/pre-dedup.dump
   sudo sh -c "docker exec -i $PG pg_restore -a -f - ${TABLES[*]} /tmp/pre-dedup.dump" \
     | sudo docker exec -i pragmatika-app-1 bun run src/background-cli.ts crm-merged-map
   sudo docker exec "$PG" rm /tmp/pre-dedup.dump
   ```

2. **Второй дамп** до чистки (путь - у владельца) - та же команда с другим `DUMP`. Файл
   дописывается без дублей: одна строка на удалённую карточку.
3. **Проверка чисел** (без названий):

   ```bash
   sudo docker exec pragmatika-app-1 sh -c \
     'stat -c %a /tmp/crm-suppliers-sync/merged-map.tsv; \
      wc -l </tmp/crm-suppliers-sync/merged-map.tsv; \
      cut -f5 /tmp/crm-suppliers-sync/merged-map.tsv | sort | uniq -c'
   ```

   Ожидается `600`, строк не меньше «удалены» первого дампа (для чистки 26.11 - не меньше 63),
   «найдена» - до 57 (тестовые дают `no-remaining`). «Найдена» 0 при `price_items=0` - файл
   бесполезен: дальше не идти, сообщить разработке.

Итог - `/tmp/crm-suppliers-sync/merged-map.tsv` в контейнере `app` (права 600). Из контейнера
его не выносить.

## 9. Шаг 6: сверка 5е со слитыми карточками

Красная зона, выполняет владелец (или labops-ac после его «да»). Правила сверки - RUNBOOK 5е.
Флаги, кроме `--merged-map`, - как в RUNBOOK 5е, «Пробный проход».

1. **Пробный прогон** (ничего не пишет; на экране только счётчики):

   ```bash
   M=/tmp/crm-suppliers-sync/merged-map.tsv
   docker exec pragmatika-app-1 bun run src/background-cli.ts crm-suppliers-sync \
     --report /tmp/crm-suppliers-sync/report.json --merged-map "$M"
   T="$(date -u +%Y%m%dT%H%M%SZ)"
   for f in report.json report.txt report.docx; do
     (umask 077 && docker exec pragmatika-app-1 cat "/tmp/crm-suppliers-sync/$f" \
       > ~/"crm-sync-dry-$T-$f")
   done
   ```

   Отчёты (права 600) - владельцу, не в репозиторий и не в общий чат. Код 2 - прочитано не
   целиком или идёт другой проход: повторить. Каталог `/tmp/crm-suppliers-sync` до `--apply` не
   удалять: в нём файл соответствия.

   **Стоп перед `--apply`** (RUNBOOK 5е): в выводе `created` должно быть около 12, а
   `boundMerged` + `disputed` - около 18. Если `created` заметно больше 12, `--apply` не
   запускать: слитой компании нет в файле, и по ней появится дубль. Сначала разобрать лишние
   новые карточки по `report.docx` (раздел «новые»).
2. **Решение владельца** по отчёту пробного прогона и стоп-условию.
3. **Резервная копия базы** с проверкой `pg_restore --list` (как в 5к, шаг 2, без
   `CREATE TABLE`; имя файла `pragmatika-db-before-merged-$T.dump`). Без копии дальше не идти.
4. **Пробный прогон ещё раз - непосредственно перед `--apply`**, той же командой, и снова
   стоп-условие.
5. **`--apply`** (RUNBOOK 5е, «Проход с записью»):

   ```bash
   docker exec pragmatika-app-1 bun run src/background-cli.ts crm-suppliers-sync \
     --report /tmp/crm-suppliers-sync/report.json --merged-map "$M" --apply
   ```

   Отчёты забрать так же (`crm-sync-apply-$T-…`), затем убрать каталог:
   `docker exec pragmatika-app-1 rm -r /tmp/crm-suppliers-sync`.

## 10. Шаг 7: виды поставщиков - только пустые (RUNBOOK 5к)

Только после `--apply` шага 6 (RUNBOOK 5е): перенос ставит вид из анкеты Битрикс24, а
`supplier-kinds-backfill` - только карточкам, у которых он остался пуст; вид, указанный вручную,
не трогает. Красная зона: labops-ac после «да» владельца.

1. **Пробный прогон** (ничего не пишет, на экране только числа - владельцу):

   ```bash
   docker exec pragmatika-app-1 bun run src/supplier-kinds-backfill-cli.ts
   ```

2. **Решение владельца** по числам.
3. **Резервная копия** - ручной шаг владельца, как в 5к, шаг 2: дамп
   `pragmatika-db-before-kinds-$T.dump` с проверкой `pg_restore --list` и копия столбца видов.
   Имя копии: `supplier_kinds_before_1208`, а если такая таблица уже есть (виды ставили после
   patch-135) - `supplier_kinds_before_1208b`:

   ```bash
   PG="$(sudo docker ps -q --filter label=com.docker.compose.project=pragmatika \
     --filter label=com.docker.compose.service=postgres)"
   sudo docker exec "$PG" psql -U pragmatika pragmatika -Atc \
     "SELECT to_regclass('supplier_kinds_before_1208')"     # пусто - имени нет
   K=supplier_kinds_before_1208b                            # или ..._1208, если вывод пуст
   sudo docker exec "$PG" psql -U pragmatika pragmatika -c \
     "CREATE TABLE $K AS SELECT id, supplier_kinds FROM suppliers"
   ```

4. **`--apply`**:

   ```bash
   docker exec pragmatika-app-1 bun run src/supplier-kinds-backfill-cli.ts --apply
   ```

5. **Проверка.** Повторный пробный прогон: «Получат вид: 0».

Откат - по 5к, «Откат», с именем копии `$K`. `DROP TABLE` копии - красная зона владельца.

## 11. Шаг 8: ночная сверка 5е - по решению владельца

Отдельный пункт: включается только после явного «да» владельца, не в день патча по умолчанию.
Порядок и переменные - RUNBOOK 5е, «Включение ночного прохода»: копия `.env`, затем в `.env`
`CRM_SUPPLIERS_NIGHTLY_ENABLED=true` и `CRM_SUPPLIERS_REPORT_THREAD_ID`, при необходимости
`CRM_SUPPLIERS_NIGHTLY_HOUR`, и пересоздать `app`:

```bash
cd /opt/pragmatika-v2/deploy && sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

Выключение - `CRM_SUPPLIERS_NIGHTLY_ENABLED=false` и пересоздать `app` (5е, «Откат»). Патч эти
переменные не трогает.

## 12. Откат патча

```bash
ssh -t pragmatika-ru 'cd ~/patch-137 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` (побайтно, с прежними правами), поднимает `app` на прежнем
образе (patch-136), проверяет `/ready`, боты и образы. Шагов с базой нет, `.env` не трогается.
Повторный `--rollback` безопасен. Откат откажет (код 3), если после патча 137 на бой поставили
другой патч: тогда сначала откатить тот.

Записи шагов 6-7 откат патча не отменяет: сверка - только из копии базы шага 6 (5е, «Откат»),
виды - по 5к, «Откат». Откатывать их - до отката патча. Ночную сверку (шаг 8) выключить до
отката патча.

Если код 4: не запускать повторно вслепую. Прислать архив результата. Файлы до патча - в
каталоге бэкапа (`deploy/`), список контейнеров и образов - `containers-before.tsv`.

## 13. Что не проверено заранее

- Репетиции на стенде нет. Патч проверен только на заглушке docker
  (`tools/patch-137.test.sh`) и сборщике пакета (`tools/build-patch-137-package.test.sh`), не на
  настоящем Docker и не на бою.
- `crm-merged-map` на боевых дампах, сверка с `--merged-map` и эвристика видов на боевых данных
  не запускались; число карточек и время прохода неизвестны.
