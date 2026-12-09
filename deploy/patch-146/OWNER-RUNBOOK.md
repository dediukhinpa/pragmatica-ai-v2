# Патч 146: товарные слова в псевдонимизаторе (пакет .12, labops-pii 1.3.4)

Красная зона: все шаги на бою выполняет только владелец (или labops-ac с его разрешения).
Меняется только РФ-сервер (`pragmatika-ru`) и только сервис `pseudonymizer`. Шлюз
(`pragmatika-gw`, pii-guard) не меняется.

Порядок:

1. Бэкап (шаг 2): `.env`, файлы compose и копия платформы.
2. Патч 146 (шаг 3): новый образ `pseudonymizer` с labops-pii 1.3.4, копия платформы 1.3.4,
   в `compose.project.yml` - строки двух флагов сервиса. Флаги **выключены** (`off`): поведение
   как в 1.3.3.
3. Проверка с выключенными флагами (шаг 4, разделы 8.1 и 8.2): переменные и находки сервиса по
   типам (только числа) - точка отсчёта.
4. Включение флагов (раздел 8.3) - отдельным шагом владельца после пункта 3: строки `.env`,
   пересоздание `pseudonymizer`, та же проба и живой бот.

Ставится только поверх боя **после patch-147b** (`images.lock` `1.3.3-pragmatika.11`; сумма
ключей `BAI_*` закреплена в патче, платформа 1.3.3). На других боях - в том числе после
patch-145 (`1.3.3-pragmatika.9`) или patch-147 (`1.3.3-pragmatika.10`) - патч откажет с кодом 3.

### Очерёдность в окне: .10 -> .11 -> .12

Выкатки идут по порядку, каждая по своему runbook: .10 (patch-147, образ `app`) -> .11
(patch-147b, образ `app`) -> .12 (этот патч, образ `pseudonymizer`). Каждая проверяется и
откатывается своим `patch.sh --rollback`:

- .12 ставится только после .11: если .10 или .11 не встали (автооткат), .12 в это окно не
  ставится - патч откажет (бой не .11);
- .12 не трогает образ `app`: `images.lock` после .12 - это lock боя .11, в котором сменились
  только `BAI_VERSION` и `BAI_IMAGE_PSEUDONYMIZER`;
- откат .12 возвращает ровно то, что было до него (.11);
- откат - в обратном порядке: сначала .12 (этот патч), потом .11, потом .10. Откатить .11 или
  .10 при стоящем .12 - только после отката .12;
- если 146 понадобится раньше 147b (на бой .9 или .10), пакет пересобирается под то прежнее
  состояние: этот пакет его не примет.

## 1. Что меняется

Образ `pseudonymizer` (`bai-pseudonymizer`) на labops-pii 1.3.4, lock `1.3.3-pragmatika.12`.
Миграций нет.

- Суть: товарные строки перестают давать ложные «ФИО». Два правила, оба за флагами сервиса,
  по умолчанию выключены (поведение байт в байт 1.3.3):
  - `PSEUDONYMIZER_NER_DICTIONARY_FILTER` («Д») - находка NER только из словарных нарицательных
    слов (без признака имени, фамилии, отчества) - не ФИО («Термос Стальной»);
  - `PSEUDONYMIZER_THREAD_LEMMA_HYGIENE` («Г1») - лемма треда закрывает слово, только если у
    леммы есть признак ФИО по словарю (действует и на уже накопленные леммы).
  Контакты, ИНН, телефоны, почта и настоящие ФИО маскируются как прежде.
- Образы: меняется только `pseudonymizer`. `app`, `documents`, `mask` и прочие остаются на
  образах lock боя (.11) - патч это проверяет до замены и после.
- Файлы дерева: `images.lock`, `platform/PLATFORM-VERSION`, `platform/compose.base.yml` (копия
  платформы 1.3.4; меняет только блок `pseudonymizer`; прочие файлы копии - alloy, db, nginx -
  на бою уже такие, патч это проверяет) и `compose.project.yml` (строки флагов - раздел 3).
- Смешанное состояние: `pseudonymizer` на 1.3.4, образ `app` - из lock .11 (собран на
  1.3.3). API сервиса не меняется; preflight сравнивает конфигурацию compose после замены с
  боевой - кроме образа `pseudonymizer` и двух флагов отличий быть не должно (у `app` - ни
  одного).

Не меняется:

- база: миграций нет;
- `.env`: патч его не правит (строк нет), только делает копию `env-before-patch146`;
- `app` не пересоздаётся: переменные .9 (patch-141, 144, 145), .10 и .11 (patch-147, 147b) у
  него прежние.

## 2. Простой

