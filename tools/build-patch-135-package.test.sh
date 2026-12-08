#!/usr/bin/env bash
# Тест tools/build-patch-135-package.sh: состав пакета 135 (из файлов deploy/ ровно
# compose.project.yml из HEAD; миграция app/028 и её откат в migration/; эталон боя после
# patch-134 в reference/1.3.3-pragmatika.1/ - lock как дан в --prev-lock, пять файлов боя из
# ревизии боя), копии из HEAD, манифест, права и архив; проверки lock (версия 1.3.3-pragmatika.2,
# образы по digest), сравнение с lock patch-134 (меняется только app и обязан смениться;
# documents, основы и прочие - нет), --prev-lock ровно один раз и только lock patch-134 (сумма
# закреплена; lock после patch-133 или G10a не принимается), подтверждение подписей, закреплённые
# суммы эталонов, HEAD (package.json 1.3.3, compose.yml, compat.env и копия платформы как на бою,
# compose.project.yml - только PROJECT_APP_NEW_VARS, в db/ ровно файлы 028 и список различий
# схемы, services/ без изменений), запрет секретов, согласованность с patch.sh, закреплённая
# ревизия боя в настоящем репозитории, сборка из настоящего HEAD, и что собранный пакет проходит
# проверки состава и подписей в самом patch.sh. Репозиторий проекта - временный: бой - файлы
# закреплённой ревизии (после patch-134), prod - те же файлы с тремя новыми переменными app и
# выдуманной миграцией 028. Lock боя - настоящий lock пакета 134 (его сумма закреплена), новый
# digest app выдуман. Docker не нужен.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SCRIPT="${BUILD135_SCRIPT:-$HERE/build-patch-135-package.sh}"
PATCH_SH="${BUILD135_PATCH_SH:-$ROOT/deploy/patch-135/patch.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
VER_FROM="1.3.3-pragmatika.1"
VER_TO="1.3.3-pragmatika.2"
VER_133="1.3.2-pragmatika.1"
VER_G10A="1.1.13-pragmatika.3"
M028="app/028_supplier_other_type_pricing.sql"
M028_DOWN="app/rollback/028_down.sql"

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
hex() { printf "%064d" 0 | tr 0 "$1"; }
git_t() { git -C "$REPO" -c user.name=t -c user.email=t@example.test "$@"; }
commit() { git_t add -A -f && git_t commit -q -m "$1"; }
list_of() { sed -n "s/^$1=(\(.*\))\$/\1/p" "$2"; }
block_of() { sed -n "/^$1=(/,/)\$/p" "$2"; }
str_of() { sed -n "s/^$1=\"\(.*\)\"\$/\1/p" "$2"; }
keys_sum() { grep -E '^BAI_[A-Z0-9_]+=' "$1" | LC_ALL=C sort | sha256sum | cut -d' ' -f1; }

