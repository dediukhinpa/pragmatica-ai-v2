#!/usr/bin/env bash
# Тест tools/build-patch-146-package.sh (пакет .11, состав service): состав пакета (каталогов
# deploy/, migration/, db/ и compose.project.yml нет; эталоны двух вариантов прежнего состояния
# reference/1.3.3-pragmatika.9 и reference/1.3.3-pragmatika.10 - lock как дан в --prev-lock и
# пять файлов боя из ревизии боя варианта; копия платформы 1.3.4 из HEAD), манифест и права;
# заглушка .10 (настоящий сборщик без суммы lock .10 пакет не собирает); lock пакета (версия
# 1.3.4-pragmatika.11, от lock .9 отличается только pseudonymizer); --prev-lock по разу на
# вариант и только закреплённые lock; подписи; HEAD: смешанное состояние (compose.base.yml 1.3.4
# меняет только блок pseudonymizer, package.json - 1.3.4), compose.project.yml HEAD - то,
# что патч построит на бою одного из вариантов (флаги off в окружении pseudonymizer), флаги не
# передаёт копия платформы, .env.example описывает флаги и не несёт других новых имён (имена .10
# - не новые), списки и значения patch.sh и transfer-images-146.sh равны сборщику, runbook
# называет варианты, флаги и проверки; db/ и services/ не менялись. Временный репозиторий:
# коммит «бой .9» - настоящие файлы боя (ревизия .9 сборщика), «бой .10» - выдуманный patch-147
# (новая переменная app), prod - копия платформы 1.3.4 (заглушка выпуска) и сценарии патча.
# Сборщик и patch.sh - копии с внесённым вариантом .10 (суммы - по выдуманному бою .10).
# TODO(146-test): тест написан, ещё не запускался (пауза ради 147).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SCRIPT="${BUILD146_SCRIPT:-$HERE/build-patch-146-package.sh}"
PATCH_SH="${BUILD146_PATCH_SH:-$ROOT/deploy/patch-146/patch.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
VER_9="1.3.3-pragmatika.9"
VER_10="1.3.3-pragmatika.10"
VER_8="1.3.3-pragmatika.8"
VER_TO="1.3.4-pragmatika.11"
NER_KEY="PSEUDONYMIZER_NER_DICTIONARY_FILTER"
HYG_KEY="PSEUDONYMIZER_THREAD_LEMMA_HYGIENE"
# Переменная app выдуманного patch-147 (бой .10): не новая для .11.
P147_KEY="SUPPLIER_DIGEST_AGENT_READ"
REFS=(compose.yml compat.env compose.project.yml platform/compose.base.yml
  platform/PLATFORM-VERSION)
SUM_9="85c55ffa38a88e544e17f0d86fc2129a7ad056bf3b892d8c176c26d655985d3a"

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
hex() { printf "%064d" 0 | tr 0 "$1"; }
git_t() { git -C "$REPO" -c user.name=t -c user.email=t@example.test "$@"; }
commit() { git_t add -A -f && git_t commit -q -m "$1"; }
keys_sum() { grep -E '^BAI_[A-Z0-9_]+=' "$1" | LC_ALL=C sort | sha256sum | cut -d' ' -f1; }
file_sum() { sha256sum "$1" | cut -d' ' -f1; }

