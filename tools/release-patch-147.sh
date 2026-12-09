#!/usr/bin/env bash
# Сборка пакета .10 (patch-147) одной командой по хэшу заморозки и строкам .env: слить код в
# ветку патча, вписать строки .env и переменные app в списки патча и сборщика, собрать пакет и
# прогнать тесты пакета. Красная зона здесь не начинается: бой не трогается, только ветка
# feature/patch-147* этой копии и каталог пакета.
#
# Использование:
#   bash tools/release-patch-147.sh --code ХЭШ --env-lines "ИМЯ=значение ..." --out КАТАЛОГ
#        --lock ФАЙЛ --prev-lock ФАЙЛ [--signatures ФАЙЛ] [--cosign-pub ФАЙЛ] [--battle-rev РЕВ]
#        [--heavy-lock ФАЙЛ] [--log-dir КАТАЛОГ] [--no-build] [--no-tests] [--help]
#   --code        коммит заморозки (.10): сливается в текущую ветку (--no-ff), если ещё не в ней
#   --env-lines   строки .env пакета через пробел; «none» - строк нет. Каждая ИМЯ=значение,
#                 значение без пробелов и кавычек; порядок сохраняется
#   --out, --lock, --prev-lock, --signatures, --cosign-pub, --battle-rev
#                 передаются сборщику tools/build-patch-147-package.sh (см. его --help)
#   --heavy-lock  замок тяжёлых прогонов: тесты пакета идут под `flock ФАЙЛ`
#   --log-dir     куда писать журналы тестов (по умолчанию - новый временный каталог)
#   --no-build    только слить код и вписать списки (с коммитом); без сборки и тестов
#   --no-tests    собрать без тестов пакета
#
# Шаги:
#   1. Ветка feature/patch-147*, в отслеживаемых файлах нет незакоммиченных правок.
#   2. Код: ХЭШ уже в HEAD - слияния нет. Иначе код только движется вперёд: от общего предка HEAD
#      и ХЭШ в HEAD изменены лишь файлы патча 147 (OWN_PATHS_RE); иначе отказ - прежде
#      слитый код не входит в ХЭШ (состав откатили иначе, чем новым коммитом): начните новую
#      ветку feature/patch-147-<n> от последнего коммита без слияния кода. Конфликт - отказ,
#      слияние отменяется.
#   3. Списки: ENV_LINES (с комментарием к каждой строке) - по --env-lines; PROJECT_APP_NEW_VARS,
#      PROJECT_APP_NEW_DEFAULTS, PROJECT_APP_DROPPED_VARS - по разнице строк
#      `      ИМЯ: ${ИМЯ:-умолчание}` compose.project.yml ревизии боя (BATTLE_FILES_REV сборщика
#      или --battle-rev) и HEAD; другая разница - отказ. Одинаково в deploy/patch-147/patch.sh и
#      сборщике; блок раздела 3 OWNER-RUNBOOK.md между пометками - строки и переменные; строка
#      пометки «# TODO(147): до слияния заморозки» в patch.sh снимается. Есть изменения - коммит.
#   4. Сборка: tools/build-patch-147-package.sh (без --tgz: архив делает отдельный шаг).
#   5. Тесты пакета: patch-147, build-patch-147-package, transfer-images-147 (под замком).
#
# Коды выхода: 0 - собрано, тесты зелёные; 1 - ошибка (сборка, тест, отказ по шагам 1-3);
# 2 - неверный вызов.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXIT_FAILED=1
EXIT_USAGE=2
PATCH_SH="deploy/patch-147/patch.sh"
BUILDER="tools/build-patch-147-package.sh"
RUNBOOK="deploy/patch-147/OWNER-RUNBOOK.md"
PROJECT_PATH="deploy/compose.project.yml"
BRANCH_RE='^feature/patch-147($|-)'
# Файлы, которые ветка патча правит сама (всё прочее - код заморозки).
OWN_PATHS_RE='^(deploy/patch-147/|tools/(build-patch-147-package|patch-147|'
OWN_PATHS_RE+='transfer-images-147|release-patch-147)(\.test)?\.sh$)'
# Тесты пакета (из tools/), идут после сборки.
PACKAGE_TESTS=(patch-147.test.sh build-patch-147-package.test.sh transfer-images-147.test.sh)
COMMIT_NAME="LabOps Dev"
COMMIT_EMAIL="dev@labopsai.pro"
CODE=""
ENV_LINES_ARG=""
ENV_LINES_SET=0
HEAVY_LOCK=""
LOG_DIR=""
BUILD=1
TESTS=1
BATTLE_REV=""
BUILD_ARGS=()

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }
log() { echo "[release-patch-147] $(date -u +%T) $*"; }
fail() { echo "[release-patch-147] ОШИБКА: $*" >&2; exit "$EXIT_FAILED"; }
usage_fail() { echo "[release-patch-147] $*" >&2; usage >&2; exit "$EXIT_USAGE"; }