Не замерялся: репетиции на стенде не было. Пока пересоздаётся `pseudonymizer` (обычно 20-60 с,
словари и модель NER загружаются при старте), `app` не отправляет текст в модель: ход с текстом
получает отказ, пользователь повторяет. Весь запуск с проверками и выдержкой 2 мин - несколько
минут.

## 3. Флаги .12

Значения `on`/`off` (сервис принимает также `true`/`false`, `1`/`0`, `yes`/`no`; иное -
сервис не стартует). Патч вписывает в окружение `pseudonymizer` в `compose.project.yml` боя:

```text
PSEUDONYMIZER_NER_DICTIONARY_FILTER=off
PSEUDONYMIZER_THREAD_LEMMA_HYGIENE=off
```

то есть строки `PSEUDONYMIZER_NER_DICTIONARY_FILTER: ${PSEUDONYMIZER_NER_DICTIONARY_FILTER:-off}`
и `PSEUDONYMIZER_THREAD_LEMMA_HYGIENE: ${PSEUDONYMIZER_THREAD_LEMMA_HYGIENE:-off}`. Копия
платформы 1.3.4 их не передаёт, поэтому строки - в файле проекта. Строк `.env` патч не пишет;
после замены `printenv` в контейнере `pseudonymizer` обязан дать `off` для обоих.

## 4. Шаг 0 на Fornex: пакет и образ

Пакет и сумму `patch-package.tgz.sha256` даёт разработчик. Образ в пакет не входит.

```bash
R=<каталог, где лежит пакет>
cd "$R" && sha256sum -c patch-package.tgz.sha256
mkdir ~/patch-146 && tar -xzf "$R/patch-package.tgz" -C ~/patch-146 --strip-components=1
cd ~/patch-146 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^BAI_VERSION=' images.lock                  # 1.3.3-pragmatika.12
grep -E '^PLATFORM_PACKAGES_VERSION=' platform/PLATFORM-VERSION   # 1.3.4
ls reference/                                        # 1.3.3-pragmatika.11
bash transfer-images-146.sh --images-tar "$R/patch146-images.tar"
```

`transfer-images-146.sh` скачивает один образ (`pseudonymizer`) по digest, ставит метку
`:xfer-146` и пишет архив (600); в конце печатает его sha256.

