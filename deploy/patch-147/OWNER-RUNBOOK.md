# Патч 147, пакет .10a: поиск поставщиков -> шорт-лист, шаблоны, сводка сайтов, реестр ч.1

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только образ `app`. Шлюз не меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 147 (шаг 3): новый образ `app`, `compose.project.yml` с новыми переменными, строки `.env`
   раздела 3.
3. Проверка (шаг 4): переменные у `app`, живой бот.

Ставится **только поверх боя после patch-145** (`images.lock` `1.3.3-pragmatika.9`, сумма
ключей `BAI_*` закреплена в патче, платформа 1.3.3). На других боях патч откажет с кодом 3:
сначала patch-145.

### Следующие пакеты

Порядок выкаток: .10a (этот runbook, `1.3.3-pragmatika.10`), затем .10b (patch-147b,
`1.3.3-pragmatika.11`, только `app`: флаги сводки, реестр ч.2, анкета, черновик без потоковой
печати), затем patch-146 (`1.3.3-pragmatika.12`, только `pseudonymizer`). Каждый откатывается
своим `patch.sh --rollback`, в обратном порядке: сначала .12, потом .11, потом .10a. Откат
.10a при стоящем .10b патч не делает (lock боя уже не .10).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.10`. Платформа не меняется (1.3.3). Миграций нет. Прочие образы
(`documents`, `pseudonymizer`, `mask` и остальные) - от patch-145.

Суть (уточнить по итоговой ветке - заморозка `freeze/patch-147a`):

- маршрут «найди поставщиков» ведёт к шорт-листу, а не к пополнению базы (шаг 1, фильтр 2а);
- шаблоны с черновиком: пропуски в бланке - `[ЗАПОЛНИТЬ]` вместо сырых меток; переключатель
  `CHAT_DRAFT_STREAMING` приходит в образе, но черновик в .10a показывается как раньше (раздел 3);
- сводка сайтов: общий предел времени и распознавание заглушек антибота (заблокированный сайт не
  тратит чтения, сотруднику сказано проверить его самому);
- реестр, часть 1.

Не входят (пакет .10b): агентное чтение сводки и сайт строки шорт-листа
(`SUPPLIER_DIGEST_AGENTIC`, `SUPPLIER_DIGEST_SHORTLIST`), отчёт о заполнении в ответе
(`DOCUMENTS_FILL_REPORT_MODE`), анкета, черновик без потоковой печати.

Файлы дерева: `images.lock`, `compose.project.yml` (новые переменные app - раздел 3) и строки
`.env` раздела 3.

Не меняется: база; строки `.env` .9 и переменные прошлых патчей у `app` - patch-141
(`SUPPLIER_DIGEST_SCHEME=v2` и прочие), patch-144 (`PRICE_RELEVANCE_*`), patch-145
(`CONTRACT_OFFER_KIND_MATCH=true`, `MODEL_DIRECT_ROUTE_THREADS` - список тредов целиком,
`PSEUDONYMIZER_THREAD_PER_CALL=true`): патч их не задаёт; после замены `app` проверяет, что
значения прежние (по хэшам и `printenv`), иначе автооткат.

## 2. Простой

Одно пересоздание `app`: 30-60 с бот не отвечает. Весь запуск с проверками и выдержкой 2 мин -
несколько минут.

## 3. Строки `.env` патча

`ENV_LINES` .10a (решение связного: черновик в .10a не выключать - без исправления для всех
агентов выключение склеило бы английский текст шагов с ответом; уточнить по итоговой ветке):

```text
CHAT_DRAFT_STREAMING=true
```

Новая строка `compose.project.yml` (`PROJECT_APP_NEW_VARS`): `CHAT_DRAFT_STREAMING` с
умолчанием `false` (как в интеграции 147). Без строки `.env` `app` получил бы `false`, поэтому
строка `true` держит черновик как на .9; .10b заменит её на `false`. Строки `.env` .9 патч не
трогает.

Патч копирует `.env` (`env-before-patch147`), вписывает строки (ключ есть - заменит на месте,
нет - допишет в конец), проверяет `printenv` у нового `app` (иначе автооткат) и при сбое
возвращает `.env` из копии. Ключ ни в одной строке не должен быть задан в `secrets.env` и других
env-файлах после `.env` (иначе отказ: строка не подействует).

Черновик без потоковой печати можно включить и без .10b - строкой `CHAT_DRAFT_STREAMING=false` в
`.env` боя и пересозданием `app` (`sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app` в
`/opt/pragmatika-v2/deploy`), но в .10a этого не делать: текст шагов склеится с ответом.

## 4. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит: у боевого
сервера нет входа в cr.yandex, он переносится архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-147 && tar -xzf "$R/patch-package.tgz" -C ~/patch-147 --strip-components=1
cd ~/patch-147 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.10
ls reference/                                        # 1.3.3-pragmatika.9 (бой после patch-145)
bash transfer-images-147.sh --images-tar "$R/patch147-images.tar"
```