while (($#)); do
  case "$1" in
    --code) CODE="${2:?--code ХЭШ}"; shift ;;
    --env-lines) ENV_LINES_ARG="${2?--env-lines СТРОКИ}"; ENV_LINES_SET=1; shift ;;
    --out | --lock | --prev-lock | --signatures | --cosign-pub)
      BUILD_ARGS+=("$1" "${2:?$1 ЗНАЧЕНИЕ}"); shift ;;
    --battle-rev) BATTLE_REV="${2:?--battle-rev РЕВИЗИЯ}"; BUILD_ARGS+=("$1" "$2"); shift ;;
    --heavy-lock) HEAVY_LOCK="${2:?--heavy-lock ФАЙЛ}"; shift ;;
    --log-dir) LOG_DIR="${2:?--log-dir КАТАЛОГ}"; shift ;;
    --no-build) BUILD=0 ;;
    --no-tests) TESTS=0 ;;
    --help | -h) usage; exit 0 ;;
    *) usage_fail "неизвестный аргумент: $1" ;;
  esac
  shift
done
[[ -n "$CODE" ]] || usage_fail "нужен --code ХЭШ"
((ENV_LINES_SET)) || usage_fail "нужен --env-lines (строки через пробел или none)"
[[ -z "$HEAVY_LOCK" || -f "$HEAVY_LOCK" ]] || usage_fail "нет файла замка $HEAVY_LOCK"

