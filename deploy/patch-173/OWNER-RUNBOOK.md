# Патч 173, пакет .36: «убери М.П.» у поставщика, мелочи шорт-листа, сроки с сайта

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и ДВА образа: `documents` и `app`. Шлюз не
меняется.

Порядок:

1. Бэкап (шаг 2): `.env` и файлы compose.
2. Патч 173 (шаг 3): новые образы `documents` (первым) и `app`. Строк `.env` и новых
   переменных нет.
3. Проверка (шаг 4): переменные у `app`, «убери М.П.», шорт-лист из базы, сроки с сайта.

Ставится **только поверх боя после patch-172** (`images.lock` `1.3.3-pragmatika.35`, сумма
ключей `BAI_*` закреплена в патче, копия платформы 1.3.4). На других боях патч откажет с кодом
3: сначала patch-172 (а до него patch-146).

## 1. Что меняется

Образы `documents` и `app` `1.3.3-pragmatika.36`, собранные на тех же основах 1.3.4, что и .35
(`bai-documents` и `app-base`). В `images.lock` меняются два ключа образов - `BAI_IMAGE_DOCUMENTS`
и `BAI_IMAGE_APP` (и `BAI_VERSION`); `BAI_IMAGE_DOCUMENTS_BASE` и `BAI_IMAGE_APP_BASE` прежние.
Пересоздаются два сервиса по очереди: `documents`, затем `app` (новый `app` зовёт новый маршрут
`documents` `/docx/remove-seal`). Последний раз `documents` менял patch-134. Платформа не
меняется (копия 1.3.4). Миграций нет, база не меняется. Прочие образы (`pseudonymizer` от
patch-146, `mask` и остальные) - из lock боя.

Суть (в .36 есть и всё из .14-.35):

- «убери М.П.» у поставщика: по прямой просьбе сотрудника в договоре, спецификации или NDA
  (при сборке и в уже собранном в чате документе) убирается отметка «М.П.» на стороне
  поставщика (у ИП печати может не быть); наша сторона и остальной текст не меняются. Ответ
  «да» на вопрос бота «Убрать «М.П.» у поставщика?» засчитывается; вопрос, отрицание, «поставь
  М.П.», «камера 2 МП» - нет. Нет отметки у поставщика в шаблоне - бот так и говорит. Правку
  файла делает новый маршрут `documents` `/docx/remove-seal`; без просьбы сборка как раньше;
- мелочи шорт-листа из базы: показанный список из базы закрывается любой другой репликой
  (короткие «спасибо», «ок» его не закрывают); исключения и адресатов шорт-листа решает модель;
- сроки поставки с сайта поставщика в шорт-листе: срок берётся кодом из разделов сайта (меню
  «Доставка», «Сроки» и т. п.), не из цен, прайсов, сроков годности и прошлых заказов; сайт
  с истёкшим доменом или заглушкой в шорт-лист не идёт, по нечитаемому сайту - пометка вместо
  пустого срока.

Файлы дерева: только `images.lock`. `compose.project.yml` и `.env` не меняются (патч всё равно
делает копию `.env` - `env-before-patch173`). Выключатель дозаполнения
`SUPPLIER_LIST_FILL_ENABLED` от patch-172 остаётся как есть.

Не меняется: строки `.env` и переменные прошлых патчей у `app` - patch-141, patch-144,
patch-145 (`CONTRACT_OFFER_KIND_MATCH`, `MODEL_DIRECT_ROUTE_THREADS`,
`PSEUDONYMIZER_THREAD_PER_CALL`), patch-147 (`DOCUMENTS_FILL_REPORT_MODE`,
`SUPPLIER_DIGEST_AGENTIC`, `SUPPLIER_DIGEST_SHORTLIST`, `REPLY_REASONING_GUARD_ENABLED`,
`STEP_TEXT_ALL_AGENTS_ENABLED`, `CHAT_DRAFT_STREAMING`); флаги псевдонимизатора patch-146.
После замены `app` патч проверяет, что значения прежние (по хэшам и `printenv`), иначе
автооткат.

## 2. Простой

Два пересоздания: `documents` (сборка документов недоступна 30-60 с) и `app` (30-60 с бот не
отвечает). Весь запуск с проверками и выдержкой 2 мин - несколько минут.