# Lock боя после patch-145: images.lock пакета 145 (~/reports/pragmatika-p139/lock-145.lock).
REG="cr.yandex/crp47obpdt7rmbio2e8h"
LOCK145=(
  "ALLOY alloy 427c2579a5e8dc8b9b63a5b22a1f60954c055561907b5dbfe527147da3fc5062"
  "APP pragmatika-app 8a9efdbcb07fd2d7264fc02508f716b19423a38334462933511091875eff1a34"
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
# write_lock <файл> <версия> [КЛЮЧ=ссылка...]: lock 145 с другой версией и заменами образов.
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
APP_10="$REG/pragmatika-app@sha256:$(hex 8)"
NEW_PSEUDO="$REG/bai-pseudonymizer@sha256:$(hex 3)"
write_lock "$TMP/prev9" "$VER_9"
write_lock "$TMP/prev10" "$VER_10" "BAI_IMAGE_APP=$APP_10"
write_lock "$TMP/images.tmp" "$VER_TO" "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO"
# lock пакета: порядок строк другой, с комментарием.
{ echo "# lock пакета 146"; tac "$TMP/images.tmp"; } >"$TMP/images.good"
echo "public-key" >"$TMP/cosign.pub"
SUM_10="$(keys_sum "$TMP/prev10")"
assert "lock .9 теста - lock пакета 145 (сумма закреплена в сборщике)" \
  "[[ '$(keys_sum "$TMP/prev9")' == '$SUM_9' ]] && grep -qF '$SUM_9' '$SCRIPT'"

# Ревизия боя .9 сборщика: настоящие файлы боя берутся отсюда.
BATTLE_REV_REAL="$(sed -n "s/^  \"$VER_9=\([0-9a-f]\{40\}\)\"\$/\1/p" "$SCRIPT")"
battle_file() { git -C "$ROOT" show "$BATTLE_REV_REAL:$1"; }
write_package_json() { # write_package_json <версия>
  printf '{\n  "name": "pragmatika",\n  "dependencies": {\n    "@business-ai/core": "%s",\n' "$1" \
    >"$REPO/package.json"
  printf '    "@business-ai/adapters": "%s",\n    "zod": "3.0.0"\n  },\n' "$1" \
    >>"$REPO/package.json"
  printf '  "devDependencies": {\n    "@business-ai/testing": "%s"\n  }\n}\n' "$1" \
    >>"$REPO/package.json"
}
# platform_sum: строка суммы compose.base.yml в PLATFORM-VERSION prod - по файлу.
platform_sum() {
  local dir="$REPO/deploy/platform"
  sed -i "s|^sha256 [0-9a-f]\{64\}  compose.base.yml\$|sha256 $(file_sum "$dir/compose.base.yml")\
  compose.base.yml|" "$dir/PLATFORM-VERSION"
}
# with_flags <compose.project.yml>: файл со строками флагов (off) сразу после `    environment:`
# сервиса pseudonymizer (своя реализация, не код патча; комментарий не в счёт).
with_flags() {
  awk -v flags="      # флаги patch-146 (.11)
      $NER_KEY: \${$NER_KEY:-off}
      $HYG_KEY: \${$HYG_KEY:-off}" \
    '{ print } /^  pseudonymizer:$/ { s = 1 } s && /^    environment:$/ { print flags; s = 0 }' "$1"
}

# Временный репозиторий: бой .9 (настоящие файлы), бой .10 (выдуманный patch-147), prod.
REPO="$TMP/repo"
mkdir -p "$REPO/deploy/cutover" "$REPO/deploy/patch-146" "$REPO/deploy/platform" "$REPO/tools" \
  "$REPO/db/app" "$REPO/services/documents-docx" "$REPO/src"
for f in "${REFS[@]}" cutover/routes.tsv .env.example; do
  battle_file "deploy/$f" >"$REPO/deploy/$f"
done
for f in lib.sh verify-signatures.sh; do
  cp "$ROOT/deploy/cutover/$f" "$REPO/deploy/cutover/$f"
done
cp "$HERE/check-routes.sh" "$HERE/route-flags.tsv" "$REPO/tools/"
printf -- '-- 028\nSELECT 1;\n' >"$REPO/db/app/028_supplier_other_type_pricing.sql"
echo "print('documents')" >"$REPO/services/documents-docx/main.py"
echo "export const supplierFromDisk = 'auto';" >"$REPO/src/disk.ts"
git -C "$REPO" init -q
write_package_json 1.3.3
commit "battle .9"
BATTLE_9="$(git -C "$REPO" rev-parse HEAD)"
sed -i "/^      PRICE_RELEVANCE_DIRECT_ROUTE: /a\\      $P147_KEY: \${$P147_KEY:-off}" \
  "$REPO/deploy/compose.project.yml"
