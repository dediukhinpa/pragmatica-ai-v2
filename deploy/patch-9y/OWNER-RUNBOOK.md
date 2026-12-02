# Патч G9y: образ app 1.1.13-pragmatika.2 (снять отказы 422 шлюза на ходах ботов)

Красная зона: запускает только владелец. Ставится СТРОГО ПОСЛЕ патча 131 (G9x, labops-pii
1.3.1). Меняется только РФ-сервер (`pragmatika-ru`). Шлюз (`pragmatika-gw`) не меняется, на нём
только проверка после выкатки.

## 1. Зачем и что меняется

С выкатки G9x/131 (30.11) pii-guard шлюза отклоняет с 422 (`code=address`) каждый ход ботов
prices, documents и order-calc. В описаниях инструментов Минпромторга стоит фраза
«ГИСП, ПП 719)», детектор адресов читает её как адрес. В новом образе app реестр назван иначе.

- Меняется один образ: app `1.1.13-pragmatika.1` -> `1.1.13-pragmatika.2`. Digest нового образа
  указан в `images.lock` пакета (строка `BAI_IMAGE_APP=`).
- В дереве `/opt/pragmatika-v2/deploy` заменяется только `images.lock`. `compose.project.yml`
  лежит в пакете без изменений: если боевой отличается от него только комментариями, он
  заменяется пакетным, иначе патч откажет.
- Не меняются: платформа 1.1.13, documents, mask, pseudonymizer, postgres и прочие сервисы,
  compose, `.env`, секреты, БД, миграции, флаги прошлых патчей, настройки моделей, шлюз.
- Пересоздаётся только контейнер app (`up -d --no-deps app`): без `down`, без
  `--remove-orphans`, без `--force-recreate`.

## 2. Простой

| Что | Недоступно | Ориентир |
|---|---|---|
| замена app | ответы ботов: ходы в это окно получают отказ | около 30 с |
| весь запуск | - | 4-5 мин (бэкап, проверки, выдержка 2 мин) |
| откат | ответы ботов | около 30 с |

Ставить в нерабочее время.

## 3. Шаг 0 на Fornex: пакет и образ

Образ app в пакет не входит. У root боевого сервера нет входа в cr.yandex, поэтому образ
переносится архивом: `docker save` по digest с меткой `:xfer-9y`, затем `scp`. Права на бою не
меняются, бой на этом шаге не перезапускается.

```bash
PKG_TGZ=~/reports/pragmatika-g9y/patch-package.tgz      # путь, который назовёт разработчик
mkdir ~/patch-g9y && tar -xzf "$PKG_TGZ" -C ~/patch-g9y --strip-components=1
cd ~/patch-g9y && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
grep -E '^(BAI_VERSION|BAI_IMAGE_APP)=' images.lock    # версия 1.1.13-pragmatika.2 и digest app
APP_REF="$(grep '^BAI_IMAGE_APP=' images.lock | cut -d= -f2-)"
XFER="${APP_REF%@*}:xfer-9y"
```

Если образа на Fornex нет, скачать его по digest. Вход в реестр делается только во временный
каталог настроек docker, ключ не печатается:

```bash
docker image inspect "$APP_REF" >/dev/null 2>&1 || {
  DC="$(mktemp -d)"
  DOCKER_CONFIG="$DC" docker login cr.yandex -u json_key --password-stdin \
    <~/.config/bai-registry/bai-pull-pragmatica.json >/dev/null
  DOCKER_CONFIG="$DC" docker pull -q "$APP_REF"
  rm -rf "$DC"
}
```

Метка и архив (около 0,5 ГБ):

```bash
docker tag "$APP_REF" "$XFER"
docker image inspect --format '{{.Id}}' "$APP_REF" "$XFER" | uniq | wc -l   # ожидается 1
docker save -o ~/patch9y-app.tar "$XFER" && chmod 600 ~/patch9y-app.tar
sha256sum ~/patch9y-app.tar "$PKG_TGZ"
```

Перенос и сверка. В циклах у `ssh` стоит `-n`: без него `ssh` съедает стандартный ввод цикла, и
цикл обрывается после первого файла.

```bash
scp "$PKG_TGZ" pragmatika-ru:~/patch-g9y.tgz
scp ~/patch9y-app.tar pragmatika-ru:~/patch9y-app.tar
for pair in "$PKG_TGZ:patch-g9y.tgz" "$HOME/patch9y-app.tar:patch9y-app.tar"; do
  here="$(sha256sum "${pair%%:*}" | cut -d' ' -f1)"
  there="$(ssh -n pragmatika-ru "sha256sum ~/${pair#*:}" | cut -d' ' -f1)"
  [[ "$here" == "$there" ]] && echo "ok ${pair#*:}" || echo "НЕ СОВПАЛО ${pair#*:}"
done
```

Оба файла должны дать `ok`. Иначе скопировать заново.

## 4. Шаг 1: РФ-сервер

