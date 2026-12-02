#!/usr/bin/env bash
# Тест tools/build-patch-9y-package.sh: состав пакета G9y (из файлов deploy/ ровно
# compose.project.yml без изменений, runbook из HEAD), копии из HEAD, манифест, права и архив;
# проверки lock (версия 1.1.13-pragmatika.2, образы по digest), сравнение с lock боя после патча
# 131 (--prev-lock: меняются только BAI_VERSION и BAI_IMAGE_APP, app обязан смениться),
# подтверждение подписей, закреплённая сумма compose.project.yml, маршруты Минпромторга, запрет
# секретов, согласованность списков с patch.sh, и что собранный пакет проходит проверку состава
# и подписей в самом patch.sh. Новый digest app выдуманный. Репозиторий проекта - временный,
# во временном каталоге теста. Docker не нужен.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SCRIPT="${BUILD9Y_SCRIPT:-$HERE/build-patch-9y-package.sh}"
PATCH_SH="$ROOT/deploy/patch-9y/patch.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
VER_FROM="1.1.13-pragmatika.1"
VER_TO="1.1.13-pragmatika.2"

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
hex() { printf "%064d" 0 | tr 0 "$1"; }
git_t() { git -C "$REPO" -c user.name=t -c user.email=t@example.test "$@"; }
commit() { git_t add -A -f && git_t commit -q -m "$1"; }
list_of() { sed -n "s/^$1=(\(.*\))\$/\1/p" "$2"; }

# Временный репозиторий проекта: настоящие patch.sh, lib.sh, compose.project.yml и routes.tsv.
REPO="$TMP/repo"
mkdir -p "$REPO/deploy/cutover" "$REPO/deploy/patch-9y" "$REPO/deploy/platform" "$REPO/tools"
cp "$PATCH_SH" "$REPO/deploy/patch-9y/patch.sh"
echo "# инструкция владельца G9y" >"$REPO/deploy/patch-9y/OWNER-RUNBOOK.md"
for f in lib.sh verify-signatures.sh routes.tsv; do
  cp "$ROOT/deploy/cutover/$f" "$REPO/deploy/cutover/$f"
done
cp "$ROOT/deploy/compose.project.yml" "$REPO/deploy/compose.project.yml"
printf '# копия платформы\nPLATFORM_PACKAGES_VERSION=1.1.13\n' \
  >"$REPO/deploy/platform/PLATFORM-VERSION"
echo "services: {}" >"$REPO/deploy/compose.yml"
cp "$HERE/check-routes.sh" "$HERE/route-flags.tsv" "$REPO/tools/"
git -C "$REPO" init -q
commit init

FROM_APP="$(sed -n 's/^FROM_APP_DIGEST="\(.*\)"$/\1/p' "$PATCH_SH")"
FROM_DOCS="$(sed -n 's/^FROM_DOCS_DIGEST="\(.*\)"$/\1/p' "$PATCH_SH")"
assert "в patch.sh закреплены digest боя после 131" \
  "[[ '$FROM_APP' == sha256:* && '$FROM_DOCS' == sha256:* ]]"
# Lock боя после 131 и lock пакета (порядок строк другой - как у build-app-image.sh).
write_prev() {
  {
    echo "BAI_IMAGE_ALLOY=r/alloy@sha256:$(hex 1)"
    echo "BAI_IMAGE_APP=r/pragmatika-app@$FROM_APP"
    echo "BAI_IMAGE_APP_BASE=r/app-base@sha256:$(hex 7)"
    echo "BAI_IMAGE_DOCUMENTS=r/pragmatika-documents@$FROM_DOCS"
    echo "BAI_IMAGE_DOCUMENTS_BASE=r/bai-documents@sha256:$(hex b)"
    echo "BAI_IMAGE_MASK=r/mask@sha256:$(hex 5)"
    echo "BAI_IMAGE_PSEUDONYMIZER=r/pseudo@sha256:$(hex 3)"
    echo "BAI_VERSION=$VER_FROM"
  } >"$1"
}
write_prev "$TMP/prev.good"
{
  echo "BAI_VERSION=$VER_TO"
  grep -v '^BAI_VERSION=' "$TMP/prev.good" \
    | sed "s|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=r/pragmatika-app@sha256:$(hex 2)|"
} >"$TMP/images.good"
cp "$TMP/images.good" "$TMP/images.lock"
cp "$TMP/prev.good" "$TMP/prev.lock"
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
make_sigs "$TMP/signatures.txt" OK

