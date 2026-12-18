#!/usr/bin/env bash
# Builds a self-contained tmux for one target, for bundling with remote-assistant.
#   scripts/build-tmux.sh <darwin-arm64|darwin-x64|linux-arm64|linux-x64> <out-dir>
# macOS: run on a Mac (x64 is cross-compiled). Linux: run inside Alpine (musl) for a fully static
# binary, e.g. via scripts/build-tmux-linux.sh. Sources are pinned by SHA-256.
set -euo pipefail

TARGET="${1:?target}"
OUT="$(mkdir -p "${2:?out-dir}" && cd "$2" && pwd)"
WORK="$(mktemp -d)"
PREFIX="$WORK/prefix"
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
trap 'rm -rf "$WORK"' EXIT

TMUX_V=3.8a
LIBEVENT_V=2.1.13
NCURSES_V=6.6
UTF8PROC_V=2.12.0

case "$TARGET" in
  darwin-arm64) ARCHFLAGS="-arch arm64 -mmacosx-version-min=11.0"; HOST=aarch64-apple-darwin; STATIC="" ;;
  darwin-x64)   ARCHFLAGS="-arch x86_64 -mmacosx-version-min=11.0"; HOST=x86_64-apple-darwin; STATIC="" ;;
  linux-arm64|linux-x64) ARCHFLAGS=""; HOST=""; STATIC="-static" ;;
  *) echo "unknown target $TARGET" >&2; exit 1 ;;
esac
export CFLAGS="-O2 $ARCHFLAGS"
# Never pick up libraries from Homebrew or the build machine: only what we build here (or the OS's own).
export PKG_CONFIG_PATH=""
export PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig"
export LDFLAGS="$ARCHFLAGS"
HOSTARG=()
[ -n "$HOST" ] && HOSTARG=(--host="$HOST")

if [ "${TARGET%%-*}" = linux ]; then
  # Inside Alpine (see build-tmux-linux.sh): link Alpine's static libevent + ncurses into a fully static binary.
  [ -f /etc/alpine-release ] || { echo "build Linux tmux inside Alpine: scripts/build-tmux-linux.sh" >&2; exit 1; }
  curl -fsSL "https://github.com/tmux/tmux/releases/download/$TMUX_V/tmux-$TMUX_V.tar.gz" -o "$WORK/tmux.tar.gz"
  echo "fabf29af2d69e2760f3d07aed912f281907290a25ec4459e31e4b8cff154d0c9  $WORK/tmux.tar.gz" | sha256sum -c - >/dev/null
  tar -xzf "$WORK/tmux.tar.gz" -C "$WORK"
  echo "== tmux (static, musl)"
  (cd "$WORK/tmux-$TMUX_V" && ./configure --enable-static --disable-jemalloc >/dev/null && make -j"$JOBS" >/dev/null)
  cp "$WORK/tmux-$TMUX_V/tmux" "$OUT/tmux"
  strip "$OUT/tmux"
  file "$OUT/tmux"
  if file "$OUT/tmux" | grep -q dynamically; then echo "tmux is not statically linked" >&2; exit 1; fi
  echo "built $OUT/tmux"
  exit 0
fi

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
fetch() { # url sha256 file
  curl -fsSL "$1" -o "$WORK/$3"
  local got; got="$(sha256 "$WORK/$3")"
  [ "$got" = "$2" ] || { echo "checksum mismatch for $3: $got" >&2; exit 1; }
  tar -xzf "$WORK/$3" -C "$WORK"
}

fetch "https://github.com/libevent/libevent/releases/download/release-$LIBEVENT_V-stable/libevent-$LIBEVENT_V-stable.tar.gz" \
  f7e9383b8c0baa81b687e5b5eecc01beefaf1b19b64151d95ed61647fe7a315c libevent.tar.gz
IS_DARWIN=0; [ "${TARGET%%-*}" = darwin ] && IS_DARWIN=1
[ "$IS_DARWIN" = 1 ] || fetch "https://invisible-mirror.net/archives/ncurses/ncurses-$NCURSES_V.tar.gz" \
  355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11 ncurses.tar.gz
fetch "https://github.com/tmux/tmux/releases/download/$TMUX_V/tmux-$TMUX_V.tar.gz" \
  fabf29af2d69e2760f3d07aed912f281907290a25ec4459e31e4b8cff154d0c9 tmux.tar.gz

