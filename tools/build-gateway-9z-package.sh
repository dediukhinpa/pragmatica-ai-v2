#!/usr/bin/env bash
# Сборка пакета gateway-9z.tgz: обновление labops-pii 1.3.0 до версии из тега платформы в
# pii-guard шлюза поверх патча 9w (deploy/patch-9z/gateway). Пакет самодостаточен: на шлюзе
# его распаковывают и запускают `bash update-guard.sh` (красная зона, запускает владелец).
#
# Использование:
#   bash tools/build-gateway-9z-package.sh --tag ТЕГ [--platform-repo КАТАЛОГ]
#        [--base-tag ТЕГ] [--out ФАЙЛ] [--script ФАЙЛ] [--help]
#   --platform-repo  репозиторий платформы (по умолчанию ~/agent-platform-template); читаются
#                    только git-объекты тегов, рабочая копия не используется
#   --tag            тег платформы, чей вендор labops-pii ставится на шлюз (обязателен: целевая
#                    версия библиотеки берётся из vendor/labops-pii/VERSION этого тега)
#   --base-tag       тег платформы, который стоит на шлюзе после 9w (по умолчанию v1.1.12)
#   --out            архив пакета (по умолчанию ./gateway-9z.tgz)
#   --script         взять update-guard.sh из этого файла, а не из HEAD проекта (стенды)
#
# Состав (корень gateway-9z/):
#   update-guard.sh                    из HEAD проекта (незакоммиченное не попадает)
#   platform/gateway/pii-guard/        Dockerfile, Dockerfile.dockerignore, requirements.txt,
#                                      constraints.txt, agentplatform_guard/ (без тестов)
#   platform/vendor/labops-pii/        VERSION, LICENSE, labops_pii/ (то, что нужно образу)
#   platform/deploy/docker/config-env.sh
#   VERSION, MANIFEST.sha256
# Файлы платформы берутся из тега без правок. Проверяется: хеши вендора сходятся с его VERSION;
# код guard и config-env.sh в теге те же, что в базовом (на шлюзе меняется только вендор);
# в базовом теге labops-pii 1.3.0 и она же ожидается в update-guard.sh; в теге библиотека новее,
# её версия сходится с тегом; update-guard.sh не зашивает целевую версию (берёт её из пакета);
# источники всех COPY из Dockerfile есть в пакете; секретов, .env и значений слов-исключений в
# пакете нет.
set -euo pipefail
umask 022

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly HERE
ROOT="$(cd "$HERE/.." && pwd)"
readonly ROOT
readonly SCRIPT_REL="deploy/patch-9z/gateway/update-guard.sh"
readonly PACKAGE_NAME="gateway-9z"
readonly BASE_LIBRARY_TAG="v1.3.0"
readonly VENDOR_REL="vendor/labops-pii"
readonly DOCKERFILE_REL="gateway/pii-guard/Dockerfile"
readonly -a GUARD_PATHS=(
  gateway/pii-guard/Dockerfile
  gateway/pii-guard/Dockerfile.dockerignore
  gateway/pii-guard/requirements.txt
  gateway/pii-guard/constraints.txt
  gateway/pii-guard/agentplatform_guard
  deploy/docker/config-env.sh
)
readonly -a VENDOR_PATHS=(
  vendor/labops-pii/VERSION
  vendor/labops-pii/LICENSE
  vendor/labops-pii/labops_pii
)
# Секреты и слова-исключения: имена файлов и строки, которых в пакете быть не должно.
readonly SECRET_NAMES_RE='(^|/)(\.env[^/]*|[^/]*\.(pem|key|p12)|id_(rsa|ed25519)[^/]*)$'
# Значение после «=» - не пусто и не ${...}: так в коде задаются имена переменных, а не секреты.
readonly SECRET_TEXT_RE='-----BEGIN [A-Z ]*PRIVATE KEY-----|'\
'[A-Z][A-Z0-9_]*_(API_KEY|MASTER_KEY|PASSWORD|SECRET|TOKEN)=["'"'"']?[^$[:space:]"'"'"']|'\
'PII_ALLOWED_WORDS(=|:[[:space:]]*)["'"'"']?[[:alnum:]]'

PLATFORM_REPO="$HOME/agent-platform-template"
TAG=""
BASE_TAG="v1.1.12"
OUT="$PWD/$PACKAGE_NAME.tgz"
SCRIPT_FILE=""

log() { echo "==> $*"; }
die() {
  echo "ОШИБКА: $*" >&2
  exit 1
}

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "${BASH_SOURCE[0]}"
}

