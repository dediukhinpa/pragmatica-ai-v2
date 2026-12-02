#!/usr/bin/env bash
# Тест tools/build-gateway-9z-package.sh на временных git-репозиториях (Docker не нужен): состав
# пакета из тега платформы (без тестов и лишнего), update-guard.sh из HEAD проекта, манифест,
# VERSION, воспроизводимость архива и права, целевая библиотека из тега (1.3.2 и 1.3.3), отказы
# (нет --tag, тега или базового тега, библиотека в теге не новее или расходится с тегом, в базе
# не 1.3.0, код guard отличается от базового тега, чужие хеши и лишние файлы вендора, COPY без
# источника, скрипт ждёт другую исходную библиотеку или зашивает целевую, секреты и
# слова-исключения в пакете). Если рядом есть настоящий репозиторий платформы с тегами v1.1.12
# и BUILDGW9Z_REAL_TAG (по умолчанию v1.3.1), проверяется и сборка из него.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="${BUILDGW9Z_SCRIPT:-$HERE/build-gateway-9z-package.sh}"
REAL_PLATFORM="${PLATFORM_REPO:-$HOME/agent-platform-template}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
PASS=0
FAIL=0
LIMIT=100
TAG="v1.3.1"
REAL_TAG="${BUILDGW9Z_REAL_TAG:-v1.3.1}"
BASE_TAG="v1.1.12"
OLD_COMMIT="1111111111111111111111111111111111111111"
NEW_COMMIT="2222222222222222222222222222222222222222"

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
git_in() {
  local repo="$1"
  shift
  git -C "$repo" -c user.name=t -c user.email=t@example.test "$@"
}

PROJECT="$TMP/project"
PLATFORM="$TMP/platform"
VENDOR="$PLATFORM/vendor/labops-pii"
OUT="$TMP/out.tgz"
CODE=0
OUTPUT=""

# VERSION вендора: тег, коммит и список хешей всех файлов (как у tools/vendor.py).
vendor_version() {
  local tag="$1" commit="$2" file
  {
    echo "ref: $tag"
    echo "tag: $tag"
    echo "commit: $commit"
    echo "files:"
    (cd "$VENDOR" && find . -type f ! -path ./VERSION | sed 's|^\./||' | LC_ALL=C sort) |
      while read -r file; do
        echo "  $(sha256sum <"$VENDOR/$file" | cut -d' ' -f1)  $file"
      done
  } >"$VENDOR/VERSION"
}

# Скрипт проекта с константами исходной библиотеки, которые сверяет сборщик; второй аргумент -
# зашитая целевая (так делать нельзя, сборщик откажет).
guard_script() {
  local old="${1:-$OLD_COMMIT}" new="${2:-}"
  printf '#!/usr/bin/env bash\nreadonly OLD_VENDOR_TAG="v1.3.0"\n'
  printf 'readonly OLD_LIBRARY_COMMIT="%s"\n' "$old"
  [[ -z "$new" ]] || printf 'readonly NEW_LIBRARY_COMMIT="%s"\n' "$new"
  printf 'NEW_VENDOR_TAG=""\necho из HEAD\n'
}

