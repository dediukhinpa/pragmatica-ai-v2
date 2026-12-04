#!/usr/bin/env bash
# Тест tools/build-patch-133-package.sh: состав пакета 133 (из файлов deploy/ ровно
# PLATFORM-VERSION, compose.base.yml и compose.project.yml из HEAD; эталоны вариантов G9y и G10a
# в reference/<версия>/ - lock как дан в --prev-lock, файлы compose боя из ревизии боя, а не из
# HEAD), копии из HEAD, манифест, права и архив; проверки lock (версия 1.3.2-pragmatika.1,
# образы по digest), сравнение с lock КАЖДОГО варианта (меняются только ключи патча, четыре образа
# обязаны смениться), --prev-lock один или два раза (версии .2 и .3, разные), совпадение с
# известным lock своей версии (суммы закреплены; тест подменяет их через BUILD133_KNOWN_LOCKS:
# lock выдуманные), сверка с lock выпуска платформы, подтверждение подписей, закреплённые суммы
# эталонов, разница compose.project.yml только переменными app из PROJECT_APP_NEW_VARS, запрет
# секретов, согласованность списков с patch.sh, закреплённая ревизия боя в настоящем
# репозитории, и что собранный пакет проходит проверки состава и подписей в самом patch.sh.
# Репозиторий проекта - временный: файлы боя из закреплённой ревизии, файлы prod - из HEAD
# настоящего репозитория (настоящие compose.project.yml и копия платформы 1.3.2). Docker не нужен.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SCRIPT="${BUILD133_SCRIPT:-$HERE/build-patch-133-package.sh}"
PATCH_SH="${BUILD133_PATCH_SH:-$ROOT/deploy/patch-133/patch.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
EXIT_REFUSED=3
VER_G9Y="1.1.13-pragmatika.2"
VER_G10A="1.1.13-pragmatika.3"
VER_TO="1.3.2-pragmatika.1"
REG="cr.yandex/crp-test"
MIG027="027_supplier_types_places_offerings.sql"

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

# Ревизия боя сборщика: в настоящем репозитории эталоны берутся отсюда.
BATTLE_REV_REAL="$(str_of BATTLE_FILES_REV "$SCRIPT")"
battle_file() { git -C "$ROOT" show "$BATTLE_REV_REAL:$1"; }
head_file() { git -C "$ROOT" show "HEAD:$1"; }
# Временный репозиторий проекта. Первый коммит - бой (файлы compose, копия платформы 1.1.13 и
# routes.tsv из ревизии боя), второй - prod (копия платформы 1.3.2, compose.project.yml и
# routes.tsv из HEAD настоящего репозитория, сценарии патча); сборщик обязан взять эталоны из
# первого, остальное - из второго.
REPO="$TMP/repo"
mkdir -p "$REPO/deploy/cutover" "$REPO/deploy/patch-133" "$REPO/deploy/platform" "$REPO/tools"
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml \
  platform/PLATFORM-VERSION cutover/routes.tsv; do
  battle_file "deploy/$f" >"$REPO/deploy/$f"
done
for f in lib.sh verify-signatures.sh; do
  cp "$ROOT/deploy/cutover/$f" "$REPO/deploy/cutover/$f"
done
cp "$HERE/check-routes.sh" "$HERE/route-flags.tsv" "$REPO/tools/"
mkdir -p "$REPO/db/app/rollback"
battle_file db/app/026_knowledge_scope_compat.sql >"$REPO/db/app/026_knowledge_scope_compat.sql"
git -C "$REPO" init -q
commit battle
BATTLE="$(git -C "$REPO" rev-parse HEAD)"
for f in compose.project.yml platform/compose.base.yml platform/PLATFORM-VERSION \
  cutover/routes.tsv; do
  head_file "deploy/$f" >"$REPO/deploy/$f"
done
cp "$PATCH_SH" "$REPO/deploy/patch-133/patch.sh"
echo "# инструкция владельца 133" >"$REPO/deploy/patch-133/OWNER-RUNBOOK.md"
cp "$HERE/transfer-images-133.sh" "$REPO/tools/"
for f in 027_supplier_types_places_offerings.sql rollback/027_down.sql; do
  head_file "db/app/$f" >"$REPO/db/app/$f"