## 3. Шаг 0 на Fornex: пакет и образы

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образы в пакет не входят: у боевого
сервера нет входа в cr.yandex, они переносятся одним архивом.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-173 && tar -xzf "$R/patch-package.tgz" -C ~/patch-173 --strip-components=1
cd ~/patch-173 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.36
ls reference/                                        # 1.3.3-pragmatika.35 (бой после patch-172)
bash transfer-images-173.sh --images-tar "$R/patch173-images.tar"
```

`transfer-images-173.sh` скачивает два образа (`documents` и `app`) по digest (вход в реестр
только во временный каталог настроек, ключ не печатается), ставит метки `:xfer-173` и пишет
оба одним архивом (600); подписи обоих образов сверяет `patch.sh` на preflight. В конце
печатает его sha256. Основы
(`bai-documents`, `app-base`) не переносятся: они не меняются и нужны только для сборки,
контейнеры из них не запускаются, `patch.sh` их наличия на хосте не требует.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-173.tgz
scp "$R/patch173-images.tar" pragmatika-ru:~/patch173-images.tar
for pair in "$R/patch-package.tgz:patch-173.tgz" "$R/patch173-images.tar:patch173-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 4. Шаг 1 на бою: бой после patch-172 (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-173 && tar -xzf ~/patch-173.tgz -C ~/patch-173 --strip-components=1
cd ~/patch-173 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
  <(keys <reference/1.3.3-pragmatika.35/images.lock) >/dev/null \
  && echo "бой после patch-172" || echo "НЕ после patch-172"
```

Ожидается `бой после patch-172`. Иначе дальше не идти. Ту же проверку делает `patch.sh` (и на
`--preflight-only`) и откажет с кодом 3.

## 5. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env` и файлами compose), отдельно `.env`
(`env-before-patch173`) и список контейнеров. База патчем не меняется. Своя копия:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-173-$T"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-173-$T/"
sudo ls -l "/root/backups/before-173-$T"
```

## 6. Шаг 3 на бою: патч 173 (preflight и применение)

```bash
cd ~/patch-173
I=/home/prag/patch173-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образы из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.36`
меняет только `documents` и `app`, платформа 1.3.4, `compose.project.yml` не меняется, строк
`.env` нет); подписи всех образов lock (оба новых в том числе); `прежнее состояние` (lock
patch-172); `боевые файлы compose`; `переменные до замены` (переменные patch-135, 141, 144,
145, 147 у `app` есть, переменные `DOCUMENTS_*` у `documents` запомнены); `бой здоров`
(`documents` healthy, `/health` из сети `app` 200, проба `/docx/remove-seal` до замены -
`404 -`); `конфигурация compose` (отличается от боевой только образами `documents` и `app`);
`канал MAX`; `ресурсы`; новые и откатные образы обоих сервисов.

Preflight откажет (код 3, бой не тронут): бой не после patch-172 (lock, платформа, образы `app`
и `documents`, переменные прошлых патчей у `app`); патч уже применён; боевые файлы compose
правлены по существу; lock пакета не меняет `documents` или `app` или меняет что-то кроме них
(в том числе основы); нет подписей, нового или прежнего образа `documents` или `app`; бой
нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `images.lock` -> новый `documents` -> проверки
`documents` -> новый `app` (два пересоздания).
Проверки: образы равны lock; `documents`: healthy и `/health` из сети `app`, переменные
`DOCUMENTS_*` прежние, проба `/docx/remove-seal` - `422 bad_request` (маршрут есть; прежний
образ отвечал 404); `docker compose ... exec app printenv <ИМЯ>`: переменные прошлых
патчей - прежние; переменные ПДн и флаги прошлых патчей прежние
(по хэшам); канал MAX выключен;
`/ready` и боты; оба сервиса не перезапускались; маршруты стека (в том числе
`/docx/remove-seal`); выдержка 2 минуты. Любой сбой - автооткат (`app`, затем `documents` на
прежних образах).

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Бэкап: `/root/backups/pragmatika-patch173-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-173-latest`; архив результата `/root/patch173-<время>.tgz` -
вернуть разработчику. **Метки `:xfer-173` и прежние образы `documents` и `app` на бою не
удалять, `docker image prune` не запускать** до конца срока отката.

## 7. Шаг 4: проверка после применения

### 7.1. Переменные у `app`

```bash
sudo docker exec pragmatika-app-1 printenv MODEL_PRICES_FILE
sudo docker exec pragmatika-app-1 sh -c 'test -s "$MODEL_PRICES_FILE" && echo "таблица цен есть"'
for v in DOCUMENTS_FILL_REPORT_MODE SUPPLIER_DIGEST_AGENTIC SUPPLIER_DIGEST_SHORTLIST \
  REPLY_REASONING_GUARD_ENABLED STEP_TEXT_ALL_AGENTS_ENABLED CHAT_DRAFT_STREAMING \
  CONTRACT_OFFER_KIND_MATCH MODEL_DIRECT_ROUTE_THREADS PSEUDONYMIZER_THREAD_PER_CALL \
  EMBEDDINGS_TIMEOUT_MS SUPPLIER_LIST_FILL_ENABLED; do
  printf '%s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
