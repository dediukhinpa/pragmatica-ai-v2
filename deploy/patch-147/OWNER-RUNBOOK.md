# Патч 147, пакет .10: шорт-лист, сводка сайтов (б), реестр ч.1 и ч.2, ответ одним сообщением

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

Порядок выкаток: .10 (этот runbook, `1.3.3-pragmatika.10`, решение владельца - один пакет вместо
.10a и .10b), затем patch-146 (`1.3.3-pragmatika.11`, только `pseudonymizer`). Каждый
откатывается своим `patch.sh --rollback`, в обратном порядке: сначала .11, потом .10. Откат .10
при стоящем .11 патч не делает (lock боя уже не .10).

## 1. Что меняется

Образ `app` `1.3.3-pragmatika.10`. Платформа не меняется (1.3.3). Миграций нет. Прочие образы
(`documents`, `pseudonymizer`, `mask` и остальные) - от patch-145.

Суть (точный состав - код заморозки `freeze/patch-147`: хэш печатает `tools/release-patch-147.sh`):

- маршрут «найди поставщиков» ведёт к шорт-листу, а не к пополнению базы;
- шаблоны: пропуски в бланке - `[ЗАПОЛНИТЬ]` вместо сырых меток;
- сводка сайтов: общий предел времени и распознавание заглушек антибота (заблокированный сайт не
  тратит чтения, сотруднику сказано проверить его самому);
- реестр, часть 1;
- реестр, часть 2: отчёт о заполнении реестра - в том же ответе (`DOCUMENTS_FILL_REPORT_MODE`);
- сводка сайтов (б): агентное чтение (`SUPPLIER_DIGEST_AGENTIC`, около 0,004 USD на ход сводок -
  включено решением владельца) и чтение сайта строки шорт-листа схемой v2 со своим пределом
  времени (`SUPPLIER_DIGEST_SHORTLIST`);
- анкета поставщика (решение 7 о полях анкеты отменено);
- ответ на английском, если сотрудник пишет по-английски; страховка от английских абзацев
  рассуждений в ответе (`REPLY_REASONING_GUARD_ENABLED`, этап A);
- текст шагов отделяется от ответа у всех агентов (`STEP_TEXT_ALL_AGENTS_ENABLED`, этап B), и
  поэтому черновик ответа без потоковой печати (`CHAT_DRAFT_STREAMING=false`): ответ приходит
  одним сообщением.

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

`ENV_LINES` пакета (решения владельца через связного; блок ниже пишет сборка по строкам, данным
ей на входе):

<!-- ENV_LINES: начало (пишет tools/release-patch-147.sh) -->
```text
DOCUMENTS_FILL_REPORT_MODE=reply
SUPPLIER_DIGEST_AGENTIC=true
SUPPLIER_DIGEST_SHORTLIST=true
REPLY_REASONING_GUARD_ENABLED=true
STEP_TEXT_ALL_AGENTS_ENABLED=true
CHAT_DRAFT_STREAMING=false
```

Новые строки `compose.project.yml` (`PROJECT_APP_NEW_VARS`, умолчания):
`CHAT_DRAFT_STREAMING` (`false`), `DOCUMENTS_FILL_REPORT_MODE` (`separate`),
`SUPPLIER_DIGEST_AGENTIC` (`false`), `SUPPLIER_DIGEST_SHORTLIST` (`false`),
`REPLY_REASONING_GUARD_ENABLED` (`true`), `STEP_TEXT_ALL_AGENTS_ENABLED` (`false`).
<!-- ENV_LINES: конец -->

Опоры строк (`ENV_EXPECT_DEFAULT`): у `app` до патча ровно `SUPPLIER_DIGEST_ENABLED=true`,
`SUPPLIER_DIGEST_SCHEME=v2`, `SHORTLIST_WEB_DETAILS_ENABLED=true` и
`STEP_TEXT_SEPARATE_ENABLED=true` (ключи .9). Без первых трёх не действуют флаги сводки (б), без
последнего - отделение шагов у всех агентов. Если опоры не те, патч откажет с кодом 3 до
изменений и назовёт ключ и значение. После замены `app` значения те же (примерка и `printenv`).

Патч копирует `.env` (`env-before-patch147`), вписывает строки (ключ есть - заменит на месте,
нет - допишет в конец), проверяет `printenv` у нового `app` (иначе автооткат) и при сбое
возвращает `.env` из копии. Ключ ни в одной строке не должен быть задан в `secrets.env` и других
env-файлах после `.env` (иначе отказ: строка не подействует).