# Lock боя после patch-134: images.lock пакета 134 (сборка 08.12).
REG="cr.yandex/crp47obpdt7rmbio2e8h"
LOCK134=(
  "ALLOY alloy 427c2579a5e8dc8b9b63a5b22a1f60954c055561907b5dbfe527147da3fc5062"
  "APP pragmatika-app ce8b4af60e8e66b1c3312ec82363bcae15b57b1fb7b72746d78c8446ccb01802"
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
# write_lock <файл> <версия> [КЛЮЧ=ссылка...]: lock 134 с другой версией и заменами образов.
write_lock() {
  local file="$1" ver="$2" row key repo digest pair line
  shift 2
  {
    echo "# images.lock проекта"
    echo "BAI_VERSION=$ver"
    for row in "${LOCK134[@]}"; do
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
# Новые переменные app (как в ветке feature/prices-1208-disk): после строки-якоря.
NEW_VARS_TEXT='      PRICE_DISK_SYNC_AT: ${PRICE_DISK_SYNC_AT:-}
      PRICE_DISK_SUPPLIER_MODEL_ENABLED: ${PRICE_DISK_SUPPLIER_MODEL_ENABLED:-true}
      PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS: ${PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS:-}'
add_new_vars() { # add_new_vars <compose.project.yml>
  python3 -I - "$1" "$NEW_VARS_TEXT" <<'PY'
import sys
path, text = sys.argv[1], sys.argv[2]
out, done = [], 0
for line in open(path, encoding="utf-8"):
    out.append(line)
    if line.startswith("      PRICE_DISK_INITIAL_IMPORT_ENABLED: "):
        out.append(text + "\n")
        done += 1
open(path, "w", encoding="utf-8").write("".join(out))
sys.exit(0 if done == 1 else 1)
PY
}
write_package_json() { # write_package_json <версия>
  printf '{\n  "name": "pragmatika",\n  "dependencies": {\n    "@business-ai/core": "%s",\n' "$1" \
    >"$REPO/package.json"
  printf '    "@business-ai/adapters": "%s",\n    "zod": "3.0.0"\n  },\n' "$1" \
    >>"$REPO/package.json"
  printf '  "devDependencies": {\n    "@business-ai/testing": "%s"\n  }\n}\n' "$1" \
    >>"$REPO/package.json"
}

# Временный репозиторий проекта. Первый коммит - бой после patch-134 (файлы deploy, routes.tsv,
# db/ и выдуманный services/ из ревизии боя), второй - prod (три новые переменные app в
# compose.project.yml, миграция 028 и её откат, правка списка различий схемы, сценарии патча);
# сборщик обязан взять эталоны из первого, остальное - из второго.
REPO="$TMP/repo"
mkdir -p "$REPO/deploy/cutover" "$REPO/deploy/patch-135" "$REPO/deploy/platform" "$REPO/tools" \
  "$REPO/db/app/rollback" "$REPO/services/documents-docx"
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml \
  platform/PLATFORM-VERSION cutover/routes.tsv; do
  battle_file "deploy/$f" >"$REPO/deploy/$f"
done
for f in lib.sh verify-signatures.sh; do
  cp "$ROOT/deploy/cutover/$f" "$REPO/deploy/cutover/$f"
done
cp "$HERE/check-routes.sh" "$HERE/route-flags.tsv" "$REPO/tools/"
for f in app/026_knowledge_scope_compat.sql app/027_supplier_types_places_offerings.sql \
  app/rollback/027_down.sql allowed-schema-diff.txt; do
  battle_file "db/$f" >"$REPO/db/$f"
done
echo "print('documents')" >"$REPO/services/documents-docx/main.py"
git -C "$REPO" init -q
write_package_json 1.3.3
commit battle
BATTLE="$(git -C "$REPO" rev-parse HEAD)"
add_new_vars "$REPO/deploy/compose.project.yml"
printf -- '-- 028 (синтетика)\nSELECT 1;\n' >"$REPO/db/$M028"
printf -- '-- 028 down (синтетика)\nSELECT 1;\n' >"$REPO/db/$M028_DOWN"
echo "# app/028: тип «прочий»" >>"$REPO/db/allowed-schema-diff.txt"
cp "$PATCH_SH" "$REPO/deploy/patch-135/patch.sh"
echo "# инструкция владельца 135" >"$REPO/deploy/patch-135/OWNER-RUNBOOK.md"
cp "$HERE/transfer-images-135.sh" "$REPO/tools/"
commit prod

# Lock: бой после patch-134 (настоящий), пакет 135 (порядок строк другой, с комментарием).
write_lock "$TMP/prev.good" "$VER_FROM"
write_lock "$TMP/images.tmp" "$VER_TO" "BAI_IMAGE_APP=$NEW_APP"
{ echo "# lock пакета 135"; tac "$TMP/images.tmp"; } >"$TMP/images.good"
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
   '$SCRIPT' '$HERE/build-patch-135-package.test.sh'"
for pair in PATCH_FILE_ALLOW:DEPLOY_FILES MIGRATION_FILES:MIGRATION_FILES; do
  assert "список ${pair%%:*} patch.sh равен ${pair#*:} сборщика" \
    "[[ -n \"\$(list_of ${pair%%:*} '$PATCH_SH')\" \
     && \"\$(list_of ${pair%%:*} '$PATCH_SH')\" == \"\$(list_of ${pair#*:} '$SCRIPT')\" ]]"
done
assert "список REFERENCE_FILES patch.sh равен сборщику" \
  "[[ -n \"\$(block_of REFERENCE_FILES '$PATCH_SH')\" \
   && \"\$(block_of REFERENCE_FILES '$PATCH_SH')\" == \"\$(block_of REFERENCE_FILES '$SCRIPT')\" ]]"
for pair in PATCH_LOCK_KEYS:ALLOWED_LOCK_DIFF REQUIRED_LOCK_KEYS:REQUIRED_LOCK_DIFF \
  LOCK_VERSION_TO:TARGET_LOCK_VERSION LOCK_VERSION_FROM:PREV_LOCK_VERSION \
  PLATFORM_VERSION:PLATFORM_VERSION REFERENCE_LOCK:REFERENCE_LOCK PROJECT_FILE:PROJECT_FILE \
  MIGRATION_DIR_NAME:MIGRATION_DIR_NAME; do
  assert "${pair%%:*} patch.sh равен ${pair#*:} сборщика" \
    "[[ -n \"\$(str_of ${pair%%:*} '$PATCH_SH')\" \
     && \"\$(str_of ${pair%%:*} '$PATCH_SH')\" == \"\$(str_of ${pair#*:} '$SCRIPT')\" ]]"
done
KNOWN_PATCH="$(str_of KNOWN_LOCK_SUM_134 "$PATCH_SH")"
assert "известный lock закреплён одной версией $VER_FROM, сумма как в patch.sh" \
  "[[ \"\$(grep -cE '^  \"[0-9.]+-pragmatika\.[0-9]+=[0-9a-f]{64}\"\$' '$SCRIPT')\" -eq 1 ]] \
   && grep -qxF '  \"$VER_FROM=$KNOWN_PATCH\"' '$SCRIPT'"
assert "закреплённая сумма - lock пакета 134 (lock теста)" \
  "[[ \"\$(keys_sum '$TMP/prev.good')\" == '$KNOWN_PATCH' ]]"
if [[ -f "$HOME/reports/pragmatika-p134/lock-134.lock" ]]; then
  assert "закреплённая сумма равна сумме настоящего lock-134.lock" \
    "[[ \"\$(keys_sum '$HOME/reports/pragmatika-p134/lock-134.lock')\" == '$KNOWN_PATCH' ]]"
fi
assert "закреплённая ревизия боя есть в истории ветки" \
  "[[ \"\$BATTLE_REV_REAL\" =~ ^[0-9a-f]{40}\$ ]] \
   && git -C '$ROOT' merge-base --is-ancestor '$BATTLE_REV_REAL' HEAD"
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml \
  platform/PLATFORM-VERSION; do
  assert "закреплённая сумма эталона $f равна файлу ревизии боя" \
    "grep -qxF \"  \\\"$f=\$(battle_file 'deploy/$f' | sha256sum | cut -d' ' -f1)\\\"\" '$SCRIPT'"
done
P134="$HOME/reports/pragmatika-p134/patch-package"
if [[ -d "$P134/deploy" ]]; then
  for f in compose.project.yml platform/compose.base.yml platform/PLATFORM-VERSION; do
    assert "эталон $f ревизии боя равен файлу собранного пакета 134" \
      "battle_file 'deploy/$f' | cmp -s - '$P134/deploy/$f'"
  done
fi

# Сборка из настоящего HEAD (после слияния итоговой ветки): HEAD обязан быть на 1.3.3, нести
# миграцию 028 и только переменные PROJECT_APP_NEW_VARS; services/ не менялся.
real_head_ready() {
  git -C "$ROOT" cat-file -e "HEAD:db/$M028" 2>/dev/null \
    && git -C "$ROOT" cat-file -e "HEAD:deploy/patch-135/OWNER-RUNBOOK.md" 2>/dev/null \
    && git -C "$ROOT" cat-file -e "HEAD:deploy/patch-135/patch.sh" 2>/dev/null
}
RC=0
bash "$SCRIPT" --lock "$TMP/images.lock" --signatures "$TMP/signatures.txt" \
  --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev.lock" --out "$TMP/pkg-real" \
  >"$TMP/out-real.log" 2>&1 || RC=$?
if real_head_ready; then
  assert "настоящий HEAD $(git -C "$ROOT" rev-parse --short HEAD): пакет собирается" \
    "[[ $RC -eq 0 ]] && (cd '$TMP/pkg-real' && sha256sum -c --quiet MANIFEST.sha256)"
  assert "настоящий HEAD: миграция 028 в пакете - из HEAD" \
    "git -C '$ROOT' show 'HEAD:db/$M028' | cmp -s - '$TMP/pkg-real/migration/$M028' \
     && git -C '$ROOT' show 'HEAD:db/$M028_DOWN' | cmp -s - '$TMP/pkg-real/migration/$M028_DOWN'"
  assert "настоящий HEAD: services/ не менялся с ревизии боя" \
    "[[ -z \"\$(git -C '$ROOT' diff --name-only '$BATTLE_REV_REAL' HEAD -- services)\" ]]"
  if [[ $RC -eq 0 ]]; then
    patch_preflight "$TMP/pkg-real" "$TMP/patch-real.log"
    assert "настоящий HEAD: patch.sh принимает состав пакета" \
      "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'проверка состав пакета: ok' '$TMP/patch-real.log'"
  fi
else
  assert "настоящий HEAD без миграции 028 или сценариев патча: сборка не проходит (код 1)" \
    "[[ $RC -eq $EXIT_FAILED && ! -e '$TMP/pkg-real/MANIFEST.sha256' ]]"
fi

# 1. Сборка.
OUT="$TMP/pkg"
run --out "$OUT" --tgz "$TMP/p.tgz"
assert "сборка проходит" "[[ $RC -eq 0 ]]"
PKG_LIST="$(cd "$OUT" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
PKG_WANT="MANIFEST.sha256 OWNER-RUNBOOK.md cosign.pub deploy/compose.project.yml images.lock "
PKG_WANT+="lib.sh migration/$M028 migration/$M028_DOWN patch.sh "
PKG_WANT+="reference/$VER_FROM/deploy/compat.env reference/$VER_FROM/deploy/compose.project.yml "
PKG_WANT+="reference/$VER_FROM/deploy/compose.yml "
PKG_WANT+="reference/$VER_FROM/deploy/platform/PLATFORM-VERSION "
PKG_WANT+="reference/$VER_FROM/deploy/platform/compose.base.yml reference/$VER_FROM/images.lock "
PKG_WANT+="routes.tsv signatures.txt tools/check-routes.sh tools/route-flags.tsv "
PKG_WANT+="transfer-images-135.sh verify-signatures.sh "
assert "состав пакета - ровно ожидаемые файлы (нет db, платформы, package.json)" \
  "[[ '$PKG_LIST' == '$PKG_WANT' ]]"
for pair in "patch.sh|deploy/patch-135/patch.sh" \
  "OWNER-RUNBOOK.md|deploy/patch-135/OWNER-RUNBOOK.md" "lib.sh|deploy/cutover/lib.sh" \
  "verify-signatures.sh|deploy/cutover/verify-signatures.sh" \
  "transfer-images-135.sh|tools/transfer-images-135.sh" \
  "tools/check-routes.sh|tools/check-routes.sh" "tools/route-flags.tsv|tools/route-flags.tsv" \
  "routes.tsv|deploy/cutover/routes.tsv" \
  "deploy/compose.project.yml|deploy/compose.project.yml" \
  "migration/$M028|db/$M028" "migration/$M028_DOWN|db/$M028_DOWN"; do
  assert "${pair%%|*} - копия из HEAD" \
    "git -C '$REPO' show HEAD:${pair#*|} | cmp -s - '$OUT/${pair%%|*}'"
done
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml \
  platform/PLATFORM-VERSION; do
  assert "reference/$VER_FROM/deploy/$f - из ревизии боя" \
    "git -C '$REPO' show $BATTLE:deploy/$f | cmp -s - '$OUT/reference/$VER_FROM/deploy/$f'"
done
assert "эталон compose.project.yml - не из HEAD" \
  "! cmp -s '$OUT/deploy/compose.project.yml' \
     '$OUT/reference/$VER_FROM/deploy/compose.project.yml'"
assert "lock боя, lock пакета и подписи - как переданы" \
  "cmp -s '$TMP/prev.lock' '$OUT/reference/$VER_FROM/images.lock' \
   && cmp -s '$TMP/images.lock' '$OUT/images.lock' \
   && cmp -s '$TMP/signatures.txt' '$OUT/signatures.txt'"
assert "манифест сходится и покрывает все файлы" \
  "(cd '$OUT' && sha256sum -c --quiet MANIFEST.sha256) \
   && [[ \$(wc -l <'$OUT/MANIFEST.sha256') -eq \$((\$(find '$OUT' -type f | wc -l) - 1)) ]]"
assert "скрипты 755, прочие файлы 644, каталоги 755" \
  "[[ \$(stat -c %a '$OUT/patch.sh') == 755 && \$(stat -c %a '$OUT/tools/check-routes.sh') == 755 \
   && \$(stat -c %a '$OUT/transfer-images-135.sh') == 755 \
   && \$(stat -c %a '$OUT/images.lock') == 644 && \$(stat -c %a '$OUT/migration/$M028') == 644 \
   && \$(stat -c %a '$OUT/migration/app/rollback') == 755 ]]"
assert "архив: режим 600, корень patch-package/" \
  "[[ \$(stat -c %a '$TMP/p.tgz') == 600 ]] \
   && ! tar -tzf '$TMP/p.tgz' | grep -qv '^patch-package/'"
assert "вывод сборки: прежнее состояние, миграция и новые переменные; без подмены сумм" \
  "grep -q 'прежнее состояние: $VER_FROM (patch-134), платформа 1.3.3' '$TMP/out.log' \
   && grep -q 'миграция: $M028' '$TMP/out.log' \
   && grep -q 'новые переменные: PRICE_DISK_SYNC_AT=' '$TMP/out.log' \
   && ! grep -q 'BUILD135_KNOWN_LOCKS' '$TMP/out.log'"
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
BUILD135_KNOWN_LOCKS="$VER_FROM=$(keys_sum "$TMP/prev-fake.lock")" BAI_PROJECT_DIR="$REPO" \
  bash "$SCRIPT" --lock "$TMP/images-fake.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev-fake.lock" --battle-rev "$BATTLE" --out "$TMP/pkg-fake2" \
  >"$TMP/out.log" 2>&1 || RC=$?
assert "подмена суммы (BUILD135_KNOWN_LOCKS): код 0 и предупреждение" \
  "[[ $RC -eq 0 ]] && grep -q 'BUILD135_KNOWN_LOCKS' '$TMP/out.log'"
patch_preflight "$TMP/pkg-fake2" "$TMP/patch-fake.log"
assert "пакет с подменой суммы patch.sh не принимает: эталон не lock patch-134" \
  "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'не lock patch-134' '$TMP/patch-fake.log'"
echo "# правка без коммита" >>"$REPO/deploy/patch-135/OWNER-RUNBOOK.md"
run --out "$TMP/pkg-dirty"
assert "незакоммиченная правка не попадает в пакет, есть предупреждение" \
  "[[ $RC -eq 0 ]] && ! grep -q 'без коммита' '$TMP/pkg-dirty/OWNER-RUNBOOK.md' \
   && grep -q 'незакоммиченные' '$TMP/out.log'"
git_t checkout -q -- deploy/patch-135/OWNER-RUNBOOK.md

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
usage_case "--platform-lock (у патча 135 его нет)" --out "$TMP/u0" "${COMMON[@]}" \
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
lock_case images.lock "s|^BAI_VERSION=.*|BAI_VERSION=1.3.3-pragmatika.3|" "версия lock не та" \
  "BAI_VERSION=$VER_TO"
# Бой не после patch-134: lock patch-133 или G10a в --prev-lock не принимается.
for ver in "$VER_133" "$VER_G10A"; do
  lock_case prev.lock "s|^BAI_VERSION=.*|BAI_VERSION=$ver|" "--prev-lock версии $ver" \
    "сначала patch-134"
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
  "не меняет BAI_IMAGE_APP относительно lock patch-134"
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
head_case "package.json с платформой 1.3.2" "пакеты платформы не 1.3.3" 'write_package_json 1.3.2'
head_case "в package.json нет пакетов платформы" "нет пакетов @business-ai/" \
  'echo "{}" >"$REPO/package.json"'
for f in compose.yml compat.env platform/compose.base.yml platform/PLATFORM-VERSION; do
  head_case "в HEAD изменён deploy/$f" "HEAD:deploy/$f отличается от боя" \
    "echo '# правка' >>\"\$REPO/deploy/$f\""
done
head_case "лишняя переменная в compose.project.yml" "лишняя строка EXTRA_FLAG" \
  "printf '      EXTRA_FLAG: \${EXTRA_FLAG:-false}\\n' >>\"$PROJ\""
for var in PRICE_DISK_SYNC_AT PRICE_DISK_SUPPLIER_MODEL_ENABLED \
  PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS; do
  head_case "нет $var в compose.project.yml" "нет $var" "sed -i '/ $var:/d' \"$PROJ\""
done
head_case "другое умолчание в compose.project.yml" \
  "умолчание не то у PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS" \
  "sed -i 's|PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS:-}|PRICE_DISK_SUPPLIER_MODEL_MAX_CALLS:-30}|' \
     \"$PROJ\""
head_case "переменная дважды в compose.project.yml" "дважды PRICE_DISK_SYNC_AT" \
  "sed -i '/ PRICE_DISK_SYNC_AT:/p' \"$PROJ\""
head_case "изменена прежняя строка compose.project.yml" "удалены или изменены" \
  "sed -i '0,/PRICE_RESPONSIBLE_THREAD_ID: /s//PRICE_RESPONSIBLE_THREAD: /' \"$PROJ\""
head_case "patch.sh без PROJECT_APP_NEW_VARS" "нет PROJECT_APP_NEW_VARS" \
  'sed -i "/^PROJECT_APP_NEW_VARS=(/,/)\$/d" "$REPO/deploy/patch-135/patch.sh"'
head_case "нет runbook" "deploy/patch-135/OWNER-RUNBOOK.md" \
  'rm "$REPO/deploy/patch-135/OWNER-RUNBOOK.md"'
head_case "нет patch.sh" "deploy/patch-135/patch.sh" 'rm "$REPO/deploy/patch-135/patch.sh"'
head_case "нет сценария переноса" "tools/transfer-images-135.sh" \
  'rm "$REPO/tools/transfer-images-135.sh"'
head_case "нет миграции 028" "db/$M028" 'rm "$REPO/db/$M028"'
head_case "нет отката 028" "db/$M028_DOWN" 'rm "$REPO/db/$M028_DOWN"'
head_case "в HEAD ещё одна миграция" "A db/app/029_more.sql" \
  'echo "SELECT 1;" >"$REPO/db/app/029_more.sql"'
head_case "изменена прежняя миграция" "M db/app/026_knowledge_scope_compat.sql" \
  'echo "-- x" >>"$REPO/db/app/026_knowledge_scope_compat.sql"'
head_case "изменён services/ (код documents)" "services/ изменился" \
  'echo "# x" >>"$REPO/services/documents-docx/main.py"'
head_case "закрытый ключ в runbook" "закрытое ключевое" \
  'echo "-----BEGIN PRIVATE KEY-----" >>"$REPO/deploy/patch-135/OWNER-RUNBOOK.md"'
# Ревизия боя не та.
PROD="$(git -C "$REPO" rev-parse HEAD)"
battle_case() { # battle_case <описание> <фрагмент> <ревизия боя>
  CASE=$((CASE + 1))
  build "${COMMON[@]}" --prev-lock "$TMP/prev.lock" --battle-rev "$3" --out "$TMP/f$CASE"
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
  --out "$TMP/pkg-default" >"$TMP/out.log" 2>&1 || RC=$?
assert "без --battle-rev - закреплённая ревизия (во временном репозитории её нет)" \
  "[[ $RC -eq $EXIT_FAILED ]] && grep -qF '$BATTLE_REV_REAL' '$TMP/out.log'"

echo "----"
echo "PASS=$PASS FAIL=$FAIL"
((FAIL == 0))