# Базовое состояние платформы (тег v1.1.12, labops-pii 1.3.0) в рабочей копии.
fresh() {
  rm -rf "${PROJECT:?}" "${PLATFORM:?}" "${OUT:?}"
  mkdir -p "$PROJECT/tools" "$PROJECT/deploy/patch-9z/gateway" \
    "$PLATFORM/gateway/pii-guard/agentplatform_guard" "$PLATFORM/gateway/pii-guard/tests" \
    "$VENDOR/labops_pii/guard" "$VENDOR/ts" "$PLATFORM/deploy/docker"
  cp "$SCRIPT" "$PROJECT/tools/build-gateway-9z-package.sh"
  guard_script >"$PROJECT/deploy/patch-9z/gateway/update-guard.sh"
  git_in "$PROJECT" init -q
  git_in "$PROJECT" add -A
  git_in "$PROJECT" commit -q -m project
  local guard="$PLATFORM/gateway/pii-guard"
  cat >"$guard/Dockerfile" <<'EOF'
FROM python:3.12.7-slim-bookworm
ENV PII_ALLOWED_WORDS=
COPY gateway/pii-guard/requirements.txt gateway/pii-guard/constraints.txt ./
COPY vendor/labops-pii/labops_pii ./labops_pii
COPY gateway/pii-guard/agentplatform_guard ./agentplatform_guard
COPY deploy/docker/config-env.sh /usr/local/bin/config-env.sh
EOF
  echo '*' >"$guard/Dockerfile.dockerignore"
  echo 'fastapi' >"$guard/requirements.txt"
  echo 'fastapi==1' >"$guard/constraints.txt"
  echo 'pytest' >"$guard/requirements-dev.txt"
  echo 'readme' >"$guard/README.md"
  echo 'app = 1' >"$guard/agentplatform_guard/app.py"
  echo 'def test_x(): pass' >"$guard/tests/test_x.py"
  echo 'license' >"$VENDOR/LICENSE"
  echo '__version__ = "1.3.0"' >"$VENDOR/labops_pii/__init__.py"
  echo 'proxy = 1' >"$VENDOR/labops_pii/guard/proxy.py"
  echo 'address = "old"' >"$VENDOR/labops_pii/pii_patterns.py"
  echo 'export {}' >"$VENDOR/ts/index.ts"
  printf '#!/bin/sh\n# (PII_ALLOWED_WORDS=) пусто\n' >"$PLATFORM/deploy/docker/config-env.sh"
  echo 'SECRET=1' >"$PLATFORM/deploy/docker/.env"
  echo 'KEY_NAME="PII_ALLOWED_WORDS"; TOKEN_VAR=${BOT_TOKEN}' >"$VENDOR/labops_pii/names.py"
  vendor_version v1.3.0 "$OLD_COMMIT"
  git_in "$PLATFORM" init -q
}

commit_base() {
  git_in "$PLATFORM" add -A -f
  git_in "$PLATFORM" commit -q -m base
  git_in "$PLATFORM" tag -f "$BASE_TAG" >/dev/null
}

# Новая библиотека (по умолчанию 1.3.2): меняются только файлы вендора. Второй аргумент -
# версия в __init__.py, если она должна разойтись с тегом.
to_new() {
  local tag="${1:-v1.3.2}" version="${2:-}"
  [[ -n "$version" ]] || version="${tag#v}"
  echo "__version__ = \"$version\"" >"$VENDOR/labops_pii/__init__.py"
  echo 'address = "new"' >"$VENDOR/labops_pii/pii_patterns.py"
  vendor_version "$tag" "$NEW_COMMIT"
}

commit_new() {
  git_in "$PLATFORM" add -A -f
  git_in "$PLATFORM" commit -q -m new
  git_in "$PLATFORM" tag -f "$TAG" >/dev/null
}

ready() {
  fresh
  commit_base
  to_new
  commit_new
}

build() {
  CODE=0
  OUTPUT="$(bash "$PROJECT/tools/build-gateway-9z-package.sh" --platform-repo "$PLATFORM" \
    --tag "$TAG" --out "$OUT" "$@" 2>&1)" || CODE=$?
}

unpack() {
  rm -rf "${TMP:?}/unpacked"
  mkdir -p "$TMP/unpacked"
  tar -xzf "$OUT" -C "$TMP/unpacked"
}

refused() {
  local name="$1" pattern="$2"
  shift 2
  build "$@"
  assert "отказ $name: код 1 (получен $CODE)" "[[ $CODE == 1 ]]"
  assert "отказ $name: причина «$pattern»" "grep -qF -- \"\$pattern\" <<<\"\$OUTPUT\""
  assert "отказ $name: архив не создан" "[[ ! -e \"$OUT\" ]]"
}

echo "== статические проверки"
assert "скрипт разбирается bash" "bash -n \"$SCRIPT\""
assert "строки не длиннее $LIMIT" \
  "[[ -z \"\$(LC_ALL=C.UTF-8 awk 'length > $LIMIT' \"$SCRIPT\")\" ]]"