```bash
ssh -t pragmatika-ru
mkdir ~/patch-g9y && tar -xzf ~/patch-g9y.tgz -C ~/patch-g9y --strip-components=1
cd ~/patch-g9y && sha256sum -c --quiet MANIFEST.sha256 && echo "пакет цел"
# ОБЯЗАТЕЛЬНО: ничего не меняет, загружает образ из архива, ожидается код 0
sudo bash patch.sh --preflight-only --images-tar /home/prag/patch9y-app.tar; echo "код $?"
# применение: только после кода 0 на preflight
sudo bash patch.sh --images-tar /home/prag/patch9y-app.tar; echo "код $?"
```

Загрузка образа из архива идёт уже на preflight и работающий app не затрагивает. Повторная
загрузка при применении безвредна.

Preflight откажет (код 3, бой не тронут), если:

- бой не после патча 131: lock не `1.1.13-pragmatika.1`, платформа не 1.1.13, app не на
  `pragmatika-app@sha256:727e8b89…`, documents не на `pragmatika-documents@sha256:2728ee74…`;
- патч уже применён;
- lock пакета меняет что-то кроме `BAI_VERSION` и `BAI_IMAGE_APP` или не меняет app (тогда пакет
  собран не от того lock боя: не применять, вернуть разработчику);
- compose-файлы боя правлены по существу;
- нет подписей, нового или прежнего образа app;
- бой нездоров: `/ready`, четыре бота, `/health` documents;
- переменных прошлых патчей у app нет;
- мало диска или памяти: от 2048 МиБ плюс три размера архива, память от 1024 МиБ.

Что делает применение: предусловия -> бэкап всего `deploy` -> замена `images.lock` ->
`up -d --no-deps app`. Потом проверки: образ app равен lock, `/ready` и боты, переменные app
прежние, образы прочих контейнеров прежние, `/health` documents из нового app, маршруты стека.
Затем выдержка 2 минуты и счёт отказов 422 в журнале нового app. Отказы 422 дают только
предупреждение: откат вернул бы образ, который отклоняется на каждом ходе.

Коды выхода:

| Код | Значение |
|---|---|
| 0 | применён и проверен |
| 1 | сбой, автооткат выполнен, бой как до патча |
| 2 | неверный вызов |
| 3 | отказ по предусловиям, бой не тронут |
| 4 | сбой, откат тоже не удался (раздел 6) |

Где что лежит (пути для запуска через `sudo`, у которого домашний каталог `/root`):

- бэкап: `/root/backups/pragmatika-patch9y-<время>`;
- каталог запуска: `/root/.pragmatika-cutover/patch-9y-latest`;
- архив результата: `/root/patch9y-<время>.tgz`. В нём журнал и проверки, без секретов. Вернуть
  разработчику.

**Метку `:xfer-9y` и прежний образ app на бою не удалять, `docker image prune` не запускать** до
конца срока отката.

## 5. Проверка ботов после применения

1. Написать каждому из ботов prices, documents и order-calc обычный рабочий вопрос и дождаться
   ответа. Отметить время.
2. На РФ-сервере журнал app (печатается только число строк):

   ```bash
   sudo docker logs --since 30m pragmatika-app-1 2>&1 \
     | grep -c '"event":"model_request_failed".*"status":422'
   ```

   Ожидается `0`. До патча здесь была строка на каждый ход этих ботов.
3. На шлюзе журнал pii-guard:

   ```bash
   ssh -t pragmatika-gw
   GUARD="$(sudo docker ps -q --filter label=com.docker.compose.project=pragmatika-gateway \
     --filter label=com.docker.compose.service=pii-guard)"
   sudo docker logs --since 30m "$GUARD" 2>&1 \
     | grep -c '"event":"pii_guard_denied".*"code":"address"'
   ```

   Ожидается `0` за время после применения. Если число не 0, сузить окно `--since` до момента
   после ответа патча. Если отказы остались: откат не нужен (он вернул бы отказы на каждом
   ходе), прислать разработчику архив результата и время сообщений.

Патч сам считает отказы 422 в журнале нового app за выдержку: строка `отказы шлюза 422` в выводе.
Пока ботам никто не пишет, там будет 0, поэтому ручная проверка выше обязательна.

## 6. Откат

```bash
ssh -t pragmatika-ru 'cd ~/patch-g9y && sudo bash patch.sh --rollback'
```

Возвращает `images.lock` (и `compose.project.yml`, если заменялся) из бэкапа и пересоздаёт app
на образе 131. После отката отказы 422 на ходах ботов вернутся. Повторный `--rollback` безопасен.

Откат откажет (код 3), если после G9y на бой поставили другой патч. Тогда откатывать сначала
тот патч.

Если код 4: не запускать повторно вслепую. Прислать архив результата. Файлы до патча лежат в
каталоге бэкапа (`deploy/images.lock`, `deploy/compose.project.yml`), список контейнеров и
образов до патча — в `containers-before.tsv` там же.

## 7. Что не проверено заранее

- Сам патч проверен на заглушке docker и сборщике пакета, не на стенде и не на бою.
- Перенос архива на бой и поиск образа по digest после `docker load` на бою (на прошлых патчах
  работало).
- Что новые формулировки инструментов не дают других отказов шлюза. Это покажет только живой
  трафик (раздел 5).