while (($# > 0)); do
  case "$1" in
    --platform-repo | --tag | --base-tag | --out | --script)
      (($# >= 2)) || { echo "нет значения у $1" >&2; exit 2; }
      case "$1" in
        --platform-repo) PLATFORM_REPO="$2" ;;
        --tag) TAG="$2" ;;
        --base-tag) BASE_TAG="$2" ;;
        --out) OUT="$2" ;;
        --script) SCRIPT_FILE="$2" ;;
      esac
      shift 2
      ;;
    --help | -h)
      usage
      exit 0
      ;;
    *)
      echo "неизвестный параметр: $1" >&2
      exit 2
      ;;
  esac
done
[[ -n "$TAG" ]] || { echo "нужен --tag: тег платформы с новой labops-pii" >&2; exit 2; }

tag_commit() {
  git -C "$PLATFORM_REPO" rev-parse --verify -q "refs/tags/$1^{commit}" ||
    die "в репозитории платформы нет тега $1"
}

# Значение строки «readonly ИМЯ="..."» из update-guard.sh.
script_constant() {
  sed -n "s/^readonly $1=\"\\(.*\\)\"\$/\\1/p" "$2" | head -n 1
}

[[ -d "$PLATFORM_REPO" ]] || die "нет репозитория платформы: $PLATFORM_REPO"
commit="$(tag_commit "$TAG")"
base_commit="$(tag_commit "$BASE_TAG")"
commit_time="$(git -C "$PLATFORM_REPO" show -s --format=%ct "$commit")"
[[ -d "$(dirname "$OUT")" ]] || die "нет каталога для архива: $(dirname "$OUT")"

work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT
pkg="$work/$PACKAGE_NAME"
mkdir -p "$pkg/platform" "$work/base"

log "файлы платформы из тега $TAG ($commit)"
git -C "$PLATFORM_REPO" archive --format=tar "$commit" -- "${GUARD_PATHS[@]}" \
  "${VENDOR_PATHS[@]}" >"$work/platform.tar" || die "в теге $TAG нет нужных файлов"
tar -xf "$work/platform.tar" -C "$pkg/platform"

log "код guard тот же, что в $BASE_TAG ($base_commit): меняется только вендор"
git -C "$PLATFORM_REPO" diff --quiet "$base_commit" "$commit" -- "${GUARD_PATHS[@]}" ||
  die "код guard или config-env.sh в $TAG отличается от $BASE_TAG: нужен другой патч"
git -C "$PLATFORM_REPO" archive --format=tar "$base_commit" -- "$VENDOR_REL/VERSION" |
  tar -xf - -C "$work/base" || die "в теге $BASE_TAG нет $VENDOR_REL/VERSION"
grep -qx "tag: $BASE_LIBRARY_TAG" "$work/base/$VENDOR_REL/VERSION" ||
  die "в базовом теге $BASE_TAG не labops-pii $BASE_LIBRARY_TAG"