echo "== состав пакета"
ready
# Правки после тега и незакоммиченный скрипт проекта в пакет не попадают
echo 'app = 2' >"$PLATFORM/gateway/pii-guard/agentplatform_guard/app.py"
echo 'незакоммиченное' >>"$PROJECT/deploy/patch-9z/gateway/update-guard.sh"
build
assert "сборка: код 0 (получен $CODE)" "[[ $CODE == 0 ]]"
[[ $CODE == 0 ]] || echo "$OUTPUT"
unpack
PKG="$TMP/unpacked/gateway-9z"
expected="MANIFEST.sha256
VERSION
platform/deploy/docker/config-env.sh
platform/gateway/pii-guard/Dockerfile
platform/gateway/pii-guard/Dockerfile.dockerignore
platform/gateway/pii-guard/agentplatform_guard/app.py
platform/gateway/pii-guard/constraints.txt
platform/gateway/pii-guard/requirements.txt
platform/vendor/labops-pii/LICENSE
platform/vendor/labops-pii/VERSION
platform/vendor/labops-pii/labops_pii/__init__.py
platform/vendor/labops-pii/labops_pii/guard/proxy.py
platform/vendor/labops-pii/labops_pii/names.py
platform/vendor/labops-pii/labops_pii/pii_patterns.py
update-guard.sh"
actual="$(cd "$PKG" && find . -type f | sed 's|^\./||' | LC_ALL=C sort)"
assert "состав ровно ожидаемый (без тестов, README, ts и .env)" \
  "[[ \"\$actual\" == \"\$expected\" ]]"
assert "манифест сходится" "(cd \"$PKG\" && sha256sum --quiet -c MANIFEST.sha256)"
assert "манифест покрывает все файлы" \
  "[[ \$(wc -l <\"$PKG/MANIFEST.sha256\") == \$((\$(wc -l <<<\"\$actual\") - 1)) ]]"
assert "код платформы взят из тега, а не из рабочей копии" \
  "grep -qx 'app = 1' \"$PKG/platform/gateway/pii-guard/agentplatform_guard/app.py\""
assert "вендор новой версии" \
  "grep -qx 'address = \"new\"' \"$PKG/platform/vendor/labops-pii/labops_pii/pii_patterns.py\""
assert "update-guard.sh из HEAD, исполняемый" \
  "! grep -q 'незакоммиченное' \"$PKG/update-guard.sh\" && [[ -x \"$PKG/update-guard.sh\" ]]"
assert "VERSION: теги, коммиты платформы и библиотеки, источник скрипта" \
  "grep -qx 'gateway-9z: pii-guard платформы $TAG, labops-pii v1.3.0 -> v1.3.2' \"$PKG/VERSION\" &&
   grep -qx 'platform_tag=$TAG' \"$PKG/VERSION\" &&
   grep -qx \"platform_commit=\$(git -C \"$PLATFORM\" rev-parse $TAG)\" \"$PKG/VERSION\" &&
   grep -qx 'base_tag=$BASE_TAG' \"$PKG/VERSION\" &&
   grep -qx \"base_commit=\$(git -C \"$PLATFORM\" rev-parse $BASE_TAG)\" \"$PKG/VERSION\" &&
   grep -qx 'library_tag=v1.3.2' \"$PKG/VERSION\" &&
   grep -qx 'library_commit=$NEW_COMMIT' \"$PKG/VERSION\" &&
   grep -qx 'base_library_commit=$OLD_COMMIT' \"$PKG/VERSION\" &&
   grep -qx \"script_source=проект \$(git -C \"$PROJECT\" rev-parse HEAD)\" \"$PKG/VERSION\""
assert "архив с правами 600" "[[ \$(stat -c %a \"$OUT\") == 600 ]]"
first="$(sha256sum <"$OUT")"
command sleep 1
build
assert "повторная сборка даёт тот же архив" "[[ \"\$(sha256sum <\"$OUT\")\" == \"\$first\" ]]"
build --script "$PROJECT/deploy/patch-9z/gateway/update-guard.sh"
unpack
assert "--script берёт указанный файл и помечает это в VERSION" \
  "grep -q 'незакоммиченное' \"$PKG/update-guard.sh\" &&
   grep -qx 'script_source=файл update-guard.sh' \"$PKG/VERSION\""
