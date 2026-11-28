#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config

require_command git
require_command tar
require_command sha256sum
require_command mktemp

target="${1:?Zielpfad fuer Release-Archiv fehlt}"
expected="$AUTODOCS_STATE_DIR/source.tar.gz"

[[ "$target" == "$expected" ]] ||
    die "Unerwarteter Archivpfad: $target"

[[ "$(git -C "$REPO_ROOT" rev-parse HEAD)" == "$AUTODOCS_RELEASE" ]] ||
    die "Git HEAD stimmt nicht mit dem Release-Commit ueberein."

[[ ! -e "$target" && ! -L "$target" ]] ||
    die "Release-Archiv existiert bereits: $target"

mkdir -p -- "$(dirname -- "$target")"

tmp="$(mktemp "${target}.tmp.XXXXXX")"
trap 'rm -f -- "$tmp"' EXIT

info "Erstelle Release-Archiv fuer $AUTODOCS_RELEASE."

git -C "$REPO_ROOT" archive \
    --format=tar.gz \
    --output="$tmp" \
    "$AUTODOCS_RELEASE"

tar -tzf "$tmp" >/dev/null ||
    die "Release-Archiv ist nicht lesbar."

mv -- "$tmp" "$target"

info "Release-Archiv erfolgreich erstellt:"
sha256sum "$target"
