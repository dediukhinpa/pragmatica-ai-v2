# syntax=docker/dockerfile:1
# ОБРАЗЕЦ: образ `app` проекта поверх базового образа ядра. Проект копирует этот файл к себе.
#
# Контекст сборки - каталог проекта (в нём package.json и src/), не репозиторий платформы.
# Ключи:
#   --build-arg BAI_APP_BASE=<репозиторий>@sha256:<digest>   базовый образ
#                                                           (по умолчанию bai-app-base)
#   --build-arg PROJECT_EXTRA_DEPS="имя@версия имя@версия"   зависимости проекта сверх платформы
# Платформенные пакеты уже лежат в базе: их заново не ставят, чтобы версия платформы в образе
# совпадала с версией базы (ее и записывает images.lock).
ARG BAI_APP_BASE=bai-app-base
FROM ${BAI_APP_BASE}
ARG PROJECT_EXTRA_DEPS=""
USER root
WORKDIR /app
# Свои зависимости проекта (если есть): ставятся рядом с пакетами платформы по lock-файлу базы.
RUN if [ -n "$PROJECT_EXTRA_DEPS" ]; then bun add --production --no-save $PROJECT_EXTRA_DEPS; fi
# Патч .79 пакета @business-ai/adapters (кнопки файлов `dfile:`). `bun install` в образе не
# выполняется, поэтому штатный patchedDependencies здесь не действует: ту же правку делает
# скрипт, и сборка падает, если версия пакета сменилась или текст функции другой.
COPY deploy/docker/apply-adapters-patch.ts /tmp/apply-adapters-patch.ts
RUN bun run /tmp/apply-adapters-patch.ts /app/node_modules/@business-ai/adapters \
  && rm /tmp/apply-adapters-patch.ts
WORKDIR /app/project
COPY package.json /app/project/package.json
COPY src /app/project/src
# Миграции проекта (включая legacy-map.tsv и stream-order.tsv): `bai update` берёт их из образа
# `app` по пути /app/project/db/app, версия миграций всегда равна версии образа.
COPY db/app /app/project/db/app
USER bun
# Точка входа проекта вызывает runMain(project) из @business-ai/core/compose. Healthcheck задан
# в compose.base.yml (в образе нет curl/wget).
CMD ["bun", "run", "src/main.ts"]