run() { BAI_PROJECT_DIR="$REPO" bash "$SCRIPT" --lock "$TMP/images.lock" \
  --signatures "$TMP/signatures.txt" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev.lock" "$@"; }

assert "bash -n" "bash -n '$SCRIPT'"
assert "строки сборщика и теста не длиннее $LIMIT" \
  "LC_ALL=C.UTF-8 awk -v n=$LIMIT 'length(\$0) > n { bad = 1 } END { exit bad }' \
   '$SCRIPT' '$HERE/build-patch-9y-package.test.sh'"
assert "список PATCH_FILE_ALLOW patch.sh равен DEPLOY_FILES сборщика" \
  "[[ -n \"\$(list_of PATCH_FILE_ALLOW '$PATCH_SH')\" \
   && \"\$(list_of PATCH_FILE_ALLOW '$PATCH_SH')\" == \"\$(list_of DEPLOY_FILES '$SCRIPT')\" ]]"
assert "ключи lock патча равны разрешённым в сборщике" \
  "[[ -n \"\$(sed -n 's/^PATCH_LOCK_KEYS=\"\(.*\)\"\$/\1/p' '$PATCH_SH')\" \
   && \"\$(sed -n 's/^PATCH_LOCK_KEYS=\"\(.*\)\"\$/\1/p' '$PATCH_SH')\" \
   == \"\$(sed -n 's/^ALLOWED_LOCK_DIFF=\"\(.*\)\"\$/\1/p' '$SCRIPT')\" ]]"
for var in LOCK_VERSION_TO:TARGET_LOCK_VERSION LOCK_VERSION_FROM:PREV_LOCK_VERSION \
  PLATFORM_NOW:PLATFORM_VERSION; do
  assert "${var%%:*} patch.sh равен ${var#*:} сборщика" \
    "[[ \"\$(sed -n 's/^${var%%:*}=\"\(.*\)\"\$/\1/p' '$PATCH_SH')\" \
     == \"\$(sed -n 's/^${var#*:}=\"\(.*\)\"\$/\1/p' '$SCRIPT')\" ]]"
done
assert "закреплённая сумма compose.project.yml равна файлу ветки" \
  "grep -qx \"COMPOSE_PROJECT_SHA256=\\\"\$(sha256sum <'$ROOT/deploy/compose.project.yml' \
   | cut -d' ' -f1)\\\"\" '$SCRIPT'"

OUT="$TMP/pkg"
rc=0
run --out "$OUT" --tgz "$TMP/p.tgz" >"$TMP/out.log" 2>&1 || rc=$?
assert "сборка проходит" "[[ $rc -eq 0 ]]"
PKG_LIST="$(cd "$OUT" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
PKG_WANT="MANIFEST.sha256 OWNER-RUNBOOK.md cosign.pub deploy/compose.project.yml images.lock "
PKG_WANT+="lib.sh patch.sh routes.tsv signatures.txt tools/check-routes.sh tools/route-flags.tsv "
PKG_WANT+="verify-signatures.sh "
assert "состав пакета - ровно ожидаемые файлы" "[[ '$PKG_LIST' == '$PKG_WANT' ]]"
for pair in "patch.sh|deploy/patch-9y/patch.sh" \
  "OWNER-RUNBOOK.md|deploy/patch-9y/OWNER-RUNBOOK.md" "lib.sh|deploy/cutover/lib.sh" \
  "verify-signatures.sh|deploy/cutover/verify-signatures.sh" \
  "routes.tsv|deploy/cutover/routes.tsv" "deploy/compose.project.yml|deploy/compose.project.yml" \
  "tools/check-routes.sh|tools/check-routes.sh"; do
  assert "${pair%%|*} - копия из HEAD" \
    "git -C '$REPO' show HEAD:${pair#*|} | cmp -s - '$OUT/${pair%%|*}'"
done
assert "lock и подписи - как переданы" \
  "cmp -s '$TMP/images.lock' '$OUT/images.lock' \
   && cmp -s '$TMP/signatures.txt' '$OUT/signatures.txt'"
assert "манифест сходится и покрывает все файлы" \
  "(cd '$OUT' && sha256sum -c --quiet MANIFEST.sha256) \
   && [[ \$(wc -l <'$OUT/MANIFEST.sha256') -eq \$((\$(find '$OUT' -type f | wc -l) - 1)) ]]"
assert "скрипты 755, прочие файлы 644, каталоги 755" \
  "[[ \$(stat -c %a '$OUT/patch.sh') == 755 && \$(stat -c %a '$OUT/tools/check-routes.sh') == 755 \
   && \$(stat -c %a '$OUT/verify-signatures.sh') == 755 \
   && \$(stat -c %a '$OUT/images.lock') == 644 && \$(stat -c %a '$OUT/MANIFEST.sha256') == 644 \
   && \$(stat -c %a '$OUT/deploy') == 755 ]]"
assert "архив: режим 600, корень patch-package/" \
  "[[ \$(stat -c %a '$TMP/p.tgz') == 600 ]] \
   && ! tar -tzf '$TMP/p.tgz' | grep -qv '^patch-package/'"
assert "вывод сборки называет новый app коротко" "grep -q 'app sha256:2222222222' '$TMP/out.log'"
mkdir -p "$TMP/unpack"
tar -C "$TMP/unpack" -xzf "$TMP/p.tgz"
assert "распакованный архив проходит манифест" \
  "(cd '$TMP/unpack/patch-package' && sha256sum -c --quiet MANIFEST.sha256)"
# Собранный пакет проходит проверку состава и подписей в самом patch.sh: отказ только дальше
# (боевого дерева нет).
mkdir -p "$TMP/home" "$TMP/bin"
printf '#!/usr/bin/env bash\nexit 0\n' >"$TMP/bin/docker"
chmod +x "$TMP/bin/docker"
rc=0
env HOME="$TMP/home" PATH="$TMP/bin:$PATH" CUTOVER_NEW_DIR="$TMP/nolive" \
  CUTOVER_COSIGN=/nonexistent bash "$TMP/unpack/patch-package/patch.sh" --preflight-only \
  >"$TMP/patch.log" 2>&1 || rc=$?
assert "patch.sh принимает состав и подписи пакета, отказ только на боевом дереве" \
  "[[ $rc -eq $EXIT_REFUSED ]] && grep -q 'проверка целостность пакета: ok' '$TMP/patch.log' \
   && grep -q 'проверка состав пакета: ok' '$TMP/patch.log' \
   && grep -q 'проверка подписи образов: ok' '$TMP/patch.log' \
   && grep -q 'это не дерево v2' '$TMP/patch.log'"

# Без подписей: сборка проходит с предупреждением, signatures.txt нет.
rc=0
BAI_PROJECT_DIR="$REPO" bash "$SCRIPT" --lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev.lock" --out "$TMP/pkg-min" >"$TMP/out-min.log" 2>&1 || rc=$?
assert "сборка без --signatures: код 0, подписей нет, предупреждение" \
  "[[ $rc -eq 0 && ! -e '$TMP/pkg-min/signatures.txt' ]] && grep -q 'нужен cosign' \
   '$TMP/out-min.log'"
echo "# правка без коммита" >>"$REPO/deploy/compose.project.yml"
rc=0
run --out "$TMP/pkg-dirty" >"$TMP/out-dirty.log" 2>&1 || rc=$?
assert "незакоммиченная правка не попадает в пакет, есть предупреждение" \
  "[[ $rc -eq 0 ]] && ! grep -q 'без коммита' '$TMP/pkg-dirty/deploy/compose.project.yml' \
   && grep -q 'незакоммиченные' '$TMP/out-dirty.log'"
git_t checkout -q -- deploy/compose.project.yml

# Вызов.
rc=0
bash "$SCRIPT" --help >"$TMP/help.log" 2>&1 || rc=$?
assert "--help: код 0, ключи" \
  "[[ $rc -eq 0 ]] && grep -q -- '--prev-lock' '$TMP/help.log' \
   && grep -q -- '--tgz' '$TMP/help.log'"
for args in "--bogus" "--out $TMP/x --signatures $TMP/none" "--out $OUT"; do
  rc=0
  # shellcheck disable=SC2086
  run $args >"$TMP/usage.log" 2>&1 || rc=$?
  assert "вызов '${args//$TMP/}': код 2" "[[ $rc -eq $EXIT_USAGE ]]"
done
rc=0
BAI_PROJECT_DIR="$REPO" bash "$SCRIPT" --lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub" \
  --out "$TMP/noprev" >"$TMP/usage.log" 2>&1 || rc=$?
assert "без --prev-lock: код 2, каталог не создан" "[[ $rc -eq $EXIT_USAGE && ! -e '$TMP/noprev' ]]"

# fail_build <описание> <фрагмент сообщения>: сборка с текущими файлами падает с кодом 1.
CASE=0
fail_build() {
  local rc=0
  CASE=$((CASE + 1))
  run --out "$TMP/f$CASE" >"$TMP/fail.log" 2>&1 || rc=$?
  assert "$1: код 1" "[[ $rc -eq $EXIT_FAILED ]]"
  assert "$1: причина названа" "grep -qF -- '$2' '$TMP/fail.log'"
  assert "$1: манифеста нет" "[[ ! -e '$TMP/f$CASE/MANIFEST.sha256' ]]"
}
restore_locks() {
  cp "$TMP/images.good" "$TMP/images.lock"
  cp "$TMP/prev.good" "$TMP/prev.lock"
  make_sigs "$TMP/signatures.txt" OK
}
# lock_case <файл> <sed> <описание> <фрагмент>
lock_case() {
  restore_locks
  sed -i "$2" "$TMP/$1"
  make_sigs "$TMP/signatures.txt" OK
  fail_build "$3" "$4"
}
for key in BAI_IMAGE_APP BAI_IMAGE_DOCUMENTS BAI_IMAGE_MASK; do
  lock_case images.lock "/^$key=/d" "в lock нет $key" "нет $key"
  lock_case images.lock "s|^$key=.*|$key=r/x:latest|" "$key по тегу" "нет $key"
done
lock_case images.lock "s|^BAI_VERSION=.*|BAI_VERSION=$VER_FROM|" "версия lock прежняя" \
  "BAI_VERSION=$VER_TO"
lock_case prev.lock "s|^BAI_VERSION=.*|BAI_VERSION=1.1.12-pragmatika.3|" "prev не после 131" \
  "после патча 131"
lock_case prev.lock "s|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=r/a@sha256:$(hex c)|" \
  "app в prev не на digest 131" "FROM_APP_DIGEST"
lock_case prev.lock "s|^BAI_IMAGE_DOCUMENTS=.*|BAI_IMAGE_DOCUMENTS=r/d@sha256:$(hex c)|" \
  "documents в prev не на digest 131" "FROM_DOCS_DIGEST"
for key in BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS_BASE BAI_IMAGE_MASK BAI_IMAGE_PSEUDONYMIZER \
  BAI_IMAGE_ALLOY; do
  lock_case images.lock "s|^$key=\([^@]*\)@.*|$key=\1@sha256:$(hex d)|" "lock меняет $key" \
    "по $key"
done
lock_case images.lock "s|^BAI_IMAGE_DOCUMENTS=.*|BAI_IMAGE_DOCUMENTS=r/d@sha256:$(hex d)|" \
  "lock меняет documents" "по BAI_IMAGE_DOCUMENTS"
lock_case images.lock "/^BAI_IMAGE_ALLOY=/d" "lock теряет ключ" "по BAI_IMAGE_ALLOY"
lock_case images.lock "\$a BAI_IMAGE_NEWSVC=r/n@sha256:$(hex e)" "lock добавляет ключ" \
  "по BAI_IMAGE_NEWSVC"
lock_case images.lock "s|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=r/pragmatika-app@$FROM_APP|" \
  "lock не меняет app" "не меняет BAI_IMAGE_APP"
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
head_case "платформа HEAD 1.1.12" "PLATFORM_PACKAGES_VERSION=1.1.13" \
  'sed -i "s/=1.1.13/=1.1.12/" "$REPO/deploy/platform/PLATFORM-VERSION"'
head_case "compose.project.yml в HEAD изменён" "сумма не сходится" \
  'echo "# x" >>"$REPO/deploy/compose.project.yml"'
head_case "нет compose.project.yml" "deploy/compose.project.yml" \
  'rm "$REPO/deploy/compose.project.yml"'
head_case "нет runbook" "deploy/patch-9y/OWNER-RUNBOOK.md" \
  'rm "$REPO/deploy/patch-9y/OWNER-RUNBOOK.md"'
head_case "нет patch.sh" "deploy/patch-9y/patch.sh" 'rm "$REPO/deploy/patch-9y/patch.sh"'
head_case "в routes.tsv нет маршрутов Минпромторга" "/docx/minpromtorg-fetch" \
  'sed -i "/minpromtorg/d" "$REPO/deploy/cutover/routes.tsv"'
head_case "закрытый ключ в runbook" "закрытое ключевое" \
  'echo "-----BEGIN PRIVATE KEY-----" >>"$REPO/deploy/patch-9y/OWNER-RUNBOOK.md"'
head_case "patch.sh без FROM_DOCS_DIGEST" "нет FROM_DOCS_DIGEST" \
  'sed -i "/^FROM_DOCS_DIGEST=/d" "$REPO/deploy/patch-9y/patch.sh"'

echo "----"
echo "PASS=$PASS FAIL=$FAIL"
((FAIL == 0))