```

Ожидается `/app/project/src/model-prices.json` (строка `.env` patch-152), `таблица цен есть`;
прочие - как до патча
(строки `.env` .10: `reply`, `true`, `true`, `true`, `true`, `false`;
`CONTRACT_OFFER_KIND_MATCH=true`, список тредов целиком, `PSEUDONYMIZER_THREAD_PER_CALL=true`);
`EMBEDDINGS_TIMEOUT_MS` не меньше 60000 (пусто - умолчание платформы 60000, тоже годится).
Меньше 60000 - сказать разработчику до живой проверки 7.2. `SUPPLIER_LIST_FILL_ENABLED`
от patch-172 - `true` или значение строки `.env`.

### 7.2. «убери М.П.», шорт-лист из базы и сроки с сайта (выполняет связной)

На тестовом сотруднике; поставщикам ничего не отправлять, записанное тестом потом удалить
обычным порядком.

1. Собрать договор поставки с поставщиком-ИП: «М.П.» у обеих сторон, как раньше.
2. «убери М.П. у поставщика»: тот же договор пересобран, у поставщика отметки нет, у нас
   есть, остальной текст тот же. Так же - спецификация и NDA.
3. «а можно без печати?» - бот спрашивает «Убрать «М.П.» у поставщика?»; ответ «да» -
   отметка убрана (второго вопроса нет). «поставь М.П.» после этого - отметка вернулась.
4. «найди в базе поставщиков <товар>», затем «спасибо» и «вышли шорт-лист»: шорт-лист только
   из базы; другая реплика вместо «вышли шорт-лист» список закрывает.
5. Поиск поставщиков в интернете по заявке: у части строк шорт-листа есть срок поставки с
   сайта; выборочно по трём сайтам проверить, что срок взят со страницы доставки или сроков,
   а не из цены или срока годности; у нечитаемого сайта - пометка, не пустое место.
6. В ответах бота за весь тест - без имён инструментов.

Если отметка убрана не у той стороны, срок чужой или шорт-лист не по тому товару - время и
реплику разработчику; откат по разделу 8 - по решению владельца.

## 8. Откат к .35

```bash
ssh -t pragmatika-ru 'cd ~/patch-173 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock`, `.env` - из копии `env-before-patch173` (патч его не
меняет; строка `MODEL_PRICES_FILE` остаётся), поднимает `app`, затем `documents` на прежних
образах, проверяет здоровье обоих, `/ready`, боты, образы и переменные прошлых патчей у `app`.
Прежний `app` маршрут `/docx/remove-seal` не зовёт, так что порядок безопасен. Повторный
`--rollback` безопасен.
База патчем не менялась - откат её не трогает.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание `app` и `documents`:

```bash
B="$(sudo ls -d /root/backups/before-173-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/.env" .
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps app
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps documents
```

## 9. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-173.test.sh`),
  сборщике пакета и переносе образов. Стенд теста - синтетический lock .35; закреплённая сумма
  сверена с настоящим lock пакета 172. Замена двух образов последний раз шла в patch-134.
- Маршрут `/docx/remove-seal` проверен тестами `services/documents-docx` на платформе 1.3.4
  (синтетические шаблоны); разбор просьбы «убери М.П.», шорт-листа и сроков - тестами на
  синтетике и замерами; живая проверка 7.2 - первая на бою.
- Сбой отката (код 4): журнал из архива результата и ручной откат раздела 8.