```bash
scp "$R/patch-package.tgz" pragmatika-ru:~/patch-146.tgz
scp "$R/patch146-images.tar" pragmatika-ru:~/patch146-images.tar
for pair in "$R/patch-package.tgz:patch-146.tgz" "$R/patch146-images.tar:patch146-images.tar"
do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

## 5. Шаг 1 на бою: бой после patch-147b (только чтение)

```bash
ssh -t pragmatika-ru
mkdir ~/patch-146 && tar -xzf ~/patch-146.tgz -C ~/patch-146 --strip-components=1
cd ~/patch-146 && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
keys() { grep -E '^BAI_[A-Z0-9_]+=' | LC_ALL=C sort; }
for v in reference/*/; do
  diff -q <(sudo cat /opt/pragmatika-v2/deploy/images.lock | keys) \
    <(keys <"$v/images.lock") >/dev/null && echo "бой: $(basename "$v")"
done
```

Ожидается строка `бой: 1.3.3-pragmatika.11`. Нет строки - дальше не идти. Ту же проверку
делает `patch.sh` (и на `--preflight-only`) и откажет с кодом 3.

## 6. Шаг 2 на бою: бэкап

Патч сам копирует весь `deploy` (с `.env`, файлами compose и копией платформы), отдельно `.env`
(`env-before-patch146`) и список контейнеров. Своя копия на случай отката без `patch.sh`:

```bash
T="$(date -u +%Y%m%dT%H%M%SZ)"
D=/opt/pragmatika-v2/deploy
sudo install -d -m 700 "/root/backups/before-146-$T/platform"
sudo cp -a "$D/.env" "$D/images.lock" "$D/compose.yml" "$D/compose.project.yml" \
  "/root/backups/before-146-$T/"
sudo cp -a "$D/platform/PLATFORM-VERSION" "$D/platform/compose.base.yml" \
  "/root/backups/before-146-$T/platform/"
sudo ls -lR "/root/backups/before-146-$T"
```

## 7. Шаг 3 на бою: патч 146 (preflight и применение)

```bash
cd ~/patch-146
I=/home/prag/patch146-images.tar
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar "$I"; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar "$I"; echo "код $?"
```

В выводе preflight должны быть строки `ok`: `состав пакета` (lock `1.3.3-pragmatika.12`,
платформа 1.3.3 -> 1.3.4), `прежнее состояние` (вариант `1.3.3-pragmatika.11`), `боевые файлы
compose`, `копия платформы` (меняет только `PLATFORM-VERSION` и `compose.base.yml`),
`compose.project.yml после патча` (боевой + строки флагов), `сервис mask` (не меняется),
`переменные до замены`, `конфигурация compose` (отличается от боевой только образом
`pseudonymizer` и выключенными флагами раздела 3).

Preflight откажет (код 3, бой не тронут): бой не .11 (lock, платформа, образы
`pseudonymizer`, `app`, `documents`); патч уже применён; боевые файлы compose или копия
платформы правлены; в окружении `pseudonymizer` в `compose.project.yml` флаг уже есть; копия
платформы пакета меняет не только два файла или меняет конфигурацию других сервисов; нет
подписей, нового или прежнего образа; бой нездоров; мало диска или памяти.

Применение: бэкап -> копия `.env` -> замена `images.lock`, копии платформы и
`compose.project.yml` -> `up -d --no-deps pseudonymizer`. Проверки: образ равен lock;
`docker compose ... exec pseudonymizer printenv <ИМЯ>`: флаги раздела 3 - `off`; переменные ПДн
(`PSEUDONYMIZER_*`, `PII_*`) у `pseudonymizer` прежние по хэшам, кроме двух флагов (их
проверяет `printenv`); `app`, `documents` не перезапускались и здоровы; канал MAX выключен;
`/ready` и боты; маршруты стека; выдержка 2 минуты. Любой сбой - автооткат (раздел 9).

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 9) |

Бэкап: `/root/backups/pragmatika-patch146-<время>` (700); каталог запуска:
`/root/.pragmatika-cutover/patch-146-latest`; архив результата `/root/patch146-<время>.tgz` -
вернуть разработчику. **Метку `:xfer-146` и прежний образ `pseudonymizer` на бою не удалять,
`docker image prune` не запускать** до конца срока отката.

## 8. Шаг 4: проверка и включение флагов

### 8.1. Переменные (флаги выключены)

```bash
for v in PSEUDONYMIZER_NER_DICTIONARY_FILTER PSEUDONYMIZER_THREAD_LEMMA_HYGIENE; do
  printf 'pseudonymizer %s=%s\n' "$v" \
    "$(sudo docker exec pragmatika-pseudonymizer-1 printenv "$v")"
done
for v in SUPPLIER_DIGEST_SCHEME CONTRACT_OFFER_KIND_MATCH PSEUDONYMIZER_THREAD_PER_CALL \
  CHAT_DRAFT_STREAMING; do
  printf 'app %s=%s\n' "$v" "$(sudo docker exec pragmatika-app-1 printenv "$v")"
done
sudo docker inspect -f '{{.Config.Image}} {{.State.StartedAt}}' pragmatika-app-1
```

Ожидается: оба флага `off`; переменные `app` как до патча (`SUPPLIER_DIGEST_SCHEME=v2`,
`CONTRACT_OFFER_KIND_MATCH=true`, `PSEUDONYMIZER_THREAD_PER_CALL=true`, `CHAT_DRAFT_STREAMING` -
как после .11); `app` на прежнем образе и не перезапускался (время старта - до патча).

### 8.2. Маскировка: находки сервиса по типам (только числа)

Проба в контейнере `pseudonymizer` (без сети наружу), один тред `patch-146-probe`: текст А -
выдуманные ФИО, телефон, почта, ИНН; текст Б - только товарные строки. Печатаются только типы
находок и их число по каждому тексту; текст и токены - нет. Тред удаляется в конце (если
удаление тредов у сервиса выключено - тред с выдуманным лицом остаётся до срока хранения, 90
суток, как проба patch-133).

```bash
sudo docker exec -i pragmatika-pseudonymizer-1 python3 -I - <<'PY'
import collections, json, os, urllib.request
BASE = "http://127.0.0.1:" + os.environ.get("PSEUDONYMIZER_PORT", "8300")
AUTH = {"Authorization": "Bearer " + os.environ["PSEUDONYMIZER_API_TOKEN"]}
TEXTS = {
    "А": ("Договор подписала Кузнецова Марина Олеговна, тел. +7 900 000-00-00, почта "
          "probe@example.com, ИНН 779900000109."),
    "Б": ("Нужны: Термос Стальной 0,5 л - 300 шт; Кружка Керамическая Белая с логотипом - "
          "500 шт; Ручка Шариковая Звезда синяя - 1000 шт."),
}
for name, text in TEXTS.items():
    body = json.dumps({"thread_id": "patch-146-probe", "text": text}).encode()
    req = urllib.request.Request(BASE + "/pseudonymize", data=body,
                                 headers={"Content-Type": "application/json", **AUTH})
    reply = json.load(urllib.request.urlopen(req, timeout=30))
    counts = collections.Counter(item["type"] for item in reply.get("entities", []))
    print(name + ":", " ".join(f"{k}={counts[k]}" for k in sorted(counts)) or "находок нет")
try:
    gone = urllib.request.Request(BASE + "/threads/patch-146-probe", method="DELETE",
                                  headers=AUTH)
    print("тред пробы удалён:", urllib.request.urlopen(gone, timeout=30).status)
except Exception as error:
    print("тред пробы не удалён:", type(error).__name__)
PY
```

Записать обе строки находок по типам (например, `А: EMAIL=1 INN=1 PERSON=1 PHONE=1` и
`Б: PERSON=2`) - точка отсчёта до включения. В тексте А нет находки ФИО, телефона, почты или
ИНН - сообщить разработчику, флаги не включать. Живой бот: обычный запрос в главном диалоге
отвечает как до патча.

### 8.3. Включение флагов (после 8.1 и 8.2)

Решение владельца. Можно по одному (сначала `PSEUDONYMIZER_NER_DICTIONARY_FILTER`, затем
`PSEUDONYMIZER_THREAD_LEMMA_HYGIENE`) или оба сразу. Строки в `.env` боя, затем пересоздать
только `pseudonymizer`:

```bash
cd /opt/pragmatika-v2/deploy
sudo cp -a .env "/root/backups/env-before-146-flags-$(date -u +%Y%m%dT%H%M%SZ)"
sudo grep -c '^PSEUDONYMIZER_NER_DICTIONARY_FILTER=\|^PSEUDONYMIZER_THREAD_LEMMA_HYGIENE=' \
  secrets.env 2>/dev/null   # ожидается 0 или «нет файла»: иначе .env не подействует
printf '%s\n' PSEUDONYMIZER_NER_DICTIONARY_FILTER=on PSEUDONYMIZER_THREAD_LEMMA_HYGIENE=on \
  | sudo tee -a .env >/dev/null
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps pseudonymizer
sudo docker inspect -f '{{.State.Health.Status}}' pragmatika-pseudonymizer-1   # healthy
```

Проверка после включения:

- `printenv` как в 8.1: оба флага `on` (у `pseudonymizer`); `app` не перезапускался;
- проба 8.2: в тексте А - те же числа, что до включения; в тексте Б находок `PERSON` меньше
  (ожидается - нет);
- живой бот: запрос в главном диалоге с товарами («термос стальной 0,5 л, 300 шт»): товарные
  слова в ответе не заменены токенами, настоящие контакты в документах по-прежнему скрыты.

Выключить: строки флагов - `off` (или убрать), то же пересоздание `pseudonymizer`; либо
`--rollback` патча (раздел 9).

## 9. Откат

Весь патч: образ `pseudonymizer` из lock прежнего боя, `images.lock`, копия платформы и
`compose.project.yml` из бэкапа:

```bash
ssh -t pragmatika-ru 'cd ~/patch-146 && sudo bash patch.sh --rollback'
```

Возвращает из бэкапа `images.lock` (.11 - что было до патча),
`platform/PLATFORM-VERSION`, `platform/compose.base.yml` и `compose.project.yml` (побайтно;
`.env` патч не правит), поднимает `pseudonymizer` на прежнем образе, проверяет `/ready`, боты,
образы всех контейнеров и что флагов у `pseudonymizer` нет. `app` откат не трогает. Повторный
`--rollback` безопасен. Порядок с .10 и .11 - в начале runbook: сначала откат .12 (этот
патч), потом .11, потом .10.

Строки флагов из 8.3 патч не писал и не убирает: после отката прежний `compose.project.yml`
их сервису не передаёт (действия нет), но строки лучше убрать из `.env` руками.

Без `patch.sh` - файлы из своей копии шага 2 и пересоздание сервиса:

```bash
B="$(sudo ls -d /root/backups/before-146-* | tail -1)"
cd /opt/pragmatika-v2/deploy
sudo cp -a "$B/images.lock" "$B/compose.project.yml" .
sudo cp -a "$B/platform/PLATFORM-VERSION" "$B/platform/compose.base.yml" platform/
sudo HOTFIX_DOCX=0 bash hotfix/dc-v2.sh up -d --no-deps pseudonymizer
```

## 10. Что не проверено заранее

- Репетиции на стенде нет: патч проверен на заглушке docker (`tools/patch-146.test.sh`),
  сборщике пакета и переносе образа, не на настоящем Docker и не на бою.
- Смешанное состояние (`pseudonymizer` 1.3.4, `app` 1.3.3) проверено только сравнением
  конфигурации compose и тестами labops-pii (API без изменений), не живым ходом на бою.
- Прежнее состояние .11: сумма lock пакета 147b, ревизия боя и эталон её `compose.project.yml`
  вносятся после сборки пакета 147b (до этого пакет .12 не собирается, а патч отказывает).
- Копия платформы 1.3.4 и образ - после выпуска labops-pii 1.3.4 и платформы 1.3.4.