# Строки .env: ИМЯ=значение, имя заглавными, значение без пробелов и кавычек, имена не
# повторяются. «none» - пустой список.
ENV_LINES=()
if [[ "$ENV_LINES_ARG" != "none" ]]; then
  read -ra ENV_LINES <<<"$ENV_LINES_ARG"
  ((${#ENV_LINES[@]})) || usage_fail "--env-lines пуст: строк нет - пишите none"
fi
seen=" "
for pair in "${ENV_LINES[@]}"; do
  [[ "$pair" =~ ^[A-Z][A-Z0-9_]*=[A-Za-z0-9_.,:/@+-]+$ ]] \
    || usage_fail "строка .env «$pair» не вида ИМЯ=значение (значение без пробелов и кавычек)"
  [[ "$seen" != *" ${pair%%=*} "* ]] || usage_fail "имя ${pair%%=*} в --env-lines дважды"
  seen+="${pair%%=*} "
done

ROOT="$(git -C "$HERE/.." rev-parse --show-toplevel)" || fail "не репозиторий: $HERE/.."
git_c() { git -C "$ROOT" -c "user.name=$COMMIT_NAME" -c "user.email=$COMMIT_EMAIL" "$@"; }

# 1. Ветка и чистое дерево.
branch="$(git -C "$ROOT" symbolic-ref -q --short HEAD)" || fail "HEAD не на ветке"
[[ "$branch" =~ $BRANCH_RE ]] || fail "ветка $branch: нужна feature/patch-147*"
[[ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ]] \
  || fail "в отслеживаемых файлах есть незакоммиченные правки: закоммитьте или уберите их"
CODE_REV="$(git -C "$ROOT" rev-parse -q --verify "$CODE^{commit}")" \
  || fail "в репозитории нет коммита $CODE (сделайте git fetch той копии, где он есть)"

# 2. Слияние кода заморозки.
if git -C "$ROOT" merge-base --is-ancestor "$CODE_REV" HEAD; then
  log "код ${CODE_REV:0:12} уже в HEAD: слияния нет"
else
  base="$(git -C "$ROOT" merge-base HEAD "$CODE_REV")" || fail "у HEAD и $CODE нет общего предка"
  foreign="$(git -C "$ROOT" diff --name-only "$base" HEAD | grep -vE "$OWN_PATHS_RE" | head -5 \
    | tr '\n' ' ')" || true
  [[ -z "$foreign" ]] \
    || fail "в HEAD есть код, которого нет в ${CODE_REV:0:12} (от общего предка ${base:0:12}):" \
      "$foreign- прежде слитый состав в новый хэш не входит. Начните ветку" \
      "feature/patch-147-<n> от последнего коммита без слияния кода и повторите"
  if ! git_c merge -q --no-ff -m "Merge freeze ${CODE_REV:0:12} into the .10 package branch" \
    "$CODE_REV" >/dev/null; then
    git -C "$ROOT" merge --abort 2>/dev/null || true
    fail "слияние ${CODE_REV:0:12} с конфликтом: отменено, ветка как была"
  fi
  log "код ${CODE_REV:0:12} слит: $(git -C "$ROOT" rev-parse --short HEAD)"
fi

# 3. Списки патча и сборщика, блок runbook.
if [[ -z "$BATTLE_REV" ]]; then
  BATTLE_REV="$(sed -n 's/^BATTLE_FILES_REV="\([^"]*\)"$/\1/p' "$ROOT/$BUILDER")"
fi
git -C "$ROOT" rev-parse -q --verify "$BATTLE_REV^{commit}" >/dev/null \
  || fail "ревизии боя '$BATTLE_REV' нет (BATTLE_FILES_REV сборщика)"
ref_project="$(mktemp)"
new_project="$(mktemp)"
trap 'rm -f -- "$ref_project" "$new_project"' EXIT
git -C "$ROOT" show "$BATTLE_REV:$PROJECT_PATH" >"$ref_project" \
  || fail "в ревизии боя нет $PROJECT_PATH"
git -C "$ROOT" show "HEAD:$PROJECT_PATH" >"$new_project" || fail "в HEAD нет $PROJECT_PATH"
python3 -I - "$ROOT" "$ref_project" "$new_project" "${ENV_LINES[@]}" <<'PY' \
  || fail "списки не вписаны (причина выше)"
import collections
import pathlib
import re
import sys
import textwrap

ROOT = pathlib.Path(sys.argv[1])
FILES = [ROOT / "deploy/patch-147/patch.sh", ROOT / "tools/build-patch-147-package.sh"]
RUNBOOK = ROOT / "deploy/patch-147/OWNER-RUNBOOK.md"
BEGIN = "<!-- ENV_LINES: начало (пишет tools/release-patch-147.sh) -->"
END = "<!-- ENV_LINES: конец -->"
TODO_LINE = "# TODO(147): до слияния заморозки"
WIDTH = 100
# Комментарии к известным строкам .env (без закрывающей скобки в конце строки).
NOTES = {
    "DOCUMENTS_FILL_REPORT_MODE": "Реестр ч.2: отчёт о заполнении - в ответе или отдельно.",
    "SUPPLIER_DIGEST_AGENTIC": "Сводка (б): агентное чтение (около 0,004 USD на ход сводок).",
    "SUPPLIER_DIGEST_SHORTLIST": "Сводка (б): сайт строки шорт-листа схемой v2.",
    "CHAT_DRAFT_STREAMING": "Черновик ответа: false - одним сообщением (на .9 - потоковая печать).",
    "REPLY_REASONING_GUARD_ENABLED": ("Страховка от английских абзацев в ответе (этап A; "
                                      "умолчание кода true, строка - для отката)."),
    "STEP_TEXT_ALL_AGENTS_ENABLED": ("Текст шагов отделяется от ответа у всех агентов (этап B; "
                                     "опора - STEP_TEXT_SEPARATE_ENABLED)."),
}
VAR_RE = re.compile(r"^ {6}([A-Z][A-Z0-9_]*): \$\{\1:-([^}]*)\}$")


def significant(path: str) -> collections.Counter:
    """Значимые строки compose.project.yml (без комментариев и пустых) с кратностью."""
    found: collections.Counter = collections.Counter()
    for raw in open(path, encoding="utf-8"):
        line = raw.rstrip()
        if line.strip() and not line.lstrip().startswith("#"):
            found[line] += 1
    return found


def app_vars(ref: str, new: str) -> tuple[list[str], list[str], list[str]]:
    """Новые переменные, новые умолчания и убранные переменные (ИМЯ=умолчание / ИМЯ)."""
    old_lines, new_lines = significant(ref), significant(new)
    gone: dict[str, str] = {}
    came: dict[str, str] = {}
    problems: list[str] = []
    for lines, into in ((old_lines - new_lines, gone), (new_lines - old_lines, came)):
        for line, times in lines.items():
            match = VAR_RE.match(line)
            if not match or times != 1 or match.group(1) in into:
                problems.append(line.strip()[:60])
                continue
            into[match.group(1)] = match.group(2)
    if problems:
        sys.exit("compose.project.yml отличается от боя не только строками переменных app: "
                 + "; ".join(sorted(problems)[:5]))
    added = [f"{n}={came[n]}" for n in came if n not in gone]
    changed = [f"{n}={came[n]}" for n in came if n in gone]
    dropped = [n for n in gone if n not in came]
    return added, changed, dropped


def one_line(name: str, items: list[str]) -> str:
    """Объявление массива одной строкой или с переносами по ширине (последняя кончается ')')."""
    lines, cur = [], f"{name}=("
    for item in items:
        sep = "" if cur.endswith("(") else " "
        if len(cur) + len(sep) + len(item) + 1 > WIDTH:
            lines.append(cur)
            cur, sep = "  ", ""
        cur += sep + item
    lines.append(cur + ")")
    return "\n".join(lines) + "\n"


def env_block(pairs: list[str]) -> str:
    """ENV_LINES: строка комментария и строка на каждую пару; пусто - одной строкой."""
    if not pairs:
        return "ENV_LINES=()\n"
    out = ["ENV_LINES=(\n"]
    for pair in pairs:
        note = NOTES.get(pair.split("=", 1)[0], "Строка .env пакета .10.")
        out.append(f"  # {note}\n  {pair}\n")
    out.append(")\n")
    return "".join(out)


def replace_array(text: str, name: str, block: str, path: pathlib.Path) -> str:
    """Заменить объявление `ИМЯ=(...)` (до первой строки, кончающейся ')')."""
    lines = text.splitlines(keepends=True)
    start = next((i for i, l in enumerate(lines) if l.startswith(f"{name}=(")), None)
    if start is None:
        sys.exit(f"в {path} нет {name}=(")
    end = next(i for i in range(start, len(lines)) if lines[i].rstrip().endswith(")"))
    return "".join(lines[:start]) + block + "".join(lines[end + 1:])


env_pairs = sys.argv[4:]
added, changed, dropped = app_vars(sys.argv[2], sys.argv[3])
blocks = {
    "ENV_LINES": env_block(env_pairs),
    "PROJECT_APP_NEW_VARS": one_line("PROJECT_APP_NEW_VARS", added),
    "PROJECT_APP_NEW_DEFAULTS": one_line("PROJECT_APP_NEW_DEFAULTS", changed),
    "PROJECT_APP_DROPPED_VARS": one_line("PROJECT_APP_DROPPED_VARS", dropped),
}
for path in FILES:
    text = path.read_text(encoding="utf-8")
    for name, block in blocks.items():
        text = replace_array(text, name, block, path)
    # Пометка «до слияния заморозки» снимается: списки теперь по коду заморозки.
    text = "".join(line for line in text.splitlines(keepends=True)
                   if not line.startswith(TODO_LINE))
    path.write_text(text, encoding="utf-8")
text = RUNBOOK.read_text(encoding="utf-8")
if text.count(BEGIN) != 1 or text.count(END) != 1 or text.index(BEGIN) > text.index(END):
    sys.exit(f"в {RUNBOOK} нет пары пометок блока ENV_LINES")
show = "\n".join(env_pairs) if env_pairs else "# строк .env нет"
if added:
    vars_text = ", ".join(f"`{p.split('=', 1)[0]}` (`{p.split('=', 1)[1]}`)" for p in added)
else:
    vars_text = "нет"
extra = ""
if changed:
    extra += "\nНовые умолчания: " + ", ".join(f"`{p}`" for p in changed) + "."
if dropped:
    extra += "\nУбраны переменные: " + ", ".join(f"`{n}`" for n in dropped) + "."
# Абзацы - по ширине WIDTH (слова и `код` не разрываются).
prose = textwrap.fill(f"Новые строки `compose.project.yml` (`PROJECT_APP_NEW_VARS`, умолчания): "
                      f"{vars_text}.", width=WIDTH, break_long_words=False,
                      break_on_hyphens=False)
for para in extra.split("\n"):
    if para:
        prose += "\n" + textwrap.fill(para, width=WIDTH, break_long_words=False,
                                      break_on_hyphens=False)
block = f"{BEGIN}\n```text\n{show}\n```\n\n{prose}\n{END}"
head, rest = text.split(BEGIN, 1)
RUNBOOK.write_text(head + block + rest.split(END, 1)[1], encoding="utf-8")
print("ENV_LINES:", " ".join(env_pairs) or "нет")
print("PROJECT_APP_NEW_VARS:", " ".join(added) or "нет")
print("PROJECT_APP_NEW_DEFAULTS:", " ".join(changed) or "нет")
print("PROJECT_APP_DROPPED_VARS:", " ".join(dropped) or "нет")
PY
bash -n "$ROOT/$PATCH_SH" && bash -n "$ROOT/$BUILDER" \
  || fail "после правки списков bash -n не прошёл"
if [[ -n "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ]]; then
  git -C "$ROOT" add -- "$PATCH_SH" "$BUILDER" "$RUNBOOK"
  git_c commit -q -m "Set the .10 env lines and app vars from freeze ${CODE_REV:0:12}"
  log "списки вписаны: $(git -C "$ROOT" rev-parse --short HEAD)"
else
  log "списки уже такие: коммита нет"
fi
if ((BUILD == 0)); then
  log "готово без сборки (--no-build): HEAD $(git -C "$ROOT" rev-parse HEAD)"
  exit 0
fi

# 4. Сборка.
log "сборка: HEAD $(git -C "$ROOT" rev-parse HEAD), код ${CODE_REV:0:12}"
bash "$ROOT/$BUILDER" "${BUILD_ARGS[@]}" || fail "сборщик пакета завершился с ошибкой"
((TESTS)) || { log "готово без тестов пакета (--no-tests)"; exit 0; }

# 5. Тесты пакета: по очереди, под замком тяжёлых прогонов (если дан).
[[ -n "$LOG_DIR" ]] || LOG_DIR="$(mktemp -d)"
mkdir -p "$LOG_DIR"
failed=""
for t in "${PACKAGE_TESTS[@]}"; do
  log "тест $t (журнал $LOG_DIR/${t%.sh}.log)"
  rc=0
  if [[ -n "$HEAVY_LOCK" ]]; then
    flock "$HEAVY_LOCK" bash "$ROOT/tools/$t" >"$LOG_DIR/${t%.sh}.log" 2>&1 || rc=$?
  else
    bash "$ROOT/tools/$t" >"$LOG_DIR/${t%.sh}.log" 2>&1 || rc=$?
  fi
  log "тест $t: код $rc, $(grep -E '^PASS=[0-9]+ FAIL=[0-9]+' "$LOG_DIR/${t%.sh}.log" | tail -1)"
  ((rc == 0)) || failed+=" $t"
done
[[ -z "$failed" ]] || fail "тесты пакета не прошли:$failed (журналы в $LOG_DIR)"
log "готово: пакет собран, тесты пакета зелёные; HEAD $(git -C "$ROOT" rev-parse HEAD)"
