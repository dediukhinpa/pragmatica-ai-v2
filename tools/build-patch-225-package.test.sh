#!/usr/bin/env bash
# Тест tools/build-patch-225-package.sh (пакет .84, 1.3.3-pragmatika.84f): состав пакета 225
# (каталогов deploy/, migration/ и db/ нет; compose.project.yml в пакет не кладётся - новых
# переменных app нет; эталон боя после patch-224 в reference/1.3.3-pragmatika.84e/ - lock как дан
# в --prev-lock, пять файлов боя из ревизии боя), копии из HEAD, манифест, права и архив;
# проверки lock (версия .84, образы по digest), сравнение с lock patch-224 (меняется только app и
# обязан смениться; смена app-base - отказ), --prev-lock ровно один раз и только lock patch-224
# (lock после patch-146, 147, 145, ..., G10a не принимается), подтверждение подписей,
# закреплённые суммы эталонов, HEAD
# (package.json 1.3.4; файлы боя без правок; в .env.example новых имён нет; db/, deploy/platform/
# и services/ вне кода documents без изменений, код documents изменён, маршруты
# /docx/xls-to-xlsx в routes.tsv), пустые списки строк .env и переменных
# равны спискам patch.sh,
# описания умолчаний кода в .env.example (ENV_EXAMPLE_DOC_ONLY: compose их app не передаёт),
# runbook (printenv, копия .env, откат, опоры флагов .83 и info@, маршрут /docx/xls-to-xlsx,
# без писем поставщикам и имён инструментов), подписи обоих новых образов, запрет
# секретов, пометки
# «уточнить» в runbook и заглушки TODO(225) в patch.sh, и что собранный пакет проходит проверки
# состава и подписей в самом patch.sh.
# Закреплённые значения (сумма lock .83, ревизия боя, суммы эталонов) сверяются с настоящими
# (lock-224.lock, если он читается, и файлы ревизии боя); настоящий сборщик собирает пакет из
# HEAD на настоящем lock .83 (lock пакета - настоящий lock-225, если он есть). Код .84 сборщик
# не сверяет: runbook не зовёт новых команд. Прочие случаи идут
# на копии сборщика, где сумма lock - синтетики стенда: lock 145 с выдуманными образами app
# (.83) и pseudonymizer (.11) и настоящей основой app-base 1.3.4.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SCRIPT="${BUILD225_SCRIPT:-$HERE/build-patch-225-package.sh}"
PATCH_SH="${BUILD225_PATCH_SH:-$ROOT/deploy/patch-225/patch.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
VER_FROM="1.3.3-pragmatika.84e"
VER_TO="1.3.3-pragmatika.84f"
VER_146="1.3.3-pragmatika.11"
VER_147="1.3.3-pragmatika.10"
VER_145="1.3.3-pragmatika.9"
VER_144="1.3.3-pragmatika.8"
VER_141="1.3.3-pragmatika.7"
VER_139="1.3.3-pragmatika.6"
VER_134="1.3.3-pragmatika.1"
VER_133="1.3.2-pragmatika.1"
VER_G10A="1.1.13-pragmatika.3"
REFS=(compose.yml compat.env compose.project.yml platform/compose.base.yml
  platform/PLATFORM-VERSION)