Вернуть одно решение без смены образа - строка в `.env` боя и пересоздание `app`
(`sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app` в `/opt/pragmatika-v2/deploy`):

- отчёт о заполнении отдельно: `DOCUMENTS_FILL_REPORT_MODE=separate`;
- сводка без агентного чтения (без расхода): `SUPPLIER_DIGEST_AGENTIC=false`;
- без чтения сайта строки шорт-листа: `SUPPLIER_DIGEST_SHORTLIST=false`;
- без страховки от английских абзацев в ответе: `REPLY_REASONING_GUARD_ENABLED=false`;
- потоковый черновик как на .9: `CHAT_DRAFT_STREAMING=true`, вместе с ним по желанию
  `STEP_TEXT_ALL_AGENTS_ENABLED=false` (шаги отделяются только у прежних агентов).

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
for v in SUPPLIER_DIGEST_ENABLED SUPPLIER_DIGEST_SCHEME SHORTLIST_WEB_DETAILS_ENABLED \
  STEP_TEXT_SEPARATE_ENABLED; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается `бой после patch-145` и опоры раздела 3 (`true`, `v2`, `true`, `true`). Иначе дальше
не идти. Ту же проверку делает `patch.sh` (и на `--preflight-only`) и откажет с кодом 3.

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
144, 145 у `app` есть, опоры раздела 3 - ровно те); `конфигурация compose` (отличается от
боевой только образом `app` и переменными раздела 3); `канал MAX`; `ресурсы`.

Preflight откажет (код 3, бой не тронут): бой не после patch-145 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); опоры раздела 3 у `app` не те; патч уже
применён; боевые файлы compose правлены по существу; `compose.project.yml` пакета отличается от
боевого не только новыми строками; ключ строки `.env` патча задан в `secrets.env`; нет
подписей, нового или прежнего образа `app`; бой нездоров; мало диска или памяти.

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
for v in DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
  REPLY_REASONING_GUARD_ENABLED CHAT_DRAFT_STREAMING SUPPLIER_DIGEST_ENABLED \
  SUPPLIER_DIGEST_SCHEME SHORTLIST_WEB_DETAILS_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED \
  STEP_TEXT_SEPARATE_ENABLED CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS \
  PSEUDONYMIZER_THREAD_PER_CALL; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается: строки раздела 3 (переменные раздела 3 без строки `.env` - умолчания compose);
опоры `true`, `v2`, `true` и `STEP_TEXT_SEPARATE_ENABLED=true`;
прочее как до патча (`CONTRACT_OFFER_KIND_MATCH=true`, список тредов целиком,
`PSEUDONYMIZER_THREAD_PER_CALL=true`).

### 8.2. Живой бот (выполняет связной)

По составу сборки (раздел 1):

- «найди поставщиков <товар>» - ответ шорт-листом, база поставщиков не пополняется;
- шаблон с пропусками - в бланке `[ЗАПОЛНИТЬ]`;
- сводка сайтов укладывается в предел времени; сайт с заглушкой антибота назван сотруднику;
- реестр, часть 1;
- заполнение реестра - отчёт о заполнении в том же ответе;
- сводка по строке шорт-листа - сайт строки прочитан (агентное чтение, свой предел времени);
- анкета поставщика - файл с полями карточки;
- вопрос по-английски - ответ по-английски, без английского текста шагов в ответе;
- ответ приходит одним сообщением, без английского текста шагов (любой агент).

## 9. Откат к .9

```bash
ssh -t pragmatika-ru 'cd ~/patch-147 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `compose.project.yml` и строки `.env` раздела 3 (из копии
`env-before-patch147`; прочие правки `.env` после патча остаются), поднимает `app` на прежнем
образе, проверяет `/ready`, боты, образы и переменные прошлых патчей у `app`. Повторный
`--rollback` безопасен. Если стоит .11 - сначала его откат (раздел «Следующие пакеты»).

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app`:

```bash
B="$(sudo ls -d /root/backups/before-147-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
```

## 10. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-147.test.sh`),
  сборщике пакета и переносе образа; пакет собирается по хэшу заморозки `freeze/patch-147`,
  полный прогон идёт параллельно (упадёт - состав откатывают, пакет пересобирают).
