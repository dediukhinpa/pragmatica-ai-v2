#!/usr/bin/env bash
# Тест tools/build-patch-146-package.sh (пакет .11, состав service, прежнее состояние - ТОЛЬКО бой
# после patch-147, lock 1.3.3-pragmatika.10): состав пакета (каталогов deploy/, migration/, db/ и
# compose.project.yml нет; эталон reference/1.3.3-pragmatika.10 - lock как дан в --prev-lock и
# пять файлов боя из ревизии боя .10; копия платформы 1.3.4 из HEAD), манифест и права; заглушки
# .10 (сумма lock, ревизия боя, сумма compose.project.yml - «нет» с пометкой TODO(146): настоящий
# сборщик пакет не собирает) или, после закрепления, настоящие значения (сверка с репозиторием и,
# если дан PATCH146_LOCK10, с настоящим lock .10); lock пакета (версия 1.3.3-pragmatika.11, от
# lock .10 отличается только pseudonymizer); --prev-lock - один раз и только закреплённый lock .10
# (lock .9 и раньше - отказ); подписи; HEAD: смешанное состояние (compose.base.yml 1.3.4 меняет
# только блок pseudonymizer, package.json - 1.3.4), compose.project.yml HEAD - то, что патч
# построит на бою .10 (флаги off в окружении pseudonymizer; как на .9 - отказ), флаги не передаёт
# копия платформы, .env.example описывает флаги и не несёт других новых имён (имена patch-147 -
# не новые), списки и значения patch.sh и transfer-images-146.sh равны сборщику, runbook
# называет вариант, флаги и проверки; db/ и services/ не менялись. Временный репозиторий: коммит
# «бой .9» - настоящие файлы боя (cee779f), «бой .10» - учебный patch-147 (переменные app из
# PROJECT_APP_NEW_VARS patch-147 после строки MODEL_DIRECT_ROUTE_THREADS, имена ENV_LINES в
# .env.example), prod поверх .10 (ревизию .10 вливают в ветку 146 при закреплении) - копия
# платформы 1.3.4 (заглушка выпуска) и сценарии патча. Сборщик и patch.sh - копии с учебными
# значениями .10 (суммы и ревизия - по учебному бою .10).
# BUILD146_P147_PATCH - patch.sh пакета 147 (списки переменных .10); нет файла - запасные списки.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SCRIPT="${BUILD146_SCRIPT:-$HERE/build-patch-146-package.sh}"
PATCH_SH="${BUILD146_PATCH_SH:-$ROOT/deploy/patch-146/patch.sh}"
P147_SH="${BUILD146_P147_PATCH:-$HOME/wt-prag-p147/deploy/patch-147/patch.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP:?}"' EXIT
PASS=0
FAIL=0
LIMIT=100
EXIT_FAILED=1
EXIT_USAGE=2
VER_8="1.3.3-pragmatika.8"
VER_9="1.3.3-pragmatika.9"
VER_10="1.3.3-pragmatika.10"
VER_TO="1.3.3-pragmatika.11"
# Ревизия боя .9: HEAD ветки feature/patch-145, основа ветки patch-146 (настоящие файлы боя).
BATTLE_REV_9="cee779fa8b206faf923510535018f6ff4fb4073f"
NER_KEY="PSEUDONYMIZER_NER_DICTIONARY_FILTER"
HYG_KEY="PSEUDONYMIZER_THREAD_LEMMA_HYGIENE"
REFS=(compose.yml compat.env compose.project.yml platform/compose.base.yml
  platform/PLATFORM-VERSION)
# Эталоны .10, которые patch-147 не меняет: суммы - как у боя .9.
REFS_AS_9=(compose.yml compat.env platform/compose.base.yml platform/PLATFORM-VERSION)
SUM_9="85c55ffa38a88e544e17f0d86fc2129a7ad056bf3b892d8c176c26d655985d3a"
# Запасные списки patch-147 (если его patch.sh не прочитать): переменные app в compose.project.yml
# (ИМЯ=умолчание) и строки .env (ИМЯ=значение).
P147_NEW_VARS_FALLBACK=(CHAT_DRAFT_STREAMING=false DOCUMENTS_FILL_REPORT_MODE=separate
  SUPPLIER_DIGEST_AGENTIC=false SUPPLIER_DIGEST_SHORTLIST=false
  REPLY_REASONING_GUARD_ENABLED=true STEP_TEXT_ALL_AGENTS_ENABLED=false)
