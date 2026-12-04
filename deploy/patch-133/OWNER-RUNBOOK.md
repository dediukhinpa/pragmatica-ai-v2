# Патч 133: платформа 1.3.2 (labops-pii 1.3.3) и выкатка 5ж

Красная зона: запускает только владелец. Меняется только РФ-сервер (`pragmatika-ru`).

**Шлюз (`pragmatika-gw`) не меняется: шлюз обновлён 02.12 (9z, labops-pii 1.3.3).** Шага
шлюза в патче нет. Необязательная сверка версии на шлюзе, только чтение:

```bash
ssh -t pragmatika-gw
GUARD="$(sudo docker ps -q --filter label=com.docker.compose.project=pragmatika-gateway \
  --filter label=com.docker.compose.service=pii-guard)"
sudo docker exec "$GUARD" python -c 'import labops_pii; print(labops_pii.__version__)'
```

Ожидается `1.3.3`. Другая версия: патч на РФ-сервер не ставить, сказать разработчику.

## 1. Что меняется

- Четыре образа: `pseudonymizer`, `mask`, `documents`, `app` (образы проекта
  `1.3.2-pragmatika.1`). Digest - в `images.lock` пакета. В `pseudonymizer` и `mask`
  вендоренная labops-pii 1.3.3: лицо в разных падежах («Кузнецова Марина Олеговна»,
  «Кузнецову Марину») получает один токен, фраза реестра Минпромторга больше не считается
  адресом.
- В `/opt/pragmatika-v2/deploy` заменяются `images.lock`, `platform/PLATFORM-VERSION`,
  `platform/compose.base.yml` и `compose.project.yml`:
  - в `compose.base.yml` 1.3.2 у app пять переменных канала MAX. Канал не включается: токена в
    `.env` нет, умолчания его выключают;
  - в `compose.project.yml` шестнадцать переменных app выкатки 5ж (раздел 5ж.5 RUNBOOK).
- Файл прав `/etc/pragmatika/access/access-policy.json` заменяется новым (ваш файл,
  `--access-policy`). Ставится непосредственно перед новым app.
- Патч НЕ меняет: `.env` и секреты (переменные 5ж вы задаёте сами до запуска, шаг 3), БД
  (миграцию 027 вы применяете до запуска, шаг 2), `compose.yml`, `compat.env`, postgres и прочие
  сервисы, шлюз.
- Сервисы пересоздаются по одному: `up -d --no-deps`, без `down`, без `--remove-orphans`. Порядок:
  `pseudonymizer` -> `mask` -> `documents` -> файл прав -> `app`. После каждого - ожидание
  здоровья и проверки. Если `mask` сейчас не запущен, патч его не запускает.
- Том псевдонимизатора: перед заменой `pseudonymizer` останавливается, том архивируется и архив
  проверяется (распаковка и `integrity_check`).

## 2. Простой

Не замерялся: репетиции на стенде не было. Ориентир:

| Что | Недоступно |
|---|---|
| архив тома и замена `pseudonymizer` | ходы ботов, которым нужна модель, получают отказ |
| замена `documents` и `app` | ответы ботов, по 30-60 с на сервис |
| весь запуск | бэкап, проверки, выдержка 2 мин |

Ставить в нерабочее время.

