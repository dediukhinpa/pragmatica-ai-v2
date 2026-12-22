# Патч 225, пакет .84f: прайсы xlsx и xls правятся на месте, фото остаются

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и ДВА образа: `documents` и `app`. Строк `.env`,
файлов compose и миграций базы нет; в базу патч не заходит. Платных вызовов патч не добавляет.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 225 (шаг 3): контроль паузы ботов, замена `images.lock`, новые образы `documents`
   (первым) и `app`.
3. Проверка (шаг 4): переменные у `app`, новый маршрут `documents` и живая проверка.

Ставится **только поверх боя после patch-224** (`images.lock` `1.3.3-pragmatika.84e`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-224.

## 1. Что меняется

Образы `documents` и `app` `1.3.3-pragmatika.84f`, собранные на тех же основах 1.3.4, что и .84e
(`bai-documents` и `app-base`). В `images.lock` меняются два ключа образов -
`BAI_IMAGE_DOCUMENTS` и `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_DOCUMENTS_BASE` и
`BAI_IMAGE_APP_BASE` прежние. Пересоздаются два сервиса по очереди: `documents`, затем `app`
(новый `app` зовёт новый маршрут `documents`). Платформа не меняется (копия 1.3.4). Миграций нет:
`app/031` и `app/032` уже в учёте с patch-216, база остаётся как есть. Прочие образы
(`pseudonymizer` от patch-146, `mask` и остальные) - из lock боя.

Суть:

- Прайсы xlsx правятся в самом файле сотрудника: расчёт столбца по ставке НДС, шапка с описанием
  над таблицей; фото, формулы и оформление остаются.
- Старый `.xls` переводится в `.xlsx` в сервисе документов: новый маршрут
  `POST /docx/xls-to-xlsx`. Для этого в образ `documents` добавлен LibreOffice Calc (образ
  крупнее прежнего, поэтому перед загрузкой нужно не меньше 5 ГБ свободного места).
- **Контроль паузы ботов перед пересозданием** (`tools/check-bots-idle.sh` и
  `lib/bots-idle-gate.sh` в пакете; только чтение). Подробности - раздел 6.1.

Файлы дерева: меняется только `images.lock`. `.env`, `compose.yml` и `compose.project.yml` патч
не меняет (копия `.env` `env-before-patch225` всё равно делается).

Опоры (проверяются на preflight до любых изменений и после замены, значения не печатаются, только
имена): у `app` `DISK_FILE_BUTTONS_ENABLED=true`, `PORTFOLIO_DISK_SYNC_ENABLED=true`,
`SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED=true`, `SUPPLIER_MAIL_PROPOSALS_ENABLED=true`,
`SUPPLIER_FILES_ENABLED=true`, `BITRIX24_LARGE_UPLOAD_MODE=link`; заданы (непусты)
`BITRIX24_WEBHOOK_URL`, `BITRIX24_LARGE_UPLOAD_FOLDER_ID`, `CRM_SUPPLIERS_REPORT_THREAD_ID`,
`INFO_MAILBOX_ENRICH_ADDRESS`. Любое расхождение - отказ (код 3), бой не тронут.

Не меняются: строки `.env` и переменные прошлых патчей у `app` (patch-141, 144, 145, 147, 182,
183, в том числе `CHAT_DRAFT_STREAMING`, `CONTRACT_OFFER_KIND_MATCH=true`,
`PSEUDONYMIZER_THREAD_PER_CALL=true`), строка `.env` `MODEL_PRICES_FILE` (patch-152), флаги
псевдонимизатора, переменные `DOCUMENTS_*` у `documents`. После замены патч проверяет значения
(по хэшам и `printenv`), иначе автооткат.

## 2. Простой

Два пересоздания: `documents` (сборка документов недоступна 30-60 с) и `app` (30-60 с бот не
отвечает). Весь запуск с проверками и выдержкой 2 мин - несколько минут.

## 3. Шаг 0 на Fornex: пакет и образы

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образы в пакет не входят: у боевого
сервера нет входа в cr.yandex, они переносятся одним архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-225 && tar -xzf "$R/patch-package.tgz" -C ~/patch-225 --strip-components=1
cd ~/patch-225 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.84f
ls reference/                                        # 1.3.3-pragmatika.84e (бой после patch-224)
bash transfer-images-225.sh --images-tar "$R/patch225-images.tar"
```

`transfer-images-225.sh` скачивает два образа (`documents` и `app`) по digest (вход в реестр
только во временный каталог настроек, ключ не печатается), ставит метки `:xfer-225` и пишет оба
одним архивом (600). Основы не переносятся.

```bash
ssh -n pragmatika-ru 'df -h /var/lib/docker'        # свободно не меньше 5 ГБ, иначе стоп
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-225.tgz
scp "$R/patch225-images.tar" pragmatika-ru:~/patch225-images.tar
for pair in "$R/patch-package.tgz:patch-225.tgz" "$R/patch225-images.tar:patch225-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-224 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-225 && tar -xzf ~/patch-225.tgz -C ~/patch-225 --strip-components=1
cd ~/patch-225 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.84e/images.lock) >/dev/null \
  && echo "бой после patch-224" || echo "НЕ после patch-224"
```

Ожидается `бой после patch-224`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch225`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-225-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-225-$T/"
sudo ls -l "/root/backups/before-225-$T"
```

## 6. Шаг 3 на бою: патч 225 (preflight и применение)

```bash
cd ~/patch-225
I=/home/prag/patch225-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образы из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