P147_ENV_LINES_FALLBACK=(DOCUMENTS_FILL_REPORT_MODE=reply SUPPLIER_DIGEST_AGENTIC=true
  SUPPLIER_DIGEST_SHORTLIST=true REPLY_REASONING_GUARD_ENABLED=true
  STEP_TEXT_ALL_AGENTS_ENABLED=true CHAT_DRAFT_STREAMING=false)

ok() { PASS=$((PASS + 1)); echo "PASS $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $1"; }
assert() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
hex() { printf "%064d" 0 | tr 0 "$1"; }
git_t() { git -C "$REPO" -c user.name=t -c user.email=t@example.test "$@"; }
commit() { git_t add -A -f && git_t commit -q -m "$1"; }
keys_sum() { grep -E '^BAI_[A-Z0-9_]+=' "$1" | LC_ALL=C sort | sha256sum | cut -d' ' -f1; }
file_sum() { sha256sum "$1" | cut -d' ' -f1; }
# arr_of <ИМЯ> <файл>: элементы массива `ИМЯ=(...)` файла, по строке (комментарии внутри
# списка и переносы `\` - как у bash).
arr_of() {
  local block
  block="$(awk -v n="$1=(" 'index($0, n) == 1 { p = 1 } p { print } p && /\)$/ { exit }' "$2")"
  [[ -n "$block" ]] || return 0
  (
    eval "$block"
    declare -n items="$1"
    ((${#items[@]} == 0)) || printf '%s\n' "${items[@]}"
  )
}
# val_in <ИМЯ> <файл> <ключ>: значение элемента «ключ=значение» массива ИМЯ (пусто - нет).
val_in() {
  arr_of "$1" "$2" | awk -v k="$3=" 'index($0, k) == 1 { print substr($0, length(k) + 1); exit }'
}
# todo_above <ИМЯ> <файл>: в комментарии прямо над `ИМЯ=(` есть пометка TODO(146).
todo_above() {
  awk -v n="$1=(" 'index($0, n) == 1 { found = 1; exit !t }
    /^#/ { if (/TODO\(146\)/) t = 1; next } { t = 0 } END { if (!found) exit 1 }' "$2"
}

# Списки patch-147 (.10): из его patch.sh, иначе запасные.
P147_NEW_VARS=()
P147_ENV_LINES=()
if [[ -f "$P147_SH" ]]; then
  mapfile -t P147_NEW_VARS < <(arr_of PROJECT_APP_NEW_VARS "$P147_SH")
  mapfile -t P147_ENV_LINES < <(arr_of ENV_LINES "$P147_SH")
  echo "списки .10 - из $P147_SH"
else
  P147_NEW_VARS=("${P147_NEW_VARS_FALLBACK[@]}")
  P147_ENV_LINES=("${P147_ENV_LINES_FALLBACK[@]}")
  echo "SKIP списки .10 из patch.sh пакета 147: нет $P147_SH - запасные"
fi
P147_NAMES="$(printf '%s\n' "${P147_NEW_VARS[@]%%=*}" "${P147_ENV_LINES[@]%%=*}" \
  | { grep -v '^$' || true; } | LC_ALL=C sort -u | tr '\n' ' ')"
P147_NAMES="${P147_NAMES% }"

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
# write_lock <файл> <версия> [КЛЮЧ=ссылка...]: lock 145 с другой версией и заменами образов
# (из нескольких замен одного ключа действует последняя).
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
# Образ app: .9 - из lock 145, .10 - учебный (patch-147). Lock .10 - lock 145 с этим app.
APP_9="$(printf '%s\n' "${LOCK145[@]}" \
  | awk -v r="$REG" '$1 == "APP" { print r "/" $2 "@sha256:" $3 }')"
APP_10="$REG/pragmatika-app@sha256:$(hex 8)"
NEW_PSEUDO="$REG/bai-pseudonymizer@sha256:$(hex 3)"
write_lock "$TMP/prev9" "$VER_9"
write_lock "$TMP/prev10" "$VER_10" "BAI_IMAGE_APP=$APP_10"
write_lock "$TMP/images.tmp" "$VER_TO" "BAI_IMAGE_APP=$APP_10" \
  "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO"
# lock пакета: порядок строк другой, с комментарием.
{ echo "# lock пакета 146"; tac "$TMP/images.tmp"; } >"$TMP/images.good"
echo "public-key" >"$TMP/cosign.pub"
SUM_10="$(keys_sum "$TMP/prev10")"
assert "lock .9 теста - lock пакета 145 (основа учебного lock .10)" \
  "[[ '$(keys_sum "$TMP/prev9")' == '$SUM_9' && '$APP_9' == *pragmatika-app@sha256:8a9e* ]]"

# 0. Заглушки .10 или закреплённые значения в настоящих сборщике и patch.sh.
assert "сборщик и patch.sh: единственный вариант - $VER_10, версия пакета $VER_TO" \
  "[[ \"\$(arr_of KNOWN_PREV_LOCKS '$SCRIPT' | cut -d= -f1 | tr '\n' ' ')\" == '$VER_10 ' \
     && \"\$(arr_of BATTLE_REVS '$SCRIPT' | cut -d= -f1 | tr '\n' ' ')\" == '$VER_10 ' \
     && \"\$(arr_of KNOWN_PREV_LOCKS '$PATCH_SH' | cut -d= -f1 | tr '\n' ' ')\" == '$VER_10 ' \
     && -z \"\$(arr_of REFERENCE_SHA256 '$SCRIPT' | grep -v '^$VER_10:')\" ]] \
     && grep -qx 'TARGET_LOCK_VERSION=\"$VER_TO\"' '$SCRIPT' \
     && grep -qx 'LOCK_VERSION_TO=\"$VER_TO\"' '$PATCH_SH'"
REAL_LOCK_SUM="$(val_in KNOWN_PREV_LOCKS "$SCRIPT" "$VER_10")"
REAL_REV="$(val_in BATTLE_REVS "$SCRIPT" "$VER_10")"
REAL_PROJECT_SUM="$(val_in REFERENCE_SHA256 "$SCRIPT" "$VER_10:compose.project.yml")"
REAL_PATCH_SUM="$(val_in KNOWN_PREV_LOCKS "$PATCH_SH" "$VER_10")"
STUB_STATE=0
if [[ "$REAL_LOCK_SUM$REAL_REV$REAL_PROJECT_SUM$REAL_PATCH_SUM" == "нетнетнетнет" ]]; then
  STUB_STATE=1
  echo "состояние: заглушки .10 (до закрепления)"
  assert "заглушки ровно «$VER_10=нет» (KNOWN_PREV_LOCKS и BATTLE_REVS сборщика, patch.sh)" \
    "[[ \$(grep -cx '  \"$VER_10=нет\"' '$SCRIPT') -eq 2 \
       && \$(grep -cx '  \"$VER_10=нет\"' '$PATCH_SH') -eq 1 ]]"
  assert "заглушка эталона ровно «$VER_10:compose.project.yml=нет»" \
    "grep -qx '  \"$VER_10:compose.project.yml=нет\"' '$SCRIPT'"
  assert "заглушки помечены TODO(146) (сборщик: три списка, patch.sh: KNOWN_PREV_LOCKS)" \
    "todo_above KNOWN_PREV_LOCKS '$SCRIPT' && todo_above BATTLE_REVS '$SCRIPT' \
     && todo_above REFERENCE_SHA256 '$SCRIPT' && todo_above KNOWN_PREV_LOCKS '$PATCH_SH' \
     && grep -q 'TODO(146).*\.10' '$PATCH_SH'"
elif [[ "$REAL_LOCK_SUM" =~ ^[0-9a-f]{64}$ && "$REAL_REV" =~ ^[0-9a-f]{7,40}$ \
  && "$REAL_PROJECT_SUM" =~ ^[0-9a-f]{64}$ ]]; then
  echo "состояние: .10 закреплён (ревизия $REAL_REV)"
  assert "закреплено: сумма lock .10 в patch.sh та же, что у сборщика" \
    "[[ '$REAL_PATCH_SUM' == '$REAL_LOCK_SUM' ]]"
  assert "закреплено: в patch.sh нет пометок TODO(146)" "! grep -q 'TODO(146)' '$PATCH_SH'"
  assert "закреплено: ревизия .10 есть в репозитории и она - предок HEAD (влита в ветку 146)" \
    "git -C '$ROOT' cat-file -e '$REAL_REV^{commit}' 2>/dev/null \
     && git -C '$ROOT' merge-base --is-ancestor '$REAL_REV' HEAD"
  for f in "${REFS[@]}"; do
    want="$(val_in REFERENCE_SHA256 "$SCRIPT" "$VER_10:$f")"
    got="$(git -C "$ROOT" show "$REAL_REV:deploy/$f" 2>/dev/null | sha256sum | cut -d' ' -f1)"
    assert "закреплено: сумма эталона $f .10 - файл ревизии .10" "[[ '$got' == '$want' ]]"
  done
  if [[ -n "${PATCH146_LOCK10:-}" ]]; then
    assert "закреплено: настоящий lock .10 ($PATCH146_LOCK10) - закреплённая сумма, версия .10" \
      "[[ -f '$PATCH146_LOCK10' && \"\$(keys_sum '$PATCH146_LOCK10')\" == '$REAL_LOCK_SUM' ]] \
       && grep -qx 'BAI_VERSION=$VER_10' '$PATCH146_LOCK10'"
  else
    echo "SKIP сверка с настоящим lock .10: PATCH146_LOCK10 не задан"
  fi
else
  bad "значения .10 вперемешку (lock '$REAL_LOCK_SUM', ревизия '$REAL_REV', эталон \
'$REAL_PROJECT_SUM', patch.sh '$REAL_PATCH_SUM'): либо все «нет», либо все закреплены"
fi
for f in "${REFS_AS_9[@]}"; do
  assert "сумма эталона $f .10 - как у боя .9 (patch-147 его не меняет)" \
    "[[ '$(val_in REFERENCE_SHA256 "$SCRIPT" "$VER_10:$f")' \
       == '$(git -C "$ROOT" show "$BATTLE_REV_9:deploy/$f" | sha256sum | cut -d' ' -f1)' ]]"
done

battle_file() { git -C "$ROOT" show "$BATTLE_REV_9:$1"; }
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
# compose_line <ИМЯ=умолчание>: строка переменной, как в compose.
compose_line() { printf '      %s: ${%s:-%s}\n' "${1%%=*}" "${1%%=*}" "${1#*=}"; }

# Временный репозиторий: бой .9 (настоящие файлы), бой .10 (учебный patch-147), prod.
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
# Бой .10: переменные app patch-147 сразу после строки MODEL_DIRECT_ROUTE_THREADS, их имена (и
# имена строк .env) - в .env.example, правка кода app.
ANCHOR='^      MODEL_DIRECT_ROUTE_THREADS: '
assert "в compose.project.yml боя .9 ровно одна строка MODEL_DIRECT_ROUTE_THREADS" \
  "[[ \$(grep -c '$ANCHOR' '$REPO/deploy/compose.project.yml') -eq 1 ]]"
awk -v vars="$(for pair in "${P147_NEW_VARS[@]}"; do compose_line "$pair"; done)" \
  -v anchor="$ANCHOR" '{ print } $0 ~ anchor && vars != "" { print vars }' \
  "$REPO/deploy/compose.project.yml" >"$TMP/project10"
cp "$TMP/project10" "$REPO/deploy/compose.project.yml"
echo "# patch-147 (.10): переменные app" >>"$REPO/deploy/.env.example"
for name in $P147_NAMES; do
  grep -qE "^#?$name=" "$REPO/deploy/.env.example" || echo "#$name=" >>"$REPO/deploy/.env.example"
done
echo "export const draftStreaming = false;" >"$REPO/src/draft.ts"
commit "battle .10"
BATTLE_10="$(git -C "$REPO" rev-parse HEAD)"
PROJECT_10_SUM="$(file_sum "$REPO/deploy/compose.project.yml")"
N_VARS="${#P147_NEW_VARS[@]}"
assert "бой .10 теста: $N_VARS переменных app patch-147 сразу после MODEL_DIRECT_ROUTE_THREADS" \
  "[[ \"\$(git -C '$REPO' diff '$BATTLE_9' '$BATTLE_10' -- deploy/compose.project.yml \
     | grep -c '^+      [A-Z]')\" -eq $N_VARS ]] \
   && grep -A$N_VARS '$ANCHOR' '$REPO/deploy/compose.project.yml' | tail -n +2 \
     | cmp -s - <(for pair in ${P147_NEW_VARS[*]}; do compose_line \"\$pair\"; done)"

# Копии сборщика и patch.sh с учебными значениями .10 (ревизия - коммит временного репозитория).
mkdir -p "$TMP/tools"
SCRIPT_T="$TMP/tools/build-patch-146-package.sh"
python3 -I - "$SCRIPT" "$SCRIPT_T" "$VER_10" "$SUM_10" "$BATTLE_10" "$PROJECT_10_SUM" <<'PY'
import re
import sys

src, dst, ver, lock_sum, rev, project = sys.argv[1:7]
text = open(src, encoding="utf-8").read()
v = re.escape(ver)


def in_block(text: str, name: str, pattern: str, value: str) -> str:
    """Замена ровно одного элемента в объявлении массива name=( ... )."""
    match = re.search(r"^" + name + r"=\(\n(.*?)^\)$", text, flags=re.M | re.S)
    assert match, "нет " + name
    body, count = re.subn(pattern, lambda _: value, match.group(1))
    assert count == 1, name + ": элемент .10 не один"
    return text[:match.start(1)] + body + text[match.end(1):]


# Значение может быть заглушкой «нет» или уже закреплённым (с переносом `\` или без).
text = in_block(text, "KNOWN_PREV_LOCKS", r'"' + v + r'=[^"]*"',
                '"' + ver + "=" + lock_sum + '"')
text = in_block(text, "BATTLE_REVS", r'"' + v + r'=[^"]*"', '"' + ver + "=" + rev + '"')
text = in_block(text, "REFERENCE_SHA256", r'"' + v + r':compose\.project\.yml=(?:\\\n)?[^"]*"',
                '"' + ver + ":compose.project.yml=" + project + '"')
open(dst, "w", encoding="utf-8").write(text)
PY
assert "копия сборщика: учебные значения .10 внесены" \
  "[[ '$(val_in KNOWN_PREV_LOCKS "$SCRIPT_T" "$VER_10")' == '$SUM_10' \
     && '$(val_in BATTLE_REVS "$SCRIPT_T" "$VER_10")' == '$BATTLE_10' \
     && '$(val_in REFERENCE_SHA256 "$SCRIPT_T" "$VER_10:compose.project.yml")' \
        == '$PROJECT_10_SUM' ]]"
# fill_patch <patch.sh>: учебная сумма lock .10 внесена, строки с пометкой TODO(146) сняты.
fill_patch() {
  sed -i -E -e "s|^  \"$VER_10=[^\"]*\"\$|  \"$VER_10=$SUM_10\"|" -e '/TODO\(146\)/d' "$1"
  grep -qx "  \"$VER_10=$SUM_10\"" "$1" || { echo "fill_patch: сумма .10 не внесена" >&2; exit 1; }
}

# prod поверх боя .10: сценарии патча, копия платформы 1.3.4 (заглушка выпуска: новая строка в
# блоке pseudonymizer, комментарий в блоке app), строки флагов в compose.project.yml .10,
# описания флагов.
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
# lock пакета и lock .10.
build() {
  local name="$1"
  shift
  local args=("$@")
  ((${#args[@]})) || args=(--lock "$TMP/images.good" --prev-lock "$TMP/prev10")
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

# 1. Стиль и вызов.
assert "bash -n сборщика" "bash -n '$SCRIPT'"
assert "строки сборщика и теста не длиннее $LIMIT" \
  "LC_ALL=C.UTF-8 awk -v n=$LIMIT 'length(\$0) > n { bad = 1 } END { exit bad }' \
   '$SCRIPT' '${BASH_SOURCE[0]}'"
RC=0
bash "$SCRIPT" --help >"$TMP/log-help" 2>&1 || RC=$?
assert "--help: код 0, называет --prev-lock и вариант .10" \
  "[[ $RC -eq 0 ]] && has help '--prev-lock' && has help '$VER_10'"
for args in "" "--out $TMP/o --lock $TMP/images.good" "--bogus" \
  "--out $TMP/o --lock $TMP/nope --prev-lock $TMP/prev10"; do
  RC=0
  # shellcheck disable=SC2086
  bash "$SCRIPT" $args >"$TMP/log-usage" 2>&1 || RC=$?
  assert "вызов '${args:-без аргументов}': код 2" "[[ $RC -eq $EXIT_USAGE ]]"
done
mkdir -p "$TMP/busy" && touch "$TMP/busy/x"
build busy --out "$TMP/busy" --lock "$TMP/images.good" --prev-lock "$TMP/prev10"
assert "непустой --out: код 2" "[[ $RC -eq $EXIT_USAGE ]]"

# 2. Заглушки .10: настоящий сборщик пакет не собирает - и в настоящем репозитории, и во
# временном; patch.sh с заглушкой не пропускает и копия сборщика.
if ((STUB_STATE)); then
  RC=0
  timeout 60 bash "$SCRIPT" --out "$TMP/out-real" --lock "$TMP/images.good" \
    --prev-lock "$TMP/prev10" --cosign-pub "$TMP/cosign.pub" >"$TMP/log-real" 2>&1 || RC=$?
  assert "настоящий сборщик: код 1, вариант .10 не внесён (сумма lock, ревизия, эталон)" \
    "[[ $RC -eq $EXIT_FAILED ]] && has real '$VER_10 не внесён' && has real 'сумма lock' \
     && has real 'ревизия боя' && has real 'сумма compose.project.yml' \
     && [[ ! -e '$TMP/out-real/images.lock' ]]"
  BUILDER="$SCRIPT" build_fail stub "сборщик с заглушками .10 на prod" "$VER_10 не внесён"
  prod_fail patch-stub "patch.sh prod с заглушкой .10" "заглушки «TODO(146)»" \
    "cp '$PATCH_SH' \"\$REPO/deploy/patch-146/patch.sh\""
else
  echo "SKIP отказ настоящего сборщика на заглушках: .10 уже закреплён"
fi

# 3. Успешная сборка.
build good
OUT="$TMP/out-good"
assert "сборка: код 0" "[[ $RC -eq 0 ]]"
want="$(printf '%s\n' patch.sh OWNER-RUNBOOK.md lib.sh verify-signatures.sh \
  transfer-images-146.sh tools/check-routes.sh tools/route-flags.tsv routes.tsv \
  platform/PLATFORM-VERSION platform/compose.base.yml images.lock cosign.pub MANIFEST.sha256 \
  "reference/$VER_10/images.lock" "${REFS[@]/#/reference/$VER_10/deploy/}" | LC_ALL=C sort)"
got="$(cd "$OUT" 2>/dev/null && find . -type f | sed 's|^\./||' | LC_ALL=C sort)"
assert "состав пакета: ровно эти файлы (эталон только .10; нет compose.project.yml, deploy/, db/)" \
  "[[ \"\$got\" == \"\$want\" ]]"
assert "эталон: lock .10 как дан в --prev-lock" \
  "cmp -s '$OUT/reference/$VER_10/images.lock' '$TMP/prev10'"
assert "эталон: файлы боя из ревизии .10 (compose.project.yml с переменными 147, прочие - .9)" \
  "git -C '$REPO' show '$BATTLE_10:deploy/compose.project.yml' \
     | cmp -s - '$OUT/reference/$VER_10/deploy/compose.project.yml' \
   && git -C '$ROOT' show '$BATTLE_REV_9:deploy/compose.yml' \
     | cmp -s - '$OUT/reference/$VER_10/deploy/compose.yml'"
assert "копия платформы и lock пакета - из HEAD и --lock" \
  "cmp -s '$OUT/platform/compose.base.yml' '$REPO/deploy/platform/compose.base.yml' \
   && cmp -s '$OUT/platform/PLATFORM-VERSION' '$REPO/deploy/platform/PLATFORM-VERSION' \
   && cmp -s '$OUT/images.lock' '$TMP/images.good'"
assert "манифест сходится" "(cd '$OUT' && sha256sum -c --quiet MANIFEST.sha256)"
assert "права: скрипты 755, прочее 644" \
  "[[ \$(stat -c %a '$OUT/patch.sh') == 755 && \$(stat -c %a '$OUT/transfer-images-146.sh') \
   == 755 && \$(stat -c %a '$OUT/images.lock') == 644 && \$(stat -c %a '$OUT/reference') == 755 ]]"
assert "журнал: состав service, вариант .10, HEAD как после патча на .10, без --signatures" \
  "has good 'состав service' && has good 'прежнее состояние: $VER_10 (' \
   && has good 'как после патча на: $VER_10' && has good '--signatures не дан'"
assert "patch.sh пакета - prod (учебная сумма .10 внесена, заглушек нет)" \
  "cmp -s '$OUT/patch.sh' '$REPO/deploy/patch-146/patch.sh' \
   && ! grep -q 'TODO(146)' '$OUT/patch.sh'"
# lock .10 в другом порядке и с комментарием - тот же (сумма по ключам).
{ echo "# снят с боя"; tac "$TMP/prev10"; } >"$TMP/prev10.reordered"
build reorder --lock "$TMP/images.good" --prev-lock "$TMP/prev10.reordered"
assert "lock .10 в другом порядке и с комментарием: код 0" "[[ $RC -eq 0 ]]"

# 4. Подписи.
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
make_sigs "$TMP/sigs.other" OK "$TMP/prev10"
build sigs --lock "$TMP/images.good" --prev-lock "$TMP/prev10" --signatures "$TMP/sigs.ok"
assert "подписи этого lock: код 0, signatures.txt в пакете" \
  "[[ $RC -eq 0 ]] && cmp -s '$TMP/out-sigs/signatures.txt' '$TMP/sigs.ok'"
for kind in fail other; do
  build_fail "sigs-$kind" "подписи $kind" "подтверждение подписей не подходит" \
    --lock "$TMP/images.good" --prev-lock "$TMP/prev10" --signatures "$TMP/sigs.$kind"
done

# 5. lock пакета: состав service - от lock .10 отличается только версия и pseudonymizer.
lock_case() { # lock_case <имя> <описание> <фрагмент> <версия> [КЛЮЧ=ссылка...] (основа - .10)
  local name="$1" what="$2" text="$3" ver="$4"
  shift 4
  write_lock "$TMP/lock-$name" "$ver" "BAI_IMAGE_APP=$APP_10" "$@"
  build_fail "lock-$name" "$what" "$text" --lock "$TMP/lock-$name" --prev-lock "$TMP/prev10"
}
lock_case ver "lock пакета с версией .10" "нет строки BAI_VERSION=$VER_TO" \
  "$VER_10" "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO"
lock_case ver12 "lock пакета с версией .12 (прежняя нумерация)" \
  "нет строки BAI_VERSION=$VER_TO" "1.3.3-pragmatika.12" "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO"
lock_case app "lock пакета меняет app" "по BAI_IMAGE_APP" "$VER_TO" \
  "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO" "BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex a)"
lock_case on9 "lock пакета на основе .9 (app .9)" "по BAI_IMAGE_APP" "$VER_TO" \
  "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO" "BAI_IMAGE_APP=$APP_9"
lock_case mask "lock пакета меняет mask" "по BAI_IMAGE_MASK" "$VER_TO" \
  "BAI_IMAGE_PSEUDONYMIZER=$NEW_PSEUDO" "BAI_IMAGE_MASK=$REG/bai-mask@sha256:$(hex 4)"
lock_case same "lock пакета не меняет pseudonymizer" "не меняет BAI_IMAGE_PSEUDONYMIZER" \
  "$VER_TO"
lock_case tag "pseudonymizer по тегу" "нет BAI_IMAGE_PSEUDONYMIZER (образ по digest)" "$VER_TO" \
  "BAI_IMAGE_PSEUDONYMIZER=$REG/bai-pseudonymizer:1.3.4"

# 6. --prev-lock: один раз и только закреплённый lock .10.
build_fail prev-9 "lock боя .9 (бой до patch-147)" "допустимы только $VER_10" \
  --lock "$TMP/images.good" --prev-lock "$TMP/prev9"
assert "lock боя .9: отказ называет порядок «сначала patch-145 и patch-147»" \
  "has prev-9 'сначала patch-145 и patch-147'"
build_fail prev-9and10 "lock .9 вместе с lock .10" "допустимы только $VER_10" \
  --lock "$TMP/images.good" --prev-lock "$TMP/prev10" --prev-lock "$TMP/prev9"
write_lock "$TMP/prev8" "$VER_8"
build_fail prev-8 "lock боя .8 (до patch-145)" "допустимы только $VER_10" \
  --lock "$TMP/images.good" --prev-lock "$TMP/prev8"
build_fail prev-twice "lock .10 дважды" "варианта $VER_10 дан дважды" \
  --lock "$TMP/images.good" --prev-lock "$TMP/prev10" --prev-lock "$TMP/prev10"
write_lock "$TMP/prev10.other" "$VER_10" "BAI_IMAGE_APP=$REG/pragmatika-app@sha256:$(hex 9)"
build_fail prev-10other "чужой lock .10" "не совпадает с известным lock боя $VER_10" \
  --lock "$TMP/images.good" --prev-lock "$TMP/prev10.other"
# lock .9 с версией .10 (бой .9 выдают за .10) - сумма не та.
write_lock "$TMP/prev9as10" "$VER_10"
build_fail prev-9as10 "lock .9 с версией .10" "не совпадает с известным lock боя $VER_10" \
  --lock "$TMP/images.good" --prev-lock "$TMP/prev9as10"

# 7. Вариант внесён не так: ревизии боя нет, сумма эталона .10 не та, ревизия - бой .9.
sed "s|$BATTLE_10|$(hex f | cut -c1-40)|" "$SCRIPT_T" >"$TMP/tools/build-norev.sh"
BUILDER="$TMP/tools/build-norev.sh" build_fail norev "ревизии боя .10 нет" \
  "нет ревизии боя $VER_10"
sed "s|$PROJECT_10_SUM|$(hex e)|" "$SCRIPT_T" >"$TMP/tools/build-badref.sh"
BUILDER="$TMP/tools/build-badref.sh" build_fail badref "сумма эталона .10 не та" \
  "не тот, что на бою $VER_10"
sed "s|$BATTLE_10|$BATTLE_9|" "$SCRIPT_T" >"$TMP/tools/build-rev9.sh"
BUILDER="$TMP/tools/build-rev9.sh" build_fail rev9 "ревизия боя .10 - коммит боя .9" \
  "deploy/compose.project.yml из ${BATTLE_9:0:12} не тот, что на бою $VER_10"

# 8. HEAD: пометки, смешанное состояние, копия платформы, compose.project.yml, описание флагов.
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
# HEAD как после патча на .9 (без переменных patch-147: ревизия .10 не влита) - отказ.
prod_fail proj9 "compose.project.yml HEAD как после патча на .9" "ни одного варианта" \
  "git_t show '$BATTLE_9:deploy/compose.project.yml' >'$TMP/project9'; \
   with_flags '$TMP/project9' >\"\$REPO/deploy/compose.project.yml\""
prod_fail env-new "в .env.example новая переменная не флаг" "новые переменные: OTHER_NEW_FLAG" \
  "echo '#OTHER_NEW_FLAG=off' >>\"\$REPO/deploy/.env.example\""
prod_fail env-missing "флаг не описан в .env.example" "нет $NER_KEY: переменная не описана" \
  "sed -i '/^#$NER_KEY=off\$/d' \"\$REPO/deploy/.env.example\""
if [[ -n "$P147_NAMES" ]]; then
  assert "имена patch-147 из .env.example .10 - не новые (сборка good прошла с ними)" \
    "(for n in $P147_NAMES; do grep -qE \"^#?\$n=\" '$REPO/deploy/.env.example' || exit 1; done)"
fi

# 9. Списки и значения patch.sh и transfer-images-146.sh равны сборщику; runbook.
prod_fail sync-flags "PATCH_FLAGS patch.sh: флаг включён" "PATCH_FLAGS в HEAD" \
  "sed -i 's/^PATCH_FLAGS=($NER_KEY=off/PATCH_FLAGS=($NER_KEY=on/' \"$PSH\""
prod_fail sync-locks "KNOWN_PREV_LOCKS patch.sh другой" "KNOWN_PREV_LOCKS в HEAD" \
  "sed -i 's/$SUM_10/$(hex d)/' \"$PSH\""
prod_fail sync-locks9 "KNOWN_PREV_LOCKS patch.sh с вариантом .9" "KNOWN_PREV_LOCKS в HEAD" \
  "sed -i '/^  \"$VER_10=$SUM_10\"\$/a\\  \"$VER_9=$SUM_9\"' \"$PSH\""
prod_fail sync-set "IMAGE_SET patch.sh full" "IMAGE_SET в HEAD:deploy/patch-146/patch.sh" \
  "sed -i 's/^IMAGE_SET=\"service\"/IMAGE_SET=\"full\"/' \"$PSH\""
prod_fail sync-project "FLAGS_IN_PROJECT patch.sh 0" "FLAGS_IN_PROJECT в HEAD" \
  "sed -i 's/^FLAGS_IN_PROJECT=1/FLAGS_IN_PROJECT=0/' \"$PSH\""
prod_fail sync-ver "LOCK_VERSION_TO patch.sh .12" "LOCK_VERSION_TO в HEAD" \
  "sed -i 's/^LOCK_VERSION_TO=.*/LOCK_VERSION_TO=\"1.3.3-pragmatika.12\"/' \"$PSH\""
prod_fail sync-transfer "IMAGE_SET transfer-images-146.sh full" \
  "IMAGE_SET в HEAD:tools/transfer-images-146.sh" \
  "sed -i 's/^IMAGE_SET=\"service\"/IMAGE_SET=\"full\"/' \"\$REPO/tools/transfer-images-146.sh\""
prod_fail rb-variant "runbook не называет вариант .10" "нет «$VER_10»" \
  "sed -i 's/$VER_10/1.3.3-pragmatika.X/g' \"$RB\""
prod_fail rb-target "runbook не называет версию пакета .11" "нет «$VER_TO»" \
  "sed -i 's/$VER_TO/1.3.3-pragmatika.Y/g' \"$RB\""
prod_fail rb-flag "runbook не называет флаг со значением off" "нет «$HYG_KEY=off»" \
  "sed -i '/^$HYG_KEY=off\$/d' \"$RB\""
prod_fail rb-types "runbook без находок по типам" "нет «по типам»" \
  "sed -i 's/по типам/по видам/g' \"$RB\""

# 10. db/, services/ и package.json.
prod_fail db "db/ изменился" "db/ изменился после ревизий боя" \
  "echo '-- 029' >\"\$REPO/db/app/029_new.sql\""
prod_fail services "services/ изменился" "services/ изменился после ревизий боя" \
  "echo '# x' >>\"\$REPO/services/documents-docx/main.py\""
prod_fail pkg133 "package.json на 1.3.3 при копии платформы 1.3.4" "пакеты платформы не 1.3.4" \
  "write_package_json 1.3.3"

echo "PASS=$PASS FAIL=$FAIL"
((FAIL == 0))
