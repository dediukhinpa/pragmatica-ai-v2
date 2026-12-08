#!/usr/bin/env bash
# Тест tools/build-patch-134-package.sh: состав пакета 134 (из файлов deploy/ ровно
# PLATFORM-VERSION, compose.base.yml и compose.project.yml из HEAD; эталон боя после patch-133 в
# reference/1.3.2-pragmatika.1/ - lock как дан в --prev-lock, файлы compose боя из ревизии боя),
# копии из HEAD, манифест, права и архив; проверки lock (версия 1.3.3-pragmatika.1, образы по
# digest), сравнение с lock patch-133 (меняются только app, documents и их основы, все четыре
# обязаны смениться; pseudonymizer и mask - нет), --prev-lock ровно один раз и только lock
# patch-133 (сумма закреплена; lock после G9y или G10a не принимается), обязательная сверка с
# lock выпуска платформы 1.3.3, подтверждение подписей, закреплённые суммы эталонов, HEAD
# (package.json 1.3.3, копия платформы 1.3.3 с теми же прочими файлами, compose.base.yml -
# только переменные TABLE_VARS, compose.project.yml - только PROJECT_APP_NEW_VARS, db/ без
# изменений), запрет секретов, согласованность с patch.sh, закреплённая ревизия боя в настоящем
# репозитории, и что собранный пакет проходит проверки состава и подписей в самом patch.sh.
# Репозиторий проекта - временный: бой - файлы закреплённой ревизии (после patch-133), prod -
# настоящий compose.project.yml из HEAD и выдуманная копия платформы 1.3.3 (compose.base.yml боя
# с переменными таблиц, как в ветке платформы). Lock боя - настоящий lock пакета 133 (его сумма
# закреплена), новые digest выдуманы. Docker не нужен.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SCRIPT="${BUILD134_SCRIPT:-$HERE/build-patch-134-package.sh}"
PATCH_SH="${BUILD134_PATCH_SH:-$ROOT/deploy/patch-134/patch.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
VER_FROM="1.3.2-pragmatika.1"
VER_TO="1.3.3-pragmatika.1"
VER_G9Y="1.1.13-pragmatika.2"
VER_G10A="1.1.13-pragmatika.3"

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
hex() { printf "%064d" 0 | tr 0 "$1"; }
git_t() { git -C "$REPO" -c user.name=t -c user.email=t@example.test "$@"; }
commit() { git_t add -A -f && git_t commit -q -m "$1"; }
list_of() { sed -n "s/^$1=(\(.*\))\$/\1/p" "$2"; }
str_of() { sed -n "s/^$1=\"\(.*\)\"\$/\1/p" "$2"; }
# joined_of <ИМЯ> <файл>: значение строки, заданной как ИМЯ="..." и ИМЯ+=" ...".
joined_of() { sed -nE "s/^$1\+?=\"(.*)\"\$/\1/p" "$2" | tr '\n' ' ' | tr -s ' ' | sed 's/ $//'; }
keys_sum() { grep -E '^BAI_[A-Z0-9_]+=' "$1" | LC_ALL=C sort | sha256sum | cut -d' ' -f1; }