echo "== libevent"
(cd "$WORK/libevent-$LIBEVENT_V-stable" && ./configure --prefix="$PREFIX" "${HOSTARG[@]}" \
  --disable-shared --enable-static --disable-openssl --disable-samples --disable-libevent-regress --disable-debug-mode >/dev/null \
  && make -j"$JOBS" >/dev/null && make install >/dev/null)

if [ "$IS_DARWIN" = 1 ]; then
  # macOS always ships ncurses (and its terminfo database): link the system copy and its headers.
  CURSES_CFLAGS=""; CURSES_LIBS="-lncurses"
else
echo "== ncurses (static; uses the system terminfo database at run time)"
CURSES_CFLAGS="-I$PREFIX/include/ncurses -I$PREFIX/include"; CURSES_LIBS="-L$PREFIX/lib -lncurses"
(cd "$WORK/ncurses-$NCURSES_V" && BUILD_CC=cc BUILD_CFLAGS="" BUILD_LDFLAGS="" ./configure --prefix="$PREFIX" "${HOSTARG[@]}" \
  --without-shared --without-cxx --without-cxx-binding --without-ada --without-progs --without-tests --without-manpages \
  --without-debug --disable-db-install \
  --with-terminfo-dirs="/usr/share/terminfo:/etc/terminfo:/lib/terminfo:/usr/lib/terminfo" \
  --with-default-terminfo-dir=/usr/share/terminfo >/dev/null \
  && make -j"$JOBS" libs >/dev/null && make install.libs install.includes >/dev/null)
fi

EXTRA=()
if [ "$IS_DARWIN" = 1 ]; then
  echo "== utf8proc (macOS wide-character widths)"
  fetch "https://github.com/JuliaStrings/utf8proc/archive/refs/tags/v$UTF8PROC_V.tar.gz" \
    f564011d38b2888d583d510b08e69ffa15aa117155db1b9b49ef1dfe1fa25111 utf8proc.tar.gz
  (cd "$WORK/utf8proc-$UTF8PROC_V" && make -j"$JOBS" CFLAGS="$CFLAGS" libutf8proc.a >/dev/null \
    && mkdir -p "$PREFIX/lib" "$PREFIX/include" && cp libutf8proc.a "$PREFIX/lib/" && cp utf8proc.h "$PREFIX/include/")
  EXTRA=(--enable-utf8proc LIBUTF8PROC_CFLAGS="-I$PREFIX/include" LIBUTF8PROC_LIBS="-L$PREFIX/lib -lutf8proc")
fi

echo "== tmux"
(cd "$WORK/tmux-$TMUX_V" && ./configure --prefix="$PREFIX" "${HOSTARG[@]}" --disable-jemalloc \
  CPPFLAGS="-I$PREFIX/include $CURSES_CFLAGS" LDFLAGS="$LDFLAGS -L$PREFIX/lib $STATIC" \
  LIBEVENT_CFLAGS="-I$PREFIX/include" LIBEVENT_LIBS="-L$PREFIX/lib -levent" \
  LIBNCURSES_CFLAGS="$CURSES_CFLAGS" LIBNCURSES_LIBS="$CURSES_LIBS" \
  LIBTINFO_CFLAGS="$CURSES_CFLAGS" LIBTINFO_LIBS="$CURSES_LIBS" \
  "${EXTRA[@]}" >/dev/null \
  && make -j"$JOBS" >/dev/null)
cp "$WORK/tmux-$TMUX_V/tmux" "$OUT/tmux"
strip "$OUT/tmux" 2>/dev/null || true
echo "built $OUT/tmux"
file "$OUT/tmux" 2>/dev/null || true
# Refuse anything that links outside the OS (e.g. Homebrew): the bundle must run on a clean machine.
if [ "$IS_DARWIN" = 1 ]; then
  if otool -L "$OUT/tmux" | tail -n +2 | grep -vE '^\s*/usr/lib/|^\s*/System/'; then echo "tmux links non-system libraries" >&2; exit 1; fi
else
  if file "$OUT/tmux" | grep -q dynamically; then echo "tmux is not statically linked" >&2; exit 1; fi
fi
