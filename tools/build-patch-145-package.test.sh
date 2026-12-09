#!/usr/bin/env bash
# Тест tools/build-patch-145-package.sh: состав пакета 145 (каталогов deploy/, migration/ и db/
# нет; compose.project.yml из HEAD - три новые переменные app с выключенными умолчаниями; эталон
# боя после patch-144 в reference/1.3.3-pragmatika.8/ - lock как дан в --prev-lock, пять файлов
# боя из ревизии боя), копии из HEAD, манифест, права и архив; проверки lock (версия
# 1.3.3-pragmatika.9, образы по digest), сравнение с lock patch-144 (меняется только app и обязан
# смениться), --prev-lock ровно один раз и только lock patch-144 (сумма закреплена; lock после
# patch-141, 139, 134, 133 или G10a не принимается), подтверждение подписей, закреплённые суммы
# эталонов, HEAD (package.json 1.3.3; compose.yml, compat.env и копия платформы как на бою;
# compose.project.yml - как на бою, кроме трёх новых переменных; в .env.example новых имён,
# кроме них, нет, и они описаны; db/, services/ и deploy/platform/ без изменений), четыре
# строки .env владельца (список тредов через запятые) и списки явных разрешений и переменных
# compose.project.yml равны спискам patch.sh, runbook (строки .env, printenv, копия .env, живые
# проверки, замеры), запрет секретов, закреплённая ревизия боя (пакет 144) в настоящем
# репозитории и собранный пакет 144, пометки «уточнить» в runbook, сборка из настоящего HEAD
# (до влития интеграции с новыми переменными - отказ), и что собранный пакет проходит проверки
# состава и подписей в самом patch.sh. Варианты - копии сборщика и patch.sh: флаги выключены
# (строк .env нет) и пустые списки PROJECT_APP_*. compose.project.yml и .env.example prod
# временного репозитория - файлы боя с тремя новыми переменными (не зависят от влития).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SCRIPT="${BUILD145_SCRIPT:-$HERE/build-patch-145-package.sh}"
PATCH_SH="${BUILD145_PATCH_SH:-$ROOT/deploy/patch-145/patch.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
VER_FROM="1.3.3-pragmatika.8"
VER_TO="1.3.3-pragmatika.9"
VER_141="1.3.3-pragmatika.7"
VER_139="1.3.3-pragmatika.6"
VER_134="1.3.3-pragmatika.1"
VER_133="1.3.2-pragmatika.1"
VER_G10A="1.1.13-pragmatika.3"
REFS=(compose.yml compat.env compose.project.yml platform/compose.base.yml
  platform/PLATFORM-VERSION)
# Строки .env пакета (решения владельца) и новые переменные compose.project.yml (умолчания -
# выключено); схема сводки - ключ patch-141 по явному разрешению ENV_LINES_PAST_ALLOWED.
DIGEST_KEY="SUPPLIER_DIGEST_SCHEME"
KIND_KEY="CONTRACT_OFFER_KIND_MATCH"
THREADS_KEY="MODEL_DIRECT_ROUTE_THREADS"
PERCALL_KEY="PSEUDONYMIZER_THREAD_PER_CALL"
THREADS_VAL="shortlist-compare,web-query-plan,web-hit-classify,site-text-edit"
ENV_PAIRS=("$DIGEST_KEY=v2" "$KIND_KEY=true" "$THREADS_KEY=$THREADS_VAL" "$PERCALL_KEY=true")
NEW_PAIRS=("$KIND_KEY=false" "$THREADS_KEY=" "$PERCALL_KEY=false")
OFF_PAIRS=("$DIGEST_KEY=current" "${NEW_PAIRS[@]}")
DIRECT_KEY="PRICE_RELEVANCE_DIRECT_ROUTE"

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
hex() { printf "%064d" 0 | tr 0 "$1"; }
git_t() { git -C "$REPO" -c user.name=t -c user.email=t@example.test "$@"; }
commit() { git_t add -A -f && git_t commit -q -m "$1"; }
# block_of <ИМЯ> <файл>: строки объявления массива `ИМЯ=(...)` (одной строкой или несколькими).
block_of() { awk -v n="$1=(" 'index($0, n) == 1 { p = 1 } p { print } p && /\)$/ { exit }' "$2"; }
str_of() { sed -n "s/^$1=\"\(.*\)\"\$/\1/p" "$2"; }
# set_list <файл> <ИМЯ> [элемент...]: объявление массива ИМЯ (одной строкой или несколькими) -
# одной строкой с этими элементами.
set_list() {
  python3 -I - "$@" <<'PY'
import re
import sys

path, name, items = sys.argv[1], sys.argv[2], sys.argv[3:]
text = open(path, encoding="utf-8").read()
pattern = r"^" + re.escape(name) + r"=\([^)]*\)$"
text, count = re.subn(pattern, name + "=(" + " ".join(items) + ")", text, count=1, flags=re.M)
if count != 1:
    sys.exit("set_list: нет " + name)
open(path, "w", encoding="utf-8").write(text)
PY
}
keys_sum() { grep -E '^BAI_[A-Z0-9_]+=' "$1" | LC_ALL=C sort | sha256sum | cut -d' ' -f1; }

# Lock боя после patch-144: images.lock пакета 144 (~/reports/pragmatika-p139/lock-144.lock).
REG="cr.yandex/crp47obpdt7rmbio2e8h"
LOCK144=(
  "ALLOY alloy 427c2579a5e8dc8b9b63a5b22a1f60954c055561907b5dbfe527147da3fc5062"
  "APP pragmatika-app a95ce41281a0a82ea807779a1fbad259baee3c7bce23645f57657e8e9766009d"
  "APP_BASE bai-app-base 647107a2547fa8ac2db8125b54c598a0c117abc39a739aac5fbae191ff9c121f"
  "DOCKER_PROXY docker-socket-proxy 2f92c6e85a1199b3403c99d7439695898a1\
62c69689b11130450ffadb352f0a0"
  "DOCUMENTS pragmatika-documents d42879348c245f7851d07b07bc57ce366eeb2a06e81cf98f64506b22ce0a2f3d"
  "DOCUMENTS_BASE bai-documents eeeeeb8f224a10154ebb9b6cfdeb069ed91a0779bbc5e6517ecd0159763082ee"
  "EMBEDDINGS bai-embeddings 5907867783a11617d5f3d5bce7a6859c1db6e4bd811f2dcb8469acfd8061bba0"
  "INDEXER bai-indexer bd2e40ee8d9b155da3030a3e28d6b17056f583a17cb3d441adced2970290191f"
  "MASK bai-mask b80b797b1aea9616897dde0293e6a70f1684f068c1820f04fa9126471f9fb7dc"
  "NGINX nginx 62223d644fa234c3a1cc785ee14242ec47a77364226f1c811d2f669f96dc2ac8"
  "POSTGRES pgvector eac621400b7b7ff52493883e41e930e3d104695fea5b68cc0c42370cf7880067"
  "PSEUDONYMIZER bai-pseudonymizer 7895df949231973456948005460f3793b127da2659781a07182172bf06a3436c"
  "SANDBOX bai-sandbox 06099b690eba32a1238a6a244abcf0836de44cf356fa674887008db2c26b2b52"
  "SPEECH bai-speech 7e535f3eb4c9ed2cb975d2ee7263c63d032ae78d24943540abfb35e47b2b9c0c"
)
NEW_APP="$REG/pragmatika-app@sha256:$(hex a)"
# write_lock <файл> <версия> [КЛЮЧ=ссылка...]: lock 144 с другой версией и заменами образов.
write_lock() {
  local file="$1" ver="$2" row key repo digest pair line
  shift 2
  {
    echo "# images.lock проекта"
    echo "BAI_VERSION=$ver"
    for row in "${LOCK144[@]}"; do
      read -r key repo digest <<<"$row"
      line="BAI_IMAGE_$key=$REG/$repo@sha256:$digest"
      for pair in "$@"; do
        [[ "${pair%%=*}" != "BAI_IMAGE_$key" ]] || line="$pair"
      done
      echo "$line"
    done
  } >"$file"
}