## 3. Шаг 0 на Fornex: пакет и образы

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образы в пакет не входят: у
боевого сервера нет входа в cr.yandex, они переносятся архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-133 && tar -xzf "$R/patch-package.tgz" -C ~/patch-133 --strip-components=1
cd ~/patch-133 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.2-pragmatika.1
ls reference/                                        # варианты прежнего состояния боя
bash transfer-images-133.sh --images-tar "$R/patch133-images.tar"
```

`transfer-images-133.sh` скачивает четыре образа по digest (вход в реестр только во временный
каталог настроек, ключ не печатается), ставит метку `:xfer-133` и пишет один архив (600). В
конце печатает его sha256.

Перенос и сверка (у `ssh` в цикле стоит `-n`, иначе цикл оборвётся после первого файла):

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-133.tgz
scp "$R/patch133-images.tar" pragmatika-ru:~/patch133-images.tar
for pair in "$R/patch-package.tgz:patch-133.tgz" "$R/patch133-images.tar:patch133-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

Оба файла должны дать `ok`.

## 4. Шаг 1 на бою: какой вариант прежнего состояния (только чтение)

Неизвестно, что сейчас на бою: состояние после G9y (`1.1.13-pragmatika.2`) или после G10a
(`1.1.13-pragmatika.3`). В пакете оба варианта. Сверить `images.lock` боя с обоими (ключи
`BAI_*`, порядок строк и комментарии не важны). Ничего не меняется.

```bash
ssh -t pragmatika-ru
mkdir ~/patch-133 && tar -xzf ~/patch-133.tgz -C ~/patch-133 --strip-components=1
cd ~/patch-133 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
for v in reference/*/; do
  if diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
    <(keys <"$v/images.lock") >/dev/null; then
    echo "совпал вариант ${v#reference/}"
  else
    echo "не совпал ${v#reference/}"
  fi
done
```

Ожидается ровно одна строка `совпал вариант ...`. Если не совпал ни один, дальше не идти:
прислать разработчику вывод `sudo grep -E '^BAI_VERSION=' /opt/pragmatika-v2/deploy/images.lock`.
Ту же сверку делает `patch.sh` (в том числе на `--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: миграция 027 (до патча)

Новый app сразу читает и пишет новые столбцы, поэтому миграция идёт раньше. Она только
добавляет пустые столбцы и не меняет данные, прежний app с ней работает (раздел 5ж.3 RUNBOOK).
Патч её не применяет, а проверяет, что она есть (запрос только на чтение). Откат патча её не
трогает.

1. Копия базы и проверка, что она читается. Без копии дальше не идти.

   ```bash
   PG="$(sudo docker ps -q --filter label=com.docker.compose.project=pragmatika \
     --filter label=com.docker.compose.service=postgres)"
   T="$(date -u +%Y%m%dT%H%M%SZ)"
   sudo sh -c "umask 077 && docker exec $PG pg_dump -Fc -U pragmatika pragmatika \
     >/root/backups/pragmatika-db-before-133-$T.dump"
   sudo sh -c "docker exec -i $PG pg_restore --list \
     </root/backups/pragmatika-db-before-133-$T.dump | tail -3"
   ```

   Если в `.env` заданы другие `POSTGRES_USER` или `POSTGRES_DB`, подставить их.

2. Файлы миграции из пакета - в дерево миграций боя. Права и владелец - как у соседнего файла.

   ```bash
   D=/opt/pragmatika-v2/db/app
   sudo cp -n ~/patch-133/migration/app/027_supplier_types_places_offerings.sql "$D/"
   sudo cp -n ~/patch-133/migration/app/rollback/027_down.sql "$D/rollback/"
   for f in "$D/027_supplier_types_places_offerings.sql" "$D/rollback/027_down.sql"; do
     sudo chown --reference="$D/026_knowledge_scope_compat.sql" "$f"
     sudo chmod --reference="$D/026_knowledge_scope_compat.sql" "$f"
   done
   ```

3. План (только чтение) и применение. Тот же compose, что у стека:

   ```bash
   cd /opt/pragmatika-v2/deploy
   sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh --profile tools run --rm --no-deps -T migrate --plan \
     | grep -E '^pending '
   ```

   Ожидается ровно одна строка `pending app/027_supplier_types_places_offerings`. Есть что-то
   ещё или строки нет - остановиться, прислать вывод разработчику. Если всё так:

   ```bash
   sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh --profile tools run --rm --no-deps -T migrate \
     | tail -3
   sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh --profile tools run --rm --no-deps -T migrate --plan \
     | grep -cE '^pending '                         # ожидается 0
   ```

## 6. Шаг 3 на бою: `.env` по разделу 5ж.5 и новый файл прав

1. Копия `.env` до правки (патч копирует `.env` уже после неё, а откат патча `.env` не
   возвращает):

   ```bash
   sudo cp -a /opt/pragmatika-v2/deploy/.env "/root/backups/env-before-133-$(date -u +%FT%H%M)"
   ```

2. Правка `.env` (`sudoedit /opt/pragmatika-v2/deploy/.env`), раздел 5ж.5 RUNBOOK. Работающий
   app её не видит до пересоздания: до патча ничего не меняется.

   | Переменная | Значение |
   |---|---|
   | `PRICE_RESPONSIBLE_THREAD_ID` | `prices/<id руководителя закупок>` (сверить на портале, 5ж.5) |
   | `DOCUMENTS_SPECS_FORMS_ENABLED` | `true` |
   | `SUPPLIER_DIGEST_ENABLED` | `true` |
   | `WEB_INDUSTRY_SITES_ENABLED` | `true` |
   | `SHORTLIST_WEB_DETAILS_ENABLED` | `true` |
   | `WEB_INDUSTRY_SITES` | не задавать (или пусто) |
   | `SUPPLIER_CONTACTS_AUTOSAVE_ENABLED` | не задавать или `false`; НЕ `true` до решения юриста |
   | `CRM_SUPPLIERS_NIGHTLY_ENABLED` | по разделу 5е (патч не проверяет) |

   Условия включения сводки, отраслевых сайтов и спецификаций (`SUPPLIER_CARDS_ENABLED`,
   `WEB_SEARCH_MODEL_ENABLED`, вид `contract` и др.) - в разделе 5ж RUNBOOK. Патч их не
   проверяет.

3. Новый файл прав - по разделу 5а: взять действующий файл и дополнить, целиком НЕ заменять.
   Обязательно правило `prices.write_base` у бота `prices`: без него новый app закроет запись
   цен из чата всем. Положить, например, в `/home/prag/access-policy.new.json`, права 600.
   Проверка, что файл читается как JSON (содержимое не печатается):

   ```bash
   python3 -m json.tool </home/prag/access-policy.new.json >/dev/null && echo "JSON ok"
   ```

   Действующий файл не трогать: патч сохранит его в бэкап и поставит новый сам (временный файл в
   том же каталоге и `mv`, права и владелец прежние) прямо перед новым app. Новый файл со старым
   app не даёт ему стартовать, поэтому заранее ставить нельзя.

## 7. Шаг 4 на бою: preflight и применение

```bash
cd ~/patch-133
P=/home/prag/access-policy.new.json
I=/home/prag/patch133-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образы из архива, ожидается код 0
sudo bash patch.sh --preflight-only --access-policy "$P" --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --access-policy "$P" --images-tar "$I"; echo "код $?"
```

Загрузка образов из архива идёт уже на preflight и работающие контейнеры не затрагивает.

В выводе preflight должны быть строки `ok`:

- `вариант прежнего состояния` - какой из двух вариантов совпал;
- `канал MAX` - выключен;
- `миграция 027`;
- `переменные 5ж` (значения не печатаются);
- `файл прав` - JSON читается, `prices.write_base` у бота `prices` есть, куда будет поставлен
  (содержимое не печатается);
- `labops-pii в новом образе pseudonymizer` и `... mask` - `version=1.3.3 registry=clean
  control=found`;
- `конфигурация compose` - отличается от боевой только образами, `BAI_APP_BASE`, переменными MAX
  и шестнадцатью переменными app 5ж.

Предупреждение `комментарии в боевых файлах` допустимо: боевой `compose.project.yml` отличается
от эталона только комментариями, он всё равно заменяется, прежний - в бэкапе.

Preflight откажет (код 3, бой не тронут), если:

- `images.lock` боя не совпал ни с одним вариантом пакета (в сообщении - различия с каждым),
  платформа не 1.1.13, app или documents не на digest совпавшего варианта;
- патч уже применён;
- канал MAX включён: в `.env`, `secrets.env` или `secrets.mask.env` задан непустой
  `MAX_BOT_TOKEN` или `MAX_ALLOWED_USER_IDS`;
- миграция 027 не применена (шаг 2) или не удалось её проверить;
- `.env` не по разделу 5ж.5 (названы только имена переменных);
- нет `--access-policy`, файл не JSON или в нём нет `prices.write_base` у бота `prices`;
  `ACCESS_POLICY_FILE` или каталог прав в `.env` не те, что у работающего app; нет действующего
  файла прав;
- боевые `compose.yml`, `compat.env`, `compose.base.yml`, `compose.project.yml` правлены по
  существу;
- нет подписей, новых или прежних образов; в новых `pseudonymizer`/`mask` не labops-pii 1.3.3;
- бой нездоров (`/ready`, боты, `pseudonymizer`, `documents`); переменных прошлых патчей у app
  или documents нет; мало диска или памяти.

Что делает применение: бэкап всего `deploy`, действующего файла прав, списка контейнеров и
образов -> стоп `pseudonymizer`, архив тома -> замена четырёх файлов дерева -> `pseudonymizer`
(проверка labops-pii и проба склейки ФИО в служебном треде `patch-133-probe`) -> `mask` ->
`documents` -> новый файл прав -> `app`. Потом проверки: образы равны lock, переменные ПДн и
флаги прошлых патчей прежние (по хэшам), в новом app канал MAX выключен и переменные 5ж как в
`.env`, новый файл прав на месте, `/ready` и боты, пробы documents, маршруты стека (в том числе
новые ручки documents), выдержка 2 минуты.

Коды выхода:

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов (например, нет `--access-policy`) |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Где что лежит (пути для запуска через `sudo`, домашний каталог `/root`):

- бэкап: `/root/backups/pragmatika-patch133-<время>` (`deploy/`, `access-policy.before.json`,
  `containers-before.tsv`, архив тома `pseudonymizer-data.tgz`). Каталог 700: в копии файла прав
  id сотрудников;
- каталог запуска: `/root/.pragmatika-cutover/patch-133-latest`;
- архив результата: `/root/patch133-<время>.tgz` - журнал и проверки, без секретов, без
  содержимого файла прав. Вернуть разработчику.

**Метки `:xfer-133` и прежние образы на бою не удалять, `docker image prune` не запускать** до
конца срока отката.

## 8. Проверка после применения

1. Боту `prices` задать вопрос о цене - ответ приходит; запись цен из чата у сотрудника с
   правом `prices.write_base` проходит.
2. Боту `documents` прислать договор .doc или .docx и попросить спецификацию или форму
   (раздел 5ж RUNBOOK, «Спецификации и формы»).
3. Первые сутки - расход сводки и отраслевых сайтов (раздел 5ж RUNBOOK).

## 9. Откат

```bash
ssh -t pragmatika-ru 'cd ~/patch-133 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `PLATFORM-VERSION`, `compose.base.yml`,
`compose.project.yml` и файл прав (побайтно, с прежними правами и владельцем, ДО возврата
прежнего app), затем пересоздаёт `app`, `documents`, `mask`, `pseudonymizer` на прежних
образах и проверяет `/ready`. Повторный `--rollback` безопасен.

Откат НЕ трогает:

- миграцию 027: прежний app с ней работает;
- `.env`: переменные 5ж прежний `compose.project.yml` в app не передаёт, кроме
  `PRICE_RESPONSIBLE_THREAD_ID` - прежний app получит новое значение. Вернуть прежнее - из копии
  шага 3 и `HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app`;
- том псевдонимизатора. Вернуть его к состоянию до патча (ЗАПИСИ ПОСЛЕ БЭКАПА ТЕРЯЮТСЯ) - только
  отдельным режимом, после отката:

  ```bash
  sudo bash patch.sh --restore-pseudonymizer-volume
  ```

Откат откажет (код 3), если после патча 133 на бой поставили другой патч: тогда сначала откатить
тот.

Если код 4: не запускать повторно вслепую. Прислать архив результата. Файлы до патча - в
каталоге бэкапа (`deploy/`, `access-policy.before.json`), список контейнеров и образов -
`containers-before.tsv` там же.

## 10. Что не проверено заранее

- Репетиции на стенде нет: патч проверен только на заглушке docker (`tools/patch-133.test.sh`) и
  сборщике пакета, не на настоящем Docker и не на бою.
- Работа labops-pii 1.3.3 (склейка ФИО, фраза реестра) проверена на самой библиотеке; в образах
  `1.3.2-pragmatika.1` - только проверками самого патча (preflight и после замены).
- Команды шага 2 (миграция через `hotfix/dc-v2.sh`) на бою этим патчем не запускались.
- Перенос архива образов на бой и поиск образа по digest после `docker load` (на прошлых
  патчах работало).