done
commit prod

# Выдуманные lock: варианты G9y и G10a (различаются app), lock пакета (порядок строк другой, с
# комментарием) и lock выпуска платформы 1.3.2.
write_prev() { # write_prev <файл> <версия> <символ digest app>
  {
    echo "BAI_IMAGE_ALLOY=$REG/alloy@sha256:$(hex 1)"
    echo "BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex "$3")"
    echo "BAI_IMAGE_APP_BASE=$REG/app-base@sha256:$(hex 7)"
    echo "BAI_IMAGE_DOCUMENTS=$REG/pragmatika-documents@sha256:$(hex 4)"
    echo "BAI_IMAGE_DOCUMENTS_BASE=$REG/bai-documents@sha256:$(hex b)"
    echo "BAI_IMAGE_MASK=$REG/bai-mask@sha256:$(hex 5)"
    echo "BAI_IMAGE_PSEUDONYMIZER=$REG/bai-pseudonymizer@sha256:$(hex 6)"
    echo "BAI_VERSION=$2"
  } >"$1"
}
write_prev "$TMP/prev2.good" "$VER_G9Y" 2
write_prev "$TMP/prev3.good" "$VER_G10A" 3
{
  echo "# lock пакета 133"
  echo "BAI_VERSION=$VER_TO"
  echo "BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex a)"
  echo "BAI_IMAGE_APP_BASE=$REG/app-base@sha256:$(hex 8)"
  echo "BAI_IMAGE_DOCUMENTS=$REG/pragmatika-documents@sha256:$(hex c)"
  echo "BAI_IMAGE_DOCUMENTS_BASE=$REG/bai-documents@sha256:$(hex 9)"
  echo "BAI_IMAGE_MASK=$REG/bai-mask@sha256:$(hex d)"
  echo "BAI_IMAGE_PSEUDONYMIZER=$REG/bai-pseudonymizer@sha256:$(hex e)"
  echo "BAI_IMAGE_ALLOY=$REG/alloy@sha256:$(hex 1)"
} >"$TMP/images.good"
{
  echo "BAI_VERSION=1.3.2"
  echo "BAI_IMAGE_ALLOY=$REG/alloy@sha256:$(hex 1)"
  echo "BAI_IMAGE_APP_BASE=$REG/app-base@sha256:$(hex 8)"
  echo "BAI_IMAGE_DOCUMENTS=$REG/bai-documents@sha256:$(hex 9)"
  echo "BAI_IMAGE_MASK=$REG/bai-mask@sha256:$(hex d)"
  echo "BAI_IMAGE_PSEUDONYMIZER=$REG/bai-pseudonymizer@sha256:$(hex e)"
} >"$TMP/platform.good"
keys_sum() { grep -E '^BAI_[A-Z0-9_]+=' "$1" | LC_ALL=C sort | sha256sum | cut -d' ' -f1; }
KNOWN="$VER_G9Y=$(keys_sum "$TMP/prev2.good") $VER_G10A=$(keys_sum "$TMP/prev3.good")"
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
  cp "$TMP/prev2.good" "$TMP/prev2.lock"
  cp "$TMP/prev3.good" "$TMP/prev3.lock"
  cp "$TMP/platform.good" "$TMP/platform.lock"
  make_sigs "$TMP/signatures.txt" OK
}
restore_locks