# Ревизия боя сборщика: в настоящем репозитории эталоны берутся отсюда.
BATTLE_REV_REAL="$(str_of BATTLE_FILES_REV "$SCRIPT")"
battle_file() { git -C "$ROOT" show "$BATTLE_REV_REAL:$1"; }
write_package_json() { # write_package_json <версия>
  printf '{\n  "name": "pragmatika",\n  "dependencies": {\n    "@business-ai/core": "%s",\n' "$1" \
    >"$REPO/package.json"
  printf '    "@business-ai/adapters": "%s",\n    "zod": "3.0.0"\n  },\n' "$1" \
    >>"$REPO/package.json"
  printf '  "devDependencies": {\n    "@business-ai/testing": "%s"\n  }\n}\n' "$1" \
    >>"$REPO/package.json"
}

# Временный репозиторий проекта. Первый коммит - бой после patch-144 (файлы deploy, .env.example,
# routes.tsv, db/ из ревизии боя, выдуманные services/ и src/), второй - prod (правка кода app,
# сценарии патча); сборщик обязан взять эталоны из первого, остальное - из второго.
REPO="$TMP/repo"
mkdir -p "$REPO/deploy/cutover" "$REPO/deploy/patch-145" "$REPO/deploy/platform" "$REPO/tools" \
  "$REPO/db/app/rollback" "$REPO/services/documents-docx" "$REPO/src"
for f in "${REFS[@]}" cutover/routes.tsv .env.example; do
  battle_file "deploy/$f" >"$REPO/deploy/$f"
done
for f in lib.sh verify-signatures.sh; do
  cp "$ROOT/deploy/cutover/$f" "$REPO/deploy/cutover/$f"
done
cp "$HERE/check-routes.sh" "$HERE/route-flags.tsv" "$REPO/tools/"
for f in app/027_supplier_types_places_offerings.sql app/028_supplier_other_type_pricing.sql \
  app/rollback/028_down.sql allowed-schema-diff.txt; do
  battle_file "db/$f" >"$REPO/db/$f"
done
echo "print('documents')" >"$REPO/services/documents-docx/main.py"
echo "export const supplierFromDisk = 'auto';" >"$REPO/src/disk.ts"
# Точка входа разовых команд: имена подкоманд - строковые литералы (как в настоящем файле).
write_cli() { # write_cli <подкоманда...>
  {
    echo "const CRM_COMMAND = 'crm-suppliers-sync';"
    echo "export const BACKGROUND_COMMAND_NAMES = ["
    printf "  '%s',\n" mail-info-backfill "$@"
    echo "  CRM_COMMAND,"
    echo "] as const;"
  } >"$REPO/src/background-cli.ts"
}
write_cli
echo "export {};" >"$REPO/src/supplier-kinds-backfill-cli.ts"
git -C "$REPO" init -q
write_package_json 1.3.3
commit battle
BATTLE="$(git -C "$REPO" rev-parse HEAD)"
echo "export const supplierFromDisk = 'ask';" >"$REPO/src/disk.ts"
cp "$PATCH_SH" "$REPO/deploy/patch-145/patch.sh"
# Runbook - настоящий (рабочая копия): его команды должны найтись в prod временного репозитория.
cp "$ROOT/deploy/patch-145/OWNER-RUNBOOK.md" "$REPO/deploy/patch-145/OWNER-RUNBOOK.md"
# Пометки «уточнить» (до влития итогового кода) проверяет свой случай ниже; здесь их снимаем.
sed -i 's/уточнить по итоговой ветке/см. RUNBOOK/g' "$REPO/deploy/patch-145/OWNER-RUNBOOK.md"
# Подкоманды точки входа в prod временного репозитория - все, что называет runbook.
RB_CMDS="$({ grep -oE 'background-cli\.ts[[:space:]]+[a-z][a-z0-9-]*' \
  "$REPO/deploy/patch-145/OWNER-RUNBOOK.md" || true; } | awk '{ print $2 }' | LC_ALL=C sort -u)"
# shellcheck disable=SC2086
write_cli crm-merged-map $RB_CMDS
# Файлы src/*.ts, которые называет runbook, в prod временного репозитория есть (заглушки).
for f in $({ grep -oE 'src/[A-Za-z0-9_/.-]+\.ts' "$REPO/deploy/patch-145/OWNER-RUNBOOK.md" \
  || true; } | LC_ALL=C sort -u); do
  [[ -e "$REPO/$f" ]] || { mkdir -p "$(dirname "$REPO/$f")"; echo "export {};" >"$REPO/$f"; }
done
cp "$HERE/transfer-images-145.sh" "$REPO/tools/"
# compose.project.yml и .env.example prod - файлы боя с тремя новыми переменными app (строки
# после прямого маршрута проверки строк; описания - в конце .env.example).
for pair in "${NEW_PAIRS[@]}"; do
  name="${pair%%=*}"
  sed -i "/^      PRICE_RELEVANCE_DIRECT_ROUTE: /a\\      $name: \${$name:-${pair#*=}}" \
    "$REPO/deploy/compose.project.yml"
  printf '# Новая переменная patch-145\n%s\n' "$pair" >>"$REPO/deploy/.env.example"
done
commit prod

# Lock: бой после patch-144 (настоящий), пакет 145 (порядок строк другой, с комментарием).
write_lock "$TMP/prev.good" "$VER_FROM"
write_lock "$TMP/images.tmp" "$VER_TO" "BAI_IMAGE_APP=$NEW_APP"
{ echo "# lock пакета 145"; tac "$TMP/images.tmp"; } >"$TMP/images.good"
echo "public-key" >"$TMP/cosign.pub"
make_sigs() { # make_sigs <файл> <result>
  local key ref
  printf '# verify-signatures v1\nlock_sha256=%s\npubkey_sha256=%s\ncosign=v3\n' \
    "$(sha256sum "$TMP/images.lock" | cut -d' ' -f1)" \
    "$(sha256sum "$TMP/cosign.pub" | cut -d' ' -f1)" >"$1"
  while IFS='=' read -r key ref; do
    [[ "$key" == BAI_IMAGE_* ]] && printf 'image\t%s\t%s\tOK\n' "$key" "$ref" >>"$1"
  done <"$TMP/images.lock"
  printf 'result=%s\n' "$2" >>"$1"
}
restore_locks() {
  cp "$TMP/images.good" "$TMP/images.lock"
  cp "$TMP/prev.good" "$TMP/prev.lock"
  make_sigs "$TMP/signatures.txt" OK
}
restore_locks