`transfer-images-147.sh` скачивает один образ (`app`) по digest (вход в реестр только во
временный каталог настроек, ключ не печатается), ставит метку `:xfer-147` и пишет архив (600).
В конце печатает его sha256.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-147.tgz
scp "$R/patch147-images.tar" pragmatika-ru:~/patch147-images.tar
for pair in "$R/patch-package.tgz:patch-147.tgz" "$R/patch147-images.tar:patch147-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 5. Шаг 1 на бою: бой после patch-145 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-147 && tar -xzf ~/patch-147.tgz -C ~/patch-147 --strip-components=1
cd ~/patch-147 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.9/images.lock) >/dev/null \
  && echo "бой после patch-145" || echo "НЕ после patch-145"
```

Ожидается `бой после patch-145`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 6. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch147`) и список контейнеров. База не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-147-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-147-$T/"
sudo ls -l "/root/backups/before-147-$T"
```

## 7. Шаг 3 на бою: патч 147 (preflight и применение)

```bash
cd ~/patch-147
I=/home/prag/patch147-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.10`,
платформа 1.3.3, `compose.project.yml` заменяется, строки `.env` раздела 3); `прежнее
состояние` (lock patch-145); `строки .env` (`дописать:` - строки раздела 3, если владелец не
вписывал их руками); `боевые файлы compose`; `переменные до замены` (переменные patch-135, 141,
144, 145 у `app` есть); `конфигурация compose` (отличается от боевой только образом `app` и
переменными раздела 3); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-145 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; `compose.project.yml` пакета отличается от боевого не только новыми
строками; ключ строки `.env` патча задан в `secrets.env`; нет подписей, нового или прежнего
образа `app`; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> строки раздела 3 в `.env` -> замена `images.lock` и
`compose.project.yml` -> новый `app` (одно пересоздание). Проверки: образ равен lock;
`docker compose ... exec app printenv <ИМЯ>`: строки раздела 3 - ровно эти значения, переменные
прошлых патчей - прежние; переменные ПДн и флаги прошлых патчей прежние (по хэшам); канал MAX
выключен; `/ready` и боты; `documents` здоров; маршруты стека; выдержка 2 минуты. Любой сбой -
автооткат.

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Бэкап: `/root/backups/pragmatika-patch147-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-147-latest`; архив результата `/root/patch147-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-147` и прежний образ `app` на бою не удалять, `docker
image prune` не запускать** до конца срока отката.

## 8. Шаг 4: проверка после применения

### 8.1. Переменные у `app`

```bash
for v in CHAT_DRAFT_STREAMING SUPPLIER_DIGEST_SCHEME CONTRACT_OFFER_KIND_MATCH \
  MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается: `CHAT_DRAFT_STREAMING=true` (раздел 3); `.9` как до патча (`SUPPLIER_DIGEST_SCHEME=v2`,
`CONTRACT_OFFER_KIND_MATCH=true`, список тредов целиком, `PSEUDONYMIZER_THREAD_PER_CALL=true`).

### 8.2. Живой бот (выполняет связной)

Уточнить по итоговой ветке (события и поля заморозки `freeze/patch-147a`):

- «найди поставщиков <товар>» - ответ шорт-листом, база поставщиков не пополняется;
- шаблон с пропусками - в бланке `[ЗАПОЛНИТЬ]`, черновик ответа показывается как раньше;
- сводка сайтов укладывается в предел времени; сайт с заглушкой антибота назван сотруднику;
- реестр, часть 1.

## 9. Откат к .9

```bash
ssh -t pragmatika-ru 'cd ~/patch-147 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `compose.project.yml` и строки `.env` раздела 3 (из копии
`env-before-patch147`; прочие правки `.env` после патча остаются), поднимает `app` на прежнем
образе, проверяет `/ready`, боты, образы и переменные прошлых патчей у `app`. Повторный
`--rollback` безопасен. Если стоят .10b или .12 - сначала их откат (раздел «Следующие
пакеты»).

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-147-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 10. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-147.test.sh`),
  сборщике пакета и переносе образа.
- Умолчание `CHAT_DRAFT_STREAMING` в `compose.project.yml`, состав новых флагов и живые
  проверки - по интеграции 147 до заморозки `freeze/patch-147a`.