# build <аргументы...>: сборка с выдуманными суммами известных lock; код - в RC.
build() {
  RC=0
  BUILD133_KNOWN_LOCKS="$KNOWN" BAI_PROJECT_DIR="$REPO" bash "$SCRIPT" "$@" \
    >"$TMP/out.log" 2>&1 || RC=$?
}
run() { build --lock "$TMP/images.lock" --signatures "$TMP/signatures.txt" \
  --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev2.lock" --prev-lock "$TMP/prev3.lock" \
  --platform-lock "$TMP/platform.lock" --battle-rev "$BATTLE" "$@"; }

# 0. Стиль и согласованность с patch.sh.
assert "bash -n" "bash -n '$SCRIPT'"
assert "строки сборщика и теста не длиннее $LIMIT" \
  "LC_ALL=C.UTF-8 awk -v n=$LIMIT 'length(\$0) > n { bad = 1 } END { exit bad }' \
   '$SCRIPT' '$HERE/build-patch-133-package.test.sh'"
for pair in PATCH_FILE_ALLOW:DEPLOY_FILES REFERENCE_FILES:REFERENCE_FILES; do
  assert "список ${pair%%:*} patch.sh равен ${pair#*:} сборщика" \
    "[[ -n \"\$(list_of ${pair%%:*} '$PATCH_SH')\" \
     && \"\$(list_of ${pair%%:*} '$PATCH_SH')\" == \"\$(list_of ${pair#*:} '$SCRIPT')\" ]]"
done
for pair in PATCH_LOCK_KEYS:ALLOWED_LOCK_DIFF LOCK_VERSION_TO:TARGET_LOCK_VERSION \
  LOCK_VERSIONS_FROM:PREV_LOCK_VERSIONS PLATFORM_TO:PLATFORM_VERSION \
  REFERENCE_LOCK:REFERENCE_LOCK PROJECT_FILE:PROJECT_FILE; do
  assert "${pair%%:*} patch.sh равен ${pair#*:} сборщика" \
    "[[ -n \"\$(joined_of ${pair%%:*} '$PATCH_SH')\" \
     && \"\$(joined_of ${pair%%:*} '$PATCH_SH')\" == \"\$(joined_of ${pair#*:} '$SCRIPT')\" ]]"
done
assert "известные lock закреплены ровно для версий вариантов patch.sh" \
  "[[ \"\$(sed -n 's/^  \"\(1\.1\.13-pragmatika\.[0-9]*\)=[0-9a-f]\{64\}\"\$/\1/p' '$SCRIPT' \
     | tr '\n' ' ' | sed 's/ \$//')\" == \"\$(joined_of LOCK_VERSIONS_FROM '$PATCH_SH')\" ]]"
assert "закреплённая ревизия боя есть в истории ветки" \
  "[[ \"\$BATTLE_REV_REAL\" =~ ^[0-9a-f]{40}\$ ]] \
   && git -C '$ROOT' merge-base --is-ancestor '$BATTLE_REV_REAL' HEAD"
for f in compose.yml compat.env compose.project.yml platform/compose.base.yml; do
  assert "закреплённая сумма эталона $f равна файлу ревизии боя" \
    "grep -qxF \"  \\\"$f=\$(battle_file 'deploy/$f' | sha256sum | cut -d' ' -f1)\\\"\" '$SCRIPT'"
done

# 1. Сборка с двумя вариантами.
OUT="$TMP/pkg"
run --out "$OUT" --tgz "$TMP/p.tgz"
assert "сборка проходит" "[[ $RC -eq 0 ]]"
PKG_LIST="$(cd "$OUT" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
PKG_WANT="MANIFEST.sha256 OWNER-RUNBOOK.md cosign.pub deploy/compose.project.yml "
PKG_WANT+="deploy/platform/PLATFORM-VERSION deploy/platform/compose.base.yml images.lock lib.sh "
PKG_WANT+="migration/app/027_supplier_types_places_offerings.sql "
PKG_WANT+="migration/app/rollback/027_down.sql patch.sh "
for ver in "$VER_G9Y" "$VER_G10A"; do
  PKG_WANT+="reference/$ver/deploy/compat.env reference/$ver/deploy/compose.project.yml "
  PKG_WANT+="reference/$ver/deploy/compose.yml reference/$ver/deploy/platform/compose.base.yml "
  PKG_WANT+="reference/$ver/images.lock "
done
PKG_WANT+="routes.tsv signatures.txt tools/check-routes.sh tools/route-flags.tsv "
PKG_WANT+="transfer-images-133.sh verify-signatures.sh "
assert "состав пакета - ровно ожидаемые файлы" "[[ '$PKG_LIST' == '$PKG_WANT' ]]"
for pair in "patch.sh|deploy/patch-133/patch.sh" \
  "OWNER-RUNBOOK.md|deploy/patch-133/OWNER-RUNBOOK.md" "lib.sh|deploy/cutover/lib.sh" \
  "verify-signatures.sh|deploy/cutover/verify-signatures.sh" \
  "transfer-images-133.sh|tools/transfer-images-133.sh" \
  "tools/check-routes.sh|tools/check-routes.sh" "tools/route-flags.tsv|tools/route-flags.tsv" \
  "routes.tsv|deploy/cutover/routes.tsv" \
  "deploy/compose.project.yml|deploy/compose.project.yml" \
  "deploy/platform/compose.base.yml|deploy/platform/compose.base.yml" \
  "deploy/platform/PLATFORM-VERSION|deploy/platform/PLATFORM-VERSION" \
  "migration/app/$MIG027|db/app/$MIG027" \
  "migration/app/rollback/027_down.sql|db/app/rollback/027_down.sql"; do
  assert "${pair%%|*} - копия из HEAD" \
    "git -C '$REPO' show HEAD:${pair#*|} | cmp -s - '$OUT/${pair%%|*}'"
done
assert "routes.tsv из HEAD: с ручками documents выкатки 5ж" \
  "grep -q '/docx/form-fields' '$OUT/routes.tsv'"
for ver in "$VER_G9Y" "$VER_G10A"; do
  for f in compose.yml compat.env compose.project.yml platform/compose.base.yml; do
    assert "reference/$ver/deploy/$f - из ревизии боя" \
      "git -C '$REPO' show $BATTLE:deploy/$f | cmp -s - '$OUT/reference/$ver/deploy/$f'"
  done
done
assert "эталоны compose.project.yml и compose.base.yml - не из HEAD" \
  "! cmp -s '$OUT/deploy/compose.project.yml' '$OUT/reference/$VER_G9Y/deploy/compose.project.yml' \
   && ! cmp -s '$OUT/deploy/platform/compose.base.yml' \
     '$OUT/reference/$VER_G10A/deploy/platform/compose.base.yml'"
assert "lock вариантов, lock пакета и подписи - как переданы" \
  "cmp -s '$TMP/prev2.lock' '$OUT/reference/$VER_G9Y/images.lock' \
   && cmp -s '$TMP/prev3.lock' '$OUT/reference/$VER_G10A/images.lock' \
   && cmp -s '$TMP/images.lock' '$OUT/images.lock' \
   && cmp -s '$TMP/signatures.txt' '$OUT/signatures.txt'"
assert "манифест сходится и покрывает все файлы" \
  "(cd '$OUT' && sha256sum -c --quiet MANIFEST.sha256) \
   && [[ \$(wc -l <'$OUT/MANIFEST.sha256') -eq \$((\$(find '$OUT' -type f | wc -l) - 1)) ]]"
assert "скрипты 755, прочие файлы 644, каталоги 755" \
  "[[ \$(stat -c %a '$OUT/patch.sh') == 755 && \$(stat -c %a '$OUT/tools/check-routes.sh') == 755 \
   && \$(stat -c %a '$OUT/transfer-images-133.sh') == 755 \
   && \$(stat -c %a '$OUT/images.lock') == 644 && \$(stat -c %a '$OUT/MANIFEST.sha256') == 644 \
   && \$(stat -c %a '$OUT/reference/$VER_G9Y/deploy/platform') == 755 ]]"
assert "архив: режим 600, корень patch-package/" \
  "[[ \$(stat -c %a '$TMP/p.tgz') == 600 ]] \
   && ! tar -tzf '$TMP/p.tgz' | grep -qv '^patch-package/'"
assert "вывод сборки: варианты и предупреждение о подменённых суммах" \
  "grep -q 'варианты: $VER_G9Y $VER_G10A' '$TMP/out.log' \
   && grep -q 'BUILD133_KNOWN_LOCKS' '$TMP/out.log'"
mkdir -p "$TMP/unpack"
tar -C "$TMP/unpack" -xzf "$TMP/p.tgz"
assert "распакованный архив проходит манифест" \
  "(cd '$TMP/unpack/patch-package' && sha256sum -c --quiet MANIFEST.sha256)"
# Собранный пакет проходит проверку состава и подписей в самом patch.sh: отказ только дальше
# (боевого дерева нет).
mkdir -p "$TMP/home" "$TMP/bin"
printf '#!/usr/bin/env bash\nexit 0\n' >"$TMP/bin/docker"
chmod +x "$TMP/bin/docker"
RC=0
env HOME="$TMP/home" PATH="$TMP/bin:$PATH" CUTOVER_NEW_DIR="$TMP/nolive" \
  CUTOVER_COSIGN=/nonexistent bash "$TMP/unpack/patch-package/patch.sh" --preflight-only \
  --access-policy "$TMP/policy.json" >"$TMP/patch.log" 2>&1 || RC=$?
assert "patch.sh принимает состав и подписи пакета, отказ только на боевом дереве" \
  "[[ $RC -eq $EXIT_REFUSED ]] && grep -q 'проверка целостность пакета: ok' '$TMP/patch.log' \
   && grep -q 'проверка состав пакета: ok.*варианты прежнего состояния: $VER_G9Y $VER_G10A' \
     '$TMP/patch.log' \
   && grep -q 'проверка подписи образов: ok' '$TMP/patch.log' \
   && grep -q 'это не дерево v2' '$TMP/patch.log'"

# 2. Один вариант; lock варианта в другом порядке и с комментарием; без подписей.
{ echo "# снят с боя"; tac "$TMP/prev3.good"; } >"$TMP/prev3-live.lock"
build --lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev3-live.lock" --platform-lock "$TMP/platform.lock" \
  --battle-rev "$BATTLE" --out "$TMP/pkg-one"
assert "один --prev-lock (снят с боя, другой порядок строк): код 0, один вариант" \
  "[[ $RC -eq 0 && -d '$TMP/pkg-one/reference/$VER_G10A' \
   && ! -e '$TMP/pkg-one/reference/$VER_G9Y' ]] \
   && cmp -s '$TMP/prev3-live.lock' '$TMP/pkg-one/reference/$VER_G10A/images.lock'"
assert "без --signatures: подписей нет, предупреждение" \
  "[[ ! -e '$TMP/pkg-one/signatures.txt' ]] && grep -q 'нужен cosign' '$TMP/out.log'"
build --lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev2.lock" \
  --battle-rev "$BATTLE" --out "$TMP/pkg-noplat"
assert "без --platform-lock: код 0, предупреждение" \
  "[[ $RC -eq 0 ]] && grep -q 'platform-lock не дан' '$TMP/out.log'"
RC=0
BAI_PROJECT_DIR="$REPO" bash "$SCRIPT" --lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub" \
  --prev-lock "$TMP/prev2.lock" --battle-rev "$BATTLE" --out "$TMP/pkg-pinned" \
  >"$TMP/out.log" 2>&1 || RC=$?
assert "без подмены - закреплённые суммы: выдуманный lock не принят" \
  "[[ $RC -eq $EXIT_FAILED ]] && grep -q 'не совпадает с известным lock' '$TMP/out.log'"
echo "# правка без коммита" >>"$REPO/deploy/patch-133/OWNER-RUNBOOK.md"
run --out "$TMP/pkg-dirty"
assert "незакоммиченная правка не попадает в пакет, есть предупреждение" \
  "[[ $RC -eq 0 ]] && ! grep -q 'без коммита' '$TMP/pkg-dirty/OWNER-RUNBOOK.md' \
   && grep -q 'незакоммиченные' '$TMP/out.log'"
git_t checkout -q -- deploy/patch-133/OWNER-RUNBOOK.md

# 3. Вызов.
RC=0
bash "$SCRIPT" --help >"$TMP/help.log" 2>&1 || RC=$?
assert "--help: код 0, ключи" \
  "[[ $RC -eq 0 ]] && grep -q -- '--prev-lock' '$TMP/help.log' \
   && grep -q -- '--platform-lock' '$TMP/help.log' && grep -q -- '--battle-rev' '$TMP/help.log' \
   && grep -q -- '--tgz' '$TMP/help.log'"
usage_case() { # usage_case <описание> <аргументы...>
  local what="$1"
  shift
  build "$@"
  assert "вызов: $what - код 2" "[[ $RC -eq $EXIT_USAGE ]]"
}
usage_case "неизвестный ключ" --bogus
usage_case "без --lock" --out "$TMP/u1" --prev-lock "$TMP/prev2.lock"
usage_case "без --prev-lock" --out "$TMP/u2" --lock "$TMP/images.lock" \
  --cosign-pub "$TMP/cosign.pub"
usage_case "три --prev-lock" --out "$TMP/u3" --lock "$TMP/images.lock" \
  --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev2.lock" --prev-lock "$TMP/prev3.lock" \
  --prev-lock "$TMP/prev3-live.lock"
usage_case "один файл дважды" --out "$TMP/u4" --lock "$TMP/images.lock" \
  --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev2.lock" --prev-lock "$TMP/prev2.lock"
usage_case "нет файла подписей" --out "$TMP/u5" --lock "$TMP/images.lock" \
  --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev2.lock" --signatures "$TMP/none"
usage_case "каталог не пуст" --out "$OUT" --lock "$TMP/images.lock" \
  --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev2.lock"
assert "вызов с ошибкой: каталоги не созданы" \
  "[[ ! -e '$TMP/u2' && ! -e '$TMP/u3' && ! -e '$TMP/u4' ]]"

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
for key in BAI_IMAGE_APP BAI_IMAGE_APP_BASE BAI_IMAGE_DOCUMENTS BAI_IMAGE_PSEUDONYMIZER \
  BAI_IMAGE_MASK; do
  lock_case images.lock "/^$key=/d" "в lock нет $key" "нет $key"
  lock_case images.lock "s|^$key=.*|$key=$REG/x:latest|" "$key по тегу" "нет $key"
done
lock_case images.lock "s|^BAI_VERSION=.*|BAI_VERSION=1.3.1-pragmatika.1|" "версия lock не та" \
  "BAI_VERSION=$VER_TO"
lock_case prev2.lock "s|^BAI_VERSION=.*|BAI_VERSION=1.1.13-pragmatika.1|" \
  "третий вариант (.1)" "допустимы только"
lock_case prev2.lock "s|^BAI_VERSION=.*|BAI_VERSION=$VER_G10A|" "два --prev-lock версии .3" \
  "два --prev-lock одной версии"
lock_case prev3.lock "s|^BAI_IMAGE_ALLOY=.*|BAI_IMAGE_ALLOY=$REG/alloy@sha256:$(hex f)|" \
  "lock G10a не известный" "не совпадает с известным lock"
lock_case images.lock "s|^BAI_IMAGE_ALLOY=.*|BAI_IMAGE_ALLOY=$REG/alloy@sha256:$(hex f)|" \
  "lock меняет alloy" "по BAI_IMAGE_ALLOY"
lock_case images.lock "/^BAI_IMAGE_ALLOY=/d" "lock теряет ключ" "по BAI_IMAGE_ALLOY"
lock_case images.lock "\$a BAI_IMAGE_NEWSVC=$REG/n@sha256:$(hex e)" "lock добавляет ключ" \
  "по BAI_IMAGE_NEWSVC"
lock_case images.lock \
  "s|^BAI_IMAGE_APP=.*|BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex 3)|" \
  "lock не меняет app относительно G10a" "не меняет BAI_IMAGE_APP относительно"
for key in DOCUMENTS:4 PSEUDONYMIZER:6 MASK:5; do
  lock_case images.lock \
    "s|^BAI_IMAGE_${key%%:*}=\([^@]*\)@.*|BAI_IMAGE_${key%%:*}=\1@sha256:$(hex "${key#*:}")|" \
    "lock не меняет ${key%%:*}" "не меняет BAI_IMAGE_${key%%:*}"
done
lock_case platform.lock "s|^BAI_VERSION=.*|BAI_VERSION=1.1.13|" "lock выпуска не 1.3.2" \
  "не lock выпуска платформы 1.3.2"
lock_case images.lock \
  "s|^BAI_IMAGE_APP_BASE=.*|BAI_IMAGE_APP_BASE=$REG/app-base@sha256:$(hex f)|" \
  "основа app не из выпуска" "по: BAI_IMAGE_APP_BASE"
lock_case platform.lock "s|^BAI_IMAGE_MASK=.*|BAI_IMAGE_MASK=$REG/bai-mask@sha256:$(hex f)|" \
  "mask не из выпуска" "BAI_IMAGE_MASK"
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
head_case "платформа HEAD 1.1.13" "PLATFORM_PACKAGES_VERSION=1.3.2" \
  'sed -i "s/^PLATFORM_PACKAGES_VERSION=.*/PLATFORM_PACKAGES_VERSION=1.1.13/" \
     "$REPO/deploy/platform/PLATFORM-VERSION"'
head_case "сумма compose.base.yml не сходится" "не сходится" \
  'echo "# x" >>"$REPO/deploy/platform/compose.base.yml"'
head_case "compose.base.yml равен эталону боя" "равен эталону боя" \
  'git -C "$REPO" show "$BATTLE:deploy/platform/compose.base.yml" \
     >"$REPO/deploy/platform/compose.base.yml"
   sum="$(sha256sum "$REPO/deploy/platform/compose.base.yml" | cut -d" " -f1)"
   sed -i "s/^sha256 [0-9a-f]*  compose.base.yml\$/sha256 $sum  compose.base.yml/" \
     "$REPO/deploy/platform/PLATFORM-VERSION"'
head_case "лишняя переменная в compose.project.yml" "лишняя строка EXTRA_FLAG" \
  "printf '      EXTRA_FLAG: \${EXTRA_FLAG:-false}\\n' >>\"$PROJ\""
head_case "нет переменной 5ж в compose.project.yml" "нет SUPPLIER_DIGEST_ENABLED" \
  "sed -i '/ SUPPLIER_DIGEST_ENABLED:/d' \"$PROJ\""
head_case "переменная 5ж дважды" "дважды WEB_INDUSTRY_SITES" \
  "sed -i '/ WEB_INDUSTRY_SITES:/p' \"$PROJ\""
head_case "изменена прежняя строка compose.project.yml" "удалены или изменены" \
  "sed -i '0,/PRICE_RESPONSIBLE_THREAD_ID: /s//PRICE_RESPONSIBLE_THREAD: /' \"$PROJ\""
head_case "patch.sh без PROJECT_APP_NEW_VARS" "нет PROJECT_APP_NEW_VARS" \
  'sed -i "/^PROJECT_APP_NEW_VARS=(/,/)\$/d" "$REPO/deploy/patch-133/patch.sh"'
head_case "нет runbook" "deploy/patch-133/OWNER-RUNBOOK.md" \
  'rm "$REPO/deploy/patch-133/OWNER-RUNBOOK.md"'
head_case "нет patch.sh" "deploy/patch-133/patch.sh" 'rm "$REPO/deploy/patch-133/patch.sh"'
head_case "нет сценария переноса" "tools/transfer-images-133.sh" \
  'rm "$REPO/tools/transfer-images-133.sh"'
head_case "routes.tsv без /docx/pages" "/docx/pages" \
  'sed -i "/\/docx\/pages/d" "$REPO/deploy/cutover/routes.tsv"'
head_case "в HEAD ещё одна новая миграция" "ожидается ровно" \
  'echo "SELECT 1;" >"$REPO/db/app/028_more.sql"'
head_case "в HEAD нет отката 027" "ожидается ровно" 'rm "$REPO/db/app/rollback/027_down.sql"'
head_case "изменена прежняя миграция" "ожидается ровно" \
  'echo "-- x" >>"$REPO/db/app/026_knowledge_scope_compat.sql"'
head_case "закрытый ключ в runbook" "закрытое ключевое" \
  'echo "-----BEGIN PRIVATE KEY-----" >>"$REPO/deploy/patch-133/OWNER-RUNBOOK.md"'
# Ревизия боя не та.
PROD="$(git -C "$REPO" rev-parse HEAD)"
battle_case() { # battle_case <описание> <фрагмент> <ревизия боя>
  CASE=$((CASE + 1))
  build --lock "$TMP/images.lock" --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev2.lock" \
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
BUILD133_KNOWN_LOCKS="$KNOWN" BAI_PROJECT_DIR="$REPO" bash "$SCRIPT" --lock "$TMP/images.lock" \
  --cosign-pub "$TMP/cosign.pub" --prev-lock "$TMP/prev2.lock" --out "$TMP/pkg-default" \
  >"$TMP/out.log" 2>&1 || RC=$?
assert "без --battle-rev - закреплённая ревизия (во временном репозитории её нет)" \
  "[[ $RC -eq $EXIT_FAILED ]] && grep -qF '$BATTLE_REV_REAL' '$TMP/out.log'"

echo "----"
echo "PASS=$PASS FAIL=$FAIL"
((FAIL == 0))