# build <аргументы...>: сборка во временном репозитории; код - в RC.
build() {
  RC=0
  BAI_PROJECT_DIR="$REPO" bash "$SCRIPT" "$@" >"$TMP/out.log" 2>&1 || RC=$?
}
run() { build --lock "$TMP/images.lock" --signatures "$TMP/signatures.txt" \
  --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev.lock" --battle-rev "$BATTLE" "$@"; }
# patch_preflight <каталог пакета> <журнал>: patch.sh пакета без боевого дерева; код - в RC.
mkdir -p "$TMP/home" "$TMP/bin"
printf '#!/usr/bin/env bash\nexit 0\n' >"$TMP/bin/docker"
chmod +x "$TMP/bin/docker"
patch_preflight() {
  RC=0
  env HOME="$TMP/home" PATH="$TMP/bin:$PATH" CUTOVER_NEW_DIR="$TMP/nolive" \
    CUTOVER_ENV_FILE="$TMP/none.env" CUTOVER_SECRETS_DIR="$TMP/nosecrets" \
    CUTOVER_COSIGN=/nonexistent bash "$1/patch.sh" --preflight-only >"$2" 2>&1 || RC=$?
}

# 0. Стиль и согласованность с patch.sh.
assert "bash -n" "bash -n '$SCRIPT'"
assert "строки сборщика и теста не длиннее $LIMIT" \
  "LC_ALL=C.UTF-8 awk -v n=$LIMIT 'length(\$0) > n { bad = 1 } END { exit bad }' \
   '$SCRIPT' '$HERE/build-patch-145-package.test.sh'"
assert "список REFERENCE_FILES patch.sh равен сборщику" \
  "[[ -n \"\$(block_of REFERENCE_FILES '$PATCH_SH')\" \
   && \"\$(block_of REFERENCE_FILES '$PATCH_SH')\" == \"\$(block_of REFERENCE_FILES '$SCRIPT')\" ]]"
for pair in PATCH_LOCK_KEYS:ALLOWED_LOCK_DIFF REQUIRED_LOCK_KEYS:REQUIRED_LOCK_DIFF \
  LOCK_VERSION_TO:TARGET_LOCK_VERSION LOCK_VERSION_FROM:PREV_LOCK_VERSION \
  PLATFORM_VERSION:PLATFORM_VERSION REFERENCE_LOCK:REFERENCE_LOCK PROJECT_FILE:PROJECT_FILE; do
  assert "${pair%%:*} patch.sh равен ${pair#*:} сборщика" \
    "[[ -n \"\$(str_of ${pair%%:*} '$PATCH_SH')\" \
     && \"\$(str_of ${pair%%:*} '$PATCH_SH')\" == \"\$(str_of ${pair#*:} '$SCRIPT')\" ]]"
done
for list in ENV_LINES ENV_LINES_PAST_ALLOWED PROJECT_APP_NEW_VARS PROJECT_APP_NEW_DEFAULTS \
  PROJECT_APP_DROPPED_VARS; do
  assert "$list patch.sh равен сборщику" \
    "[[ -n \"\$(block_of $list '$PATCH_SH')\" \
     && \"\$(block_of $list '$PATCH_SH')\" == \"\$(block_of $list '$SCRIPT')\" ]]"
done
assert "каталоги, которых нет в пакете, у patch.sh и сборщика одни" \
  "[[ \"\$(sed -n 's/^NO_PKG_DIRS=//p' '$PATCH_SH')\" \
     == \"\$(sed -n 's/^NO_PKG_DIRS=//p' '$SCRIPT')\" ]]"
KNOWN_PATCH="$(str_of KNOWN_LOCK_SUM_144 "$PATCH_SH")"
assert "известный lock закреплён одной версией $VER_FROM, сумма как в patch.sh" \
  "[[ \"\$(grep -cE '^  \"[0-9.]+-pragmatika\.[0-9]+=[0-9a-f]{64}\"\$' '$SCRIPT')\" -eq 1 ]] \
   && grep -qxF '  \"$VER_FROM=$KNOWN_PATCH\"' '$SCRIPT'"
assert "закреплённая сумма - lock пакета 144 (lock теста)" \
  "[[ \"\$(keys_sum '$TMP/prev.good')\" == '$KNOWN_PATCH' ]]"
if [[ -f "$HOME/reports/pragmatika-p139/lock-144.lock" ]]; then
  assert "закреплённая сумма равна сумме настоящего lock-144.lock" \
    "[[ \"\$(keys_sum '$HOME/reports/pragmatika-p139/lock-144.lock')\" == '$KNOWN_PATCH' ]]"
fi
# Ревизия боя - вершина ветки patch-144 (пакет .8): есть в репозитории, она - основа ветки
# patch-145 (предок HEAD); в ней patch-144 уже есть, patch-145 ещё нет.
assert "закреплённая ревизия боя есть в репозитории: patch-144 в ней есть, patch-145 нет" \
  "[[ \"\$BATTLE_REV_REAL\" =~ ^[0-9a-f]{40}\$ ]] \
   && git -C '$ROOT' cat-file -e '$BATTLE_REV_REAL:deploy/patch-144/patch.sh' \
   && ! git -C '$ROOT' cat-file -e '$BATTLE_REV_REAL:deploy/patch-145/patch.sh' 2>/dev/null"
assert "ревизия боя - предок HEAD (основа ветки patch-145)" \
  "git -C '$ROOT' merge-base --is-ancestor '$BATTLE_REV_REAL' HEAD"
for f in "${REFS[@]}"; do
  assert "закреплённая сумма эталона $f равна файлу ревизии боя" \
    "grep -qxF \"  \\\"$f=\$(battle_file 'deploy/$f' | sha256sum | cut -d' ' -f1)\\\"\" '$SCRIPT'"
done
# Собранный пакет 144 (если есть): то, что он оставил на бою, - эталоны ревизии боя
# (compose.project.yml - его новый файл, прочие - его эталоны), его lock - известный lock.
P144_TGZ="$HOME/reports/pragmatika-p139/patch-144.tgz"
if [[ -f "$P144_TGZ" ]]; then
  mkdir -p "$TMP/p144"
  tar -C "$TMP/p144" -xzf "$P144_TGZ"
  P144="$TMP/p144/patch-package"
  for f in "${REFS[@]}"; do
    src="$P144/reference/$VER_141/deploy/$f"
    [[ "$f" != compose.project.yml ]] || src="$P144/compose.project.yml"
    assert "эталон $f ревизии боя равен файлу, который оставил на бою пакет 144" \
      "battle_file 'deploy/$f' | cmp -s - '$src'"
  done
  assert "lock собранного пакета 144 - известный lock (сумма ключей)" \
    "[[ \"\$(keys_sum '$P144/images.lock')\" == '$KNOWN_PATCH' ]]"
fi

# Сборка из настоящего HEAD: на 1.3.3, без правок compose, db/ и services/, без новых
# переменных; нужны закоммиченные сценарии патча.
real_head_pending() {
  git -C "$ROOT" show "HEAD:deploy/patch-145/OWNER-RUNBOOK.md" 2>/dev/null | tr -s ' \n' '  ' \
    | grep -qF 'уточнить по итоговой ветке'
}
real_head_ready() {
  git -C "$ROOT" cat-file -e "HEAD:deploy/patch-145/OWNER-RUNBOOK.md" 2>/dev/null \
    && git -C "$ROOT" cat-file -e "HEAD:deploy/patch-145/patch.sh" 2>/dev/null \
    && git -C "$ROOT" cat-file -e "HEAD:tools/transfer-images-145.sh" 2>/dev/null
}
# Подкоманды background-cli.ts из runbook настоящего HEAD, которых нет в его
# src/background-cli.ts. Runbook 145 подкоманд не называет: список ожидается пустым; иначе падает
# проверка «подкоманды есть», а сборка обязана отказать именно на них.
REAL_RUNBOOK="$(git -C "$ROOT" show "HEAD:deploy/patch-145/OWNER-RUNBOOK.md" 2>/dev/null || true)"
REAL_CLI="$(git -C "$ROOT" show "HEAD:src/background-cli.ts" 2>/dev/null || true)"
REAL_MISSING=""
for cmd in $({ grep -oE 'background-cli\.ts[[:space:]]+[a-z][a-z0-9-]*' <<<"$REAL_RUNBOOK" \
  || true; } | awk '{ print $2 }' | LC_ALL=C sort -u); do
  grep -qE "['\"\`]$cmd['\"\`]" <<<"$REAL_CLI" || REAL_MISSING+=" $cmd"
done
RC=0
bash "$SCRIPT" --lock "$TMP/images.lock" --signatures "$TMP/signatures.txt" \
  --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev.lock" --out "$TMP/pkg-real" \
  >"$TMP/out-real.log" 2>&1 || RC=$?
if real_head_ready; then
  for dir in db services deploy/compose.yml deploy/platform; do
    assert "настоящий HEAD: $dir не менялся с ревизии боя" \
      "[[ -z \"\$(git -C '$ROOT' diff --name-only '$BATTLE_REV_REAL' HEAD -- '$dir')\" ]]"
  done
  assert "настоящий HEAD: в OWNER-RUNBOOK нет пометок «уточнить»" "! real_head_pending"
  assert "настоящий HEAD: подкоманды из OWNER-RUNBOOK есть в src/background-cli.ts" \
    "[[ -z '$REAL_MISSING' ]]"
  [[ -z "$REAL_MISSING" ]] || echo "  (нет:$REAL_MISSING)"
fi
if real_head_ready && real_head_pending; then
  # Пометки «уточнить» в runbook настоящего HEAD (до влития кода): проверка «нет пометок» выше
  # падает (так и задумано), сборка обязана отказать именно на них.
  echo "  (в OWNER-RUNBOOK пометки «уточнить» - до влития итогового кода так и задумано)"
  assert "настоящий HEAD: сборка отказывает именно на пометках «уточнить»" \
    "[[ $RC -eq $EXIT_FAILED ]] && grep -q 'остались пометки' '$TMP/out-real.log' \
     && [[ ! -e '$TMP/pkg-real/MANIFEST.sha256' ]]"
elif real_head_ready && [[ -n "$REAL_MISSING" ]]; then
  assert "настоящий HEAD: сборка отказывает именно на подкомандах runbook" \
    "[[ $RC -eq $EXIT_FAILED ]] && grep -q 'названы подкоманды' '$TMP/out-real.log' \
     && [[ ! -e '$TMP/pkg-real/MANIFEST.sha256' ]]"
elif real_head_ready && ! real_head_pending; then
  assert "настоящий HEAD $(git -C "$ROOT" rev-parse --short HEAD): пакет собирается" \
    "[[ $RC -eq 0 ]] && (cd '$TMP/pkg-real' && sha256sum -c --quiet MANIFEST.sha256)"
  if [[ $RC -eq 0 ]]; then
    patch_preflight "$TMP/pkg-real" "$TMP/patch-real.log"
    assert "настоящий HEAD: patch.sh принимает состав пакета" \
      "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'проверка состав пакета: ok' '$TMP/patch-real.log'"
  fi
elif ! real_head_ready; then
  assert "настоящий HEAD без сценариев патча: сборка не проходит (код 1)" \
    "[[ $RC -eq $EXIT_FAILED && ! -e '$TMP/pkg-real/MANIFEST.sha256' ]]"
fi

# 1. Сборка.
OUT="$TMP/pkg"
run --out "$OUT" --tgz "$TMP/p.tgz"
assert "сборка проходит" "[[ $RC -eq 0 ]]"
PKG_LIST="$(cd "$OUT" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
PKG_WANT="MANIFEST.sha256 OWNER-RUNBOOK.md compose.project.yml cosign.pub images.lock lib.sh "
PKG_WANT+="patch.sh "
PKG_WANT+="reference/$VER_FROM/deploy/compat.env reference/$VER_FROM/deploy/compose.project.yml "
PKG_WANT+="reference/$VER_FROM/deploy/compose.yml "
PKG_WANT+="reference/$VER_FROM/deploy/platform/PLATFORM-VERSION "
PKG_WANT+="reference/$VER_FROM/deploy/platform/compose.base.yml reference/$VER_FROM/images.lock "
PKG_WANT+="routes.tsv signatures.txt tools/check-routes.sh tools/route-flags.tsv "
PKG_WANT+="transfer-images-145.sh verify-signatures.sh "
assert "состав пакета - ровно ожидаемые файлы (нет deploy, migration, db, package.json)" \
  "[[ '$PKG_LIST' == '$PKG_WANT' ]]"
for pair in "patch.sh|deploy/patch-145/patch.sh" "compose.project.yml|deploy/compose.project.yml" \
  "OWNER-RUNBOOK.md|deploy/patch-145/OWNER-RUNBOOK.md" "lib.sh|deploy/cutover/lib.sh" \
  "verify-signatures.sh|deploy/cutover/verify-signatures.sh" \
  "transfer-images-145.sh|tools/transfer-images-145.sh" \
  "tools/check-routes.sh|tools/check-routes.sh" "tools/route-flags.tsv|tools/route-flags.tsv" \
  "routes.tsv|deploy/cutover/routes.tsv"; do
  assert "${pair%%|*} - копия из HEAD" \
    "git -C '$REPO' show HEAD:${pair#*|} | cmp -s - '$OUT/${pair%%|*}'"
done
for f in "${REFS[@]}"; do
  assert "reference/$VER_FROM/deploy/$f - из ревизии боя" \
    "git -C '$REPO' show $BATTLE:deploy/$f | cmp -s - '$OUT/reference/$VER_FROM/deploy/$f'"
done
assert "lock боя, lock пакета и подписи - как переданы" \
  "cmp -s '$TMP/prev.lock' '$OUT/reference/$VER_FROM/images.lock' \
   && cmp -s '$TMP/images.lock' '$OUT/images.lock' \
   && cmp -s '$TMP/signatures.txt' '$OUT/signatures.txt'"
assert "манифест сходится и покрывает все файлы" \
  "(cd '$OUT' && sha256sum -c --quiet MANIFEST.sha256) \
   && [[ \$(wc -l <'$OUT/MANIFEST.sha256') -eq \$((\$(find '$OUT' -type f | wc -l) - 1)) ]]"
assert "скрипты 755, прочие файлы 644, каталоги 755" \
  "[[ \$(stat -c %a '$OUT/patch.sh') == 755 && \$(stat -c %a '$OUT/tools/check-routes.sh') == 755 \
   && \$(stat -c %a '$OUT/transfer-images-145.sh') == 755 \
   && \$(stat -c %a '$OUT/images.lock') == 644 && \$(stat -c %a '$OUT/MANIFEST.sha256') == 644 \
   && \$(stat -c %a '$OUT/reference/$VER_FROM/deploy/platform') == 755 ]]"
assert "архив: режим 600, корень patch-package/" \
  "[[ \$(stat -c %a '$TMP/p.tgz') == 600 ]] \
   && ! tar -tzf '$TMP/p.tgz' | grep -qv '^patch-package/'"
assert "вывод сборки: прежнее состояние, lock, compose.project.yml и четыре строки .env" \
  "grep -q 'прежнее состояние: $VER_FROM (patch-144), платформа 1.3.3' '$TMP/out.log' \
   && grep -q 'из файлов дерева только images.lock (compose.project.yml заменяется: 1) и' \
     '$TMP/out.log' && grep -qF 'строки .env: ${ENV_PAIRS[*]}, миграций нет' '$TMP/out.log' \
   && ! grep -q 'BUILD145_KNOWN_LOCKS' '$TMP/out.log'"
mkdir -p "$TMP/unpack"
tar -C "$TMP/unpack" -xzf "$TMP/p.tgz"
assert "распакованный архив проходит манифест" \
  "(cd '$TMP/unpack/patch-package' && sha256sum -c --quiet MANIFEST.sha256)"
# Собранный пакет проходит проверку состава и подписей в самом patch.sh: отказ только дальше
# (боевого дерева нет).
patch_preflight "$TMP/unpack/patch-package" "$TMP/patch.log"
assert "patch.sh принимает состав и подписи пакета, отказ только на боевом дереве" \
  "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'проверка целостность пакета: ok' '$TMP/patch.log' \
   && grep -q 'проверка состав пакета: ok' '$TMP/patch.log' \
   && grep -q 'проверка подписи образов: ok' '$TMP/patch.log' \
   && grep -q 'это не дерево v2' '$TMP/patch.log'"

# 2. lock боя в другом порядке и с комментарием; без подписей; подмена известной суммы.
{ echo "# снят с боя"; tac "$TMP/prev.good"; } >"$TMP/prev-live.lock"
build --lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev-live.lock" --battle-rev "$BATTLE" --out "$TMP/pkg-live"
assert "--prev-lock снят с боя (другой порядок строк, комментарий): код 0" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/prev-live.lock' '$TMP/pkg-live/reference/$VER_FROM/images.lock'"
assert "без --signatures: подписей нет, предупреждение" \
  "[[ ! -e '$TMP/pkg-live/signatures.txt' ]] && grep -q 'нужен cosign' '$TMP/out.log'"
write_lock "$TMP/prev-fake.lock" "$VER_FROM" "BAI_IMAGE_SPEECH=$REG/bai-speech@sha256:$(hex f)"
write_lock "$TMP/images-fake.lock" "$VER_TO" "BAI_IMAGE_APP=$NEW_APP" \
  "BAI_IMAGE_SPEECH=$REG/bai-speech@sha256:$(hex f)"
build --lock "$TMP/images-fake.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev-fake.lock" --battle-rev "$BATTLE" --out "$TMP/pkg-fake"
assert "без подмены - закреплённая сумма: чужой lock той же версии не принят" \
  "[[ $RC -eq $EXIT_FAILED ]] && grep -q 'не совпадает с известным lock' '$TMP/out.log'"
RC=0
BUILD145_KNOWN_LOCKS="$VER_FROM=$(keys_sum "$TMP/prev-fake.lock")" BAI_PROJECT_DIR="$REPO" \
  bash "$SCRIPT" --lock "$TMP/images-fake.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev-fake.lock" --battle-rev "$BATTLE" --out "$TMP/pkg-fake2" \
  >"$TMP/out.log" 2>&1 || RC=$?
assert "подмена суммы (BUILD145_KNOWN_LOCKS): код 0 и предупреждение" \
  "[[ $RC -eq 0 ]] && grep -q 'BUILD145_KNOWN_LOCKS' '$TMP/out.log'"
patch_preflight "$TMP/pkg-fake2" "$TMP/patch-fake.log"
assert "пакет с подменой суммы patch.sh не принимает: эталон не lock patch-144" \
  "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'не lock patch-144' '$TMP/patch-fake.log'"
echo "# правка без коммита" >>"$REPO/deploy/patch-145/OWNER-RUNBOOK.md"
run --out "$TMP/pkg-dirty"
assert "незакоммиченная правка не попадает в пакет, есть предупреждение" \
  "[[ $RC -eq 0 ]] && ! grep -q 'без коммита' '$TMP/pkg-dirty/OWNER-RUNBOOK.md' \
   && grep -q 'незакоммиченные' '$TMP/out.log'"
git_t checkout -q -- deploy/patch-145/OWNER-RUNBOOK.md

# 3. Вызов.
RC=0
bash "$SCRIPT" --help >"$TMP/help.log" 2>&1 || RC=$?
assert "--help: код 0, ключи" \
  "[[ $RC -eq 0 ]] && grep -q -- '--prev-lock' '$TMP/help.log' \
   && grep -q -- '--battle-rev' '$TMP/help.log' \
   && grep -q -- '--signatures' '$TMP/help.log' && grep -q -- '--tgz' '$TMP/help.log'"
usage_case() { # usage_case <описание> <аргументы...>
  local what="$1"
  shift
  build "$@"
  assert "вызов: $what - код 2" "[[ $RC -eq $EXIT_USAGE ]]"
}
COMMON=(--lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub")
usage_case "неизвестный ключ" --bogus
usage_case "--platform-lock (у патча 145 его нет)" --out "$TMP/u0" "${COMMON[@]}" \
  --prev-lock "$TMP/prev.lock" --platform-lock "$TMP/prev.lock"
usage_case "без --lock" --out "$TMP/u1" --prev-lock "$TMP/prev.lock"
usage_case "без --prev-lock" --out "$TMP/u2" "${COMMON[@]}"
usage_case "два --prev-lock" --out "$TMP/u3" "${COMMON[@]}" --prev-lock "$TMP/prev.lock" \
  --prev-lock "$TMP/prev-live.lock"
usage_case "нет файла подписей" --out "$TMP/u5" "${COMMON[@]}" --prev-lock "$TMP/prev.lock" \
  --signatures "$TMP/none"
usage_case "нет файла --prev-lock" --out "$TMP/u6" "${COMMON[@]}" --prev-lock "$TMP/none"
usage_case "каталог не пуст" --out "$OUT" "${COMMON[@]}" --prev-lock "$TMP/prev.lock"
assert "вызов с ошибкой: каталоги не созданы" \
  "[[ ! -e '$TMP/u0' && ! -e '$TMP/u2' && ! -e '$TMP/u3' && ! -e '$TMP/u6' ]]"

# 4. Отказы сборки: код 1, манифеста нет.
CASE=0
fail_build() { # fail_build <описание> <фрагмент сообщения>
  CASE=$((CASE + 1))
  run --out "$TMP/f$CASE"
  assert "$1: код 1" "[[ $RC -eq $EXIT_FAILED ]]"
  assert "$1: причина названа" "grep -qF -- '$2' '$TMP/out.log'"
  assert "$1: манифеста нет" "[[ ! -e '$TMP/f$CASE/MANIFEST.sha256' ]]"
}
lock_case() { # lock_case <файл> <sed> <описание> <фрагмент>
  restore_locks
  sed -i "$2" "$TMP/$1"
  make_sigs "$TMP/signatures.txt" OK
  fail_build "$3" "$4"
}
for key in BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS; do
  lock_case images.lock "/^$key=/d" "в lock нет $key" "нет $key"
  lock_case images.lock "s|^$key=.*|$key=$REG/x:latest|" "$key по тегу" "нет $key"
done
lock_case images.lock "s|^BAI_VERSION=.*|BAI_VERSION=1.3.3-pragmatika.10|" "версия lock не та" \
  "BAI_VERSION=$VER_TO"
# Бой не после patch-144: lock patch-141, 139, 134, 133 или G10a в --prev-lock не принимается.
for ver in "$VER_141" "$VER_139" "$VER_134" "$VER_133" "$VER_G10A"; do
  lock_case prev.lock "s|^BAI_VERSION=.*|BAI_VERSION=$ver|" "--prev-lock версии $ver" \
    "сначала patch-144"
done
lock_case prev.lock "s|^BAI_IMAGE_ALLOY=\([^@]*\)@.*|BAI_IMAGE_ALLOY=\1@sha256:$(hex f)|" \
  "lock боя не известный" "не совпадает с известным lock"
for key in ALLOY DOCUMENTS DOCUMENTS_BASE APP_BASE PSEUDONYMIZER MASK; do
  lock_case images.lock "s|^BAI_IMAGE_$key=\([^@]*\)@.*|BAI_IMAGE_$key=\1@sha256:$(hex f)|" \
    "lock меняет $key" "по BAI_IMAGE_$key"
done
lock_case images.lock "/^BAI_IMAGE_ALLOY=/d" "lock теряет ключ" "по BAI_IMAGE_ALLOY"
lock_case images.lock "\$a BAI_IMAGE_NEWSVC=$REG/n@sha256:$(hex e)" "lock добавляет ключ" \
  "по BAI_IMAGE_NEWSVC"
old_app="$(grep "^BAI_IMAGE_APP=" "$TMP/prev.good")"
lock_case images.lock "s|^BAI_IMAGE_APP=.*|$old_app|" "lock не меняет app" \
  "не меняет BAI_IMAGE_APP относительно lock patch-144"
restore_locks
make_sigs "$TMP/signatures.txt" FAIL
fail_build "подписи result=FAIL" "подтверждение подписей"
restore_locks
sed -i '/BAI_IMAGE_MASK/d' "$TMP/signatures.txt"
fail_build "подписи без mask" "подтверждение подписей"
restore_locks
echo "# другой" >>"$TMP/images.lock"
fail_build "подписи от другого lock" "подтверждение подписей"
restore_locks

# Дефекты HEAD.
head_case() { # head_case <описание> <фрагмент> <команда правки в $REPO>
  eval "$3"
  commit "$1"
  fail_build "$1" "$2"
  git_t reset -q --hard HEAD~1
}
PROJ="\$REPO/deploy/compose.project.yml"
ENVX="\$REPO/deploy/.env.example"
head_case "package.json с платформой 1.3.2" "пакеты платформы не 1.3.3" 'write_package_json 1.3.2'
head_case "в package.json нет пакетов платформы" "нет пакетов @business-ai/" \
  'echo "{}" >"$REPO/package.json"'
for f in "${REFS[@]}"; do
  [[ "$f" != compose.project.yml ]] || continue
  head_case "в HEAD изменён deploy/$f" "HEAD:deploy/$f отличается от боя" \
    "echo '# правка' >>\"\$REPO/deploy/$f\""
done
NEWVAR_SED='0,/^      PRICE_DISK_SYNC_AT: .*/s//&\n      DISK_NEW_FLAG: ${DISK_NEW_FLAG:-}/'
head_case "лишняя переменная app в compose.project.yml" "лишняя строка DISK_NEW_FLAG" \
  "sed -i \"\$NEWVAR_SED\" \"$PROJ\""
head_case "compose.project.yml: подбор по виду включён по умолчанию" \
  "умолчание не то у $KIND_KEY" "sed -i 's/$KIND_KEY:-false/$KIND_KEY:-true/' \"$PROJ\""
head_case "compose.project.yml: нет переменной п.5" "не добавлена ровно один раз $KIND_KEY" \
  "sed -i '/$KIND_KEY/d' \"$PROJ\""
head_case "compose.project.yml: прямой маршрут включён по умолчанию" \
  "удалена или изменена строка $DIRECT_KEY" \
  "sed -i 's/$DIRECT_KEY:-false/$DIRECT_KEY:-true/' \"$PROJ\""
head_case "compose.project.yml: схема сводки не current" "строка $DIGEST_KEY" \
  "sed -i 's/$DIGEST_KEY:-current/$DIGEST_KEY:-v2/' \"$PROJ\""
head_case "новая переменная в .env.example" "новые переменные: DISK_SUPPLIER_ASK" \
  "printf '# Новый флаг\n#DISK_SUPPLIER_ASK=true\n' >>\"$ENVX\""
head_case "новая заданная переменная в .env.example" "новые переменные: TELEGRAM_RETRY_MAX" \
  "printf 'TELEGRAM_RETRY_MAX=3\n' >>\"$ENVX\""
head_case "в .env.example нет переменной п.5" "нет $KIND_KEY: новая переменная app не описана" \
  "sed -i '/^#\\?$KIND_KEY=/d' \"$ENVX\""
head_case "новая миграция" "db/ изменился после ревизии боя" \
  'echo "SELECT 1;" >"$REPO/db/app/029_more.sql"'
head_case "изменена прежняя миграция" "db/ изменился после ревизии боя" \
  'echo "-- x" >>"$REPO/db/app/028_supplier_other_type_pricing.sql"'
head_case "изменён services/ (код documents)" "services/ изменился" \
  'echo "# x" >>"$REPO/services/documents-docx/main.py"'
head_case "миграция платформы в deploy/platform" "deploy/platform/ изменился" \
  'mkdir -p "$REPO/deploy/platform/db" && echo "SELECT 1;" >"$REPO/deploy/platform/db/099.sql"'
head_case "patch.sh пишет не те строки .env, что сборщик" \
  "ENV_LINES в HEAD:deploy/patch-145/patch.sh не тот" \
  "set_list \"\$REPO/deploy/patch-145/patch.sh\" ENV_LINES ${ENV_PAIRS[*]:0:2}"
head_case "patch.sh: список тредов короче, чем у сборщика" \
  "ENV_LINES в HEAD:deploy/patch-145/patch.sh не тот" \
  "sed -i 's/,site-text-edit\$//' \"\$REPO/deploy/patch-145/patch.sh\""
head_case "у patch.sh другое явное разрешение, чем у сборщика" \
  "ENV_LINES_PAST_ALLOWED в HEAD:deploy/patch-145/patch.sh не тот" \
  "sed -i 's/^ENV_LINES_PAST_ALLOWED=(.*/ENV_LINES_PAST_ALLOWED=($DIRECT_KEY=true)/' \
     \"\$REPO/deploy/patch-145/patch.sh\""
head_case "PROJECT_APP_NEW_VARS patch.sh не тот, что у сборщика" \
  "PROJECT_APP_NEW_VARS в HEAD:deploy/patch-145/patch.sh не тот" \
  "set_list \"\$REPO/deploy/patch-145/patch.sh\" PROJECT_APP_NEW_VARS \"$KIND_KEY=false\""
for word in "Оценка поставщика" shortlist_web_details 5ч 5ш 5э contract_offer_kind_match \
  supplier_digest_time_out model_direct_route_unavailable model_direct_route_echo_mismatch; do
  head_case "в runbook нет «$word»" "нет «$word»" \
    "sed -i 's/$word/xx/g' \"\$REPO/deploy/patch-145/OWNER-RUNBOOK.md\""
done
head_case "в runbook список тредов не целиком" "нет «$THREADS_KEY=$THREADS_VAL»" \
  "sed -i 's/,site-text-edit//g' \"\$REPO/deploy/patch-145/OWNER-RUNBOOK.md\""
head_case "compose.project.yml: нет переменной прямого пути" \
  "не добавлена ровно один раз $THREADS_KEY" "sed -i '/ $THREADS_KEY: /d' \"$PROJ\""
head_case "compose.project.yml: свой тред включён по умолчанию" "умолчание не то у $PERCALL_KEY" \
  "sed -i 's/$PERCALL_KEY:-false/$PERCALL_KEY:-true/' \"$PROJ\""
head_case "в .env.example нет переменной своего треда" \
  "нет $PERCALL_KEY: новая переменная app не описана" "sed -i '/^#\\?$PERCALL_KEY=/d' \"$ENVX\""
head_case "в runbook нет проверки printenv" "нет «printenv»" \
  "sed -i 's/printenv/print-env/g' \"\$REPO/deploy/patch-145/OWNER-RUNBOOK.md\""
head_case "в runbook нет копии .env для отката" "нет «env-before-patch145»" \
  "sed -i 's/env-before-patch145/env-before/g' \"\$REPO/deploy/patch-145/OWNER-RUNBOOK.md\""
head_case "в runbook пометка с переносом строки" "остались пометки «уточнить по итоговой ветке»" \
  'printf "Шаг (уточнить по\nитоговой ветке).\n" >>"$REPO/deploy/patch-145/OWNER-RUNBOOK.md"'
head_case "в runbook незаполненная ссылка" "остались пометки «уточнить по итоговой ветке»" \
  'echo "Рецепт - RUNBOOK (раздел: уточнить по итоговой ветке)." \
     >>"$REPO/deploy/patch-145/OWNER-RUNBOOK.md"'
head_case "в runbook подкоманда, которой нет в background-cli.ts" \
  "названы подкоманды, которых нет в HEAD:src/background-cli.ts: crm-unknown-cmd" \
  'echo "docker exec pragmatika-app-1 bun run src/background-cli.ts crm-unknown-cmd" \
     >>"$REPO/deploy/patch-145/OWNER-RUNBOOK.md"'
# Runbook зовёт crm-merged-map (дописывается в случае), а в background-cli.ts её нет.
RB_MERGED='echo "docker exec pragmatika-app-1 bun run src/background-cli.ts crm-merged-map" \
  >>"$REPO/deploy/patch-145/OWNER-RUNBOOK.md"'
head_case "из background-cli.ts пропала подкоманда crm-merged-map" \
  "нет в HEAD:src/background-cli.ts: crm-merged-map" "$RB_MERGED; write_cli"
head_case "подкоманда только в комментарии background-cli.ts" \
  "нет в HEAD:src/background-cli.ts: crm-merged-map" \
  "$RB_MERGED; write_cli; echo '// crm-merged-map - позже' >>\"\$REPO/src/background-cli.ts\""
# Runbook 145 подкоманд не называет: случай дописывает вызов и убирает точку входа.
head_case "нет src/background-cli.ts" "в HEAD его нет" \
  "$RB_MERGED; rm \"\$REPO/src/background-cli.ts\""
head_case "в runbook назван src/*.ts, которого нет в HEAD" \
  "назван src/missing-cli.ts, а в HEAD его нет" \
  'echo "docker exec pragmatika-app-1 bun run src/missing-cli.ts" \
     >>"$REPO/deploy/patch-145/OWNER-RUNBOOK.md"'
head_case "нет runbook" "deploy/patch-145/OWNER-RUNBOOK.md" \
  'rm "$REPO/deploy/patch-145/OWNER-RUNBOOK.md"'
head_case "нет patch.sh" "deploy/patch-145/patch.sh" 'rm "$REPO/deploy/patch-145/patch.sh"'
head_case "нет сценария переноса" "tools/transfer-images-145.sh" \
  'rm "$REPO/tools/transfer-images-145.sh"'
head_case "закрытый ключ в runbook" "закрытое ключевое" \
  'echo "-----BEGIN PRIVATE KEY-----" >>"$REPO/deploy/patch-145/OWNER-RUNBOOK.md"'
# Правка только комментария в .env.example и кода app - не повод для отказа.
printf '# уточнён комментарий\n' >>"$REPO/deploy/.env.example"
echo "export const telegramRetries = 3;" >"$REPO/src/telegram.ts"
commit "comment and code"
run --out "$TMP/pkg-comment"
assert "комментарий в .env.example и правка кода app: сборка проходит" "[[ $RC -eq 0 ]]"
git_t reset -q --hard HEAD~1
# Правка текста существующего комментария и значения прежней переменной - тоже не отказ.
sed -i '0,/^# /s//# Уточнено: /; s/^PRICE_DISK_SUPPLIER_MODEL_ENABLED=.*/&  /' \
  "$REPO/deploy/.env.example"
commit "reworded comment"
run --out "$TMP/pkg-reword"
assert "переписан комментарий в .env.example, новых имён нет: сборка проходит" \
  "[[ $RC -eq 0 ]] && [[ -n \"\$(git -C '$REPO' diff HEAD~1 -- deploy/.env.example)\" ]]"
git_t reset -q --hard HEAD~1
# Ревизия боя не та.
PROD="$(git -C "$REPO" rev-parse HEAD)"
battle_case() { # battle_case <описание> <фрагмент> <ревизия боя>
  CASE=$((CASE + 1))
  build "${COMMON[@]}" --prev-lock "$TMP/prev.lock" --battle-rev "$3" --out "$TMP/f$CASE"
  assert "$1: код 1" "[[ $RC -eq $EXIT_FAILED ]]"
  assert "$1: причина названа" "grep -qF -- '$2' '$TMP/out.log'"
  assert "$1: манифеста нет" "[[ ! -e '$TMP/f$CASE/MANIFEST.sha256' ]]"
}
git -C "$REPO" show "$BATTLE:deploy/compose.project.yml" >"$TMP/proj"
git -C "$ROOT" show d9a9037:deploy/compose.project.yml >"$REPO/deploy/compose.project.yml"
commit "old battle"
OLD_BATTLE="$(git -C "$REPO" rev-parse HEAD)"
git_t reset -q --hard HEAD~1
battle_case "ревизия боя до patch-135" "compose.project.yml из ${OLD_BATTLE:0:12} не тот" \
  "$OLD_BATTLE"
battle_case "ревизии боя нет" "нет ревизии боя" "$(hex f | cut -c1-40)"
battle_case "в ревизии боя нет файлов compose" "нет deploy/compose.yml" \
  "$(git_t commit-tree -m empty "$(git -C "$REPO" mktree </dev/null)")"
RC=0
BAI_PROJECT_DIR="$REPO" bash "$SCRIPT" "${COMMON[@]}" --prev-lock "$TMP/prev.lock" \
  --out "$TMP/pkg-default" >"$TMP/out.log" 2>&1 || RC=$?
assert "без --battle-rev - закреплённая ревизия (во временном репозитории её нет)" \
  "[[ $RC -eq $EXIT_FAILED ]] && grep -qF '$BATTLE_REV_REAL' '$TMP/out.log'"
[[ -n "$PROD" ]]

# 5. Флаги выключены (если владелец отзовёт решения до выкатки): копии сборщика и patch.sh без
# строк .env (у patch.sh - ожидаемые умолчания); compose.project.yml в пакете - из HEAD.
SCRIPT_REAL="$SCRIPT"
cp "$SCRIPT_REAL" "$TMP/build-off.sh"
set_list "$TMP/build-off.sh" ENV_LINES
SCRIPT="$TMP/build-off.sh"
set_list "$REPO/deploy/patch-145/patch.sh" ENV_LINES
set_list "$REPO/deploy/patch-145/patch.sh" ENV_EXPECT_DEFAULT "${OFF_PAIRS[@]}"
commit "flags off"
run --out "$TMP/pkg-off"
assert "флаги выключены: сборка проходит, строк .env нет, compose.project.yml в пакете" \
  "[[ $RC -eq 0 && -e '$TMP/pkg-off/compose.project.yml' ]] \
   && grep -q 'compose.project.yml заменяется: 1) и строки .env: нет' '$TMP/out.log' \
   && grep -qx 'ENV_LINES=()' '$TMP/pkg-off/patch.sh'"
if [[ $RC -eq 0 ]]; then
  patch_preflight "$TMP/pkg-off" "$TMP/patch-off.log"
  assert "флаги выключены: patch.sh принимает состав пакета" \
    "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'проверка состав пакета: ok' '$TMP/patch-off.log'"
fi
SCRIPT="$SCRIPT_REAL"
git_t reset -q --hard HEAD~1

# 6. Списки PROJECT_APP_* пусты: копии сборщика и patch.sh без строк .env и новых переменных,
# compose.project.yml и .env.example HEAD - как на бою; compose.project.yml в пакет не
# кладётся.
cp "$SCRIPT_REAL" "$TMP/build-empty.sh"
set_list "$TMP/build-empty.sh" ENV_LINES
set_list "$TMP/build-empty.sh" PROJECT_APP_NEW_VARS
SCRIPT="$TMP/build-empty.sh"
set_list "$REPO/deploy/patch-145/patch.sh" ENV_LINES
set_list "$REPO/deploy/patch-145/patch.sh" PROJECT_APP_NEW_VARS
set_list "$REPO/deploy/patch-145/patch.sh" ENV_EXPECT_DEFAULT "$DIGEST_KEY=current"
git -C "$REPO" show "$BATTLE:deploy/compose.project.yml" >"$REPO/deploy/compose.project.yml"
git -C "$REPO" show "$BATTLE:deploy/.env.example" >"$REPO/deploy/.env.example"
commit "empty project lists"
run --out "$TMP/pkg-empty"
assert "пустые списки: сборка проходит, compose.project.yml в пакет не кладётся" \
  "[[ $RC -eq 0 && ! -e '$TMP/pkg-empty/compose.project.yml' ]] \
   && grep -q 'compose.project.yml заменяется: 0) и строки .env: нет' '$TMP/out.log'"
if [[ $RC -eq 0 ]]; then
  patch_preflight "$TMP/pkg-empty" "$TMP/patch-empty.log"
  assert "пустые списки: patch.sh принимает состав пакета" \
    "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'проверка состав пакета: ok' '$TMP/patch-empty.log' \
     && grep -q 'compose.project.yml не меняется' '$TMP/patch-empty.log'"
fi
NEWKIND_SED="0,/^      PRICE_DISK_SYNC_AT: .*/s//&\n      $KIND_KEY: \${$KIND_KEY:-false}/"
head_case "пустые списки: в compose.project.yml HEAD строка п.5" "лишняя строка $KIND_KEY" \
  "sed -i \"\$NEWKIND_SED\" \"$PROJ\""
head_case "пустые списки: п.5 описан в .env.example" "новые переменные: $KIND_KEY" \
  "printf '# Подбор по виду товара\n#$KIND_KEY=true\n' >>\"$ENVX\""
SCRIPT="$SCRIPT_REAL"
git_t reset -q --hard HEAD~1

echo "----"
echo "PASS=$PASS FAIL=$FAIL"
((FAIL == 0))