Preflight откажет (код 3, бой не тронут): бой не после patch-224 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; не выполнены опоры раздела 1; lock пакета не меняет `documents` или `app`
или меняет что-то кроме них (в том числе основы); нет подписей, нового или прежнего образа
`documents` или `app`; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `images.lock` -> новый `documents`
(`up -d --no-deps documents`) -> проверки `documents` -> новый `app`.
Проверки: образы равны lock; `documents` healthy и `/health` из сети `app`, переменные
`DOCUMENTS_*` прежние, проба `/docx/xls-to-xlsx` с телом не-xls - `422 unsupported_format`
(прежний образ отвечает 404); переменные прошлых патчей у `app` прежние; канал MAX выключен;
`/ready` и боты; оба сервиса не перезапускались; маршруты стека; выдержка 2 минуты. Любой сбой -
автооткат (`app`, затем `documents` на прежних образах).

### 6.1. Контроль паузы ботов (gate)

Запускается при применении (не на `--preflight-only`) ПЕРЕД любыми изменениями. Скрипт
`tools/check-bots-idle.sh` (только чтение) смотрит журнал `app` за 5 минут и в базе открытые или
свежие записи очереди входящих и журнала ходов; проверка выполняется дважды с паузой 20 с.

- **IDLE** - патч продолжает.
- **BUSY** (или нет ответа от docker/psql) - патч ждёт и повторяет до `--idle-wait-min` минут
  (по умолчанию 10); ожидание исчерпано - отказ с кодом 3, ничего не заменено. Повторить позже.

```bash
cd ~/patch-225
sudo bash tools/check-bots-idle.sh --local --docker docker | tail -3
```

- **Пропуск контроля - только по решению владельца**:

```bash
sudo env OWNER_CONFIRMED_SKIP_IDLE=yes bash patch.sh --skip-idle-check --images-tar "$I"
```

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 8) |

Бэкап: `/root/backups/pragmatika-patch225-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-225-latest`; архив результата `/root/patch225-<время>.tgz` -
вернуть разработчику. **Метки `:xfer-225` и прежние образы `documents` и `app` на бою не
удалять, `docker image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app` и маршрут `documents`

```bash
sudo docker exec pragmatika-app-1 printenv DISK_FILE_BUTTONS_ENABLED PORTFOLIO_DISK_SYNC_ENABLED \
  SUPPLIER_MAIL_PROPOSALS_INFO_ENABLED SUPPLIER_MAIL_PROPOSALS_ENABLED SUPPLIER_FILES_ENABLED \
  BITRIX24_LARGE_UPLOAD_MODE CHAT_TURN_JOURNAL_ENABLED CHAT_DRAFT_STREAMING \
  PSEUDONYMIZER_THREAD_PER_CALL
for v in BITRIX24_WEBHOOK_URL BITRIX24_LARGE_UPLOAD_FOLDER_ID CRM_SUPPLIERS_REPORT_THREAD_ID \
  INFO_MAILBOX_ENRICH_ADDRESS; do
  sudo docker exec pragmatika-app-1 sh -c "test -n \"\$$v\" && echo ok $v"
done
```

Новый маршрут: пустой JSON должен получить отказ 4xx, но не 404.

```bash
sudo docker exec pragmatika-documents-1 python3 -c '
import urllib.request, urllib.error
req = urllib.request.Request("http://127.0.0.1:8310/docx/xls-to-xlsx", data=b"{}",
                             headers={"content-type": "application/json"})
try:
    print(urllib.request.urlopen(req, timeout=20).status)
except urllib.error.HTTPError as err:
    print(err.code)
'
```

### 7.2. Живая проверка (выполняет связной)

На тестовом сотруднике; писем поставщикам не отправлять.

1. xlsx прайс с фото: попросить посчитать новый столбец по ставке НДС. В ответном файле новый
   столбец посчитан, фото на месте, остальные ячейки прежние.
2. Тот же файл: попросить шапку с описанием и условиями - шапка над таблицей, фото не съехали.
3. Старый `.xls`: та же просьба - приходит `.xlsx` с фото.
4. Прайс из текста сотрудника: один xlsx с шапкой и всеми позициями.
5. В журналах `app` и `documents` нет новых ошибок за время проверки.

Не так (патч отказал по BUSY, файл испорчен, фото пропали) - время, вывод команд и журнал
запуска разработчику; откат по разделу 8 - по решению владельца.

## 8. Откат к .84e

Через развёртыватель: `sudo pragmatika-deploy rollback 225`. Либо вручную:

```bash
ssh -t pragmatika-ru 'cd ~/patch-225 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, поднимает `app`, затем `documents` на прежних образах,
проверяет здоровье обоих, `/ready`, боты, образы и переменные у `app`. Повторный `--rollback`
безопасен. База патчем не менялась - откат её не трогает. Автооткат при сбое применения делает то
же.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание сервисов:

```bash
# Маску раскрывает оболочка под root: обычный пользователь /root не видит.
B="$(sudo sh -c 'ls -d /root/backups/before-225-*' | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps documents
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-225.test.sh`),
  сборщике пакета и переносе образов. Стенд теста - синтетический lock .84e; закреплённая сумма
  сверена с настоящим lock пакета 224 (`lock-224.lock`, .84e).
- Образ `documents` с LibreOffice Calc заранее на бою не запускался: память и место под него
  проверяются только preflight и проверкой 5 ГБ перед загрузкой.
- Контроль паузы ботов на настоящем журнале и базе боя не прогонялся: это страховка, а не
  гарантия.
- Правка настоящих прайсов сотрудников на бою: проверка 7.2 - первая.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