build --tag "$TAG" --base-tag "$BASE_TAG"
assert "явные --tag и --base-tag: код 0" "[[ $CODE == 0 ]]"

echo "== следующий выпуск библиотеки тем же скриптом"
fresh; commit_base; to_new v1.3.3
echo 'name = "new"' >"$VENDOR/labops_pii/morph.py"; vendor_version v1.3.3 "$NEW_COMMIT"
commit_new
build
assert "1.3.3: код 0 (получен $CODE)" "[[ $CODE == 0 ]]"
unpack
assert "1.3.3: VERSION называет цель из тега" \
  "grep -qx 'gateway-9z: pii-guard платформы $TAG, labops-pii v1.3.0 -> v1.3.3' \"$PKG/VERSION\" &&
   grep -qx 'library_tag=v1.3.3' \"$PKG/VERSION\""
assert "1.3.3: новый файл библиотеки в пакете" \
  "[[ -f \"$PKG/platform/vendor/labops-pii/labops_pii/morph.py\" ]]"

echo "== отказы"
ready
refused "нет тега" 'нет тега v9.9.9' --tag v9.9.9
refused "нет базового тега" 'нет тега v0.0.1' --base-tag v0.0.1
fresh; vendor_version v1.2.0 "$OLD_COMMIT"; commit_base; to_new; commit_new
refused "в базе не 1.3.0" "в базовом теге $BASE_TAG не labops-pii v1.3.0"
fresh; commit_base; to_new v1.2.9; commit_new
refused "в теге библиотека старше исходной" 'labops-pii v1.2.9, нужна новее v1.3.0'
fresh; commit_base; to_new v1.3.0; commit_new
refused "в теге та же 1.3.0" 'labops-pii v1.3.0, нужна новее v1.3.0'
fresh; commit_base; to_new v1.3.3 1.3.2; commit_new
refused "версия расходится с тегом" "labops-pii 1.3.2, а её тег v1.3.3"
fresh; commit_base; to_new; sed -i '/^tag: /d' "$VENDOR/VERSION"; commit_new
refused "нет тега библиотеки в VERSION" 'нет тега или коммита библиотеки'
fresh; commit_base; to_new; echo 'x' >>"$VENDOR/labops_pii/guard/proxy.py"; commit_new
refused "хеш вендора" 'не совпадают с VERSION'
fresh; commit_base; to_new; echo 'x' >"$VENDOR/labops_pii/extra.py"; commit_new
refused "лишний файл вендора" 'вне списка VERSION'
fresh; commit_base; to_new; echo 'app = 2' >"$PLATFORM/gateway/pii-guard/agentplatform_guard/app.py"
commit_new
refused "код guard изменился" "отличается от $BASE_TAG: нужен другой патч"
fresh; commit_base; to_new; echo '# x' >>"$PLATFORM/deploy/docker/config-env.sh"; commit_new
refused "config-env.sh изменился" "отличается от $BASE_TAG: нужен другой патч"
fresh; sed -i '/COPY deploy/a COPY gateway/pii-guard/missing.py ./' \
  "$PLATFORM/gateway/pii-guard/Dockerfile"; commit_base; to_new; commit_new
refused "COPY без источника" 'копирует gateway/pii-guard/missing.py'
fresh; echo 'COPY --from=x /a /b' >>"$PLATFORM/gateway/pii-guard/Dockerfile"
commit_base; to_new; commit_new
refused "COPY с параметрами" 'COPY с параметрами'
fresh; commit_base; to_new; rm "$PLATFORM/deploy/docker/config-env.sh"; commit_new
refused "нет файла в теге" 'нет нужных файлов'
ready; git_in "$PROJECT" rm -q deploy/patch-9z/gateway/update-guard.sh
git_in "$PROJECT" commit -q -m drop
refused "нет скрипта в HEAD" 'сначала коммит'
ready; printf 'if\n' >"$TMP/broken.sh"
refused "скрипт с ошибкой синтаксиса" 'не разбирается' --script "$TMP/broken.sh"
guard_script "$OLD_COMMIT" "$NEW_COMMIT" >"$TMP/pinned-new.sh"
refused "скрипт зашивает целевую библиотеку" 'зашивает целевую библиотеку' \
  --script "$TMP/pinned-new.sh"