printf '# patch-147: чтение сводки агентом\n#%s=off\n' "$P147_KEY" >>"$REPO/deploy/.env.example"
echo "export const digestAgentRead = false;" >"$REPO/src/digest.ts"
commit "battle .10"
BATTLE_10="$(git -C "$REPO" rev-parse HEAD)"
PROJECT_10_SUM="$(file_sum "$REPO/deploy/compose.project.yml")"
assert "бой .10 теста: новая строка app в compose.project.yml" \
  "grep -q '^      $P147_KEY: ' '$REPO/deploy/compose.project.yml'"

# Копии сборщика и patch.sh с внесённым вариантом .10 (ревизии - коммиты временного репозитория).
mkdir -p "$TMP/tools"
SCRIPT_T="$TMP/tools/build-patch-146-package.sh"
python3 -I - "$SCRIPT" "$SCRIPT_T" "$VER_10" "$SUM_10" "$BATTLE_REV_REAL" "$BATTLE_9" \
  "$BATTLE_10" "$PROJECT_10_SUM" <<'PY'
import sys

src, dst, ver10, sum10, real9, rev9, rev10, project10 = sys.argv[1:9]
text = open(src, encoding="utf-8").read()
stub = '"' + ver10 + '=нет"'
assert text.count(stub) == 2, "заглушки .10 в KNOWN_PREV_LOCKS и BATTLE_REVS"
text = text.replace(stub, '"' + ver10 + "=" + sum10 + '"', 1)
text = text.replace(stub, '"' + ver10 + "=" + rev10 + '"', 1)
text = text.replace(real9, rev9)
text = text.replace('"' + ver10 + ':compose.project.yml=нет"',
                    '"' + ver10 + ":compose.project.yml=" + project10 + '"')
open(dst, "w", encoding="utf-8").write(text)
PY
# fill_patch <patch.sh>: сумма lock .10 внесена, пометка TODO снята.
fill_patch() {
  sed -i -e "s|^  \"$VER_10=нет\"\$|  \"$VER_10=$SUM_10\"|" -e '/TODO(146)/d' "$1"
}

# prod: сценарии патча, копия платформы 1.3.4 (заглушка выпуска: новая строка в блоке
# pseudonymizer, комментарий в блоке app), строки флагов в compose.project.yml, описания флагов.
cp "$PATCH_SH" "$REPO/deploy/patch-146/patch.sh"
fill_patch "$REPO/deploy/patch-146/patch.sh"
cp "$ROOT/deploy/patch-146/OWNER-RUNBOOK.md" "$REPO/deploy/patch-146/OWNER-RUNBOOK.md"
cp "$HERE/transfer-images-146.sh" "$REPO/tools/"
sed -i -e '/^  pseudonymizer:$/a\    stop_grace_period: 20s' \
  -e '/^  app:$/a\    # app: без изменений в 1.3.4' "$REPO/deploy/platform/compose.base.yml"
sed -i 's/^PLATFORM_PACKAGES_VERSION=.*/PLATFORM_PACKAGES_VERSION=1.3.4/' \
  "$REPO/deploy/platform/PLATFORM-VERSION"
platform_sum
with_flags "$REPO/deploy/compose.project.yml" >"$TMP/project.new"
cp "$TMP/project.new" "$REPO/deploy/compose.project.yml"
printf '# patch-146 (.11)\n#%s=off\n#%s=off\n' "$NER_KEY" "$HYG_KEY" >>"$REPO/deploy/.env.example"
# Пакеты @business-ai/* - версии копии платформы (tests/deploy/test_platform_pin.py).
write_package_json 1.3.4
commit prod
PROD="$(git -C "$REPO" rev-parse HEAD)"
assert "prod теста: копия платформы 1.3.4, сумма compose.base.yml в PLATFORM-VERSION" \
  "grep -qx 'sha256 $(file_sum "$REPO/deploy/platform/compose.base.yml")  compose.base.yml' \
   '$REPO/deploy/platform/PLATFORM-VERSION'"