# Lock боя после patch-133: images.lock пакета 133 (сборка 07.12).
REG="cr.yandex/crp47obpdt7rmbio2e8h"
LOCK133=(
  "ALLOY alloy 427c2579a5e8dc8b9b63a5b22a1f60954c055561907b5dbfe527147da3fc5062"
  "APP pragmatika-app f689f3f68f980ec218d6c51301ecebce3c0c6be56b221c130461c9546c754948"
  "APP_BASE bai-app-base 7312c712762c48f2ca5dabea5415bfc65aa4e26c41c3486d441e553b4cac8338"
  "DOCKER_PROXY docker-socket-proxy 2f92c6e85a1199b3403c99d7439695898a1\
62c69689b11130450ffadb352f0a0"
  "DOCUMENTS pragmatika-documents 3b84798d665ad9d59704b4e96de35bbdab14e9f5367acee77b3ee7ad115cb219"
  "DOCUMENTS_BASE bai-documents 5c28d5882534951568f2096338212527713d524790d0ff3c6a40708a331cf723"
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
NEW_APP_BASE="$REG/bai-app-base@sha256:$(hex 8)"
NEW_DOCS="$REG/pragmatika-documents@sha256:$(hex c)"
NEW_DOCS_BASE="$REG/bai-documents@sha256:$(hex 9)"
# write_lock <файл> <версия> [КЛЮЧ=ссылка...]: lock 133 с другой версией и заменами образов.
write_lock() {
  local file="$1" ver="$2" row key repo digest pair line
  shift 2
  {
    echo "# images.lock проекта"
    echo "BAI_VERSION=$ver"
    for row in "${LOCK133[@]}"; do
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
head_file() { git -C "$ROOT" show "HEAD:$1"; }
# Переменные таблиц, которые ветка платформы 1.3.3 добавляет в compose.base.yml (после строки-
# якоря у того же сервиса), с умолчаниями (= прежнее поведение).
add_table_vars() { # add_table_vars <compose.base.yml>
  python3 -I - "$1" <<'PY'
import sys
path = sys.argv[1]
adds = {
    "DOCUMENTS_BACKGROUND_MAX_UPLOAD_BYTES": ["DOCUMENTS_MAX_TABLE_UPLOAD_BYTES="],
    "BITRIX24_MAX_FILE_BYTES": ["BITRIX24_MAX_TABLE_FILE_BYTES=", "BITRIX24_LARGE_UPLOAD_MODE=off",
                                "BITRIX24_LARGE_UPLOAD_FOLDER_ID="],
    "B24_ATTACHMENT_MAX_BYTES": ["B24_ATTACHMENT_MAX_TABLE_BYTES="],
    "FILE_SPOOL_MAX_BYTES": ["LARGE_FILE_BYTES=104857600", "LARGE_FILE_MAX_CONCURRENT=3",
                             "INTAKE_MAX_TOTAL_BYTES=", "INTAKE_LARGE_FILE_RETENTION_DAYS=90"],
}
out, done = [], 0
for line in open(path, encoding="utf-8"):
    out.append(line)
    for anchor, pairs in adds.items():
        if line.startswith("      " + anchor + ": "):
            out.append("      # Таблицы до 500 МБ (выпуск 1.3.3).\n")
            for pair in pairs:
                name, default = pair.split("=", 1)
                out.append("      %s: ${%s:-%s}\n" % (name, name, default))
                done += 1
open(path, "w", encoding="utf-8").write("".join(out))
sys.exit(0 if done == 9 else 1)
PY
}
# set_platform <каталог deploy> <версия>: строка версии и сумма compose.base.yml в PLATFORM-VERSION.
set_platform() {
  local sum
  sum="$(sha256sum "$1/platform/compose.base.yml" | cut -d' ' -f1)"
  sed -i "s/^PLATFORM_PACKAGES_VERSION=.*/PLATFORM_PACKAGES_VERSION=$2/" \
    "$1/platform/PLATFORM-VERSION"
  sed -i "s/^sha256 [0-9a-f]*  compose.base.yml\$/sha256 $sum  compose.base.yml/" \
    "$1/platform/PLATFORM-VERSION"
}
write_package_json() { # write_package_json <версия>
  printf '{\n  "name": "pragmatika",\n  "dependencies": {\n    "@business-ai/core": "%s",\n' "$1" \
    >"$REPO/package.json"
  printf '    "@business-ai/adapters": "%s",\n    "zod": "3.0.0"\n  },\n' "$1" \
    >>"$REPO/package.json"
  printf '  "devDependencies": {\n    "@business-ai/testing": "%s"\n  }\n}\n' "$1" \
    >>"$REPO/package.json"
}

# Временный репозиторий проекта. Первый коммит - бой после patch-133 (файлы compose, копия
# платформы 1.3.2, routes.tsv и db/ из ревизии боя), второй - prod (compose.project.yml и
# routes.tsv из HEAD настоящего репозитория, копия платформы 1.3.3, package.json 1.3.3,
# сценарии патча); сборщик обязан взять эталоны из первого, остальное - из второго.
REPO="$TMP/repo"
mkdir -p "$REPO/deploy/cutover" "$REPO/deploy/patch-134" "$REPO/deploy/platform" "$REPO/tools" \
  "$REPO/db/app"
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml \
  platform/PLATFORM-VERSION cutover/routes.tsv; do
  battle_file "deploy/$f" >"$REPO/deploy/$f"
done
for f in lib.sh verify-signatures.sh; do
  cp "$ROOT/deploy/cutover/$f" "$REPO/deploy/cutover/$f"
done
cp "$HERE/check-routes.sh" "$HERE/route-flags.tsv" "$REPO/tools/"
for f in 026_knowledge_scope_compat.sql 027_supplier_types_places_offerings.sql; do
  battle_file "db/app/$f" >"$REPO/db/app/$f"
done
git -C "$REPO" init -q
write_package_json 1.3.2
commit battle
BATTLE="$(git -C "$REPO" rev-parse HEAD)"
for f in compose.project.yml cutover/routes.tsv; do
  head_file "deploy/$f" >"$REPO/deploy/$f"
done
add_table_vars "$REPO/deploy/platform/compose.base.yml"
set_platform "$REPO/deploy" 1.3.3
write_package_json 1.3.3
cp "$PATCH_SH" "$REPO/deploy/patch-134/patch.sh"
echo "# инструкция владельца 134" >"$REPO/deploy/patch-134/OWNER-RUNBOOK.md"
cp "$HERE/transfer-images-134.sh" "$REPO/tools/"
commit prod

# Lock: бой после patch-133 (настоящий), пакет 134 (порядок строк другой, с комментарием), выпуск
# платформы 1.3.3 (основы - новые, прочие образы - как в lock 133).
write_lock "$TMP/prev.good" "$VER_FROM"
write_lock "$TMP/images.tmp" "$VER_TO" "BAI_IMAGE_APP=$NEW_APP" \
  "BAI_IMAGE_APP_BASE=$NEW_APP_BASE" "BAI_IMAGE_DOCUMENTS=$NEW_DOCS" \
  "BAI_IMAGE_DOCUMENTS_BASE=$NEW_DOCS_BASE"
{ echo "# lock пакета 134"; tac "$TMP/images.tmp"; } >"$TMP/images.good"
{
  echo "BAI_VERSION=1.3.3"
  grep -E '^BAI_IMAGE_' "$TMP/prev.good" \
    | grep -vE '^BAI_IMAGE_(APP|APP_BASE|DOCUMENTS|DOCUMENTS_BASE)=' || true
  echo "BAI_IMAGE_APP_BASE=$NEW_APP_BASE"
  echo "BAI_IMAGE_DOCUMENTS=$NEW_DOCS_BASE"
} >"$TMP/platform.good"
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
  cp "$TMP/platform.good" "$TMP/platform.lock"
  make_sigs "$TMP/signatures.txt" OK
}
restore_locks

# build <аргументы...>: сборка во временном репозитории; код - в RC.
build() {
  RC=0
  BAI_PROJECT_DIR="$REPO" bash "$SCRIPT" "$@" >"$TMP/out.log" 2>&1 || RC=$?
}
run() { build --lock "$TMP/images.lock" --signatures "$TMP/signatures.txt" \
  --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev.lock" \
  --platform-lock "$TMP/platform.lock" --battle-rev "$BATTLE" "$@"; }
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
   '$SCRIPT' '$HERE/build-patch-134-package.test.sh'"
for pair in PATCH_FILE_ALLOW:DEPLOY_FILES REFERENCE_FILES:REFERENCE_FILES; do
  assert "список ${pair%%:*} patch.sh равен ${pair#*:} сборщика" \
    "[[ -n \"\$(list_of ${pair%%:*} '$PATCH_SH')\" \
     && \"\$(list_of ${pair%%:*} '$PATCH_SH')\" == \"\$(list_of ${pair#*:} '$SCRIPT')\" ]]"
done
for pair in PATCH_LOCK_KEYS:ALLOWED_LOCK_DIFF REQUIRED_LOCK_KEYS:REQUIRED_LOCK_DIFF \
  LOCK_VERSION_TO:TARGET_LOCK_VERSION LOCK_VERSION_FROM:PREV_LOCK_VERSION \
  PLATFORM_TO:PLATFORM_VERSION REFERENCE_LOCK:REFERENCE_LOCK PROJECT_FILE:PROJECT_FILE; do
  assert "${pair%%:*} patch.sh равен ${pair#*:} сборщика" \
    "[[ -n \"\$(joined_of ${pair%%:*} '$PATCH_SH')\" \
     && \"\$(joined_of ${pair%%:*} '$PATCH_SH')\" == \"\$(joined_of ${pair#*:} '$SCRIPT')\" ]]"
done
KNOWN_PATCH="$(str_of KNOWN_LOCK_SUM_133 "$PATCH_SH")"
assert "известный lock закреплён одной версией $VER_FROM, сумма как в patch.sh" \
  "[[ \"\$(grep -cE '^  \"[0-9.]+-pragmatika\.[0-9]+=[0-9a-f]{64}\"\$' '$SCRIPT')\" -eq 1 ]] \
   && grep -qxF '  \"$VER_FROM=$KNOWN_PATCH\"' '$SCRIPT'"
assert "закреплённая сумма - lock пакета 133 (lock теста)" \
  "[[ \"\$(keys_sum '$TMP/prev.good')\" == '$KNOWN_PATCH' ]]"
assert "закреплённая ревизия боя есть в истории ветки" \
  "[[ \"\$BATTLE_REV_REAL\" =~ ^[0-9a-f]{40}\$ ]] \
   && git -C '$ROOT' merge-base --is-ancestor '$BATTLE_REV_REAL' HEAD"
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml; do
  assert "закреплённая сумма эталона $f равна файлу ревизии боя" \
    "grep -qxF \"  \\\"$f=\$(battle_file 'deploy/$f' | sha256sum | cut -d' ' -f1)\\\"\" '$SCRIPT'"
done
assert "db/ настоящего HEAD не изменился с ревизии боя (миграций нет)" \
  "[[ -z \"\$(git -C '$ROOT' diff --name-only '$BATTLE_REV_REAL' HEAD -- db)\" ]]"
# Настоящий HEAD до выпуска 1.3.3 (копия платформы 1.3.2): пакет не собирается.
if head_file deploy/platform/PLATFORM-VERSION | grep -qx 'PLATFORM_PACKAGES_VERSION=1.3.2' \
  && head_file deploy/patch-134/patch.sh >/dev/null 2>&1 \
  && head_file deploy/patch-134/OWNER-RUNBOOK.md >/dev/null 2>&1; then
  RC=0
  bash "$SCRIPT" --lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub" \
    --prev-lock "$TMP/prev.lock" --platform-lock "$TMP/platform.lock" --out "$TMP/pkg-real" \
    >"$TMP/out.log" 2>&1 || RC=$?
  assert "настоящий HEAD с платформой 1.3.2: сборка не проходит (код 1), манифеста нет" \
    "[[ $RC -eq $EXIT_FAILED && ! -e '$TMP/pkg-real/MANIFEST.sha256' ]] \
     && grep -q 'не 1.3.3\|PLATFORM_PACKAGES_VERSION=1.3.3' '$TMP/out.log'"
fi

# 1. Сборка.
OUT="$TMP/pkg"
run --out "$OUT" --tgz "$TMP/p.tgz"
assert "сборка проходит" "[[ $RC -eq 0 ]]"
PKG_LIST="$(cd "$OUT" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
PKG_WANT="MANIFEST.sha256 OWNER-RUNBOOK.md cosign.pub deploy/compose.project.yml "
PKG_WANT+="deploy/platform/PLATFORM-VERSION deploy/platform/compose.base.yml images.lock lib.sh "
PKG_WANT+="patch.sh "
PKG_WANT+="reference/$VER_FROM/deploy/compat.env reference/$VER_FROM/deploy/compose.project.yml "
PKG_WANT+="reference/$VER_FROM/deploy/compose.yml "
PKG_WANT+="reference/$VER_FROM/deploy/platform/compose.base.yml reference/$VER_FROM/images.lock "
PKG_WANT+="routes.tsv signatures.txt tools/check-routes.sh tools/route-flags.tsv "
PKG_WANT+="transfer-images-134.sh verify-signatures.sh "
assert "состав пакета - ровно ожидаемые файлы (нет db, migration, package.json)" \
  "[[ '$PKG_LIST' == '$PKG_WANT' ]]"
for pair in "patch.sh|deploy/patch-134/patch.sh" \
  "OWNER-RUNBOOK.md|deploy/patch-134/OWNER-RUNBOOK.md" "lib.sh|deploy/cutover/lib.sh" \
  "verify-signatures.sh|deploy/cutover/verify-signatures.sh" \
  "transfer-images-134.sh|tools/transfer-images-134.sh" \
  "tools/check-routes.sh|tools/check-routes.sh" "tools/route-flags.tsv|tools/route-flags.tsv" \
  "routes.tsv|deploy/cutover/routes.tsv" \
  "deploy/compose.project.yml|deploy/compose.project.yml" \
  "deploy/platform/compose.base.yml|deploy/platform/compose.base.yml" \
  "deploy/platform/PLATFORM-VERSION|deploy/platform/PLATFORM-VERSION"; do
  assert "${pair%%|*} - копия из HEAD" \
    "git -C '$REPO' show HEAD:${pair#*|} | cmp -s - '$OUT/${pair%%|*}'"
done
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml; do
  assert "reference/$VER_FROM/deploy/$f - из ревизии боя" \
    "git -C '$REPO' show $BATTLE:deploy/$f | cmp -s - '$OUT/reference/$VER_FROM/deploy/$f'"
done
assert "эталоны compose.project.yml и compose.base.yml - не из HEAD" \
  "! cmp -s '$OUT/deploy/compose.project.yml' \
     '$OUT/reference/$VER_FROM/deploy/compose.project.yml' \
   && ! cmp -s '$OUT/deploy/platform/compose.base.yml' \
     '$OUT/reference/$VER_FROM/deploy/platform/compose.base.yml'"
assert "lock боя, lock пакета и подписи - как переданы" \
  "cmp -s '$TMP/prev.lock' '$OUT/reference/$VER_FROM/images.lock' \
   && cmp -s '$TMP/images.lock' '$OUT/images.lock' \
   && cmp -s '$TMP/signatures.txt' '$OUT/signatures.txt'"
assert "манифест сходится и покрывает все файлы" \
  "(cd '$OUT' && sha256sum -c --quiet MANIFEST.sha256) \
   && [[ \$(wc -l <'$OUT/MANIFEST.sha256') -eq \$((\$(find '$OUT' -type f | wc -l) - 1)) ]]"
assert "скрипты 755, прочие файлы 644, каталоги 755" \
  "[[ \$(stat -c %a '$OUT/patch.sh') == 755 && \$(stat -c %a '$OUT/tools/check-routes.sh') == 755 \
   && \$(stat -c %a '$OUT/transfer-images-134.sh') == 755 \
   && \$(stat -c %a '$OUT/images.lock') == 644 && \$(stat -c %a '$OUT/MANIFEST.sha256') == 644 \
   && \$(stat -c %a '$OUT/reference/$VER_FROM/deploy/platform') == 755 ]]"
assert "архив: режим 600, корень patch-package/" \
  "[[ \$(stat -c %a '$TMP/p.tgz') == 600 ]] \
   && ! tar -tzf '$TMP/p.tgz' | grep -qv '^patch-package/'"
assert "вывод сборки: прежнее состояние, платформа и новые переменные; без подмены сумм" \
  "grep -q 'прежнее состояние: $VER_FROM (patch-133), платформа 1.3.3' '$TMP/out.log' \
   && grep -q 'новые переменные: BITRIX24_MAX_TABLE_FILE_BYTES' '$TMP/out.log' \
   && ! grep -q 'BUILD134_KNOWN_LOCKS' '$TMP/out.log'"
mkdir -p "$TMP/unpack"
tar -C "$TMP/unpack" -xzf "$TMP/p.tgz"
assert "распакованный архив проходит манифест" \
  "(cd '$TMP/unpack/patch-package' && sha256sum -c --quiet MANIFEST.sha256)"
# Собранный пакет проходит проверку состава и подписей в самом patch.sh: отказ только дальше
# (боевого дерева нет).
patch_preflight "$TMP/unpack/patch-package" "$TMP/patch.log"
assert "patch.sh принимает состав и подписи пакета, отказ только на боевом дереве" \
  "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'проверка целостность пакета: ok' '$TMP/patch.log' \
   && grep -q 'проверка состав пакета: ok.*прежнее состояние: $VER_FROM' '$TMP/patch.log' \
   && grep -q 'проверка подписи образов: ok' '$TMP/patch.log' \
   && grep -q 'это не дерево v2' '$TMP/patch.log'"

# 2. lock боя в другом порядке и с комментарием; без подписей; подмена известной суммы.
{ echo "# снят с боя"; tac "$TMP/prev.good"; } >"$TMP/prev-live.lock"
build --lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev-live.lock" --platform-lock "$TMP/platform.lock" \
  --battle-rev "$BATTLE" --out "$TMP/pkg-live"
assert "--prev-lock снят с боя (другой порядок строк, комментарий): код 0" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/prev-live.lock' '$TMP/pkg-live/reference/$VER_FROM/images.lock'"
assert "без --signatures: подписей нет, предупреждение" \
  "[[ ! -e '$TMP/pkg-live/signatures.txt' ]] && grep -q 'нужен cosign' '$TMP/out.log'"
write_lock "$TMP/prev-fake.lock" "$VER_FROM" "BAI_IMAGE_SPEECH=$REG/bai-speech@sha256:$(hex f)"
write_lock "$TMP/images-fake.lock" "$VER_TO" "BAI_IMAGE_APP=$NEW_APP" \
  "BAI_IMAGE_APP_BASE=$NEW_APP_BASE" "BAI_IMAGE_DOCUMENTS=$NEW_DOCS" \
  "BAI_IMAGE_DOCUMENTS_BASE=$NEW_DOCS_BASE" "BAI_IMAGE_SPEECH=$REG/bai-speech@sha256:$(hex f)"
sed "s|^BAI_IMAGE_SPEECH=.*|BAI_IMAGE_SPEECH=$REG/bai-speech@sha256:$(hex f)|" \
  "$TMP/platform.good" >"$TMP/platform-fake.lock"
build --lock "$TMP/images-fake.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev-fake.lock" --platform-lock "$TMP/platform-fake.lock" \
  --battle-rev "$BATTLE" --out "$TMP/pkg-fake"
assert "без подмены - закреплённая сумма: чужой lock той же версии не принят" \
  "[[ $RC -eq $EXIT_FAILED ]] && grep -q 'не совпадает с известным lock' '$TMP/out.log'"
RC=0
BUILD134_KNOWN_LOCKS="$VER_FROM=$(keys_sum "$TMP/prev-fake.lock")" BAI_PROJECT_DIR="$REPO" \
  bash "$SCRIPT" --lock "$TMP/images-fake.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev-fake.lock" --platform-lock "$TMP/platform-fake.lock" \
  --battle-rev "$BATTLE" --out "$TMP/pkg-fake2" >"$TMP/out.log" 2>&1 || RC=$?
assert "подмена суммы (BUILD134_KNOWN_LOCKS): код 0 и предупреждение" \
  "[[ $RC -eq 0 ]] && grep -q 'BUILD134_KNOWN_LOCKS' '$TMP/out.log'"
patch_preflight "$TMP/pkg-fake2" "$TMP/patch-fake.log"
assert "пакет с подменой суммы patch.sh не принимает: эталон не lock patch-133" \
  "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'не lock patch-133' '$TMP/patch-fake.log'"
echo "# правка без коммита" >>"$REPO/deploy/patch-134/OWNER-RUNBOOK.md"
run --out "$TMP/pkg-dirty"
assert "незакоммиченная правка не попадает в пакет, есть предупреждение" \
  "[[ $RC -eq 0 ]] && ! grep -q 'без коммита' '$TMP/pkg-dirty/OWNER-RUNBOOK.md' \
   && grep -q 'незакоммиченные' '$TMP/out.log'"
git_t checkout -q -- deploy/patch-134/OWNER-RUNBOOK.md

# 3. Вызов.
RC=0
bash "$SCRIPT" --help >"$TMP/help.log" 2>&1 || RC=$?
assert "--help: код 0, ключи" \
  "[[ $RC -eq 0 ]] && grep -q -- '--prev-lock' '$TMP/help.log' \
   && grep -q -- '--platform-lock' '$TMP/help.log' && grep -q -- '--battle-rev' '$TMP/help.log' \
   && grep -q -- '--signatures' '$TMP/help.log' && grep -q -- '--tgz' '$TMP/help.log'"
usage_case() { # usage_case <описание> <аргументы...>
  local what="$1"
  shift
  build "$@"
  assert "вызов: $what - код 2" "[[ $RC -eq $EXIT_USAGE ]]"
}
COMMON=(--lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub")
usage_case "неизвестный ключ" --bogus
usage_case "без --lock" --out "$TMP/u1" --prev-lock "$TMP/prev.lock" \
  --platform-lock "$TMP/platform.lock"
usage_case "без --prev-lock" --out "$TMP/u2" "${COMMON[@]}" --platform-lock "$TMP/platform.lock"
usage_case "два --prev-lock" --out "$TMP/u3" "${COMMON[@]}" --prev-lock "$TMP/prev.lock" \
  --prev-lock "$TMP/prev-live.lock" --platform-lock "$TMP/platform.lock"
usage_case "без --platform-lock" --out "$TMP/u4" "${COMMON[@]}" --prev-lock "$TMP/prev.lock"
usage_case "нет файла подписей" --out "$TMP/u5" "${COMMON[@]}" --prev-lock "$TMP/prev.lock" \
  --platform-lock "$TMP/platform.lock" --signatures "$TMP/none"
usage_case "нет файла lock выпуска" --out "$TMP/u6" "${COMMON[@]}" --prev-lock "$TMP/prev.lock" \
  --platform-lock "$TMP/none"
usage_case "каталог не пуст" --out "$OUT" "${COMMON[@]}" --prev-lock "$TMP/prev.lock" \
  --platform-lock "$TMP/platform.lock"
assert "вызов с ошибкой: каталоги не созданы" \
  "[[ ! -e '$TMP/u2' && ! -e '$TMP/u3' && ! -e '$TMP/u4' && ! -e '$TMP/u6' ]]"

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
lock_case images.lock "s|^BAI_VERSION=.*|BAI_VERSION=1.3.3-pragmatika.2|" "версия lock не та" \
  "BAI_VERSION=$VER_TO"
# Бой не после patch-133: lock G9y или G10a в --prev-lock не принимается.
for ver in "$VER_G9Y" "$VER_G10A"; do
  lock_case prev.lock "s|^BAI_VERSION=.*|BAI_VERSION=$ver|" "--prev-lock версии $ver" \
    "сначала patch-133"
done
lock_case prev.lock "s|^BAI_IMAGE_ALLOY=\([^@]*\)@.*|BAI_IMAGE_ALLOY=\1@sha256:$(hex f)|" \
  "lock боя не известный" "не совпадает с известным lock"
lock_case images.lock "s|^BAI_IMAGE_ALLOY=\([^@]*\)@.*|BAI_IMAGE_ALLOY=\1@sha256:$(hex f)|" \
  "lock меняет alloy" "по BAI_IMAGE_ALLOY"
for key in PSEUDONYMIZER MASK; do
  lock_case images.lock "s|^BAI_IMAGE_$key=\([^@]*\)@.*|BAI_IMAGE_$key=\1@sha256:$(hex f)|" \
    "lock меняет $key" "pseudonymizer и mask патч 134 не меняет"
done
lock_case images.lock "/^BAI_IMAGE_ALLOY=/d" "lock теряет ключ" "по BAI_IMAGE_ALLOY"
lock_case images.lock "\$a BAI_IMAGE_NEWSVC=$REG/n@sha256:$(hex e)" "lock добавляет ключ" \
  "по BAI_IMAGE_NEWSVC"
for key in APP APP_BASE DOCUMENTS DOCUMENTS_BASE; do
  old="$(grep "^BAI_IMAGE_$key=" "$TMP/prev.good")"
  lock_case images.lock "s|^BAI_IMAGE_$key=.*|$old|" "lock не меняет $key" \
    "не меняет BAI_IMAGE_$key относительно lock patch-133"
done
lock_case platform.lock "s|^BAI_VERSION=.*|BAI_VERSION=1.3.2|" "lock выпуска не 1.3.3" \
  "не lock выпуска платформы 1.3.3"
lock_case images.lock \
  "s|^BAI_IMAGE_APP_BASE=.*|BAI_IMAGE_APP_BASE=$REG/bai-app-base@sha256:$(hex 7)|" \
  "основа app не из выпуска" "по: BAI_IMAGE_APP_BASE"
lock_case platform.lock \
  "s|^BAI_IMAGE_DOCUMENTS=.*|BAI_IMAGE_DOCUMENTS=$REG/bai-documents@sha256:$(hex 7)|" \
  "основа documents не из выпуска" "по: BAI_IMAGE_DOCUMENTS_BASE"
lock_case platform.lock "s|^BAI_IMAGE_MASK=\([^@]*\)@.*|BAI_IMAGE_MASK=\1@sha256:$(hex f)|" \
  "выпуск пересобрал mask" "pseudonymizer и mask патч 134 не меняет"
lock_case platform.lock "s|^BAI_IMAGE_INDEXER=\([^@]*\)@.*|BAI_IMAGE_INDEXER=\1@sha256:$(hex f)|" \
  "выпуск пересобрал indexer" "по: BAI_IMAGE_INDEXER"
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
BASE="\$REPO/deploy/platform/compose.base.yml"
RESUM='set_platform "$REPO/deploy" 1.3.3'
head_case "package.json с платформой 1.3.2" "пакеты платформы не 1.3.3" 'write_package_json 1.3.2'
head_case "в package.json нет пакетов платформы" "нет пакетов @business-ai/" \
  'echo "{}" >"$REPO/package.json"'
head_case "платформа HEAD 1.3.2" "PLATFORM_PACKAGES_VERSION=1.3.3" \
  'set_platform "$REPO/deploy" 1.3.2'
head_case "сумма compose.base.yml не сходится" "не сходится" \
  "echo '# x' >>\"$BASE\""
head_case "compose.base.yml равен эталону боя" "равен эталону боя" \
  "git -C \"\$REPO\" show \"\$BATTLE:deploy/platform/compose.base.yml\" >\"$BASE\"; $RESUM"
head_case "в 1.3.3 новая миграция платформы" "миграции db/platform" \
  'printf "sha256 %s  db/platform/022_x.sql\n" "$(hex 4)" \
     >>"$REPO/deploy/platform/PLATFORM-VERSION"'
head_case "в 1.3.3 изменился nginx" "nginx, alloy или миграции" \
  'sed -i "0,/^sha256 [0-9a-f]*  nginx/s//sha256 $(hex 4)  nginx/" \
     "$REPO/deploy/platform/PLATFORM-VERSION"'
EXTRA_LINE='      INTAKE_LARGE_FILE_BYTES: ${INTAKE_LARGE_FILE_BYTES:-}'
head_case "в compose.base.yml переменная не из TABLE_VARS" "лишняя строка INTAKE_LARGE_FILE_BYTES" \
  "printf '%s\\n' \"\$EXTRA_LINE\" >>\"$BASE\"; $RESUM"
head_case "в compose.base.yml изменён mem_limit" "удалены или изменены строки" \
  "sed -i '0,/^    mem_limit: .*/s//    mem_limit: 9999m/' \"$BASE\"; $RESUM"
head_case "в compose.base.yml переменная таблиц дважды" "дважды LARGE_FILE_BYTES" \
  "sed -i '/^      LARGE_FILE_BYTES: /p' \"$BASE\"; $RESUM"
head_case "лишняя переменная в compose.project.yml" "лишняя строка EXTRA_FLAG" \
  "printf '      EXTRA_FLAG: \${EXTRA_FLAG:-false}\\n' >>\"$PROJ\""
for var in BITRIX24_MAX_TABLE_FILE_BYTES B24_ATTACHMENT_MAX_TABLE_BYTES; do
  head_case "нет $var в compose.project.yml" "нет $var" "sed -i '/ $var:/d' \"$PROJ\""
done
head_case "изменена прежняя строка compose.project.yml" "удалены или изменены" \
  "sed -i '0,/PRICE_RESPONSIBLE_THREAD_ID: /s//PRICE_RESPONSIBLE_THREAD: /' \"$PROJ\""
head_case "patch.sh без PROJECT_APP_NEW_VARS" "нет PROJECT_APP_NEW_VARS" \
  'sed -i "/^PROJECT_APP_NEW_VARS=(/d" "$REPO/deploy/patch-134/patch.sh"'
head_case "patch.sh без TABLE_VARS" "нет TABLE_VARS" \
  'sed -i "/^TABLE_VARS=(/,/)\$/d" "$REPO/deploy/patch-134/patch.sh"'
head_case "нет runbook" "deploy/patch-134/OWNER-RUNBOOK.md" \
  'rm "$REPO/deploy/patch-134/OWNER-RUNBOOK.md"'
head_case "нет patch.sh" "deploy/patch-134/patch.sh" 'rm "$REPO/deploy/patch-134/patch.sh"'
head_case "нет сценария переноса" "tools/transfer-images-134.sh" \
  'rm "$REPO/tools/transfer-images-134.sh"'
head_case "routes.tsv без /docx/pages" "/docx/pages" \
  'sed -i "/\/docx\/pages/d" "$REPO/deploy/cutover/routes.tsv"'
head_case "в HEAD новая миграция" "db/ в HEAD изменился" \
  'echo "SELECT 1;" >"$REPO/db/app/028_more.sql"'
head_case "изменена прежняя миграция" "db/ в HEAD изменился" \
  'echo "-- x" >>"$REPO/db/app/026_knowledge_scope_compat.sql"'
head_case "закрытый ключ в runbook" "закрытое ключевое" \
  'echo "-----BEGIN PRIVATE KEY-----" >>"$REPO/deploy/patch-134/OWNER-RUNBOOK.md"'
# Ревизия боя не та.
PROD="$(git -C "$REPO" rev-parse HEAD)"
battle_case() { # battle_case <описание> <фрагмент> <ревизия боя>
  CASE=$((CASE + 1))
  build "${COMMON[@]}" --prev-lock "$TMP/prev.lock" --platform-lock "$TMP/platform.lock" \
    --battle-rev "$3" --out "$TMP/f$CASE"
  assert "$1: код 1" "[[ $RC -eq $EXIT_FAILED ]]"
  assert "$1: причина названа" "grep -qF -- '$2' '$TMP/out.log'"
  assert "$1: манифеста нет" "[[ ! -e '$TMP/f$CASE/MANIFEST.sha256' ]]"
}
battle_case "ревизия боя = prod" "compose.project.yml из ${PROD:0:12} не тот" "$PROD"
battle_case "ревизии боя нет" "нет ревизии боя" "$(hex f | cut -c1-40)"
battle_case "в ревизии боя нет файлов compose" "нет deploy/compose.yml" \
  "$(git_t commit-tree -m empty "$(git -C "$REPO" mktree </dev/null)")"
RC=0
BAI_PROJECT_DIR="$REPO" bash "$SCRIPT" "${COMMON[@]}" --prev-lock "$TMP/prev.lock" \
  --platform-lock "$TMP/platform.lock" --out "$TMP/pkg-default" >"$TMP/out.log" 2>&1 || RC=$?
assert "без --battle-rev - закреплённая ревизия (во временном репозитории её нет)" \
  "[[ $RC -eq $EXIT_FAILED ]] && grep -qF '$BATTLE_REV_REAL' '$TMP/out.log'"

echo "----"
echo "PASS=$PASS FAIL=$FAIL"
((FAIL == 0))