log "сверка вендора labops-pii с VERSION"
vendor="$pkg/platform/$VENDOR_REL"
library_tag="$(sed -n 's/^tag: //p' "$vendor/VERSION" | head -n 1)"
library_commit="$(sed -n 's/^commit: //p' "$vendor/VERSION" | head -n 1)"
library_version="$(sed -n 's/^__version__ = "\([^"]*\)"$/\1/p' \
  "$vendor/labops_pii/__init__.py" 2>/dev/null | head -n 1)"
[[ "$library_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$library_commit" =~ ^[0-9a-f]{40}$ ]] ||
  die "в $VENDOR_REL/VERSION тега $TAG нет тега или коммита библиотеки"
[[ "$library_version" == "${library_tag#v}" ]] ||
  die "в теге $TAG labops-pii ${library_version:-без версии}, а её тег $library_tag"
newest="$(printf '%s\n%s\n' "${BASE_LIBRARY_TAG#v}" "$library_version" | sort -V | tail -n 1)"
[[ "$library_tag" != "$BASE_LIBRARY_TAG" && "$newest" == "$library_version" ]] ||
  die "в теге $TAG labops-pii $library_tag, нужна новее $BASE_LIBRARY_TAG"
# Строки списка файлов: «  <sha256>  <путь>»; проверяются только пути, входящие в пакет
awk '$1 ~ /^[0-9a-f]{64}$/ && ($2 == "LICENSE" || $2 ~ /^labops_pii\//) { print $1 "  " $2 }' \
  "$vendor/VERSION" >"$work/vendor.sha256"
[[ -s "$work/vendor.sha256" ]] || die "в VERSION нет списка файлов библиотеки"
(cd "$vendor" && sha256sum --quiet -c "$work/vendor.sha256") ||
  die "файлы вендора не совпадают с VERSION"
listed="$(awk '{ print $2 }' "$work/vendor.sha256" | LC_ALL=C sort)"
present="$(cd "$vendor" && find . -type f ! -path ./VERSION | sed 's|^\./||' | LC_ALL=C sort)"
[[ "$listed" == "$present" ]] || die "в вендоре есть файлы вне списка VERSION (или наоборот)"

log "источники COPY из Dockerfile"
copies=0
while read -r -a words; do
  [[ "${words[1]}" == --* ]] && die "COPY с параметрами: проверьте состав пакета вручную"
  for ((i = 1; i < ${#words[@]} - 1; i++)); do
    [[ -e "$pkg/platform/${words[i]}" ]] || die "Dockerfile копирует ${words[i]}, в пакете нет"
    copies=$((copies + 1))
  done
done < <(grep -E '^COPY ' "$pkg/platform/$DOCKERFILE_REL")
((copies > 0)) || die "в Dockerfile не найдено ни одного COPY"

log "update-guard.sh"
if [[ -n "$SCRIPT_FILE" ]]; then
  [[ -f "$SCRIPT_FILE" ]] || die "нет файла $SCRIPT_FILE"
  cp "$SCRIPT_FILE" "$pkg/update-guard.sh"
  script_source="файл $(basename "$SCRIPT_FILE")"
else
  git -C "$ROOT" show "HEAD:$SCRIPT_REL" >"$pkg/update-guard.sh" 2>/dev/null ||
    die "в HEAD проекта нет $SCRIPT_REL (сначала коммит)"
  script_source="проект $(git -C "$ROOT" rev-parse HEAD)"
fi
bash -n "$pkg/update-guard.sh" || die "update-guard.sh не разбирается bash"
chmod 755 "$pkg/update-guard.sh"
base_library_commit="$(sed -n 's/^commit: //p' "$work/base/$VENDOR_REL/VERSION" | head -n 1)"
[[ "$library_commit" != "$base_library_commit" ]] ||
  die "в $TAG и $BASE_TAG один и тот же коммит labops-pii: обновлять нечего"
# Исходную библиотеку шлюза скрипт держит константой: расхождение со сборкой дало бы отказ уже
# на шлюзе. Целевую он берёт из пакета, зашитая версия разошлась бы со следующим выпуском.
[[ -z "$(script_constant NEW_VENDOR_TAG "$pkg/update-guard.sh")" &&
  -z "$(script_constant NEW_LIBRARY_COMMIT "$pkg/update-guard.sh")" ]] ||
  die "update-guard.sh зашивает целевую библиотеку, а должен брать её из пакета"
[[ "$(script_constant OLD_VENDOR_TAG "$pkg/update-guard.sh")" == "$BASE_LIBRARY_TAG" &&
  "$(script_constant OLD_LIBRARY_COMMIT "$pkg/update-guard.sh")" == "$base_library_commit" ]] ||
  die "update-guard.sh ждёт на шлюзе другую библиотеку (не $BASE_LIBRARY_TAG $base_library_commit)"

{
  echo "$PACKAGE_NAME: pii-guard платформы $TAG, labops-pii $BASE_LIBRARY_TAG -> $library_tag"
  echo "platform_tag=$TAG"
  echo "platform_commit=$commit"
  echo "base_tag=$BASE_TAG"
  echo "base_commit=$base_commit"
  echo "library_tag=$library_tag"
  echo "library_commit=$library_commit"
  echo "base_library_commit=$base_library_commit"
  echo "script_source=$script_source"
} >"$pkg/VERSION"

log "секреты и слова-исключения"
found="$(cd "$pkg" && find . -type f | sed 's|^\./||' | grep -E "$SECRET_NAMES_RE" || true)"
[[ -z "$found" ]] || die "в пакете файл, похожий на секрет: $found"
found="$(cd "$pkg" && LC_ALL=C.UTF-8 grep -rlE -- "$SECRET_TEXT_RE" . | sed 's|^\./||' || true)"
[[ -z "$found" ]] || die "в пакете строка, похожая на секрет или слова-исключения: $found"

log "MANIFEST.sha256"
(cd "$pkg" && find . -type f ! -name MANIFEST.sha256 | sed 's|^\./||' | LC_ALL=C sort |
  xargs -d '\n' sha256sum >MANIFEST.sha256)

# Архив воспроизводим: порядок, владелец и время файлов не зависят от сборщика
tar -C "$work" --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$commit_time" \
  -cf - "$PACKAGE_NAME" | gzip -n >"$work/package.tgz"
cp "$work/package.tgz" "$OUT"
chmod 600 "$OUT"
log "готово: $OUT ($(find "$pkg" -type f | wc -l) файлов)"
log "sha256: $(sha256sum "$OUT" | cut -d' ' -f1)"
