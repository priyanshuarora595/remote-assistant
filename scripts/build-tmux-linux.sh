#!/usr/bin/env bash
# Builds a fully static tmux for Linux inside Alpine (musl), so it runs on any distribution.
#   scripts/build-tmux-linux.sh <arm64|x64> <out-dir>      (needs Docker)
set -euo pipefail
ARCH="${1:?arm64|x64}"; OUT="${2:?out-dir}"
case "$ARCH" in arm64) PLATFORM=linux/arm64 ;; x64) PLATFORM=linux/amd64 ;; *) echo "bad arch" >&2; exit 1 ;; esac
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/$OUT"
docker run --rm --platform "$PLATFORM" -v "$ROOT":/w -w /w alpine:3.20 \
  sh -c "apk add --no-cache bash build-base linux-headers curl file bison pkgconf libevent-dev libevent-static ncurses-dev ncurses-static >/dev/null && bash scripts/build-tmux.sh linux-$ARCH '$OUT'"