guard_script 3333333333333333333333333333333333333333 >"$TMP/other-old.sh"
refused "скрипт ждёт другую библиотеку на шлюзе" 'ждёт на шлюзе другую библиотеку' \
  --script "$TMP/other-old.sh"
fresh; commit_base; echo 'LITELLM_MASTER_KEY=sk-real' >"$VENDOR/labops_pii/conf.py"; to_new
commit_new
refused "секрет в файле" 'строка, похожая на секрет или слова-исключения: platform/vendor'
fresh; commit_base; echo 'BOT_TOKEN="123:abc"' >"$VENDOR/labops_pii/conf.py"; to_new; commit_new
refused "токен в файле" 'похожая на секрет или слова-исключения: platform/vendor'
fresh; commit_base; printf 'PII_ALLOWED_WORDS: "выдумка"\n' >"$VENDOR/labops_pii/words.py"
to_new; commit_new
refused "слова-исключения в файле" 'похожая на секрет или слова-исключения'
fresh; commit_base; echo 'x' >"$VENDOR/labops_pii/server.pem"; to_new; commit_new
refused "файл ключа" 'файл, похожий на секрет: platform/vendor/labops-pii/labops_pii/server.pem'
build --unknown
assert "неизвестный параметр: код 2" "[[ $CODE == 2 ]]"
CODE=0
OUTPUT="$(bash "$PROJECT/tools/build-gateway-9z-package.sh" --platform-repo "$PLATFORM" \
  --out "$OUT" 2>&1)" || CODE=$?
assert "без --tag: код 2 и подсказка" "[[ $CODE == 2 ]] && grep -qF 'нужен --tag' <<<\"\$OUTPUT\""
build --base-tag
assert "параметр без значения: код 2" "[[ $CODE == 2 ]]"

if git -C "$REAL_PLATFORM" rev-parse -q --verify "refs/tags/$REAL_TAG" >/dev/null 2>&1 &&
  git -C "$REAL_PLATFORM" rev-parse -q --verify "refs/tags/$BASE_TAG" >/dev/null 2>&1; then
  echo "== настоящий репозиторий платформы"
  rm -f "${OUT:?}"
  CODE=0
  OUTPUT="$(bash "$SCRIPT" --platform-repo "$REAL_PLATFORM" --tag "$REAL_TAG" --out "$OUT" \
    --script "$HERE/../deploy/patch-9z/gateway/update-guard.sh" 2>&1)" || CODE=$?
  assert "сборка из $REAL_TAG: код 0 (получен $CODE)" "[[ $CODE == 0 ]]"
  [[ $CODE == 0 ]] || echo "$OUTPUT"
  unpack
  assert "настоящий пакет: манифест сходится" \
    "(cd \"$PKG\" && sha256sum --quiet -c MANIFEST.sha256)"
  assert "настоящий пакет: нет тестов, .env и кэшей" \
    "[[ -z \"\$(find \"$PKG\" -name tests -o -name '*.env*' -o -name __pycache__)\" ]]"
  real_commit="$(git -C "$REAL_PLATFORM" show "$REAL_TAG:vendor/labops-pii/VERSION" |
    sed -n 's/^commit: //p' | head -n 1)"
  assert "настоящий пакет: надстройка, вход config-env и вендор тега $REAL_TAG" \
    "[[ -f \"$PKG/platform/gateway/pii-guard/agentplatform_guard/app.py\" &&
        -f \"$PKG/platform/deploy/docker/config-env.sh\" && -n \"$real_commit\" ]] &&
     grep -qx 'library_commit=$real_commit' \"$PKG/VERSION\""
else
  echo "ПРОПУСК: нет репозитория платформы с тегами $BASE_TAG и $REAL_TAG"
fi

echo "--- итог: проверок $((PASS + FAIL)), провалов $FAIL"
((FAIL == 0))