# Выдуманная новая переменная app (не из списков .84): для случаев «списки не те».
NEW_KEY="SUPPLIER_FORM_NEW_ROWS"
# Списки пакета - из patch.sh (их пишет tools/release-patch-225.sh по входу сборки).
# src_list <ИМЯ>: объявление массива ИМЯ из patch.sh (с комментариями внутри) - в текущую среду.
src_list() {
  local block
  block="$(awk -v n="$1=(" 'index($0, n) == 1 { p = 1 } p { print } p && /\)$/ { exit }' \
    "$PATCH_SH")"
  [[ -n "$block" ]] || { echo "в $PATCH_SH нет $1" >&2; exit 2; }
  eval "$block"
}
src_list ENV_LINES
src_list ENV_EXPECT_DEFAULT
src_list ENV_EXPECT_NONEMPTY
src_list PROJECT_APP_NEW_VARS
src_list PROJECT_APP_NEW_DEFAULTS
src_list PROJECT_APP_DROPPED_VARS
src_list PROJECT_EXTRA_LINES
# Строки .env, опоры, новые переменные compose.project.yml (с умолчаниями), смены умолчаний и
# убранные переменные.
ENV_PAIRS=("${ENV_LINES[@]}")
EXPECT_PAIRS=("${ENV_EXPECT_DEFAULT[@]}")
NONEMPTY_NAMES=("${ENV_EXPECT_NONEMPTY[@]}")
NEW_PAIRS=("${PROJECT_APP_NEW_VARS[@]}")
NEWDEF_PAIRS=("${PROJECT_APP_NEW_DEFAULTS[@]}")
DROP_NAMES=("${PROJECT_APP_DROPPED_VARS[@]}")
EXTRA_LINES=("${PROJECT_EXTRA_LINES[@]}")
unset ENV_LINES ENV_EXPECT_DEFAULT ENV_EXPECT_NONEMPTY PROJECT_APP_NEW_VARS \
  PROJECT_APP_NEW_DEFAULTS PROJECT_APP_DROPPED_VARS PROJECT_EXTRA_LINES
# Первая строка .env и первая новая переменная - для случаев с одним ключом (нет - случаи
# пропускаются).
E1="${ENV_PAIRS[0]:-}"
N1="${NEW_PAIRS[0]:-}"
N1_NAME="${N1%%=*}"
# Заменяется ли compose.project.yml (новые переменные, смены умолчаний, убранные).
PROJ_REPLACE=0
((${#NEW_PAIRS[@]} + ${#NEWDEF_PAIRS[@]} + ${#DROP_NAMES[@]} + ${#EXTRA_LINES[@]} == 0)) \
  || PROJ_REPLACE=1
# Переменные прошлых патчей в compose.project.yml боя (их строки патч не меняет).
DIGEST_KEY="SUPPLIER_DIGEST_SCHEME"
KIND_KEY="CONTRACT_OFFER_KIND_MATCH"
THREADS_KEY="MODEL_DIRECT_ROUTE_THREADS"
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
import sys

path, name, items = sys.argv[1], sys.argv[2], sys.argv[3:]
lines = open(path, encoding="utf-8").read().splitlines(keepends=True)
# От строки `ИМЯ=(` до первой строки, кончающейся `)` (комментарии внутри скобкой не кончаются).
start = next((i for i, line in enumerate(lines) if line.startswith(name + "=(")), None)
if start is None:
    sys.exit("set_list: нет " + name)
end = next(i for i in range(start, len(lines)) if lines[i].rstrip().endswith(")"))
lines[start:end + 1] = [name + "=(" + " ".join(items) + ")\n"]
open(path, "w", encoding="utf-8").write("".join(lines))
PY
}
keys_sum() { grep -E '^BAI_[A-Z0-9_]+=' "$1" | LC_ALL=C sort | sha256sum | cut -d' ' -f1; }

# Lock боя после patch-224 (синтетика): lock пакета 145 (~/reports/pragmatika-p139/lock-145.lock)
# с выдуманными образами app (.83) и pseudonymizer (.11) и настоящей основой app-base 1.3.4.
REG="cr.yandex/crp47obpdt7rmbio2e8h"
LOCK145=(
  "ALLOY alloy 427c2579a5e8dc8b9b63a5b22a1f60954c055561907b5dbfe527147da3fc5062"
  "APP pragmatika-app 7777777777777777777777777777777777777777777777777777777777777777"
  "APP_BASE bai-app-base e2554ee4306a6c94722df21aa8842f903ea9add2b1ef0fa8895f0da0f4f0d7ab"
  "DOCKER_PROXY docker-socket-proxy 2f92c6e85a1200b3403c99d7439695898a1\
62c69689b11130450ffadb352f0a0"
  "DOCUMENTS pragmatika-documents d42879348c245f7851d07b07bc57ce366eeb2a06e81cf98f64506b22ce0a2f3d"
  "DOCUMENTS_BASE bai-documents eeeeeb8f224a10154ebb9b6cfdeb069ed91a0779bbc5e6517ecd0159763082ee"
  "EMBEDDINGS bai-embeddings 5907867783a11617d5f3d5bce7a6859c1db6e4bd811f2dcb8469acfd8061bba0"
  "INDEXER bai-indexer bd2e40ee8d9b155da3030a3e28d6b17056f583a17cb3d441adced2970290199f"
  "MASK bai-mask b80b797b1aea9616897dde0293e6a70f1684f068c1820f04fa9126471f9fb7dc"
  "NGINX nginx 62224d644fa234c3a1cc785ee14242ec47a77364226f1c811d2f669f96dc2ac8"
  "POSTGRES pgvector eac621500b7b7ff52493883e41e930e3d104695fea5b68cc0c42370cf7880067"
  "PSEUDONYMIZER bai-pseudonymizer 6666666666666666666666666666666666666666666666666666666666666666"
  "SANDBOX bai-sandbox 06099b690eba32a1238a6a244abcf0836de44cf356fa674887008db2c26b2b52"
  "SPEECH bai-speech 7e535f3eb4c9ed2cb975d2ee7263c63d032ae78d24943540abfb35e47b2b9c0c"
)
NEW_APP="$REG/pragmatika-app@sha256:$(hex a)"
# Новый образ documents .84f (маршрут xls-to-xlsx) на прежней основе bai-documents.
NEW_DOCS="$REG/pragmatika-documents@sha256:$(hex b)"
# Другая основа app (выдумана): app .84f собран на основе .84e (1.3.4), смена ключа - отказ. Образ
# app - выдуман (lock-225 ещё не собран).
NEW_BASE="$REG/bai-app-base@sha256:$(hex 3)"
# write_lock <файл> <версия> [КЛЮЧ=ссылка...]: lock .83 с другой версией и заменами образов.
write_lock() {
  local file="$1" ver="$2" row key repo digest pair line
  shift 2
  {
    echo "# images.lock проекта"
    echo "BAI_VERSION=$ver"
    for row in "${LOCK145[@]}"; do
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
BATTLE_SRC="$BATTLE_REV_REAL"
# Настоящий lock боя .83 (права 600, в репозиторий не копируется; нет доступа - случаи с ним
# пропускаются).
REAL_PREV="$HOME/reports/pragmatika-p139/lock-224.lock"
battle_file() { git -C "$ROOT" show "$BATTLE_SRC:$1"; }
write_package_json() { # write_package_json <версия>
  printf '{\n  "name": "pragmatika",\n  "dependencies": {\n    "@business-ai/core": "%s",\n' "$1" \
    >"$REPO/package.json"
  printf '    "@business-ai/adapters": "%s",\n    "zod": "3.0.0"\n  },\n' "$1" \
    >>"$REPO/package.json"
  printf '  "devDependencies": {\n    "@business-ai/testing": "%s"\n  }\n}\n' "$1" \
    >>"$REPO/package.json"
}

# Временный репозиторий проекта. Первый коммит - бой после patch-224 (файлы deploy, .env.example,
# routes.tsv, db/ из ревизии боя, выдуманные services/ и src/), второй - prod (правка кода app,
# сценарии патча); сборщик обязан взять эталоны из первого, остальное - из второго.
REPO="$TMP/repo"
mkdir -p "$REPO/deploy/cutover" "$REPO/deploy/patch-225" "$REPO/deploy/platform" "$REPO/tools" \
  "$REPO/db/app/rollback" "$REPO/services/documents-docx" "$REPO/src"
for f in "${REFS[@]}" cutover/routes.tsv .env.example; do
  battle_file "deploy/$f" >"$REPO/deploy/$f"
done
for f in lib.sh verify-signatures.sh; do
  cp "$ROOT/deploy/cutover/$f" "$REPO/deploy/cutover/$f"
done
cp "$HERE/check-routes.sh" "$HERE/route-flags.tsv" "$REPO/tools/"
for f in app/027_supplier_types_places_offerings.sql app/028_supplier_other_type_pricing.sql \
  app/029_supplier_web_marks.sql app/rollback/029_down.sql app/rollback/028_down.sql \
  allowed-schema-diff.txt; do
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
write_package_json 1.3.4
commit battle
BATTLE="$(git -C "$REPO" rev-parse HEAD)"
echo "export const supplierFromDisk = 'ask';" >"$REPO/src/disk.ts"
# Код образа documents изменился (новый маршрут), маршрут - в routes.tsv prod.
echo "print('xls-route')" >>"$REPO/services/documents-docx/main.py"
printf 'documents\tPOST\t/docx/xls-to-xlsx\troute\n' \
  >>"$REPO/deploy/cutover/routes.tsv"
cp "$PATCH_SH" "$REPO/deploy/patch-225/patch.sh"
# Runbook - настоящий (рабочая копия): его команды должны найтись в prod временного репозитория.
cp "$ROOT/deploy/patch-225/OWNER-RUNBOOK.md" "$REPO/deploy/patch-225/OWNER-RUNBOOK.md"
# Пометки «уточнить» и заглушки TODO(225) проверяют свои случаи ниже; здесь их снимаем, а сумму
# lock .83 patch.sh заполняем синтетикой стенда (как у копии сборщика ниже).
sed -i 's/уточнить по итоговой ветке/см. RUNBOOK/g' "$REPO/deploy/patch-225/OWNER-RUNBOOK.md"
sed -i 's/TODO(225)/по пакету 224/g' "$REPO/deploy/patch-225/patch.sh"
write_lock "$TMP/prev.stand" "$VER_FROM"
sed -i "s/^KNOWN_LOCK_SUM_224=.*/KNOWN_LOCK_SUM_224=\"$(keys_sum "$TMP/prev.stand")\"/" \
  "$REPO/deploy/patch-225/patch.sh"
# Подкоманды точки входа в prod временного репозитория - все, что называет runbook.
RB_CMDS="$({ grep -oE 'background-cli\.ts[[:space:]]+[a-z][a-z0-9-]*' \
  "$REPO/deploy/patch-225/OWNER-RUNBOOK.md" || true; } | awk '{ print $2 }' | LC_ALL=C sort -u)"
# shellcheck disable=SC2086
write_cli crm-merged-map $RB_CMDS
# Файлы src/*.ts, которые называет runbook, в prod временного репозитория есть (заглушки).
for f in $({ grep -oE 'src/[A-Za-z0-9_/.-]+\.ts' "$REPO/deploy/patch-225/OWNER-RUNBOOK.md" \
  || true; } | LC_ALL=C sort -u); do
  [[ -e "$REPO/$f" ]] || { mkdir -p "$(dirname "$REPO/$f")"; echo "export {};" >"$REPO/$f"; }
done
cp "$HERE/transfer-images-225.sh" "$HERE/check-bots-idle.sh" "$REPO/tools/"
mkdir -p "$REPO/deploy/lib"
cp "$HERE/../deploy/lib/bots-idle-gate.sh" "$REPO/deploy/lib/"
# Образ .84 собирается с шагом патча adapters (настоящие файлы проекта).
mkdir -p "$REPO/deploy/docker"
for f in apply-adapters-patch.ts project-app.Dockerfile project-app.Dockerfile.dockerignore; do
  cp "$HERE/../deploy/docker/$f" "$REPO/deploy/docker/$f"
done
# compose.project.yml и .env.example prod - файлы боя со списками patch.sh: смены умолчаний,
# убранные переменные, новые переменные app (у .84 - SUPPLIER_LIST_FILL_ENABLED; строки - после
# списка тредов patch-145, описания - в конце .env.example).
for pair in "${NEWDEF_PAIRS[@]}"; do
  name="${pair%%=*}"
  sed -i -E "s/^( {6}$name: [\$][{]$name:-)[^}]*[}]\$/\1${pair#*=}}/" \
    "$REPO/deploy/compose.project.yml"
done
for name in "${DROP_NAMES[@]}"; do
  sed -i "/^      $name: /d" "$REPO/deploy/compose.project.yml"
done
# Прочие строки патча (у .84 - stop_grace_period у app, перед окружением app).
for line in "${EXTRA_LINES[@]}"; do
  sed -i "0,/^    environment:/s//$line\n    environment:/" "$REPO/deploy/compose.project.yml"
done
for pair in "${NEW_PAIRS[@]}"; do
  name="${pair%%=*}"
  sed -i "/^      $THREADS_KEY: /a\\      $name: \${$name:-${pair#*=}}" \
    "$REPO/deploy/compose.project.yml"
  printf '# Новая переменная patch-225\n%s\n' "$pair" >>"$REPO/deploy/.env.example"
done
# Описания умолчаний кода (ENV_EXAMPLE_DOC_ONLY): новые имена .env.example, которые compose app
# не передаёт (как флаг страховки итога в настоящем HEAD).
DOC_ONLY="$(sed -n 's/^ENV_EXAMPLE_DOC_ONLY=(\(.*\))$/\1/p' "$SCRIPT")"
for name in $DOC_ONLY; do
  printf '# Умолчание кода (patch-225)\n%s=true\n' "$name" >>"$REPO/deploy/.env.example"
done
commit prod

# Lock: бой после patch-224 (синтетика), пакет 225 (порядок строк другой, с комментарием).
write_lock "$TMP/prev.good" "$VER_FROM"
write_lock "$TMP/images.tmp" "$VER_TO" "BAI_IMAGE_APP=$NEW_APP" "BAI_IMAGE_DOCUMENTS=$NEW_DOCS"
{ echo "# lock пакета 225"; tac "$TMP/images.tmp"; } >"$TMP/images.good"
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
   '$SCRIPT' '$HERE/build-patch-225-package.test.sh'"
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
for list in ENV_LINES ENV_LINES_PAST_ALLOWED ENV_EXPECT_DEFAULT ENV_EXPECT_NONEMPTY \
  PROJECT_APP_NEW_VARS \
  PROJECT_APP_NEW_DEFAULTS PROJECT_APP_DROPPED_VARS PROJECT_EXTRA_LINES; do
  assert "$list patch.sh равен сборщику" \
    "[[ -n \"\$(block_of $list '$PATCH_SH')\" \
     && \"\$(block_of $list '$PATCH_SH')\" == \"\$(block_of $list '$SCRIPT')\" ]]"
done
assert "каталоги, которых нет в пакете, у patch.sh и сборщика одни" \
  "[[ \"\$(sed -n 's/^NO_PKG_DIRS=//p' '$PATCH_SH')\" \
     == \"\$(sed -n 's/^NO_PKG_DIRS=//p' '$SCRIPT')\" ]]"
KNOWN_PATCH="$(str_of KNOWN_LOCK_SUM_224 "$PATCH_SH")"
assert "известный lock закреплён одной версией $VER_FROM, сумма как в patch.sh" \
  "[[ \"\$(grep -cE '^  \"[0-9.]+-pragmatika\.[0-9]+[a-z]?=[0-9a-f]{64}\"\$' '$SCRIPT')\" -eq 1 ]] \
   && grep -qxF '  \"$VER_FROM=$KNOWN_PATCH\"' '$SCRIPT'"
# Ревизия боя - prod после слияния patch-224 (пакет .83): в ней patch-224 есть, patch-225 нет.
# До слияния PR .83 сборщик держит прежний prod (в нём patch-167 или 166): тогда годится и он.
assert "закреплённая ревизия боя есть в репозитории: patch-224 (до слияния 167/166) есть, 201 нет" \
  "[[ \"\$BATTLE_REV_REAL\" =~ ^[0-9a-f]{40}\$ ]] \
   && { git -C '$ROOT' cat-file -e '$BATTLE_REV_REAL:deploy/patch-224/patch.sh' 2>/dev/null \
     || git -C '$ROOT' cat-file -e '$BATTLE_REV_REAL:deploy/patch-167/patch.sh' 2>/dev/null \
     || git -C '$ROOT' cat-file -e '$BATTLE_REV_REAL:deploy/patch-166/patch.sh'; } \
   && ! git -C '$ROOT' cat-file -e '$BATTLE_REV_REAL:deploy/patch-225/patch.sh' 2>/dev/null"
for f in "${REFS[@]}"; do
  assert "закреплённая сумма эталона $f равна файлу ревизии боя" \
    "grep -qxF \"  \\\"$f=\$(battle_file 'deploy/$f' | sha256sum | cut -d' ' -f1)\\\"\" \
      '$SCRIPT'"
done
if [[ -r "$REAL_PREV" ]]; then
  assert "закреплённая сумма равна сумме настоящего lock-224.lock" \
    "[[ \"\$(keys_sum '$REAL_PREV')\" == '$KNOWN_PATCH' ]]"
fi

# Сборка из настоящего HEAD: на 1.3.4, без правок compose, db/ и services/, без новых
# переменных; нужны закоммиченные сценарии патча.
real_head_pending() {
  # Без grep -q: ранний выход grep оборвал бы конвейер, и pipefail счёл бы это сбоем.
  git -C "$ROOT" show "HEAD:deploy/patch-225/OWNER-RUNBOOK.md" 2>/dev/null | tr -s ' \n' '  ' \
    | grep -F 'уточнить по итоговой ветке' >/dev/null
}
real_head_todo() {
  git -C "$ROOT" show "HEAD:deploy/patch-225/patch.sh" 2>/dev/null | grep -F 'TODO(225)' >/dev/null
}
real_head_ready() {
  git -C "$ROOT" cat-file -e "HEAD:deploy/patch-225/OWNER-RUNBOOK.md" 2>/dev/null \
    && git -C "$ROOT" cat-file -e "HEAD:deploy/patch-225/patch.sh" 2>/dev/null \
    && git -C "$ROOT" cat-file -e "HEAD:tools/transfer-images-225.sh" 2>/dev/null
}
# Подкоманды background-cli.ts из runbook настоящего HEAD, имён которых нет строковым литералом
# в src/*.ts HEAD (у 202 runbook их не зовёт - список пуст).
REAL_RUNBOOK="$(git -C "$ROOT" show "HEAD:deploy/patch-225/OWNER-RUNBOOK.md" 2>/dev/null || true)"
REAL_MISSING=""
for cmd in $({ grep -oE 'background-cli\.ts[[:space:]]+[a-z][a-z0-9-]*' <<<"$REAL_RUNBOOK" \
  || true; } | awk '{ print $2 }' | LC_ALL=C sort -u); do
  git -C "$ROOT" grep -qE "['\"]$cmd['\"]" HEAD -- 'src/*.ts' || REAL_MISSING+=" $cmd"
done
# Настоящая сборка: прежнее состояние - настоящий lock .83 (копия во временном каталоге), lock
# пакета - настоящий lock-225 (.84), если он уже есть, иначе lock .83 с версией .84 и выдуманным
# app (app-base прежний); без --signatures. Нет доступа к lock-224 - синтетика, и сборка обязана
# отказать на сумме.
REAL_LOCK="$HOME/reports/pragmatika-p139/lock-225.lock"
REAL_OK=0
if [[ -r "$REAL_PREV" ]]; then
  REAL_OK=1
  cp "$REAL_PREV" "$TMP/real-prev.lock"
  if [[ -r "$REAL_LOCK" ]]; then
    echo "  (lock пакета - настоящий lock-225.lock)"
    cp "$REAL_LOCK" "$TMP/real-images.lock"
  else
    sed -e "s|^BAI_VERSION=.*|BAI_VERSION=$VER_TO|" \
      -e "s|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=$NEW_APP|" \
      -e "s|^BAI_IMAGE_DOCUMENTS=.*|BAI_IMAGE_DOCUMENTS=$NEW_DOCS|" "$REAL_PREV" \
      >"$TMP/real-images.lock"
  fi
else
  cp "$TMP/prev.lock" "$TMP/real-prev.lock"
  cp "$TMP/images.lock" "$TMP/real-images.lock"
fi
RC=0
bash "$SCRIPT" --lock "$TMP/real-images.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/real-prev.lock" --out "$TMP/pkg-real" >"$TMP/out-real.log" 2>&1 || RC=$?
if real_head_ready; then
  for dir in db deploy/compose.yml deploy/platform; do
    assert "настоящий HEAD: $dir не менялся с ревизии боя" \
      "[[ -z \"\$(git -C '$ROOT' diff --name-only '$BATTLE_SRC' HEAD -- '$dir')\" ]]"
  done
  assert "настоящий HEAD: services/ вне documents-docx не менялся с ревизии боя" \
    "[[ -z \"\$(git -C '$ROOT' diff --name-only '$BATTLE_SRC' HEAD -- services \
       ':(exclude)services/documents-docx')\" ]]"
  assert "настоящий HEAD: код образа documents изменился (новый маршрут)" \
    "[[ -n \"\$(git -C '$ROOT' diff --name-only '$BATTLE_SRC' HEAD \
       -- services/documents-docx)\" ]]"
  assert "настоящий HEAD: в routes.tsv есть documents POST /docx/xls-to-xlsx" \
    "git -C '$ROOT' show HEAD:deploy/cutover/routes.tsv | grep -q '/docx/xls-to-xlsx'"
  assert "настоящий HEAD: в OWNER-RUNBOOK нет пометок «уточнить»" "! real_head_pending"
  if [[ -z "$REAL_MISSING" ]]; then
    ok "настоящий HEAD: подкоманды из OWNER-RUNBOOK есть в src/*.ts"
  else
    bad "настоящий HEAD: подкоманды из OWNER-RUNBOOK есть в src/*.ts (нет:$REAL_MISSING)"
  fi
fi
if real_head_ready && ((REAL_OK == 0)); then
  echo "  (lock-224.lock не читается: настоящая сборка на синтетике обязана отказать на сумме)"
  assert "настоящий HEAD без lock-224: сборка отказывает на известном lock" \
    "[[ $RC -eq $EXIT_FAILED ]] && grep -q 'не совпадает с известным lock' '$TMP/out-real.log'"
elif real_head_ready && real_head_pending; then
  # Пометки «уточнить» в runbook настоящего HEAD (до влития кода): проверка «нет пометок» выше
  # падает (так и задумано), сборка обязана отказать именно на них.
  echo "  (в OWNER-RUNBOOK пометки «уточнить» - до влития итогового кода так и задумано)"
  assert "настоящий HEAD: сборка отказывает именно на пометках «уточнить»" \
    "[[ $RC -eq $EXIT_FAILED ]] && grep -q 'остались пометки' '$TMP/out-real.log' \
     && [[ ! -e '$TMP/pkg-real/MANIFEST.sha256' ]]"
elif real_head_ready && real_head_todo; then
  # Заглушки TODO(225) в patch.sh настоящего HEAD: сборка обязана отказать именно на них.
  assert "настоящий HEAD: сборка отказывает именно на заглушках TODO(225)" \
    "[[ $RC -eq $EXIT_FAILED ]] && grep -q 'остались заглушки' '$TMP/out-real.log' \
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

# Дальше - копия сборщика, где сумма lock .83 - синтетики стенда (эталоны и ревизия боя - те
# же, что у настоящего: стенд берёт файлы ревизии боя).
SCRIPT_REAL="$SCRIPT"
SCRIPT="$TMP/build-filled.sh"
cp "$SCRIPT_REAL" "$SCRIPT"
fill_refs=()
for f in "${REFS[@]}"; do
  fill_refs+=("$f=$(battle_file "deploy/$f" | sha256sum | cut -d' ' -f1)")
done
python3 -I - "$SCRIPT" "$VER_FROM=$(keys_sum "$TMP/prev.good")" "$BATTLE_SRC" \
  "${fill_refs[@]}" <<'PY'
import re
import sys

path, known, rev, refs = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
text = open(path, encoding="utf-8").read()
# Заглушки «нет» -> значения стенда; уже внесённые значения тоже заменяются на стендовые.
pin = r'^  "[0-9.]+-pragmatika\.[0-9]+[a-z]?=[^"]*"$'
text = re.sub(pin, '  "' + known + '"', text, flags=re.M)
text = re.sub(r'^BATTLE_FILES_REV="[^"]*"$', 'BATTLE_FILES_REV="' + rev + '"', text, flags=re.M)
for pair in refs:
    name = pair.split("=", 1)[0]
    text = re.sub(r'^  "' + re.escape(name) + r'=[^"]*"$', '  "' + pair + '"', text, flags=re.M)
open(path, "w", encoding="utf-8").write(text)
PY
BATTLE_REV_REAL="$BATTLE_SRC"

# 1. Сборка.
OUT="$TMP/pkg"
run --out "$OUT" --tgz "$TMP/p.tgz"
assert "сборка проходит" "[[ $RC -eq 0 ]]"
PKG_LIST="$(cd "$OUT" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
PKG_WANT="MANIFEST.sha256 OWNER-RUNBOOK.md "
((PROJ_REPLACE == 0)) || PKG_WANT+="compose.project.yml "
PKG_WANT+="cosign.pub images.lock lib.sh lib/bots-idle-gate.sh "
PKG_WANT+="patch.sh "
PKG_WANT+="reference/$VER_FROM/deploy/compat.env reference/$VER_FROM/deploy/compose.project.yml "
PKG_WANT+="reference/$VER_FROM/deploy/compose.yml "
PKG_WANT+="reference/$VER_FROM/deploy/platform/PLATFORM-VERSION "
PKG_WANT+="reference/$VER_FROM/deploy/platform/compose.base.yml reference/$VER_FROM/images.lock "
PKG_WANT+="routes.tsv signatures.txt tools/check-bots-idle.sh tools/check-routes.sh "
PKG_WANT+="tools/route-flags.tsv "
PKG_WANT+="transfer-images-225.sh verify-signatures.sh "
assert "состав пакета - ровно ожидаемые файлы (нет deploy, migration, db, package.json)" \
  "[[ '$PKG_LIST' == '$PKG_WANT' ]]"
# compose.project.yml - в пакете, только если он заменяется (у .84 - да).
COPIES=("patch.sh|deploy/patch-225/patch.sh")
((PROJ_REPLACE == 0)) || COPIES+=("compose.project.yml|deploy/compose.project.yml")
for pair in "${COPIES[@]}" \
  "OWNER-RUNBOOK.md|deploy/patch-225/OWNER-RUNBOOK.md" "lib.sh|deploy/cutover/lib.sh" \
  "verify-signatures.sh|deploy/cutover/verify-signatures.sh" \
  "transfer-images-225.sh|tools/transfer-images-225.sh" \
  "tools/check-routes.sh|tools/check-routes.sh" "tools/route-flags.tsv|tools/route-flags.tsv" \
  "tools/check-bots-idle.sh|tools/check-bots-idle.sh" \
  "lib/bots-idle-gate.sh|deploy/lib/bots-idle-gate.sh" \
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
   && \$(stat -c %a '$OUT/transfer-images-225.sh') == 755 \
   && \$(stat -c %a '$OUT/images.lock') == 644 && \$(stat -c %a '$OUT/MANIFEST.sha256') == 644 \
   && \$(stat -c %a '$OUT/reference/$VER_FROM/deploy/platform') == 755 ]]"
assert "архив: режим 600, корень patch-package/" \
  "[[ \$(stat -c %a '$TMP/p.tgz') == 600 ]] \
   && ! tar -tzf '$TMP/p.tgz' | grep -qv '^patch-package/'"
assert "вывод сборки: прежнее состояние, lock, compose.project.yml и строки .env" \
  "grep -q 'прежнее состояние: $VER_FROM (patch-224), платформа 1.3.4' '$TMP/out.log' \
   && grep -q 'только images.lock (compose.project.yml заменяется: $PROJ_REPLACE) и' \
     '$TMP/out.log' && grep -qF 'строки .env: ${ENV_PAIRS[*]:-нет}, миграций нет' '$TMP/out.log' \
   && ! grep -q 'BUILD225_KNOWN_LOCKS' '$TMP/out.log'"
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
  "BAI_IMAGE_DOCUMENTS=$NEW_DOCS" "BAI_IMAGE_SPEECH=$REG/bai-speech@sha256:$(hex f)"
build --lock "$TMP/images-fake.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev-fake.lock" --battle-rev "$BATTLE" --out "$TMP/pkg-fake"
assert "без подмены - закреплённая сумма: чужой lock той же версии не принят" \
  "[[ $RC -eq $EXIT_FAILED ]] && grep -q 'не совпадает с известным lock' '$TMP/out.log'"
RC=0
BUILD225_KNOWN_LOCKS="$VER_FROM=$(keys_sum "$TMP/prev-fake.lock")" BAI_PROJECT_DIR="$REPO" \
  bash "$SCRIPT" --lock "$TMP/images-fake.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev-fake.lock" --battle-rev "$BATTLE" --out "$TMP/pkg-fake2" \
  >"$TMP/out.log" 2>&1 || RC=$?
assert "подмена суммы (BUILD225_KNOWN_LOCKS): код 0 и предупреждение" \
  "[[ $RC -eq 0 ]] && grep -q 'BUILD225_KNOWN_LOCKS' '$TMP/out.log'"
patch_preflight "$TMP/pkg-fake2" "$TMP/patch-fake.log"
assert "пакет с подменой суммы patch.sh не принимает: эталон не lock patch-224" \
  "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'не lock patch-224' '$TMP/patch-fake.log'"
echo "# правка без коммита" >>"$REPO/deploy/patch-225/OWNER-RUNBOOK.md"
run --out "$TMP/pkg-dirty"
assert "незакоммиченная правка не попадает в пакет, есть предупреждение" \
  "[[ $RC -eq 0 ]] && ! grep -q 'без коммита' '$TMP/pkg-dirty/OWNER-RUNBOOK.md' \
   && grep -q 'незакоммиченные' '$TMP/out.log'"
git_t checkout -q -- deploy/patch-225/OWNER-RUNBOOK.md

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
usage_case "--platform-lock (у патча 225 его нет)" --out "$TMP/u0" "${COMMON[@]}" \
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
for key in BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS BAI_IMAGE_DOCUMENTS_BASE; do
  lock_case images.lock "/^$key=/d" "в lock нет $key" "нет $key"
  lock_case images.lock "s|^$key=.*|$key=$REG/x:latest|" "$key по тегу" "нет $key"
done
lock_case images.lock "s|^BAI_VERSION=.*|BAI_VERSION=1.3.3-pragmatika.84e|" "версия lock не та" \
  "BAI_VERSION=$VER_TO"
# Бой не после patch-224: lock patch-146, 147, 145, 144, 141, 139, 134, 133 или G10a в --prev-lock
# не принимается.
for ver in "$VER_146" "$VER_147" "$VER_145" "$VER_144" "$VER_141" "$VER_139" "$VER_134" "$VER_133" \
  "$VER_G10A"; do
  lock_case prev.lock "s|^BAI_VERSION=.*|BAI_VERSION=$ver|" "--prev-lock версии $ver" \
    "сначала patch-224"
done
lock_case prev.lock "s|^BAI_IMAGE_ALLOY=\([^@]*\)@.*|BAI_IMAGE_ALLOY=\1@sha256:$(hex f)|" \
  "lock боя не известный" "не совпадает с известным lock"
for key in ALLOY DOCUMENTS_BASE PSEUDONYMIZER MASK; do
  lock_case images.lock "s|^BAI_IMAGE_$key=\([^@]*\)@.*|BAI_IMAGE_$key=\1@sha256:$(hex f)|" \
    "lock меняет $key" "по BAI_IMAGE_$key"
done
lock_case images.lock "/^BAI_IMAGE_ALLOY=/d" "lock теряет ключ" "по BAI_IMAGE_ALLOY"
lock_case images.lock "\$a BAI_IMAGE_NEWSVC=$REG/n@sha256:$(hex e)" "lock добавляет ключ" \
  "по BAI_IMAGE_NEWSVC"
old_app="$(grep "^BAI_IMAGE_APP=" "$TMP/prev.good")"
lock_case images.lock "s|^BAI_IMAGE_APP=.*|$old_app|" "lock не меняет app" \
  "не меняет BAI_IMAGE_APP относительно lock patch-224"
old_docs="$(grep "^BAI_IMAGE_DOCUMENTS=" "$TMP/prev.good")"
lock_case images.lock "s|^BAI_IMAGE_DOCUMENTS=.*|$old_docs|" "lock не меняет documents" \
  "не меняет BAI_IMAGE_DOCUMENTS относительно lock patch-224"
# app .84f собран на той же основе 1.3.4, что .84e: другая основа в lock пакета - отказ.
lock_case images.lock "s|^BAI_IMAGE_APP_BASE=.*|BAI_IMAGE_APP_BASE=$NEW_BASE|" \
  "lock меняет app-base" "по BAI_IMAGE_APP_BASE"
restore_locks
make_sigs "$TMP/signatures.txt" FAIL
fail_build "подписи result=FAIL" "подтверждение подписей"
restore_locks
sed -i '/BAI_IMAGE_MASK/d' "$TMP/signatures.txt"
fail_build "подписи без mask" "подтверждение подписей"
# Оба новых образа обязаны быть в подтверждении подписей.
for key in BAI_IMAGE_DOCUMENTS BAI_IMAGE_APP; do
  restore_locks
  sed -i "/\t$key\t/d" "$TMP/signatures.txt"
  fail_build "подписи без нового $key" "подтверждение подписей"
done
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
head_case "package.json с платформой 1.3.3" "пакеты платформы не 1.3.4" 'write_package_json 1.3.3'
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
# n1_default_xx: у первой новой переменной в compose.project.yml HEAD умолчание xx.
n1_default_xx() {
  sed -i -E "s/^( {6}${N1_NAME}: [\$][{]${N1_NAME}:-)[^}]*[}]\$/\1xx}/" \
    "$REPO/deploy/compose.project.yml"
}
if [[ -n "$N1" ]]; then
  head_case "compose.project.yml: у новой переменной другое умолчание" \
    "умолчание не то у $N1_NAME" "n1_default_xx"
  head_case "compose.project.yml: нет новой переменной" "не добавлена ровно один раз $N1_NAME" \
    "sed -i '/^      $N1_NAME: /d' \"$PROJ\""
fi
head_case "compose.project.yml: подбор по виду (patch-145) включён по умолчанию" \
  "удалена или изменена строка $KIND_KEY" "sed -i 's/$KIND_KEY:-false/$KIND_KEY:-true/' \"$PROJ\""
head_case "compose.project.yml: прямой маршрут включён по умолчанию" \
  "удалена или изменена строка $DIRECT_KEY" \
  "sed -i 's/$DIRECT_KEY:-false/$DIRECT_KEY:-true/' \"$PROJ\""
head_case "compose.project.yml: схема сводки не current" "строка $DIGEST_KEY" \
  "sed -i 's/$DIGEST_KEY:-current/$DIGEST_KEY:-v2/' \"$PROJ\""
head_case "новая переменная в .env.example" "новые переменные: DISK_SUPPLIER_ASK" \
  "printf '# Новый флаг\n#DISK_SUPPLIER_ASK=true\n' >>\"$ENVX\""
head_case "новая заданная переменная в .env.example" "новые переменные: TELEGRAM_RETRY_MAX" \
  "printf 'TELEGRAM_RETRY_MAX=3\n' >>\"$ENVX\""
if [[ -n "$N1" ]]; then
  head_case "в .env.example нет новой переменной" \
    "нет $N1_NAME: новая переменная app не описана" \
    "sed -i '/^#\\?$N1_NAME=/d' \"$ENVX\""
fi
head_case "новая миграция" "db/ изменился после ревизии боя" \
  'echo "SELECT 1;" >"$REPO/db/app/029_more.sql"'
head_case "изменена прежняя миграция" "db/ изменился после ревизии боя" \
  'echo "-- x" >>"$REPO/db/app/028_supplier_other_type_pricing.sql"'
head_case "изменён services/ вне кода documents" "services/ вне services/documents-docx" \
  'mkdir -p "$REPO/services/other" && echo "# x" >"$REPO/services/other/main.py"'
head_case "код documents не менялся с ревизии боя" "services/documents-docx/ не менялся" \
  'git -C "$REPO" show "$BATTLE:services/documents-docx/main.py" \
     >"$REPO/services/documents-docx/main.py"'
head_case "нет маршрута /docx/xls-to-xlsx в routes.tsv" "нет маршрута: documents POST" \
  'sed -i "/xls-to-xlsx/d" "$REPO/deploy/cutover/routes.tsv"'
head_case "миграция платформы в deploy/platform" "deploy/platform/ изменился" \
  'mkdir -p "$REPO/deploy/platform/db" && echo "SELECT 1;" >"$REPO/deploy/platform/db/099.sql"'
head_case "patch.sh пишет не те строки .env, что сборщик" \
  "ENV_LINES в HEAD:deploy/patch-225/patch.sh не тот" \
  "set_list \"\$REPO/deploy/patch-225/patch.sh\" ENV_LINES ${ENV_PAIRS[*]} $DIRECT_KEY=true"
if ((${#ENV_PAIRS[@]})); then
  head_case "patch.sh: строки .env без последней" \
    "ENV_LINES в HEAD:deploy/patch-225/patch.sh не тот" \
    "set_list \"\$REPO/deploy/patch-225/patch.sh\" ENV_LINES \
       ${ENV_PAIRS[*]:0:$((${#ENV_PAIRS[@]} - 1))}"
fi
if ((${#EXPECT_PAIRS[@]})); then
  head_case "patch.sh: опоры без первой" \
    "ENV_EXPECT_DEFAULT в HEAD:deploy/patch-225/patch.sh не тот" \
    "set_list \"\$REPO/deploy/patch-225/patch.sh\" ENV_EXPECT_DEFAULT ${EXPECT_PAIRS[*]:1}"
fi
if ((${#NONEMPTY_NAMES[@]})); then
  head_case "patch.sh: непустые опоры без первой" \
    "ENV_EXPECT_NONEMPTY в HEAD:deploy/patch-225/patch.sh не тот" \
    "set_list \"\$REPO/deploy/patch-225/patch.sh\" ENV_EXPECT_NONEMPTY ${NONEMPTY_NAMES[*]:1}"
  for word in "${NONEMPTY_NAMES[@]}"; do
    head_case "в runbook нет непустой опоры «$word»" "нет «$word» (опора" \
      "sed -i 's#$word#xx#g' \"\$REPO/deploy/patch-225/OWNER-RUNBOOK.md\""
  done
fi
head_case "у patch.sh другое явное разрешение, чем у сборщика" \
  "ENV_LINES_PAST_ALLOWED в HEAD:deploy/patch-225/patch.sh не тот" \
  "sed -i 's/^ENV_LINES_PAST_ALLOWED=(.*/ENV_LINES_PAST_ALLOWED=($DIRECT_KEY=true)/' \
     \"\$REPO/deploy/patch-225/patch.sh\""
head_case "compose.project.yml: лишняя строка у app" "лишняя строка" \
  "sed -i '0,/^    environment:/s//    mem_limit: 1g\\n    environment:/' \\
     \"\$REPO/deploy/compose.project.yml\""
head_case "в HEAD нет контроля паузы ботов (lib)" "в HEAD нет deploy/lib/bots-idle-gate.sh" \
  'git_t rm -q -f deploy/lib/bots-idle-gate.sh'
head_case "в HEAD нет проверки паузы ботов (tools)" "в HEAD нет tools/check-bots-idle.sh" \
  'git_t rm -q -f tools/check-bots-idle.sh'
head_case "PROJECT_EXTRA_LINES patch.sh не тот, что у сборщика" \
  "PROJECT_EXTRA_LINES в HEAD:deploy/patch-225/patch.sh не тот" \
  "set_list \"\$REPO/deploy/patch-225/patch.sh\" PROJECT_EXTRA_LINES '    stop_grace_period: 30s'"
head_case "PROJECT_APP_NEW_VARS patch.sh не тот, что у сборщика" \
  "PROJECT_APP_NEW_VARS в HEAD:deploy/patch-225/patch.sh не тот" \
  "set_list \"\$REPO/deploy/patch-225/patch.sh\" PROJECT_APP_NEW_VARS \"$NEW_KEY=true\""
# Разделитель sed - #: в словах runbook бывает «/» (например «60/300 с»).
# Только контрактные имена (команды, флаги, переменные, файлы), как RUNBOOK_WORDS сборщика.
for word in "--rollback" PSEUDONYMIZER_THREAD_PER_CALL CHAT_DRAFT_STREAMING \
  check-bots-idle.sh "--idle-wait-min" "--skip-idle-check" OWNER_CONFIRMED_SKIP_IDLE \
  CHAT_TURN_JOURNAL_ENABLED /docx/xls-to-xlsx "--no-deps documents" \
  "${EXPECT_PAIRS[@]}"; do
  # Имя подкоманды background-cli заменяется другой подкомандой заглушки (иначе раньше сработала
  # бы проверка «подкоманда есть в HEAD», а не проверка слова).
  repl=xx
  head_case "в runbook нет «$word»" "нет «$word»" \
    "sed -i 's#$word#$repl#g' \"\$REPO/deploy/patch-225/OWNER-RUNBOOK.md\""
done
if [[ -n "$E1" ]]; then
  head_case "в runbook нет строки .env «$E1»" "нет «$E1» (строка .env патча)" \
    "sed -i 's|$E1|xx|g' \"\$REPO/deploy/patch-225/OWNER-RUNBOOK.md\""
fi
if [[ -n "$N1" ]]; then
  head_case "compose.project.yml: новая переменная дважды" \
    "не добавлена ровно один раз $N1_NAME" \
    "line=\"\$(grep '^      $N1_NAME: ' \"$PROJ\")\"; printf '%s\\n' \"\$line\" >>\"$PROJ\""
fi
head_case "в patch.sh заглушка TODO(225)" "остались заглушки «TODO(225)»" \
  'echo "# TODO(225): сумма" >>"$REPO/deploy/patch-225/patch.sh"'
head_case "в runbook нет проверки printenv" "нет «printenv»" \
  "sed -i 's/printenv/print-env/g' \"\$REPO/deploy/patch-225/OWNER-RUNBOOK.md\""
head_case "в runbook нет копии .env для отката" "нет «env-before-patch225»" \
  "sed -i 's/env-before-patch225/env-before/g' \"\$REPO/deploy/patch-225/OWNER-RUNBOOK.md\""
head_case "в runbook пометка с переносом строки" "остались пометки «уточнить по итоговой ветке»" \
  'printf "Шаг (уточнить по\nитоговой ветке).\n" >>"$REPO/deploy/patch-225/OWNER-RUNBOOK.md"'
head_case "в runbook незаполненная ссылка" "остались пометки «уточнить по итоговой ветке»" \
  'echo "Рецепт - RUNBOOK (раздел: уточнить по итоговой ветке)." \
     >>"$REPO/deploy/patch-225/OWNER-RUNBOOK.md"'
head_case "в runbook подкоманда, которой нет в background-cli.ts" \
  "названы подкоманды, которых нет в HEAD:src/background-cli.ts: crm-unknown-cmd" \
  'echo "docker exec pragmatika-app-1 bun run src/background-cli.ts crm-unknown-cmd" \
     >>"$REPO/deploy/patch-225/OWNER-RUNBOOK.md"'
# Runbook зовёт crm-merged-map (дописывается в случае), а в background-cli.ts её нет.
RB_MERGED='echo "docker exec pragmatika-app-1 bun run src/background-cli.ts crm-merged-map" \
  >>"$REPO/deploy/patch-225/OWNER-RUNBOOK.md"'
head_case "из background-cli.ts пропала подкоманда crm-merged-map" \
  "нет в HEAD:src/background-cli.ts: crm-merged-map" "$RB_MERGED; write_cli $(echo $RB_CMDS)"
head_case "подкоманда только в комментарии background-cli.ts" \
  "нет в HEAD:src/background-cli.ts: crm-merged-map" \
  "$RB_MERGED; write_cli $(echo $RB_CMDS); \\
   echo '// crm-merged-map - позже' >>\"\$REPO/src/background-cli.ts\""
# Случай дописывает вызов и убирает точку входа.
head_case "нет src/background-cli.ts" "в HEAD его нет" \
  "$RB_MERGED; rm \"\$REPO/src/background-cli.ts\""
head_case "в runbook назван src/*.ts, которого нет в HEAD" \
  "назван src/missing-cli.ts, а в HEAD его нет" \
  'echo "docker exec pragmatika-app-1 bun run src/missing-cli.ts" \
     >>"$REPO/deploy/patch-225/OWNER-RUNBOOK.md"'
head_case "нет runbook" "deploy/patch-225/OWNER-RUNBOOK.md" \
  'rm "$REPO/deploy/patch-225/OWNER-RUNBOOK.md"'
head_case "нет patch.sh" "deploy/patch-225/patch.sh" 'rm "$REPO/deploy/patch-225/patch.sh"'
head_case "нет сценария переноса" "tools/transfer-images-225.sh" \
  'rm "$REPO/tools/transfer-images-225.sh"'
head_case "закрытый ключ в runbook" "закрытое ключевое" \
  'echo "-----BEGIN PRIVATE KEY-----" >>"$REPO/deploy/patch-225/OWNER-RUNBOOK.md"'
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

# Закреплённое значение не внесено (заглушка «нет»): отказ до любых действий, названо что.
sed -e 's/^  "compose.project.yml=[0-9a-f]*"$/  "compose.project.yml=нет"/' \
  -e 's/^BATTLE_FILES_REV=.*/BATTLE_FILES_REV="нет"/' "$SCRIPT" >"$TMP/build-stub.sh"
RC=0
BAI_PROJECT_DIR="$REPO" bash "$TMP/build-stub.sh" "${COMMON[@]}" --prev-lock "$TMP/prev.lock" \
  --out "$TMP/pkg-stub" >"$TMP/out.log" 2>&1 || RC=$?
assert "заглушки «нет» вместо ревизии боя и суммы эталона: код 1, оба названы, каталога нет" \
  "[[ $RC -eq $EXIT_FAILED && ! -e '$TMP/pkg-stub' ]] \
   && grep -q 'не внесены закреплённые значения' '$TMP/out.log' \
   && grep -q 'ревизия боя' '$TMP/out.log' \
   && grep -q 'сумма эталона compose.project.yml' '$TMP/out.log'"

echo "----"
echo "PASS=$PASS FAIL=$FAIL"
((FAIL == 0))