# build <имя> [аргументы]: сборка копией сборщика (BUILDER - другой), код в RC. Без аргументов -
# lock пакета и lock обоих вариантов.
build() {
  local name="$1"
  shift
  local args=("$@")
  ((${#args[@]})) \
    || args=(--lock "$TMP/images.good" --prev-lock "$TMP/prev9" --prev-lock "$TMP/prev10")
  rm -rf "$TMP/out-$name"
  RC=0
  BAI_PROJECT_DIR="$REPO" timeout 120 bash "${BUILDER:-$SCRIPT_T}" --out "$TMP/out-$name" \
    --cosign-pub "$TMP/cosign.pub" "${args[@]}" >"$TMP/log-$name" 2>&1 || RC=$?
}
has() { grep -qF -- "$2" "$TMP/log-$1"; }
# build_fail <имя> <описание> <фрагмент> [аргументы]: код 1, причина названа, пакета нет.
build_fail() {
  local name="$1" what="$2" text="$3"
  shift 3
  build "$name" "$@"
  assert "$what: код 1" "[[ $RC -eq $EXIT_FAILED ]]"
  assert "$what: причина названа" "has $name '$text'"
}
# prod_fail <имя> <описание> <фрагмент> <правка prod>: коммит правки поверх prod, сборка - код 1;
# затем prod как был.
prod_fail() {
  eval "$4"
  commit "$1"
  build_fail "$1" "$2" "$3"
  git_t reset -q --hard "$PROD"
}

# 0. Стиль и вызов.
assert "bash -n сборщика" "bash -n '$SCRIPT'"
assert "строки сборщика и теста не длиннее $LIMIT" \
  "LC_ALL=C.UTF-8 awk -v n=$LIMIT 'length(\$0) > n { bad = 1 } END { exit bad }' \
   '$SCRIPT' '${BASH_SOURCE[0]}'"
RC=0
bash "$SCRIPT" --help >"$TMP/log-help" 2>&1 || RC=$?
assert "--help: код 0, называет --prev-lock и варианты" \
  "[[ $RC -eq 0 ]] && has help '--prev-lock' && has help '$VER_10'"
for args in "" "--out $TMP/o --lock $TMP/images.good" "--bogus" \
  "--out $TMP/o --lock $TMP/nope --prev-lock $TMP/prev9"; do
  RC=0
  # shellcheck disable=SC2086
  bash "$SCRIPT" $args >"$TMP/log-usage" 2>&1 || RC=$?
  assert "вызов '${args:-без аргументов}': код 2" "[[ $RC -eq $EXIT_USAGE ]]"
done
mkdir -p "$TMP/busy" && touch "$TMP/busy/x"
build busy --out "$TMP/busy" --lock "$TMP/images.good" --prev-lock "$TMP/prev9"
assert "непустой --out: код 2" "[[ $RC -eq $EXIT_USAGE ]]"

# 1. Заглушка .10: настоящий сборщик (сумма lock .10 не внесена) пакет не собирает - и в
# настоящем репозитории, и во временном.
RC=0
timeout 60 bash "$SCRIPT" --out "$TMP/out-real" --lock "$TMP/images.good" \
  --prev-lock "$TMP/prev9" --prev-lock "$TMP/prev10" --cosign-pub "$TMP/cosign.pub" \
  >"$TMP/log-real" 2>&1 || RC=$?
assert "настоящий сборщик: код 1, вариант .10 не внесён" \
  "[[ $RC -eq $EXIT_FAILED ]] && has real '$VER_10 не внесён' && has real 'сумма lock' \
   && has real 'сумма compose.project.yml' && [[ ! -e '$TMP/out-real/images.lock' ]]"
BUILDER="$SCRIPT" build_fail stub "сборщик с заглушкой .10 на prod" "$VER_10 не внесён"
assert "в настоящем patch.sh заглушка .10 помечена TODO(146) (сборщик её не пропустит)" \
  "grep -q '^  \"$VER_10=нет\"\$' '$PATCH_SH' && grep -q 'TODO(146).*\.10' '$PATCH_SH'"

# 2. Успешная сборка.
build good
OUT="$TMP/out-good"
assert "сборка: код 0" "[[ $RC -eq 0 ]]"
want="$(printf '%s\n' patch.sh OWNER-RUNBOOK.md lib.sh verify-signatures.sh \
  transfer-images-146.sh tools/check-routes.sh tools/route-flags.tsv routes.tsv \
  platform/PLATFORM-VERSION platform/compose.base.yml images.lock cosign.pub MANIFEST.sha256 \
  "$VER_9/images.lock" "$VER_10/images.lock" "${REFS[@]/#/$VER_9/deploy/}" \
  "${REFS[@]/#/$VER_10/deploy/}" | sed -E 's|^(1\.3\.3-)|reference/\1|' | LC_ALL=C sort)"
got="$(cd "$OUT" 2>/dev/null && find . -type f | sed 's|^\./||' | LC_ALL=C sort)"
assert "состав пакета: ровно эти файлы (нет compose.project.yml, deploy/, db/, signatures.txt)" \
  "[[ \"\$got\" == \"\$want\" ]]"
assert "эталоны: lock как даны в --prev-lock" \
  "cmp -s '$OUT/reference/$VER_9/images.lock' '$TMP/prev9' \
   && cmp -s '$OUT/reference/$VER_10/images.lock' '$TMP/prev10'"
assert "эталоны: файлы боя из ревизии своего варианта" \
  "git -C '$REPO' show '$BATTLE_9:deploy/compose.project.yml' \
     | cmp -s - '$OUT/reference/$VER_9/deploy/compose.project.yml' \
   && git -C '$REPO' show '$BATTLE_10:deploy/compose.project.yml' \
     | cmp -s - '$OUT/reference/$VER_10/deploy/compose.project.yml' \
   && cmp -s '$OUT/reference/$VER_9/deploy/compose.yml' '$OUT/reference/$VER_10/deploy/compose.yml'"
assert "копия платформы и lock пакета - из HEAD и --lock" \
  "cmp -s '$OUT/platform/compose.base.yml' '$REPO/deploy/platform/compose.base.yml' \
   && cmp -s '$OUT/platform/PLATFORM-VERSION' '$REPO/deploy/platform/PLATFORM-VERSION' \
   && cmp -s '$OUT/images.lock' '$TMP/images.good'"
assert "манифест сходится" "(cd '$OUT' && sha256sum -c --quiet MANIFEST.sha256)"
assert "права: скрипты 755, прочее 644" \
  "[[ \$(stat -c %a '$OUT/patch.sh') == 755 && \$(stat -c %a '$OUT/transfer-images-146.sh') \
   == 755 && \$(stat -c %a '$OUT/images.lock') == 644 && \$(stat -c %a '$OUT/reference') == 755 ]]"
assert "журнал: состав service, оба варианта, HEAD как после патча на .10, без --signatures" \
  "has good 'состав service' && has good 'прежнее состояние: $VER_9 $VER_10' \
   && has good 'как после патча на: $VER_10' && has good '--signatures не дан'"
assert "patch.sh пакета - prod (сумма .10 внесена, заглушек нет)" \
  "cmp -s '$OUT/patch.sh' '$REPO/deploy/patch-146/patch.sh' \
   && ! grep -q 'TODO(146)' '$OUT/patch.sh'"
# lock варианта в другом порядке и с комментарием - тот же (сумма по ключам).
{ echo "# снят с боя"; tac "$TMP/prev9"; } >"$TMP/prev9.reordered"
build reorder --lock "$TMP/images.good" --prev-lock "$TMP/prev10" --prev-lock "$TMP/prev9.reordered"
assert "lock .9 в другом порядке, варианты в другом порядке: код 0" "[[ $RC -eq 0 ]]"

# 3. Подписи.
make_sigs() { # make_sigs <файл> <result> <lock>
  local key ref
  printf '# verify-signatures v1\nlock_sha256=%s\npubkey_sha256=%s\ncosign=v3\n' \
    "$(file_sum "$3")" "$(file_sum "$TMP/cosign.pub")" >"$1"
  while IFS='=' read -r key ref; do
    [[ "$key" == BAI_IMAGE_* ]] || continue
    printf 'image\t%s\t%s\tOK\n' "$key" "$ref" >>"$1"
  done <"$3"
  printf 'result=%s\n' "$2" >>"$1"
}
make_sigs "$TMP/sigs.ok" OK "$TMP/images.good"
make_sigs "$TMP/sigs.fail" FAIL "$TMP/images.good"
make_sigs "$TMP/sigs.other" OK "$TMP/prev9"
build sigs --lock "$TMP/images.good" --prev-lock "$TMP/prev9" --prev-lock "$TMP/prev10" \
  --signatures "$TMP/sigs.ok"
assert "подписи этого lock: код 0, signatures.txt в пакете" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/out-sigs/signatures.txt' '$TMP/sigs.ok'"
for kind in fail other; do
  build_fail "sigs-$kind" "подписи $kind" "подтверждение подписей не подходит" \
    --lock "$TMP/images.good" --prev-lock "$TMP/prev9" --prev-lock "$TMP/prev10" \
    --signatures "$TMP/sigs.$kind"
done

# 4. lock пакета: состав service - от lock .9 отличается только версия и pseudonymizer.
lock_case() { # lock_case <имя> <описание> <фрагмент> <версия> [КЛЮЧ=ссылка...]
  local name="$1" what="$2" text="$3" ver="$4"
  shift 4
  write_lock "$TMP/lock-$name" "$ver" "$@"
  build_fail "lock-$name" "$what" "$text" --lock "$TMP/lock-$name" --prev-lock "$TMP/prev9" \
    --prev-lock "$TMP/prev10"
}
lock_case ver "lock пакета с версией .10" "нет строки BAI_VERSION=$VER_TO" \
  "1.3.4-pragmatika.10" "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO"
lock_case app "lock пакета меняет app" "по BAI_IMAGE_APP" "$VER_TO" \
  "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO" "BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex a)"
lock_case on10 "lock пакета на основе .10 (app .10)" "по BAI_IMAGE_APP" "$VER_TO" \
  "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO" "BAI_IMAGE_APP=$APP_10"
lock_case mask "lock пакета меняет mask" "по BAI_IMAGE_MASK" "$VER_TO" \
  "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO" "BAI_IMAGE_MASK=$REG/bai-mask@sha256:$(hex 4)"
lock_case same "lock пакета не меняет pseudonymizer" "не меняет BAI_IMAGE_PSEUDONYMIZER" \
  "$VER_TO"
lock_case tag "pseudonymizer по тегу" "нет BAI_IMAGE_PSEUDONYMIZER (образ по digest)" "$VER_TO" \
  "BAI_IMAGE_PSEUDONYMIZER=$REG/bai-pseudonymizer:1.3.4"

# 5. --prev-lock: по разу на каждый вариант, только закреплённые lock.
build_fail prev-only9 "только lock .9" "нет --prev-lock варианта $VER_10" \
  --lock "$TMP/images.good" --prev-lock "$TMP/prev9"
build_fail prev-twice "lock .9 дважды" "варианта $VER_9 дан дважды" \
  --lock "$TMP/images.good" --prev-lock "$TMP/prev9" --prev-lock "$TMP/prev9" \
  --prev-lock "$TMP/prev10"
write_lock "$TMP/prev8" "$VER_8"
build_fail prev-8 "lock боя .8 (до patch-145)" "допустимы только $VER_9 $VER_10" \
  --lock "$TMP/images.good" --prev-lock "$TMP/prev8" --prev-lock "$TMP/prev10"
write_lock "$TMP/prev10.other" "$VER_10" "BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex 9)"
build_fail prev-10other "чужой lock .10" "не совпадает с известным lock боя $VER_10" \
  --lock "$TMP/images.good" --prev-lock "$TMP/prev9" --prev-lock "$TMP/prev10.other"

# 6. Вариант внесён не так: ревизии боя нет, сумма эталона .10 не та.
sed "s|$BATTLE_10|$(hex f | cut -c1-40)|" "$SCRIPT_T" >"$TMP/tools/build-norev.sh"
BUILDER="$TMP/tools/build-norev.sh" build_fail norev "ревизии боя .10 нет" \
  "нет ревизии боя $VER_10"
sed "s|$PROJECT_10_SUM|$(hex e)|" "$SCRIPT_T" >"$TMP/tools/build-badref.sh"
BUILDER="$TMP/tools/build-badref.sh" build_fail badref "сумма эталона .10 не та" \
  "не тот, что на бою $VER_10"

# 7. HEAD: пометки, смешанное состояние, копия платформы, compose.project.yml, описание флагов.
PSH="\$REPO/deploy/patch-146/patch.sh"
RB="\$REPO/deploy/patch-146/OWNER-RUNBOOK.md"
BASE="\$REPO/deploy/platform/compose.base.yml"
prod_fail todo "TODO в patch.sh" "заглушки «TODO(146)»" "echo '# TODO(146): x' >>\"$PSH\""
prod_fail pending "пометка «уточнить» в runbook" "уточнить по итоговой ветке" \
  "echo 'уточнить по итоговой ветке' >>\"$RB\""
prod_fail mixed-app "копия платформы меняет блок app" \
  "меняет не только services/pseudonymizer: services/app" \
  "sed -i '/^  app:\$/a\\    stop_grace_period: 5s' \"$BASE\"; platform_sum"
prod_fail mixed-anchor "копия платформы меняет общий якорь" "x-hardened" \
  "sed -i '/^x-hardened: &hardened\$/a\\  pids_limit: 512' \"$BASE\"; platform_sum"
prod_fail platform-133 "копия платформы - не выпуск 1.3.4" "ждёт выпуска платформы" \
  "sed -i 's/^PLATFORM_PACKAGES_VERSION=.*/PLATFORM_PACKAGES_VERSION=1.3.3/' \
   \"\$REPO/deploy/platform/PLATFORM-VERSION\""
prod_fail platform-sum "compose.base.yml не тот, что в PLATFORM-VERSION" \
  "не тот, что записан в platform/PLATFORM-VERSION" "echo '# x' >>\"$BASE\""
prod_fail platform-extra "в копии платформы новый файл" "изменились не только" \
  "echo x >\"\$REPO/deploy/platform/extra.txt\""
prod_fail platform-flag "копия платформы сама передаёт флаг" \
  "уже передаёт $NER_KEY: поставьте FLAGS_IN_PROJECT=0" \
  "sed -i '/^  pseudonymizer:\$/a\\      $NER_KEY: \${$NER_KEY:-off}' \"$BASE\"; platform_sum"
prod_fail compose "compose.yml HEAD правлен" "HEAD:deploy/compose.yml отличается от боя" \
  "echo '# x' >>\"\$REPO/deploy/compose.yml\""
prod_fail proj-none "compose.project.yml HEAD без флагов" "ни одного варианта" \
  "git_t show '$BATTLE_10:deploy/compose.project.yml' >\"\$REPO/deploy/compose.project.yml\""
prod_fail proj-on "compose.project.yml HEAD: флаг включён по умолчанию" "ни одного варианта" \
  "sed -i 's/$NER_KEY:-off/$NER_KEY:-on/' \"\$REPO/deploy/compose.project.yml\""
prod_fail proj-app "compose.project.yml HEAD: флаг у app, а не у pseudonymizer" \
  "ни одного варианта" \
  "sed -i '/^      $NER_KEY: /d' \"\$REPO/deploy/compose.project.yml\"; sed -i \
   '/^      PRICE_RELEVANCE_DIRECT_ROUTE: /a\\      $NER_KEY: \${$NER_KEY:-off}' \
   \"\$REPO/deploy/compose.project.yml\""
# HEAD как после патча на .9 (без строки patch-147) - тоже принимается.
with_flags "$TMP/out-good/reference/$VER_9/deploy/compose.project.yml" \
  >"$REPO/deploy/compose.project.yml"
commit proj9
build proj9
assert "compose.project.yml HEAD как после патча на .9: код 0" \
  "[[ $RC -eq 0 ]] && has proj9 'как после патча на: $VER_9'"
git_t reset -q --hard "$PROD"
prod_fail env-new "в .env.example новая переменная не флаг" "новые переменные: OTHER_NEW_FLAG" \
  "echo '#OTHER_NEW_FLAG=off' >>\"\$REPO/deploy/.env.example\""
prod_fail env-missing "флаг не описан в .env.example" "нет $NER_KEY: переменная не описана" \
  "sed -i '/^#$NER_KEY=off\$/d' \"\$REPO/deploy/.env.example\""
assert "имя patch-147 из .env.example .10 - не новое (сборка good прошла с ним)" \
  "grep -q '^#$P147_KEY=' '$REPO/deploy/.env.example'"

# 8. Списки и значения patch.sh и transfer-images-146.sh равны сборщику; runbook.
prod_fail sync-flags "PATCH_FLAGS patch.sh: флаг включён" "PATCH_FLAGS в HEAD" \
  "sed -i 's/^PATCH_FLAGS=($NER_KEY=off/PATCH_FLAGS=($NER_KEY=on/' \"$PSH\""
prod_fail sync-locks "KNOWN_PREV_LOCKS patch.sh другой" "KNOWN_PREV_LOCKS в HEAD" \
  "sed -i 's/$SUM_10/$(hex d)/' \"$PSH\""
prod_fail sync-set "IMAGE_SET patch.sh full" "IMAGE_SET в HEAD:deploy/patch-146/patch.sh" \
  "sed -i 's/^IMAGE_SET=\"service\"/IMAGE_SET=\"full\"/' \"$PSH\""
prod_fail sync-project "FLAGS_IN_PROJECT patch.sh 0" "FLAGS_IN_PROJECT в HEAD" \
  "sed -i 's/^FLAGS_IN_PROJECT=1/FLAGS_IN_PROJECT=0/' \"$PSH\""
prod_fail sync-ver "LOCK_VERSION_TO patch.sh .10" "LOCK_VERSION_TO в HEAD" \
  "sed -i 's/^LOCK_VERSION_TO=.*/LOCK_VERSION_TO=\"1.3.4-pragmatika.10\"/' \"$PSH\""
prod_fail sync-transfer "IMAGE_SET transfer-images-146.sh full" \
  "IMAGE_SET в HEAD:tools/transfer-images-146.sh" \
  "sed -i 's/^IMAGE_SET=\"service\"/IMAGE_SET=\"full\"/' \"\$REPO/tools/transfer-images-146.sh\""
prod_fail rb-variant "runbook не называет вариант .10" "нет «$VER_10»" \
  "sed -i 's/$VER_10/1.3.3-pragmatika.X/g' \"$RB\""
prod_fail rb-flag "runbook не называет флаг со значением off" "нет «$HYG_KEY=off»" \
  "sed -i '/^$HYG_KEY=off\$/d' \"$RB\""
prod_fail rb-types "runbook без находок по типам" "нет «по типам»" \
  "sed -i 's/по типам/по видам/g' \"$RB\""

# 9. db/, services/ и package.json.
prod_fail db "db/ изменился" "db/ изменился после ревизий боя" \
  "echo '-- 029' >\"\$REPO/db/app/029_new.sql\""
prod_fail services "services/ изменился" "services/ изменился после ревизий боя" \
  "echo '# x' >>\"\$REPO/services/documents-docx/main.py\""
prod_fail pkg133 "package.json на 1.3.3 при копии платформы 1.3.4" "пакеты платформы не 1.3.4" \
  "write_package_json 1.3.3"

echo "PASS=$PASS FAIL=$FAIL"
((FAIL == 0))
